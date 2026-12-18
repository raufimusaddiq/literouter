import * as log from "../utils/logger.js";
import { getProviderConnectionById } from "@/lib/db/index.js";
import { persistProviderCredentials, sameCredentialGeneration } from "@/lib/db/repos/connectionsRepo.js";
import {
  getProjectIdForConnection,
  invalidateProjectId,
} from "open-sse/services/projectId.js";
import {
  TOKEN_EXPIRY_BUFFER_MS as BUFFER_MS,
  refreshGoogleToken as _refreshGoogleToken,
  refreshCopilotToken as _refreshCopilotToken,
  getRefreshLeadMs as _getRefreshLeadMs
} from "open-sse/services/tokenRefresh.js";
import {
  refreshProviderCredentials as _refreshProviderCredentials,
  shouldRefreshCredentials as _shouldRefreshCredentials,
  getRefreshPersistExpected,
} from "open-sse/services/oauthCredentialManager.js";

export const TOKEN_EXPIRY_BUFFER_MS = BUFFER_MS;


export const refreshGoogleToken = (refreshToken, clientId, clientSecret) =>
  _refreshGoogleToken(refreshToken, clientId, clientSecret, log);

export const refreshCopilotToken = (githubAccessToken) =>
  _refreshCopilotToken(githubAccessToken, log);


function toExpiresAt(expiresIn) {
  return new Date(Date.now() + expiresIn * 1000).toISOString();
}

function normalizeExpiresAt(expiresAt) {
  if (!expiresAt) return null;
  const date = new Date(expiresAt);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString();
}

function needsProjectId(provider) {
  return provider === "antigravity" || provider === "gemini-cli";
}

function connectionNotFoundError() {
  const error = new Error("Connection not found");
  error.code = "CONNECTION_NOT_FOUND";
  return error;
}

function credentialsFromConnection(connection) {
  if (!connection) return null;
  return {
    connectionId: connection.id,
    accessToken: connection.accessToken,
    refreshToken: connection.refreshToken,
    idToken: connection.idToken,
    apiKey: connection.apiKey,
    expiresAt: connection.expiresAt || connection.tokenExpiresAt,
    expiresIn: connection.expiresIn,
    lastRefreshAt: connection.lastRefreshAt,
    projectId: connection.projectId,
    providerSpecificData: connection.providerSpecificData,
    copilotToken: connection.providerSpecificData?.copilotToken ?? connection.copilotToken,
    copilotTokenExpiresAt: connection.providerSpecificData?.copilotTokenExpiresAt ?? connection.copilotTokenExpiresAt,
  };
}

function expectedGeneration(credentials) {
  if (!credentials || typeof credentials !== "object") return null;
  return {
    accessToken: credentials.accessToken,
    refreshToken: credentials.refreshToken,
    idToken: credentials.idToken,
    apiKey: credentials.apiKey,
    copilotToken: credentials.copilotToken ?? credentials.providerSpecificData?.copilotToken,
    providerSpecificData: credentials.providerSpecificData ? { ...credentials.providerSpecificData } : undefined,
  };
}

function _refreshProjectId(provider, connectionId, accessToken, providerSpecificData) {
  if (!needsProjectId(provider) || !connectionId || !accessToken) return;

  invalidateProjectId(connectionId);

  if (process.env.EAGER_PROJECT_ID_REFRESH === "true") {
    getProjectIdForConnection(connectionId, accessToken, provider, null, { proxyOptions: providerSpecificData })
      .then((projectId) => {
        if (!projectId) return;
        updateProviderCredentials(connectionId, { projectId }).catch((err) => {
          log.debug("TOKEN_REFRESH", "Failed to persist refreshed projectId", {
            connectionId,
            error: err?.message ?? err,
          });
        });
      })
      .catch((err) => {
        log.debug("TOKEN_REFRESH", "Failed to fetch projectId after token refresh", {
          connectionId,
          error: err?.message ?? err,
        });
      });
  }
}


export async function updateProviderCredentials(connectionId, newCredentials, expectedTokens) {
  if (!connectionId) return false;
  try {
    const updates = {};

    if (newCredentials.accessToken)         updates.accessToken  = newCredentials.accessToken;
    if (newCredentials.refreshToken)        updates.refreshToken = newCredentials.refreshToken;
    if (newCredentials.idToken)             updates.idToken = newCredentials.idToken;
    if (newCredentials.lastRefreshAt)       updates.lastRefreshAt = newCredentials.lastRefreshAt;
    if (newCredentials.expiresAt)           updates.expiresAt = newCredentials.expiresAt;
    if (newCredentials.expiresIn) {
      updates.expiresAt = toExpiresAt(newCredentials.expiresIn);
      updates.expiresIn = newCredentials.expiresIn;
    } else if (newCredentials.expiresAt) {
      const expiresAt = normalizeExpiresAt(newCredentials.expiresAt);
      if (expiresAt) {
        updates.expiresAt = expiresAt;
        updates.expiresIn = Math.max(1, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000));
      }
    }
    if (newCredentials.providerSpecificData) {
      updates.providerSpecificData = {
        ...(newCredentials.existingProviderSpecificData || {}),
        ...newCredentials.providerSpecificData,
      };
    }
    if (newCredentials.copilotToken || newCredentials.copilotTokenExpiresAt) {
      updates.providerSpecificData = {
        ...(updates.providerSpecificData || newCredentials.existingProviderSpecificData || {}),
        ...(newCredentials.copilotToken ? { copilotToken: newCredentials.copilotToken } : {}),
        ...(newCredentials.copilotTokenExpiresAt ? { copilotTokenExpiresAt: newCredentials.copilotTokenExpiresAt } : {}),
      };
    }
    if (newCredentials.projectId)            updates.projectId = newCredentials.projectId;

    const expected = expectedTokens || getRefreshPersistExpected();
    const outcome = await persistProviderCredentials(connectionId, expected, updates);
    log.info("TOKEN_REFRESH", "Credentials updated in localDb", {
      connectionId,
      success: outcome.status === "saved"
    });
    if (outcome.status === "deleted") {
      if (expected) throw connectionNotFoundError();
      return false;
    }
    if (outcome.status === "conflict") return credentialsFromConnection(outcome.connection);
    return true;
  } catch (error) {
    if (error?.code === "CONNECTION_NOT_FOUND") throw error;
    log.error("TOKEN_REFRESH", "Error updating credentials in localDb", {
      connectionId,
      error: error.message,
    });
    return false;
  }
}


export async function checkAndRefreshToken(provider, credentials, options = {}) {
  let creds = { ...credentials };
  if (!creds.connectionId && creds.id) {
    creds.connectionId = creds.id;
  }

  if (creds.connectionId) {
    const latest = await getProviderConnectionById(creds.connectionId);
    if (!latest) throw connectionNotFoundError();
    const latestRefreshMs = Date.parse(latest.lastRefreshAt || "");
    const credsRefreshMs = Date.parse(creds.lastRefreshAt || "");
    const dbIsNewer = Number.isFinite(latestRefreshMs)
      && (!Number.isFinite(credsRefreshMs) || latestRefreshMs > credsRefreshMs);
    if (!sameCredentialGeneration(latest, creds) || dbIsNewer) {
      const latestCreds = credentialsFromConnection(latest);
      creds = {
        ...creds,
        ...latestCreds,
        providerSpecificData: {
          ...(creds.providerSpecificData || {}),
          ...(latest.providerSpecificData || {}),
        },
      };
    }
  }

  const force = options?.force === true;

  if (force || _shouldRefreshCredentials(provider, creds)) {
    const expiresAt = creds.expiresAt ? new Date(creds.expiresAt).getTime() : null;
    const remaining = expiresAt ? expiresAt - Date.now() : null;
    const refreshLead = _getRefreshLeadMs(provider);

    log.info("TOKEN_REFRESH", "Refreshing provider credentials proactively", {
      provider,
      expiresIn: remaining === null ? null : Math.round(remaining / 1000),
      refreshLeadMs: refreshLead,
      lastRefreshAt: creds.lastRefreshAt || null,
    });

    const refreshExpected = expectedGeneration(creds);
    const newCreds = await _refreshProviderCredentials(provider, creds, log, {
      onRefreshed: async (merged) => {
        if (merged?.accessToken || merged?.apiKey || merged?.copilotToken) {
          return updateProviderCredentials(creds.connectionId, {
            ...merged,
            existingProviderSpecificData: creds.providerSpecificData,
          }, refreshExpected);
        }
        return false;
      },
    });
    if (newCreds?.accessToken || newCreds?.apiKey || newCreds?.copilotToken) {
      creds = {
        ...creds,
        ...newCreds,
        expiresAt: newCreds.expiresIn
          ? toExpiresAt(newCreds.expiresIn)
          : normalizeExpiresAt(newCreds.expiresAt) || newCreds.expiresAt || creds.expiresAt,
        providerSpecificData: newCreds.providerSpecificData
          ? { ...creds.providerSpecificData, ...newCreds.providerSpecificData }
          : creds.providerSpecificData,
      };

      _refreshProjectId(provider, creds.connectionId, creds.accessToken, creds.providerSpecificData);
    }
  }

  if (provider === "github") {
    const copilotToken = creds.providerSpecificData?.copilotToken;
    const copilotExpiresAt = creds.providerSpecificData?.copilotTokenExpiresAt
      ? creds.providerSpecificData.copilotTokenExpiresAt * 1000
      : 0;
    const now              = Date.now();
    const remaining        = copilotExpiresAt - now;

    if (!copilotToken || remaining < TOKEN_EXPIRY_BUFFER_MS) {
      log.info("TOKEN_REFRESH", "Copilot token expiring soon or missing, refreshing proactively", {
        provider,
        expiresIn: copilotToken ? Math.round(remaining / 1000) : "missing",
      });

      const copilotTokenResult = await refreshCopilotToken(creds.accessToken);
      if (copilotTokenResult) {
        const updatedSpecific = {
          ...creds.providerSpecificData,
          copilotToken:          copilotTokenResult.token,
          copilotTokenExpiresAt: copilotTokenResult.expiresAt,
        };

        const persisted = await updateProviderCredentials(creds.connectionId, {
          providerSpecificData: updatedSpecific,
        }, expectedGeneration(creds));

        if (persisted && typeof persisted === "object") {
          creds = {
            ...creds,
            ...persisted,
            providerSpecificData: {
              ...(creds.providerSpecificData || {}),
              ...(persisted.providerSpecificData || {}),
            },
          };
        } else if (persisted === true) {
          creds.providerSpecificData = updatedSpecific;
          creds.copilotToken = copilotTokenResult.token;
        }
      }
    }
  }

  return creds;
}

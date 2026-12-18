import "open-sse/index.js";

import { getProviderConnectionById } from "@/lib/localDb";
import { getConnectionUsageTotals, mutateProviderConnection } from "@/lib/db/index.js";
import { getUsageForProvider } from "open-sse/services/usage.js";
import { isUnrecoverableRefreshError } from "open-sse/services/tokenRefresh.js";
import { withCredentialRefreshLock, markRefreshPersisted, isRefreshPersisted } from "open-sse/services/oauthCredentialManager.js";
import { getExecutor } from "open-sse/executors/index.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { USAGE_APIKEY_PROVIDERS } from "@/shared/constants/providers";
import { createTtlCache, withTimeout, TimeoutError } from "@/lib/asyncLimits";
import { buildUsageProxyOptions, releaseRateLimitFromUsage } from "@/sse/services/quotaRecovery.js";

const USAGE_CACHE_TTL_MS = 45_000;
const USAGE_UPSTREAM_TIMEOUT_MS = 12_000;
const usageCache = createTtlCache({ ttlMs: USAGE_CACHE_TTL_MS });

const AUTH_EXPIRED_PATTERNS = ["expired", "authentication", "unauthorized", "401", "re-authorize"];
function isAuthExpiredMessage(usage) {
  if (!usage?.message) return false;
  const msg = usage.message.toLowerCase();
  return AUTH_EXPIRED_PATTERNS.some((p) => msg.includes(p));
}

function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error("Request aborted");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}

function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(abortError(signal));
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      }
    );
  });
}

function credentialsFromConnection(connection) {
  return {
    accessToken: connection.accessToken,
    refreshToken: connection.refreshToken,
    idToken: connection.idToken,
    expiresAt: connection.expiresAt || connection.tokenExpiresAt,
    lastRefreshAt: connection.lastRefreshAt,
    connectionId: connection.id,
    providerSpecificData: connection.providerSpecificData,
    copilotToken: connection.providerSpecificData?.copilotToken,
    copilotTokenExpiresAt: connection.providerSpecificData?.copilotTokenExpiresAt,
  };
}

function sameCredentialsTokens(a, b) {
  return Boolean(a && b) && a.accessToken === b.accessToken && a.refreshToken === b.refreshToken;
}

function buildUpdateData(refreshResult, existingProviderSpecificData) {
  const updateData = { updatedAt: new Date().toISOString() };
  if (refreshResult.accessToken) updateData.accessToken = refreshResult.accessToken;
  if (refreshResult.refreshToken) updateData.refreshToken = refreshResult.refreshToken;
  if (refreshResult.idToken) updateData.idToken = refreshResult.idToken;
  if (refreshResult.lastRefreshAt) updateData.lastRefreshAt = refreshResult.lastRefreshAt;
  if (refreshResult.expiresIn) {
    updateData.expiresAt = new Date(Date.now() + refreshResult.expiresIn * 1000).toISOString();
    updateData.expiresIn = refreshResult.expiresIn;
  } else if (refreshResult.expiresAt) {
    updateData.expiresAt = refreshResult.expiresAt;
  }
  const providerSpecificUpdates = {
    ...(refreshResult.providerSpecificData || {}),
    ...(refreshResult.copilotToken ? { copilotToken: refreshResult.copilotToken } : {}),
    ...(refreshResult.copilotTokenExpiresAt ? { copilotTokenExpiresAt: refreshResult.copilotTokenExpiresAt } : {}),
  };
  if (Object.keys(providerSpecificUpdates).length > 0) {
    updateData.providerSpecificData = {
      ...(existingProviderSpecificData || {}),
      ...providerSpecificUpdates,
    };
  }
  return updateData;
}

async function compareAndPersist(connectionId, expected, updateData) {
  let deleted = false;
  const saved = await mutateProviderConnection(connectionId, (existing) => {
    if (!existing) {
      deleted = true;
      return null;
    }
    if (!sameCredentialsTokens(existing, expected)) return null;
    return updateData;
  });
  if (deleted) throw new Error("Connection not found");
  return saved;
}

async function refreshAndPersistLocked(connection, force, proxyOptions) {
  const latest = connection.id ? await getProviderConnectionById(connection.id) : null;
  if (connection.id && !latest) throw new Error("Connection not found");
  const current = latest || connection;
  const executor = getExecutor(current.provider);
  const credentials = credentialsFromConnection(current);
  const rotatedSinceCaller = !sameCredentialsTokens(current, connection);
  const needsRefresh = force || executor.needsRefresh(credentials);

  if (!needsRefresh || (force && rotatedSinceCaller && current.accessToken)) {
    return credentials;
  }

  const refreshResult = await executor.refreshCredentials(credentials, console, proxyOptions);

  if (refreshResult && isUnrecoverableRefreshError(refreshResult)) {
    throw new Error("Refresh token invalid or reused. Please re-authorize the connection.");
  }

  if (!refreshResult) {
    throw new Error("Failed to refresh credentials. Please re-authorize the connection.");
  }

  if (!connection.id) {
    return { ...credentials, ...refreshResult };
  }

  const beforeWrite = await getProviderConnectionById(connection.id);
  if (!beforeWrite) throw new Error("Connection not found");

  if (!sameCredentialsTokens(beforeWrite, current)) {
    return credentialsFromConnection(beforeWrite);
  }

  const updateData = buildUpdateData(refreshResult, beforeWrite.providerSpecificData);
  const saved = await compareAndPersist(connection.id, beforeWrite, updateData);
  if (!saved) {
    const latestAfter = await getProviderConnectionById(connection.id);
    if (!latestAfter) throw new Error("Connection not found");
    return credentialsFromConnection(latestAfter);
  }

  return markRefreshPersisted(credentialsFromConnection(saved));
}

async function persistJoinedRefresh(connection, incoming, result) {
  const latest = await getProviderConnectionById(connection.id);
  if (!latest) throw new Error("Connection not found");
  if (sameCredentialsTokens(latest, result)) return latest;
  if (!sameCredentialsTokens(latest, incoming)) return latest;
  const updateData = buildUpdateData(result, latest.providerSpecificData);
  const saved = await compareAndPersist(connection.id, incoming, updateData);
  if (saved) {
    markRefreshPersisted(result);
    return saved;
  }
  const reread = await getProviderConnectionById(connection.id);
  if (!reread) throw new Error("Connection not found");
  return reread;
}

export async function refreshAndUpdateCredentials(connection, force = false, proxyOptions = null, signal = null) {
  throwIfAborted(signal);
  const incoming = connection;
  if (connection.id) {
    const latest = await getProviderConnectionById(connection.id);
    if (!latest) throw new Error("Connection not found");
    const current = credentialsFromConnection(latest);
    if (!force && !getExecutor(latest.provider).needsRefresh(current)) {
      return { connection: latest, refreshed: !sameCredentialsTokens(current, incoming) };
    }
  }

  const result = await withCredentialRefreshLock(
    connection.provider,
    connection,
    () => refreshAndPersistLocked(incoming, force, proxyOptions),
    { signal }
  );

  if (!connection.id) {
    const updated = result && typeof result === "object" ? { ...connection, ...result } : connection;
    return { connection: updated, refreshed: !sameCredentialsTokens(updated, incoming) };
  }

  let latest = await getProviderConnectionById(connection.id);
  if (!latest) throw new Error("Connection not found");
  if (result && !isRefreshPersisted(result)) {
    latest = await persistJoinedRefresh(connection, incoming, result) || latest;
  }

  return {
    connection: latest,
    refreshed: !sameCredentialsTokens(latest, incoming),
  };
}

export async function GET(request, { params }) {
  let connection;
  try {
    const { connectionId } = await params;
    const force = new URL(request.url).searchParams.get("force") === "1";


    connection = await getProviderConnectionById(connectionId);
    if (!connection) {
      return Response.json({ error: "Connection not found" }, { status: 404 });
    }

    const isOAuth = connection.authType === "oauth";
    const isApikeyAuth =
      connection.authType === "apikey" || connection.authType === "api_key";
    const isApikeyEligible =
      isApikeyAuth && USAGE_APIKEY_PROVIDERS.includes(connection.provider);

    if (!isOAuth && !isApikeyEligible) {
      return Response.json({ message: "Usage not available for this connection" });
    }

    const run = () => withTimeout(async (timeoutSignal) => {
      const signal = request.signal ? AbortSignal.any([timeoutSignal, request.signal]) : timeoutSignal;
      try {
        throwIfAborted(signal);
        const proxyConfig = await abortable(resolveConnectionProxyConfig(connection.providerSpecificData), signal);
        const proxyOptions = buildUsageProxyOptions(proxyConfig);

        if (isOAuth) {
          try {
            const result = await refreshAndUpdateCredentials(connection, false, proxyOptions, signal);
            connection = result.connection;
          } catch (refreshError) {
            if (signal.aborted) throw refreshError;
            if (refreshError.message === "Connection not found") {
              return { status: 404, body: { error: "Connection not found" } };
            }
            console.error("[Usage API] Credential refresh failed:", refreshError);
            return { status: 401, body: { error: `Credential refresh failed: ${refreshError.message}` } };
          }
        }

        throwIfAborted(signal);
        const isRateLimited = Number(connection.errorCode) === 429;
        const readOptions = { force: force || isRateLimited, includeLive: !isRateLimited, signal };
        const readStartedAt = Date.now();

        let usage = await abortable(getUsageForProvider(connection, proxyOptions, readOptions), signal);

        if (connection.provider === "chatgpt" && !usage?.error) {
          const since = new Date(Date.now() - 86400000).toISOString();
          const tracked = await abortable(getConnectionUsageTotals(connection.id, since), signal);
          if (tracked?.requests && usage.message) {
            usage = {
              ...usage,
              message: `${usage.message} LiteRouter recorded ${tracked.requests} request${tracked.requests === 1 ? "" : "s"} and ${(tracked.promptTokens + tracked.completionTokens).toLocaleString()} tokens in the last 24 hours.`,
            };
          }
        }

        if (isOAuth && isAuthExpiredMessage(usage) && connection.refreshToken) {
          throwIfAborted(signal);
          try {
            const retryResult = await refreshAndUpdateCredentials(connection, true, proxyOptions, signal);
            connection = retryResult.connection;
            throwIfAborted(signal);
            usage = await abortable(getUsageForProvider(connection, proxyOptions, readOptions), signal);
          } catch (retryError) {
            if (signal.aborted) throw retryError;
            console.warn(`[Usage] ${connection.provider}: force refresh failed: ${retryError.message}`);
          }
        }

        throwIfAborted(signal);
        if (isRateLimited) {
          try {
            await abortable(releaseRateLimitFromUsage(connection.id, usage, readStartedAt), signal);
          } catch (error) {
            if (signal.aborted) throw error;
            console.warn(`[Usage] ${connection.provider}: failed to release 429 lock: ${error.message}`);
          }
        }

        return { status: 200, body: usage };
      } catch (error) {
        if (timeoutSignal.aborted && !(error instanceof TimeoutError)) {
          throw new TimeoutError(USAGE_UPSTREAM_TIMEOUT_MS, "Provider usage request");
        }
        throw error;
      }
    }, USAGE_UPSTREAM_TIMEOUT_MS, "Provider usage request");

    const result = await usageCache.get(connectionId, run, {
      bypass: force || Number(connection.errorCode) === 429,
      shouldCache: (r) => r.status === 200 && !r.body?.error && !isAuthExpiredMessage(r.body),
    });
    return Response.json(result.body, { status: result.status });
  } catch (error) {
    const provider = connection?.provider ?? "unknown";
    console.warn(`[Usage] ${provider}: ${error.message}`);
    return Response.json(
      { error: error.message },
      { status: error instanceof TimeoutError ? 504 : 500 },
    );
  }
}

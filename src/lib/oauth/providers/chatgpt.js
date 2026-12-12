import { createRemoteJWKSet, jwtVerify } from "jose";
import { refreshSignal } from "open-sse/utils/requestTimeouts.js";
import { CHATGPT_CONFIG } from "../constants/oauth.js";
import { decodeJwtPayload, extractOpenAIAccountInfo, extractEmailFromAccessToken } from "../providerHelpers.js";
import { resolveChatgptAgentHostId } from "../utils/chatgptAgentHost.js";

export const CHATGPT_DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const CHATGPT_PLAN_SCOPE = "chatgpt.tokens.use.direct";

const jwksCache = new Map();

function getJwks(url) {
  if (!jwksCache.has(url)) jwksCache.set(url, createRemoteJWKSet(new URL(url)));
  return jwksCache.get(url);
}

export function assertChatgptIdClaims(payload, { clientId, nonce, issuer, nowMs = Date.now() }) {
  if (!payload || typeof payload !== "object") {
    throw new Error("ChatGPT sign-in returned no ID token claims");
  }
  if (payload.iss !== issuer) {
    throw new Error(`ChatGPT ID token issuer ${payload.iss} is not ${issuer}`);
  }
  const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audience.includes(clientId)) {
    throw new Error("ChatGPT ID token audience does not match the issued client ID");
  }
  if (typeof payload.exp !== "number" || payload.exp * 1000 <= nowMs - 5000) {
    throw new Error("ChatGPT ID token is expired or has no expiry");
  }
  if (payload.nonce !== nonce) {
    throw new Error("ChatGPT ID token nonce does not match this sign-in attempt");
  }
  if (typeof payload.sub !== "string" || !payload.sub.trim()) {
    throw new Error("ChatGPT ID token has no subject");
  }
  return payload;
}

export async function verifyChatgptIdToken(idToken, { clientId, nonce, config = CHATGPT_CONFIG, nowMs } = {}) {
  if (typeof idToken !== "string" || !idToken.trim()) {
    throw new Error("ChatGPT sign-in returned no ID token");
  }
  if (!clientId || clientId === CHATGPT_DYNAMIC_CLIENT_ID) {
    throw new Error("ChatGPT sign-in has no issued client ID to verify the ID token against");
  }
  const { payload } = await jwtVerify(idToken, getJwks(config.jwksUrl), {
    issuer: config.issuer,
    audience: clientId,
    clockTolerance: 5,
  });
  return assertChatgptIdClaims(payload, { clientId, nonce, issuer: config.issuer, nowMs });
}

export function selectChatgptClientId(attempt, callbackClientId) {
  const callback = typeof callbackClientId === "string" ? callbackClientId.trim() : "";
  const saved = typeof attempt?.issuedClientId === "string" ? attempt.issuedClientId.trim() : "";

  if (attempt?.reconnectConnectionId) {
    if (!saved) throw new Error("Selected ChatGPT connection has no issued client ID; sign in with a new connection");
    if (callback && callback !== saved) {
      throw new Error("ChatGPT callback client ID does not match the selected connection");
    }
    return saved;
  }

  if (!callback || callback === CHATGPT_DYNAMIC_CLIENT_ID) {
    throw new Error("ChatGPT sign-in is incomplete: the callback did not return an issued client_id");
  }
  return callback;
}

export function assertChatgptReconnectSubject(attempt, claims) {
  if (!attempt?.reconnectConnectionId) return claims;
  const expected = typeof attempt.expectedSubject === "string" ? attempt.expectedSubject.trim() : "";
  if (!expected) throw new Error("Selected ChatGPT connection has no verified subject; sign in again");
  if (claims?.sub !== expected) {
    throw new Error("Signed-in ChatGPT account does not match the selected connection");
  }
  return claims;
}

export function formatChatgptExchangeError(status, bodyText) {
  let code = "";
  try {
    const parsed = JSON.parse(bodyText);
    const candidate = parsed?.error?.code || parsed?.error;
    if (typeof candidate === "string" && /^[a-z0-9_.-]{1,64}$/i.test(candidate)) code = candidate;
  } catch {
  }
  const statusPart = Number.isInteger(status) && status > 0 ? ` (HTTP ${status})` : "";
  return `ChatGPT token exchange failed${statusPart}${code ? `: ${code}` : ""}`;
}

export function buildChatgptAuthorizeUrl(config, redirectUri, state, codeChallenge) {
  if (!config?.authorizeUrl) throw new Error("ChatGPT authorization endpoint is not configured");
  if (!config?.hostId) throw new Error("ChatGPT agent host ID is not prepared");
  if (!config?.nonce) throw new Error("ChatGPT authorization nonce is not prepared");
  const params = {
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: redirectUri,
    scope: config.scope,
    resource: config.resource,
    code_challenge: codeChallenge,
    code_challenge_method: config.codeChallengeMethod,
    state,
    nonce: config.nonce,
    ext_agent_host_id: config.hostId,
  };
  if (config.clientId === CHATGPT_DYNAMIC_CLIENT_ID) {
    params.agent_name_hint = config.agentName;
  }
  if (config.idTokenHint) params.id_token_hint = config.idTokenHint;
  if (config.loginHint) params.login_hint = config.loginHint;
  return `${config.authorizeUrl}?${new URLSearchParams(params).toString()}`;
}

export function chatgptTokenRequestBody({ clientId, code, redirectUri, codeVerifier, resource }) {
  if (!clientId || clientId === CHATGPT_DYNAMIC_CLIENT_ID) {
    throw new Error("ChatGPT sign-in is incomplete: the callback did not return an issued client_id");
  }
  if (!code || !redirectUri || !codeVerifier) {
    throw new Error("ChatGPT token exchange is missing the code, redirect URI or PKCE verifier");
  }
  return new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
    resource,
  });
}

export function chatgptGrantedScopes(scope) {
  return typeof scope === "string" ? scope.split(/\s+/).filter(Boolean) : [];
}

export function assertChatgptRedirectUri(redirectUri) {
  let parsed;
  try {
    parsed = new URL(String(redirectUri || ""));
  } catch {
    throw new Error("ChatGPT redirect URI must be a loopback http URL");
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.pathname !== "/auth/callback" ||
    !parsed.port ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error("ChatGPT redirect URI must be http://127.0.0.1:<port>/auth/callback");
  }
  return redirectUri;
}

async function loadReconnectConnection(reconnectConnectionId) {
  if (!reconnectConnectionId) return null;
  const { getProviderConnectionById } = await import("@/models");
  const connection = await getProviderConnectionById(String(reconnectConnectionId));
  if (!connection || connection.provider !== "chatgpt") {
    throw new Error("Reconnect connection not found for ChatGPT");
  }
  return connection;
}

const chatgpt = {
  config: CHATGPT_CONFIG,
  flowType: "authorization_code_pkce",
  usesServerSideAttempt: true,
  validateRedirectUri: assertChatgptRedirectUri,
  fixedPort: CHATGPT_CONFIG.fixedPort,
  callbackPath: CHATGPT_CONFIG.callbackPath,
  prepareConfig: async (config, meta) => {
    const reconnectConnectionId =
      (typeof meta?.reconnectConnectionId === "string" && meta.reconnectConnectionId.trim()) ||
      (typeof meta?.reconnect_connection_id === "string" && meta.reconnect_connection_id.trim()) ||
      "";

    let issuedClientId = "";
    let expectedSubject = null;
    let idTokenHint;
    let loginHint;

    if (reconnectConnectionId) {
      const connection = await loadReconnectConnection(reconnectConnectionId);
      const psd = connection.providerSpecificData || {};
      issuedClientId = typeof psd.chatgptClientId === "string" ? psd.chatgptClientId.trim() : "";
      if (!issuedClientId) {
        throw new Error("Selected ChatGPT connection has no issued client ID; use a new sign-in");
      }
      expectedSubject = psd.chatgptSubject || decodeJwtPayload(connection.idToken)?.sub || null;
      if (!expectedSubject) {
        throw new Error("Selected ChatGPT connection has no verified subject; sign in again");
      }
      idTokenHint = connection.idToken || undefined;
      loginHint = connection.email || undefined;
    }

    return {
      ...config,
      clientId: issuedClientId || CHATGPT_DYNAMIC_CLIENT_ID,
      hostId: await resolveChatgptAgentHostId(),
      reconnectConnectionId: reconnectConnectionId || null,
      issuedClientId: issuedClientId || null,
      expectedSubject,
      idTokenHint,
      loginHint,
    };
  },
  buildAuthUrl: (config, redirectUri, state, codeChallenge) =>
    buildChatgptAuthorizeUrl(config, redirectUri, state, codeChallenge),
  exchangeToken: async (config, code, redirectUri, codeVerifier, state, meta) => {
    const attempt = meta?.chatgptAttempt;
    if (!attempt) throw new Error("ChatGPT authorization attempt is missing, expired or already used");
    if (typeof code !== "string" || !code) throw new Error("ChatGPT callback is missing an authorization code");

    const issuedClientId = selectChatgptClientId(attempt, meta?.chatgptClientId);
    const body = chatgptTokenRequestBody({
      clientId: issuedClientId,
      code,
      redirectUri,
      codeVerifier,
      resource: config.resource,
    });
    const response = await fetch(config.tokenUrl, {
      signal: refreshSignal(),
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body,
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      throw new Error(formatChatgptExchangeError(response.status, errorBody));
    }

    const tokens = await response.json();
    if (typeof tokens.access_token !== "string" || !tokens.access_token) {
      throw new Error("ChatGPT token response did not include an access token");
    }
    if (!tokens.refresh_token) {
      throw new Error("ChatGPT sign-in did not return a refresh token; sign in again with offline access");
    }

    const claims = await verifyChatgptIdToken(tokens.id_token, {
      clientId: issuedClientId,
      nonce: attempt.nonce,
      config,
    });
    assertChatgptReconnectSubject(attempt, claims);

    const grantedScopes = chatgptGrantedScopes(tokens.scope);
    if (!grantedScopes.includes(CHATGPT_PLAN_SCOPE)) {
      throw new Error("ChatGPT plan usage was not granted; sign in again and approve plan use");
    }

    return {
      ...tokens,
      issuedClientId,
      idTokenClaims: claims,
      grantedScopes,
      agentHostId: config.hostId,
      attempt,
    };
  },
  mapTokens: (tokens) => {
    const info = extractOpenAIAccountInfo(tokens.id_token);
    const mapped = {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      idToken: tokens.id_token,
      expiresIn: tokens.expires_in,
      lastRefreshAt: new Date().toISOString(),
      providerSpecificData: {
        chatgptClientId: tokens.issuedClientId,
        chatgptAgentHostId: tokens.agentHostId,
        chatgptSubject: tokens.idTokenClaims?.sub,
        chatgptScopes: tokens.grantedScopes,
        chatgptPlanUsage: true,
      },
    };
    const reconnectConnectionId = tokens.attempt?.reconnectConnectionId;
    if (reconnectConnectionId) mapped.reconnectConnectionId = reconnectConnectionId;
    const email = tokens.idTokenClaims?.email || info.email || extractEmailFromAccessToken(tokens.access_token);
    if (email) mapped.email = email;
    return mapped;
  },
};

export default chatgpt;

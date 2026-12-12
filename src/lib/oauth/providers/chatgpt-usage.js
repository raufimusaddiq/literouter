import { CHATGPT_USAGE_CONFIG } from "../constants/oauth.js";
import { extractOpenAIAccountInfo, extractEmailFromAccessToken } from "../providerHelpers.js";

const CALLBACK_PATH = "/auth/callback";
const FIXED_PORT = 1455;

export function assertChatgptUsageRedirectUri(redirectUri) {
  let parsed;
  try {
    parsed = new URL(String(redirectUri || ""));
  } catch {
    throw new Error("Usage link redirect URI must be the loopback callback URL");
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "localhost" ||
    parsed.port !== String(FIXED_PORT) ||
    parsed.pathname !== CALLBACK_PATH ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(`Usage link redirect URI must be http://localhost:${FIXED_PORT}${CALLBACK_PATH}`);
  }
  return redirectUri;
}

async function loadChatgptTarget(reconnectConnectionId) {
  if (!reconnectConnectionId) return null;
  const { getProviderConnectionById } = await import("@/models");
  const connection = await getProviderConnectionById(String(reconnectConnectionId));
  if (!connection || connection.provider !== "chatgpt") {
    throw new Error("Usage links attach to an existing ChatGPT Plan connection");
  }
  return connection;
}

export function buildChatgptUsageAuthUrl(config, redirectUri, state, codeChallenge) {
  const params = {
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: redirectUri,
    scope: config.scope,
    code_challenge: codeChallenge,
    code_challenge_method: config.codeChallengeMethod,
    ...(config.extraParams || {}),
    state,
  };
  return `${config.authorizeUrl}?${new URLSearchParams(params).toString()}`;
}

const chatgptUsage = {
  config: CHATGPT_USAGE_CONFIG,
  flowType: "authorization_code_pkce",
  usesServerSideAttempt: true,
  validateRedirectUri: assertChatgptUsageRedirectUri,
  fixedPort: FIXED_PORT,
  callbackPath: CALLBACK_PATH,
  prepareConfig: async (config, meta) => {
    const reconnectConnectionId =
      (typeof meta?.reconnectConnectionId === "string" && meta.reconnectConnectionId.trim()) ||
      (typeof meta?.reconnect_connection_id === "string" && meta.reconnect_connection_id.trim()) ||
      "";
    if (!reconnectConnectionId) {
      throw new Error("Choose a ChatGPT Plan connection before linking usage");
    }
    await loadChatgptTarget(reconnectConnectionId);
    return { ...config, reconnectConnectionId };
  },
  buildAuthUrl: (config, redirectUri, state, codeChallenge) =>
    buildChatgptUsageAuthUrl(config, redirectUri, state, codeChallenge),
  exchangeToken: async (config, code, redirectUri, codeVerifier, state, meta) => {
    if (typeof code !== "string" || !code) {
      throw new Error("Usage link callback is missing an authorization code");
    }
    const response = await fetch(config.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: config.clientId,
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      }),
    });

    if (!response.ok) {
      throw new Error(`Usage link token exchange failed (HTTP ${response.status})`);
    }

    const tokens = await response.json();
    if (typeof tokens.access_token !== "string" || !tokens.access_token) {
      throw new Error("Usage link token response did not include an access token");
    }
    if (!tokens.refresh_token) {
      throw new Error("Usage link sign-in did not return a refresh token");
    }
    return { ...tokens, attempt: meta?.chatgptAttempt || null };
  },
  mapTokens: (tokens) => {
    const info = extractOpenAIAccountInfo(tokens.id_token);
    const mapped = {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      idToken: tokens.id_token,
      expiresIn: tokens.expires_in,
      accountId: info.chatgptAccountId || null,
      planType: info.chatgptPlanType || null,
      email: info.email || extractEmailFromAccessToken(tokens.access_token) || null,
    };
    const reconnectConnectionId = tokens.attempt?.reconnectConnectionId;
    if (reconnectConnectionId) mapped.reconnectConnectionId = reconnectConnectionId;
    return mapped;
  },
};

export default chatgptUsage;

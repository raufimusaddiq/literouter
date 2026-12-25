import { ANTIGRAVITY_CONFIG, getOAuthClientMetadata } from "../constants/oauth.js";
import { generateCodeChallenge } from "../utils/pkce.js";
import {
  ANTIGRAVITY_ONBOARD_ATTEMPTS,
  ANTIGRAVITY_ONBOARD_POLL_MS,
  ANTIGRAVITY_ONBOARD_TIMEOUT_MS,
} from "open-sse/config/appConstants.js";

const LOGIN_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_LOGINS = 256;
const MAX_TOKEN_LIFETIME_S = 24 * 60 * 60;
const pendingLogins = new Map();

export function resolveAntigravityRedirectUri(fallback) {
  const configured = process.env.ANTIGRAVITY_REDIRECT_URI?.trim();
  if (!configured) return fallback;
  const invalid = () => new Error("ANTIGRAVITY_REDIRECT_URI must be an HTTPS /callback URL (HTTP allowed only on loopback), without credentials, query, or fragment");
  let url;
  try {
    url = new URL(configured);
  } catch {
    throw invalid();
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.pathname !== "/callback" || url.username || url.password || url.search || url.hash) {
    throw invalid();
  }
  return configured;
}

function prunePendingLogins(now = Date.now()) {
  for (const [state, login] of pendingLogins) {
    if (!login || login.expiresAt <= now) pendingLogins.delete(state);
  }
}

async function requestGoogle(url, options, action) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(ANTIGRAVITY_ONBOARD_TIMEOUT_MS),
    redirect: "error",
  });
  if (!response.ok) {
    const error = new Error(`Antigravity ${action} failed (HTTP ${response.status}).`);
    error.status = response.status;
    throw error;
  }
  const data = await response.json().catch(() => {
    throw new Error(`Invalid Google response during Antigravity ${action}.`);
  });
  if (!data || typeof data !== "object" || Array.isArray(data) || data.error != null) {
    throw new Error(`Google could not complete Antigravity ${action}.`);
  }
  return data;
}

const antigravity = {
  config: ANTIGRAVITY_CONFIG,
  flowType: "authorization_code_pkce",
  buildAuthUrl: (config, redirectUri, state, codeChallenge) => {
    if (!state || !codeChallenge) throw new Error("Missing Antigravity sign-in challenge.");
    const now = Date.now();
    prunePendingLogins(now);
    if (!pendingLogins.has(state) && pendingLogins.size >= MAX_PENDING_LOGINS) {
      throw new Error("Too many pending Antigravity sign-ins. Try again later.");
    }
    pendingLogins.set(state, { redirectUri, codeChallenge, expiresAt: now + LOGIN_TTL_MS });
    const params = new URLSearchParams({
      client_id: config.clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: config.scopes.join(" "),
      state,
      access_type: "offline",
      prompt: "consent",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });
    return `${config.authorizeUrl}?${params.toString()}`;
  },
  exchangeToken: async (config, code, redirectUri, codeVerifier, state) => {
    prunePendingLogins();
    const login = typeof state === "string" ? pendingLogins.get(state) : null;
    if (!login || login.expiresAt <= Date.now() || login.redirectUri !== redirectUri
      || typeof code !== "string" || !code.trim() || typeof codeVerifier !== "string"
      || generateCodeChallenge(codeVerifier) !== login.codeChallenge) {
      throw new Error("Invalid or expired Antigravity sign-in session. Start sign-in again.");
    }
    pendingLogins.delete(state);
    const tokens = await requestGoogle(config.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
      }),
    }, "token exchange");
    if (typeof tokens.access_token !== "string" || !tokens.access_token.trim()
      || typeof tokens.refresh_token !== "string" || !tokens.refresh_token.trim()
      || !Number.isInteger(tokens.expires_in) || tokens.expires_in < 1 || tokens.expires_in > MAX_TOKEN_LIFETIME_S) {
      throw new Error("Google did not return valid offline access. Sign in again and approve access.");
    }
    return tokens;
  },
  postExchange: async (tokens) => {
    const authHeaders = {
      "Authorization": `Bearer ${tokens.access_token}`,
      "x-request-source": "local",
    };
    const userInfo = await requestGoogle(`${ANTIGRAVITY_CONFIG.userInfoUrl}?alt=json`, { headers: authHeaders }, "identity check");
    const loadHeaders = {
      ...authHeaders,
      "Content-Type": "application/json",
      "User-Agent": ANTIGRAVITY_CONFIG.loadCodeAssistUserAgent,
    };
    const metadata = getOAuthClientMetadata();

    let projectId = "";
    let tierId = "legacy-tier";
    try {
      const data = await requestGoogle(ANTIGRAVITY_CONFIG.loadCodeAssistEndpoint, {
        method: "POST",
        headers: loadHeaders,
        body: JSON.stringify({ metadata }),
      }, "account eligibility check");
      const provisioned = data.cloudaicompanionProject;
      projectId = String(typeof provisioned === "string" ? provisioned : provisioned?.id || "").trim();
      if (Array.isArray(data.allowedTiers)) {
        for (const tier of data.allowedTiers) {
          if (tier.isDefault && tier.id) {
            tierId = tier.id.trim();
            break;
          }
        }
      }
    } catch {}

    if (!projectId) {
      for (let attempt = 0; attempt < ANTIGRAVITY_ONBOARD_ATTEMPTS; attempt++) {
        try {
          const result = await requestGoogle(ANTIGRAVITY_CONFIG.onboardUserEndpoint, {
            method: "POST",
            headers: loadHeaders,
            body: JSON.stringify({ tier_id: tierId, metadata }),
          }, "project setup");
          if (result.done === true) {
            const provisioned = result.response?.cloudaicompanionProject;
            projectId = String(typeof provisioned === "string" ? provisioned : provisioned?.id || "").trim();
            break;
          }
        } catch (error) {
          if (!error?.status || (error.status !== 429 && error.status < 500)) break;
        }
        if (attempt + 1 < ANTIGRAVITY_ONBOARD_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, ANTIGRAVITY_ONBOARD_POLL_MS));
        }
      }
    }

    return { userInfo, projectId };
  },
  mapTokens: (tokens, extra) => ({
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresIn: tokens.expires_in,
    scope: tokens.scope,
    email: extra?.userInfo?.email,
    projectId: extra?.projectId,
  }),
};

export default antigravity;

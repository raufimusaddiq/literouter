import { createHash } from "crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { GOOGLE_AI_PLAN_CONFIG } from "../constants/oauth.js";
import { generateCodeChallenge } from "../utils/pkce.js";
import { generateDpopKey } from "open-sse/utils/dpop.js";
import { exchangeGoogleAiPlanCode, refreshGoogleAiPlanToken } from "open-sse/services/googleAiPlanAuth.js";
import { GOOGLE_AI_PLAN_QUOTA_SCOPE } from "open-sse/providers/registry/google-ai-plan.js";

const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const ID_TOKEN_SKEW_S = 60;
const ATTEMPT_TTL_MS = 10 * 60 * 1000;
const attempts = globalThis.__googleAiPlanOAuthAttempts ??= new Map();

let googleJwks = null;

function getJwks() {
  return googleJwks ??= createRemoteJWKSet(new URL(GOOGLE_JWKS_URL));
}

function nonceFromChallenge(codeChallenge) {
  return createHash("sha256").update(`nonce:${codeChallenge}`).digest("base64url");
}

function pruneAttempts(nowMs = Date.now()) {
  for (const [state, attempt] of attempts) {
    if (!attempt || attempt.expiresAt <= nowMs) attempts.delete(state);
  }
}

function rememberAttempt(state, redirectUri, codeChallenge) {
  if (!state || !redirectUri || !codeChallenge) {
    throw new Error("Google sign-in did not start correctly. Reload and try again.");
  }
  pruneAttempts();
  attempts.set(state, { redirectUri, codeChallenge, expiresAt: Date.now() + ATTEMPT_TTL_MS });
}

function consumeAttempt(state, redirectUri, codeVerifier) {
  pruneAttempts();
  const key = typeof state === "string" ? state : "";
  const attempt = key ? attempts.get(key) : null;
  if (key) attempts.delete(key);
  if (!attempt) {
    throw new Error("Google sign-in attempt is missing, expired or already used. Sign in again.");
  }
  if (redirectUri !== attempt.redirectUri) {
    throw new Error("Google callback URL does not match this sign-in attempt. Sign in again.");
  }
  if (!codeVerifier || generateCodeChallenge(codeVerifier) !== attempt.codeChallenge) {
    throw new Error("Google sign-in check failed (PKCE). Sign in again.");
  }
  return attempt;
}

export async function verifyGoogleIdToken(idToken, { clientId, nonce, jwks } = {}) {
  if (!clientId || !nonce || typeof idToken !== "string" || !idToken) {
    throw new Error("Google returned an unexpected identity. Sign in again.");
  }
  let payload;
  try {
    ({ payload } = await jwtVerify(idToken, jwks || getJwks(), {
      issuer: GOOGLE_ISSUERS,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "sub", "nonce"],
      audience: clientId,
      clockTolerance: ID_TOKEN_SKEW_S,
    }));
  } catch {
    throw new Error("Google returned an unexpected identity. Sign in again.");
  }
  if (payload.nonce !== nonce || typeof payload.sub !== "string" || !payload.sub) {
    throw new Error("Google returned an unexpected identity. Sign in again.");
  }
  return { sub: payload.sub, email: typeof payload.email === "string" ? payload.email : null };
}

function requireConfig(config) {
  if (!config?.clientId || !config?.clientSecret) {
    throw new Error("Google AI plan OAuth is not configured (GOOGLE_AI_PLAN_CLIENT_ID / GOOGLE_AI_PLAN_CLIENT_SECRET)");
  }
  return config;
}

const googleAiPlan = {
  config: GOOGLE_AI_PLAN_CONFIG,
  flowType: "authorization_code_pkce",
  buildAuthUrl: (config, redirectUri, state, codeChallenge) => {
    requireConfig(config);
    rememberAttempt(state, redirectUri, codeChallenge);
    const params = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: config.scopes.join(" "),
      access_type: "offline",
      prompt: "consent",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state,
      nonce: nonceFromChallenge(codeChallenge),
    });
    return `${config.authorizeUrl}?${params.toString()}`;
  },
  exchangeToken: async (config, code, redirectUri, codeVerifier, state) => {
    requireConfig(config);
    const attempt = consumeAttempt(state, redirectUri, codeVerifier);
    const key = await generateDpopKey();
    const tokens = await exchangeGoogleAiPlanCode({ code, codeVerifier, redirectUri, key });

    if (!tokens.refresh_token) throw new Error("Google didn't return a refresh token. Sign in again and approve access.");
    if (!tokens.id_token) throw new Error("Google didn't return the expected tokens. Sign in again.");
    if (!String(tokens.scope || "").split(" ").includes(GOOGLE_AI_PLAN_QUOTA_SCOPE)) {
      throw new Error("Google didn't grant access to your Google AI plan. Sign in again and approve access.");
    }
    const identity = await verifyGoogleIdToken(tokens.id_token, {
      clientId: config.clientId,
      nonce: nonceFromChallenge(attempt.codeChallenge),
    });

    const refreshed = await refreshGoogleAiPlanToken({
      refreshToken: tokens.refresh_token,
      providerSpecificData: { dpopJwk: key },
    });
    if (!refreshed?.accessToken) throw new Error("Google sign-in check failed (token refresh). Sign in again.");

    return {
      access_token: refreshed.accessToken,
      refresh_token: refreshed.refreshToken,
      expires_in: refreshed.expiresIn,
      scope: tokens.scope,
      email: identity.email,
      sub: identity.sub,
      dpopJwk: key,
      dpopNonce: refreshed.providerSpecificData?.dpopNonce || null,
      refreshExpiresAt: typeof tokens.refresh_token_expires_in === "number"
        ? new Date(Date.now() + tokens.refresh_token_expires_in * 1000).toISOString()
        : null,
    };
  },
  mapTokens: (tokens) => ({
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresIn: tokens.expires_in,
    scope: tokens.scope,
    email: tokens.email,
    providerSpecificData: {
      sub: tokens.sub,
      dpopJwk: tokens.dpopJwk,
      ...(tokens.dpopNonce ? { dpopNonce: tokens.dpopNonce } : {}),
      ...(tokens.refreshExpiresAt ? { refreshExpiresAt: tokens.refreshExpiresAt } : {}),
    },
  }),
};

export default googleAiPlan;

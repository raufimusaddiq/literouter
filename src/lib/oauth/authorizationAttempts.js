const ATTEMPT_TTL_MS = 10 * 60 * 1000;
const attempts = globalThis.__liteRouterOAuthAttempts ??= new Map();

function prune(nowMs) {
  for (const [state, attempt] of attempts) {
    if (!attempt || attempt.expiresAt <= nowMs) attempts.delete(state);
  }
}

function clone(attempt) {
  return attempt ? { ...attempt } : null;
}

export function createAuthorizationAttempt({
  provider,
  state,
  redirectUri,
  codeVerifier,
  codeChallenge,
  nonce,
  reconnectConnectionId = null,
  issuedClientId = null,
  expectedSubject = null,
  ttlMs = ATTEMPT_TTL_MS,
  nowMs = Date.now(),
} = {}) {
  if (!provider || !state || !redirectUri || !codeVerifier || !nonce) {
    throw new Error("Authorization attempt requires provider, state, redirect URI, verifier and nonce");
  }
  prune(nowMs);
  const attempt = {
    provider,
    state,
    redirectUri,
    codeVerifier,
    codeChallenge: codeChallenge || null,
    nonce,
    reconnectConnectionId,
    issuedClientId,
    expectedSubject,
    createdAt: nowMs,
    expiresAt: nowMs + ttlMs,
  };
  attempts.set(state, attempt);
  return clone(attempt);
}

export function getAuthorizationAttempt(provider, state, nowMs = Date.now()) {
  if (!provider || typeof state !== "string" || !state) return null;
  prune(nowMs);
  const attempt = attempts.get(state);
  if (!attempt || attempt.provider !== provider) return null;
  return clone(attempt);
}

export function consumeAuthorizationAttempt(provider, state, nowMs = Date.now()) {
  const attempt = getAuthorizationAttempt(provider, state, nowMs);
  if (attempt) attempts.delete(state);
  return attempt;
}

export function clearAuthorizationAttempt(state) {
  if (typeof state === "string" && state) attempts.delete(state);
}

export function resetAuthorizationAttemptsForTests() {
  attempts.clear();
}

export const AUTHORIZATION_ATTEMPT_TTL_MS = ATTEMPT_TTL_MS;

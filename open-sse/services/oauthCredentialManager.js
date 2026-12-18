import { AsyncLocalStorage } from "node:async_hooks";
import {
  getRefreshLeadMs,
  isUnrecoverableRefreshError,
  refreshTokenByProvider,
} from "./tokenRefresh.js";
import { PROVIDER_OAUTH } from "../providers/index.js";

const refreshLocks = (globalThis.__9rRefreshLocks ??= new Map());
const refreshContext = (globalThis.__9rRefreshContext ??= new AsyncLocalStorage());
const refreshPersistContext = (globalThis.__9rRefreshPersistContext ??= new AsyncLocalStorage());
const persistedRefreshes = (globalThis.__9rPersistedRefreshes ??= new WeakSet());
const recentRefreshes = (globalThis.__9rRecentRefreshes ??= new Map());
const REFRESH_DEDUPE_TTL_MS = 30_000;

export function getRefreshPersistExpected() {
  return refreshPersistContext.getStore() ?? null;
}

function parseTimeMs(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number") {
    return value < 1e12 ? value * 1000 : value;
  }

  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function toExpiresAt(expiresIn, nowMs = Date.now()) {
  if (!expiresIn) return null;
  return new Date(nowMs + expiresIn * 1000).toISOString();
}

export function getCredentialExpiryMs(credentials) {
  return parseTimeMs(credentials?.expiresAt ?? credentials?.tokenExpiresAt);
}

export function getCredentialLastRefreshMs(credentials) {
  return parseTimeMs(
    credentials?.lastRefreshAt ??
    credentials?.lastRefresh ??
    credentials?.providerSpecificData?.lastRefreshAt
  );
}

function isRefreshStale(credentials, nowMs, maxAgeMs) {
  const lastRefreshMs = getCredentialLastRefreshMs(credentials);
  return !lastRefreshMs || nowMs - lastRefreshMs >= maxAgeMs;
}

export function shouldRefreshCredentials(provider, credentials, nowMs = Date.now()) {
  if (!credentials) return false;

  const expiresAtMs = getCredentialExpiryMs(credentials);
  if (expiresAtMs !== null && expiresAtMs - nowMs < getRefreshLeadMs(provider)) {
    return true;
  }

  const maxAgeMs = PROVIDER_OAUTH[provider]?.maxRefreshAgeMs;
  if (maxAgeMs && credentials.refreshToken && isRefreshStale(credentials, nowMs, maxAgeMs)) {
    return true;
  }

  return false;
}

export function mergeProviderSpecificData(existing, next) {
  if (!next || typeof next !== "object") return existing;
  return {
    ...(existing || {}),
    ...next,
  };
}

export function mergeRefreshedCredentials(provider, currentCredentials, refreshedCredentials, nowMs = Date.now()) {
  if (!refreshedCredentials) return null;
  if (isUnrecoverableRefreshError(refreshedCredentials)) return refreshedCredentials;

  const next = {};
  const nowIso = new Date(nowMs).toISOString();

  if (refreshedCredentials.accessToken) next.accessToken = refreshedCredentials.accessToken;
  if (refreshedCredentials.apiKey) next.apiKey = refreshedCredentials.apiKey;
  if (refreshedCredentials.token) next.token = refreshedCredentials.token;

  const refreshToken = refreshedCredentials.refreshToken ?? currentCredentials?.refreshToken;
  if (refreshToken) next.refreshToken = refreshToken;

  const idToken = refreshedCredentials.idToken ?? currentCredentials?.idToken;
  if (idToken) next.idToken = idToken;

  if (refreshedCredentials.expiresIn) {
    next.expiresIn = refreshedCredentials.expiresIn;
    next.expiresAt = toExpiresAt(refreshedCredentials.expiresIn, nowMs);
  } else if (refreshedCredentials.expiresAt) {
    next.expiresAt = refreshedCredentials.expiresAt;
  }

  if (refreshedCredentials.projectId) next.projectId = refreshedCredentials.projectId;

  if (refreshedCredentials.providerSpecificData) {
    next.providerSpecificData = mergeProviderSpecificData(
      currentCredentials?.providerSpecificData,
      refreshedCredentials.providerSpecificData
    );
  }

  if (refreshedCredentials.copilotToken) next.copilotToken = refreshedCredentials.copilotToken;
  if (refreshedCredentials.copilotTokenExpiresAt) {
    next.copilotTokenExpiresAt = refreshedCredentials.copilotTokenExpiresAt;
  }

  if (
    PROVIDER_OAUTH[provider]?.trackRefreshAt ||
    next.accessToken ||
    next.apiKey ||
    next.token ||
    next.refreshToken ||
    next.copilotToken
  ) {
    next.lastRefreshAt = refreshedCredentials.lastRefreshAt || nowIso;
  }

  return next;
}

function getRefreshLockKey(provider, credentials) {
  const stableId =
    credentials?.connectionId ||
    credentials?.id ||
    (provider === "chatgpt" && credentials?.providerSpecificData?.chatgptClientId) ||
    credentials?.email ||
    credentials?.name ||
    credentials?.refreshToken?.slice?.(-16) ||
    "default";
  return `${provider}:${stableId}`;
}

function getCredentialFingerprint(credentials) {
  if (!credentials || typeof credentials !== "object") return "";
  return [
    credentials.accessToken || "",
    credentials.refreshToken || "",
    credentials.idToken || "",
    credentials.apiKey || "",
    credentials.token || "",
    credentials.copilotToken ?? credentials.providerSpecificData?.copilotToken ?? "",
  ].join("\u0000");
}

function captureRefreshExpected(credentials) {
  if (!credentials || typeof credentials !== "object") return credentials;
  return {
    accessToken: credentials.accessToken,
    refreshToken: credentials.refreshToken,
    idToken: credentials.idToken,
    apiKey: credentials.apiKey,
    copilotToken: credentials.copilotToken ?? credentials.providerSpecificData?.copilotToken,
    providerSpecificData: credentials.providerSpecificData ? { ...credentials.providerSpecificData } : undefined,
  };
}

function isUsableRefreshResult(result) {
  return Boolean(
    result &&
    typeof result === "object" &&
    !isUnrecoverableRefreshError(result) &&
    !result.error &&
    (result.accessToken || result.apiKey || result.token || result.copilotToken)
  );
}

function rememberRecentRefresh(key, baseFingerprint, result) {
  if (!isUsableRefreshResult(result) || isRefreshPersisted(result)) return;
  if (getCredentialFingerprint(result) === baseFingerprint) return;
  const now = Date.now();
  if (recentRefreshes.size >= 500) {
    for (const [entryKey, entry] of recentRefreshes) {
      if (now - entry.at >= REFRESH_DEDUPE_TTL_MS) recentRefreshes.delete(entryKey);
    }
    if (recentRefreshes.size >= 500) recentRefreshes.delete(recentRefreshes.keys().next().value);
  }
  recentRefreshes.set(key, { baseFingerprint, result, at: now });
}

function recallRecentRefresh(key, baseFingerprint) {
  const entry = recentRefreshes.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at >= REFRESH_DEDUPE_TTL_MS || isRefreshPersisted(entry.result)) {
    recentRefreshes.delete(key);
    return null;
  }
  if (entry.baseFingerprint !== baseFingerprint) return null;
  return entry.result;
}

function createAbortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error("Request aborted");
  error.name = "AbortError";
  return error;
}

export function waitForSharedRefresh(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAbortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(createAbortError(signal));
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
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

export function markRefreshPersisted(result) {
  if (result && typeof result === "object") persistedRefreshes.add(result);
  return result;
}

export function isRefreshPersisted(result) {
  return Boolean(result && typeof result === "object" && persistedRefreshes.has(result));
}

export async function withCredentialRefreshLock(provider, credentials, refreshFn, options = {}) {
  const key = getRefreshLockKey(provider, credentials);
  const active = refreshContext.getStore();
  if (active?.has(key)) return refreshFn();

  const { signal } = options;
  const useRecentCache = options.cache !== false;
  if (signal?.aborted) throw createAbortError(signal);

  const baseFingerprint = getCredentialFingerprint(credentials);

  for (;;) {
    if (signal?.aborted) throw createAbortError(signal);
    const existing = refreshLocks.get(key);
    if (existing) {
      let shared;
      try {
        shared = await waitForSharedRefresh(existing.promise, signal);
      } catch {
        if (signal?.aborted) throw createAbortError(signal);
        continue;
      }
      if (existing.baseFingerprint === baseFingerprint && isUsableRefreshResult(shared) && getCredentialFingerprint(shared) !== baseFingerprint) {
        return shared;
      }
      continue;
    }

    const recent = useRecentCache ? recallRecentRefresh(key, baseFingerprint) : null;
    if (recent) return recent;

    const pending = Promise.resolve()
      .then(() => {
        const next = new Set(active || []);
        next.add(key);
        return refreshContext.run(next, refreshFn);
      })
      .then((result) => {
        if (useRecentCache) rememberRecentRefresh(key, baseFingerprint, result);
        return result;
      })
      .finally(() => {
        if (refreshLocks.get(key)?.promise === pending) refreshLocks.delete(key);
      });

    refreshLocks.set(key, { promise: pending, baseFingerprint });
    return waitForSharedRefresh(pending, signal);
  }
}

export async function refreshProviderCredentials(provider, credentials, log, options = {}) {
  if (!credentials) return null;

  const expected = captureRefreshExpected(credentials);

  return withCredentialRefreshLock(provider, credentials, async () => {
    const refreshed = await refreshTokenByProvider(provider, credentials, log);
    if (isUnrecoverableRefreshError(refreshed)) return refreshed;
    const merged = mergeRefreshedCredentials(provider, credentials, refreshed);
    if (merged && options?.onRefreshed) {
      const persisted = await refreshPersistContext.run(expected, () => options.onRefreshed(merged, expected));
      if (persisted === true) markRefreshPersisted(merged);
      else if (persisted && typeof persisted === "object") {
        if (isUsableRefreshResult(persisted)) return markRefreshPersisted(persisted);
        if (persisted.error || isUnrecoverableRefreshError(persisted)) return persisted;
      }
    }
    return merged;
  }, { signal: options?.signal, cache: !options?.onRefreshed });
}

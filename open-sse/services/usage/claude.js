
import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { ANTHROPIC_API_VERSION } from "../../providers/shared.js";
import { U, parseResetTime, withAbortSignal, rethrowIfAborted, throwIfAborted } from "./shared.js";
import { applyClaudeLiveUsage } from "./claudeLive.js";

const CLAUDE_USAGE = U("claude");

const OAUTH_429_COOLDOWN_MS = 180000;
const oauthCooldown = new Map();

const USAGE_CACHE_TTL_MS = 300000;
const USAGE_CACHE_MAX = 200;
const usageCache = new Map();

function evictUsageCache() {
  if (usageCache.size < USAGE_CACHE_MAX) return;
  const now = Date.now();
  for (const [k, v] of usageCache) {
    if (!v.promise && v.expiresAt <= now) usageCache.delete(k);
  }
  while (usageCache.size >= USAGE_CACHE_MAX) {
    let oldestKey = null;
    let oldest = Infinity;
    for (const [k, v] of usageCache) {
      if (v.promise) continue;
      if (v.expiresAt < oldest) { oldest = v.expiresAt; oldestKey = k; }
    }
    if (oldestKey === null) break;
    usageCache.delete(oldestKey);
  }
}

export function __resetClaudeUsageCacheForTests() {
  usageCache.clear();
}

export async function getClaudeUsage(accessToken, proxyOptions = null, options = {}) {
  const result = await fetchClaudeUsageCached(accessToken, proxyOptions, options);
  if (result && typeof result === "object" && result.fetchedAt === undefined) result.fetchedAt = Date.now();
  return applyClaudeLiveUsage(result, options?.connectionId || null);
}

function waitForUsageEntry(entry, signal) {
  if (signal?.aborted) {
    try { throwIfAborted(signal); } catch (error) { return Promise.reject(error); }
  }
  entry.waiters += 1;
  if (!signal) {
    return entry.promise.finally(() => { entry.waiters -= 1; });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    function cleanup() {
      signal.removeEventListener("abort", onAbort);
      entry.waiters -= 1;
    }
    function onAbort() {
      if (settled) return;
      settled = true;
      cleanup();
      if (entry.waiters === 0 && !entry.settled) entry.controller.abort(signal.reason);
      let error;
      try { throwIfAborted(signal); } catch (err) { error = err; }
      reject(error || new Error("Request aborted"));
    }
    signal.addEventListener("abort", onAbort, { once: true });
    entry.promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

function createUsageEntry(accessToken, proxyOptions, stale) {
  const controller = new AbortController();
  const entry = { controller, waiters: 0, settled: false, stale, promise: null };
  const finish = (settled) => {
    if (usageCache.get(accessToken)?.promise !== entry.promise) return;
    if (settled) {
      usageCache.set(accessToken, { result: settled, expiresAt: Date.now() + USAGE_CACHE_TTL_MS });
    } else if (stale) {
      usageCache.set(accessToken, { result: stale, expiresAt: 0 });
    } else {
      usageCache.delete(accessToken);
    }
  };
  entry.promise = (async () => {
    try {
      const result = await fetchClaudeUsageRaw(accessToken, proxyOptions, controller.signal);
      throwIfAborted(controller.signal);
      entry.settled = true;
      if (result?.quotas) {
        finish(result);
        return result;
      }
      finish(null);
      return stale || result;
    } catch (err) {
      entry.settled = true;
      finish(null);
      throw err;
    }
  })();
  entry.promise.catch(() => {});
  evictUsageCache();
  usageCache.set(accessToken, { promise: entry.promise, entry });
  return entry;
}

async function fetchClaudeUsageCached(accessToken, proxyOptions = null, options = {}) {
  const force = options?.force === true;
  const signal = options?.signal || null;

  if (signal?.aborted) throwIfAborted(signal);
  if (!accessToken) return fetchClaudeUsageRaw(accessToken, proxyOptions, signal);

  if (!force) {
    const hit = usageCache.get(accessToken);
    if (hit?.promise) {
      const entry = hit.entry;
      if (entry && !entry.settled && !entry.controller.signal.aborted) return waitForUsageEntry(entry, signal);
    } else if (hit && hit.expiresAt > Date.now()) {
      return hit.result;
    }
  }

  const prev = usageCache.get(accessToken);
  const stale = (!force && (prev?.result || prev?.entry?.stale)) || null;
  const entry = createUsageEntry(accessToken, proxyOptions, stale);
  return waitForUsageEntry(entry, signal);
}

async function fetchClaudeUsageRaw(accessToken, proxyOptions = null, signal = null) {
  try {
    const cooldownUntil = oauthCooldown.get(accessToken);
    if (cooldownUntil && Date.now() < cooldownUntil) {
      return await getClaudeUsageLegacy(accessToken, proxyOptions, signal);
    }

    const oauthResponse = await proxyAwareFetch(CLAUDE_USAGE.oauthUrl, withAbortSignal({
      method: "GET",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "anthropic-beta": "oauth-2025-04-20",
        "anthropic-version": ANTHROPIC_API_VERSION,
      },
    }, signal), proxyOptions);

    if (oauthResponse.ok) {
      const data = await oauthResponse.json();
      const quotas = {};

      const hasUtilization = (window) =>
        Number.isFinite(window?.utilization) && window.utilization >= 0;
      let quotasComplete = true;

      const createQuotaObject = (window) => {
        const used = window.utilization;
        const remaining = Math.max(0, 100 - used);
        return {
          used,
          total: 100,
          remaining,
          remainingPercentage: remaining,
          resetAt: parseResetTime(window.resets_at),
          unlimited: false,
        };
      };

      if (hasUtilization(data.five_hour)) {
        quotas["session (5h)"] = createQuotaObject(data.five_hour);
      }

      if (hasUtilization(data.seven_day)) {
        quotas["weekly (7d)"] = createQuotaObject(data.seven_day);
      }

      for (const [key, value] of Object.entries(data)) {
        if (key.startsWith("seven_day_") && value != null && !hasUtilization(value)) quotasComplete = false;
        if (key.startsWith("seven_day_") && key !== "seven_day" && hasUtilization(value)) {
          const modelName = key.replace("seven_day_", "");
          quotas[`weekly ${modelName} (7d)`] = createQuotaObject(value);
        }
      }

      if (Array.isArray(data.limits)) {
        for (const limit of data.limits) {
          if (limit?.kind !== "weekly_scoped") continue;
          const modelName = String(limit?.scope?.model?.display_name || "").trim().toLowerCase();
          if (!modelName || !Number.isFinite(limit.percent) || limit.percent < 0) {
            quotasComplete = false;
            continue;
          }
          quotas[`weekly ${modelName} (7d)`] = createQuotaObject({
            utilization: Math.max(0, Math.min(100, limit.percent)),
            resets_at: limit.resets_at,
          });
        }
      }

      return {
        plan: "Claude Code",
        quotasComplete,
        extraUsage: data.extra_usage ?? null,
        quotas,
      };
    }

    if (oauthResponse.status === 429) {
      oauthCooldown.set(accessToken, Date.now() + OAUTH_429_COOLDOWN_MS);
    }

    console.warn(`[Claude Usage] OAuth endpoint returned ${oauthResponse.status}, falling back to legacy`);
    return await getClaudeUsageLegacy(accessToken, proxyOptions, signal);
  } catch (error) {
    rethrowIfAborted(signal, error);
    return { message: `Claude connected. Unable to fetch usage: ${error.message}` };
  }
}

async function getClaudeUsageLegacy(accessToken, proxyOptions = null, signal = null) {
  try {
    const settingsResponse = await proxyAwareFetch(CLAUDE_USAGE.settingsUrl, withAbortSignal({
      method: "GET",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "anthropic-version": ANTHROPIC_API_VERSION,
      },
    }, signal), proxyOptions);

    if (settingsResponse.ok) {
      const settings = await settingsResponse.json();

      if (settings.organization_id) {
        const usageResponse = await proxyAwareFetch(
          CLAUDE_USAGE.orgUrl.replace("{org_id}", settings.organization_id),
          withAbortSignal({
            method: "GET",
            headers: {
              "Authorization": `Bearer ${accessToken}`,
              "anthropic-version": ANTHROPIC_API_VERSION,
            },
          }, signal),
          proxyOptions
        );

        if (usageResponse.ok) {
          const usage = await usageResponse.json();
          return {
            plan: settings.plan || "Unknown",
            organization: settings.organization_name,
            quotas: usage,
          };
        }
      }

      return {
        plan: settings.plan || "Unknown",
        organization: settings.organization_name,
        message: "Claude connected. Usage details require admin access.",
      };
    }

    return { message: "Claude connected. Usage API requires admin permissions." };
  } catch (error) {
    rethrowIfAborted(signal, error);
    return { message: `Claude connected. Unable to fetch usage: ${error.message}` };
  }
}

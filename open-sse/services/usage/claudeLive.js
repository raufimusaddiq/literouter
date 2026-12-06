import { parseResetTime } from "./shared.js";

const LIVE_STORE_MAX = 200;
const SEVEN_DAY_PREFIX = "seven_day_";
const liveStore = new Map();

const KNOWN_WINDOWS = {
  five_hour: "session (5h)",
  seven_day: "weekly (7d)",
};

export function liveWindowName(rateLimitType) {
  if (typeof rateLimitType !== "string") return null;
  if (KNOWN_WINDOWS[rateLimitType]) return KNOWN_WINDOWS[rateLimitType];
  if (rateLimitType.startsWith(SEVEN_DAY_PREFIX)) {
    const model = rateLimitType.slice(SEVEN_DAY_PREFIX.length);
    return model ? `weekly ${model} (7d)` : null;
  }
  return null;
}

export function recordClaudeLiveRateLimit(connectionId, info, now = Date.now()) {
  if (!connectionId || !info || typeof info !== "object") return;
  const name = liveWindowName(info.rateLimitType);
  if (!name) return;
  const utilization = typeof info.utilization === "number" && Number.isFinite(info.utilization) ? info.utilization : null;
  const resetAt = parseResetTime(info.resetsAt);
  const status = typeof info.status === "string" ? info.status : null;
  if (utilization === null && !resetAt && !status) return;
  const windows = liveStore.get(connectionId) ?? new Map();
  const previous = windows.get(name);
  windows.set(name, {
    used: utilization === null ? previous?.used ?? null : Math.min(100, Math.max(0, utilization * 100)),
    resetAt: resetAt ?? previous?.resetAt ?? null,
    status: status ?? previous?.status ?? null,
    observedAt: now,
  });
  liveStore.set(connectionId, windows);
  if (liveStore.size > LIVE_STORE_MAX) liveStore.delete(liveStore.keys().next().value);
}

export function applyClaudeLiveUsage(result, connectionId) {
  const windows = connectionId ? liveStore.get(connectionId) : null;
  if (!result || typeof result !== "object" || !windows?.size) return result;
  const hasQuotaWindows = Boolean(result.quotas) && Object.keys(result.quotas).length > 0;
  const fetchedAt = hasQuotaWindows && typeof result.fetchedAt === "number" ? result.fetchedAt : 0;
  let quotas = null;
  for (const [name, record] of windows) {
    if (record.observedAt <= fetchedAt || record.used === null) continue;
    quotas ??= { ...(result.quotas || {}) };
    const pollQuota = result.quotas?.[name];
    const remaining = Math.max(0, 100 - record.used);
    quotas[name] = {
      used: record.used,
      total: 100,
      remaining,
      remainingPercentage: remaining,
      resetAt: record.resetAt ?? pollQuota?.resetAt ?? null,
      unlimited: false,
      source: "live",
      updatedAt: new Date(record.observedAt).toISOString(),
      ...(record.status ? { status: record.status } : {}),
    };
  }
  if (!quotas) return result;
  return { ...result, quotas };
}

export function recordingIterator(iterator, connectionId) {
  return {
    [Symbol.asyncIterator]() { return this; },
    next: async () => {
      const result = await iterator.next();
      if (!result.done && result.value?.type === "rate_limit_event") {
        recordClaudeLiveRateLimit(connectionId, result.value.rate_limit_info);
      }
      return result;
    },
  };
}

export function __resetClaudeLiveForTests() {
  liveStore.clear();
}
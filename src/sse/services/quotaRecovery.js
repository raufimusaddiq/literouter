import { mutateProviderConnection } from "@/lib/db/index.js";
import { MODEL_LOCK_PREFIX, MODEL_LOCK_ALL } from "open-sse/services/accountFallback.js";
import { resolveProviderId } from "@/shared/constants/providers.js";
import * as log from "../utils/logger.js";

const RATE_LIMIT_STATUS = 429;
const RECOVERY_PROVIDERS = new Set(["claude", "chatgpt"]);

export function buildUsageProxyOptions(config) {
  return {
    proxyPoolId: config?.proxyPoolId || null,
    connectionProxyEnabled: config?.connectionProxyEnabled === true,
    connectionProxyUrl: config?.connectionProxyUrl || "",
    connectionNoProxy: config?.connectionNoProxy || "",
    vercelRelayUrl: config?.vercelRelayUrl || "",
    strictProxy: config?.strictProxy === true,
  };
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function windowRemainingPercent(window) {
  if (!window || typeof window !== "object" || window.unlimited === true) return null;
  const remaining = finiteNumber(window.remainingPercentage);
  if (remaining !== null) return remaining;
  const total = finiteNumber(window.total);
  const used = finiteNumber(window.used);
  if (total !== null && total > 0 && used !== null) return ((total - used) / total) * 100;
  return null;
}

function windowCapacity(window) {
  const remaining = windowRemainingPercent(window);
  if (remaining === null) return null;
  return remaining > 0;
}

export function hasQuotaCapacity(quotas) {
  if (!quotas || typeof quotas !== "object") return false;
  const states = Object.values(quotas).map(windowCapacity);
  return states.length > 0 && states.every((value) => value === true);
}

export function isClaudeUsageAvailable(usage, model = null) {
  if (usage?.plan !== "Claude Code" || usage.quotasComplete === false) return false;
  const quotas = usage?.quotas;
  if (!quotas || typeof quotas !== "object") return false;

  if (windowCapacity(quotas["session (5h)"]) !== true) return false;
  if (windowCapacity(quotas["weekly (7d)"]) !== true) return false;

  const lowerModel = model ? String(model).toLowerCase() : null;
  for (const [key, window] of Object.entries(quotas)) {
    const match = key.match(/^weekly (.+) \(7d\)$/);
    if (!match) continue;
    const family = match[1].trim().toLowerCase();
    if (!lowerModel || lowerModel.includes(family) || family.includes(lowerModel)) {
      if (windowCapacity(window) !== true) return false;
    }
  }

  return true;
}

function isUsageReadSuccessful(provider, usage) {
  if (!usage || typeof usage !== "object" || usage.error) return false;
  if (!usage.quotas || typeof usage.quotas !== "object") return false;
  if (Object.keys(usage.quotas).length === 0) return false;
  if (provider === "chatgpt") {
    return usage.usageLinkStatus === "active" && usage.quotasComplete !== false && hasQuotaCapacity(usage.quotas);
  }
  return !usage.message;
}

export function isLockReleasedByUsage(provider, usage, lockKey) {
  if (provider === "chatgpt") return usage.quotasComplete !== false && hasQuotaCapacity(usage.quotas);
  if (provider === "claude") {
    const model = lockKey === MODEL_LOCK_ALL ? null : lockKey.slice(MODEL_LOCK_PREFIX.length);
    return isClaudeUsageAvailable(usage, model);
  }
  return false;
}

export function planRateLimitRelease(connection, usage, readStartedAt, now = Date.now()) {
  if (!connection || Number(connection.errorCode) !== RATE_LIMIT_STATUS) return null;
  if (!Number.isFinite(readStartedAt)) return null;
  const provider = resolveProviderId(connection.provider);
  if (!RECOVERY_PROVIDERS.has(provider)) return null;
  const lastErrorAt = Date.parse(connection.lastErrorAt);
  if (!Number.isFinite(lastErrorAt) || lastErrorAt > readStartedAt) return null;
  if (!isUsageReadSuccessful(provider, usage)) return null;

  const lockKeys = Object.keys(connection).filter((key) => key.startsWith(MODEL_LOCK_PREFIX) && connection[key]);
  const activeLocks = lockKeys.filter((key) => Date.parse(connection[key]) > now);
  let releasedKeys;
  if (activeLocks.length) {
    releasedKeys = activeLocks.filter((key) =>
      connection.quotaLockExpiries?.[key] === connection[key] && isLockReleasedByUsage(provider, usage, key)
    );
    if (releasedKeys.length === 0) return null;
  } else {
    if (!isLockReleasedByUsage(provider, usage, MODEL_LOCK_ALL)) return null;
    releasedKeys = [];
  }

  const expiredKeys = lockKeys.filter((key) => !activeLocks.includes(key));
  const clearKeys = [...new Set([...releasedKeys, ...expiredKeys])];
  const patch = Object.fromEntries(clearKeys.map((key) => [key, null]));
  patch.quotaLockExpiries = Object.fromEntries(activeLocks.filter((key) =>
    !releasedKeys.includes(key) && connection.quotaLockExpiries?.[key] === connection[key]
  ).map((key) => [key, connection[key]]));
  const clearedStatus = releasedKeys.length === activeLocks.length;
  if (clearedStatus) {
    Object.assign(patch, {
      testStatus: "active",
      lastError: null,
      errorCode: null,
      lastErrorAt: null,
      planLimitHitAt: null,
      backoffLevel: 0,
    });
  }
  return { patch, released: releasedKeys.length, clearedStatus };
}

export async function releaseRateLimitFromUsage(connectionId, usage, readStartedAt) {
  if (!connectionId) return false;
  let released = 0;
  const result = await mutateProviderConnection(connectionId, (connection) => {
    const plan = planRateLimitRelease(connection, usage, readStartedAt);
    if (!plan) return null;
    released = plan.released;
    return plan.patch;
  });
  if (!result) return false;
  log.info("AUTH", `${result.provider} | usage shows quota available, released ${released || "stale"} 429 lock(s) for ${result.id?.slice(0, 8)}`);
  return true;
}

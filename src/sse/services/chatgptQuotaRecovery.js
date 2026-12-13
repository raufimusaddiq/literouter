import { getProviderConnections } from "@/lib/db/index.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { isModelLockActive } from "open-sse/services/accountFallback.js";
import { getChatgptUsage } from "open-sse/services/usage/chatgpt.js";
import { buildUsageProxyOptions, releaseRateLimitFromUsage } from "./quotaRecovery.js";
import * as log from "../utils/logger.js";

const PROBE_TTL_MS = 180_000;
const probeTimes = new Map();

function hasLinkedUsage(connection) {
  const link = connection.usageLink;
  return Boolean(link?.accessToken) && link.status !== "expired";
}

async function probeConnection(connection) {
  try {
    const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
    const readStartedAt = Date.now();
    const usage = await getChatgptUsage({ ...connection, proxyOptions: buildUsageProxyOptions(proxyConfig) });
    return await releaseRateLimitFromUsage(connection.id, usage, readStartedAt);
  } catch (error) {
    log.debug("AUTH", `chatgpt | usage recovery probe failed: ${error.message}`);
    return false;
  }
}

export async function recoverChatgptRateLimitLocks(providerId, model) {
  if (providerId !== "chatgpt") return false;

  try {
    const connections = await getProviderConnections({ provider: providerId, isActive: true });
    const now = Date.now();
    for (const [id, probedAt] of probeTimes) {
      if (now - probedAt >= PROBE_TTL_MS) probeTimes.delete(id);
    }

    const locked = connections.filter((connection) =>
      connection.authType === "oauth" && hasLinkedUsage(connection) && isModelLockActive(connection, model) && Number(connection.errorCode) === 429
    );
    if (locked.length === 0) return false;

    let recovered = false;
    for (const connection of locked) {
      if (now - (probeTimes.get(connection.id) || 0) < PROBE_TTL_MS) continue;
      probeTimes.set(connection.id, now);
      if (await probeConnection(connection)) recovered = true;
    }
    return recovered;
  } catch (error) {
    log.debug("AUTH", `chatgpt | usage recovery failed: ${error.message}`);
    return false;
  }
}

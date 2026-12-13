import { getProviderConnections } from "@/lib/db/index.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { isModelLockActive } from "open-sse/services/accountFallback.js";
import { getClaudeUsage } from "open-sse/services/usage/claude.js";
import { refreshAndUpdateCredentials } from "@/app/api/usage/[connectionId]/route.js";
import { buildUsageProxyOptions, isClaudeUsageAvailable, releaseRateLimitFromUsage } from "./quotaRecovery.js";
import * as log from "../utils/logger.js";

export { isClaudeUsageAvailable } from "./quotaRecovery.js";

const PROBE_TTL_MS = 300_000;
const probeTimes = new Map();

async function probeConnection(connection, model) {
  try {
    const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
    const proxyOptions = buildUsageProxyOptions(proxyConfig);

    try {
      const refreshed = await refreshAndUpdateCredentials(connection, false, proxyOptions);
      connection = refreshed.connection || connection;
    } catch (refreshError) {
      log.debug("AUTH", `claude | refresh before usage probe failed: ${refreshError.message}`);
    }
    if (!connection.accessToken) return false;

    const readStartedAt = Date.now();
    const usage = await getClaudeUsage(connection.accessToken, proxyOptions, { force: true });
    if (!isClaudeUsageAvailable(usage, model)) return false;
    return await releaseRateLimitFromUsage(connection.id, usage, readStartedAt);
  } catch (error) {
    log.debug("AUTH", `claude | usage recovery probe failed: ${error.message}`);
    return false;
  }
}

export async function recoverClaudeRateLimitLocks(providerId, model) {
  if (providerId !== "claude") return false;

  try {
    const connections = await getProviderConnections({ provider: providerId, isActive: true });
    const now = Date.now();
    for (const [id, probedAt] of probeTimes) {
      if (now - probedAt >= PROBE_TTL_MS) probeTimes.delete(id);
    }

    const locked = connections.filter((connection) =>
      connection.authType === "oauth" && connection.accessToken && isModelLockActive(connection, model) && Number(connection.errorCode) === 429
    );
    if (locked.length === 0) return false;

    let recovered = false;
    for (const connection of locked) {
      if (now - (probeTimes.get(connection.id) || 0) < PROBE_TTL_MS) continue;
      probeTimes.set(connection.id, now);
      if (await probeConnection(connection, model)) recovered = true;
    }
    return recovered;
  } catch (error) {
    log.debug("AUTH", `claude | usage recovery failed: ${error.message}`);
    return false;
  }
}

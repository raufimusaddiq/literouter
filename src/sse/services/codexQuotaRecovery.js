
import { getProviderConnections, updateProviderConnection } from "@/lib/db/index.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { isModelLockActive, buildClearModelLocksUpdate } from "open-sse/services/accountFallback.js";
import * as log from "../utils/logger.js";

const PROBE_TTL_MS = 60_000;
const probeTimes = new Map();

function buildProxyOptions(config) {
  return {
    connectionProxyEnabled: config.connectionProxyEnabled === true,
    connectionProxyUrl: config.connectionProxyUrl || "",
    connectionNoProxy: config.connectionNoProxy || "",
    vercelRelayUrl: config.vercelRelayUrl || "",
    strictProxy: false,
  };
}

async function probeConnection(conn) {
  let connection = conn;
  try {
    const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
    const proxyOptions = buildProxyOptions(proxyConfig);

    try {
      const { refreshAndUpdateCredentials } = await import("@/app/api/usage/[connectionId]/route.js");
      const refreshed = await refreshAndUpdateCredentials(connection, false, proxyOptions);
      connection = refreshed.connection || connection;
    } catch (refreshError) {
      log.debug("AUTH", `codex | refresh before usage probe failed: ${refreshError.message}`);
    }
    if (!connection.accessToken) return false;

    const { getCodexUsage } = await import("open-sse/services/usage.js");
    const usage = await getCodexUsage(connection.accessToken, proxyOptions);
    if (usage?.limitReached !== false) return false;

    await updateProviderConnection(connection.id, {
      testStatus: "active",
      ...buildClearModelLocksUpdate(connection),
    });
    log.info("AUTH", `codex | upstream usage reset detected, cleared locks for ${connection.id?.slice(0, 8)}`);
    return true;
  } catch (error) {
    log.debug("AUTH", `codex | usage recovery probe failed: ${error.message}`);
    return false;
  }
}

export async function recoverCodexRateLimitLocks(providerId, model) {
  if (providerId !== "codex") return false;

  try {
    const connections = await getProviderConnections({ provider: providerId, isActive: true });
    const now = Date.now();
    for (const [id, probedAt] of probeTimes) {
      if (now - probedAt >= PROBE_TTL_MS) probeTimes.delete(id);
    }

    const locked = connections.filter((conn) =>
      isModelLockActive(conn, model) && Number(conn.errorCode) === 429
    );
    if (locked.length === 0) return false;

    let recovered = false;
    for (const conn of locked) {
      if (now - (probeTimes.get(conn.id) || 0) < PROBE_TTL_MS) continue;
      probeTimes.set(conn.id, now);
      if (await probeConnection(conn)) recovered = true;
    }
    return recovered;
  } catch (error) {
    log.debug("AUTH", `codex | usage recovery failed: ${error.message}`);
    return false;
  }
}

import { EventEmitter } from "events";
import { getAdapter } from "../driver.js";
import { parseJson } from "../helpers/jsonCol.js";
import { fingerprintKey } from "open-sse/utils/keyFingerprint.js";

const RING_CAP = 50;
const CONN_CACHE_TTL_MS = 30 * 1000;

if (!global._pendingRequests) global._pendingRequests = { byModel: {}, byAccount: {} };
if (!global._lastErrorProvider) global._lastErrorProvider = { provider: "", ts: 0 };
if (!global._statsEmitter) {
  global._statsEmitter = new EventEmitter();
  global._statsEmitter.setMaxListeners(50);
}

if (!global._recentRing) global._recentRing = { items: [], initialized: false };
if (!global._connectionMapCache) global._connectionMapCache = { map: {}, ts: 0 };
if (!global._statsEmitTimers) global._statsEmitTimers = { pending: null, update: null };

export const pendingRequests = global._pendingRequests;
export const lastErrorProvider = global._lastErrorProvider;

const recentRing = global._recentRing;
const connCache = global._connectionMapCache;
const statsEmitTimers = global._statsEmitTimers;

export const statsEmitter = global._statsEmitter;

export function scheduleStatsEvent(event, delayMs = 150) {
  const key = event === "update" ? "update" : "pending";
  if (statsEmitTimers[key]) return;
  statsEmitTimers[key] = setTimeout(() => {
    statsEmitTimers[key] = null;
    statsEmitter.emit(event);
  }, delayMs);
  statsEmitTimers[key]?.unref?.();
}

export function pushToRing(entry) {
  recentRing.items.push(entry);
  if (recentRing.items.length > RING_CAP) {
    recentRing.items = recentRing.items.slice(-RING_CAP);
  }
}

async function getConnectionMapCached() {
  if (Date.now() - connCache.ts < CONN_CACHE_TTL_MS) return connCache.map;
  try {
    const { getProviderConnections } = await import("./connectionsRepo.js");
    const all = await getProviderConnections({}, { clone: false });
    const map = {};
    for (const c of all) map[c.id] = c.name || c.email || c.id;
    connCache.map = map;
    connCache.ts = Date.now();
  } catch {}
  return connCache.map;
}

async function ensureRingInitialized() {
  if (recentRing.initialized) return;
  recentRing.initialized = true;
  try {
    const db = await getAdapter();
    const rows = db.all(`SELECT timestamp, provider, model, connectionId, apiKey, endpoint, cost, status, tokens FROM usageHistory ORDER BY id DESC LIMIT ?`, [RING_CAP]);
    recentRing.items = rows.reverse().map((r) => ({
      timestamp: r.timestamp, provider: r.provider, model: r.model, connectionId: r.connectionId,
      apiKey: fingerprintKey(r.apiKey) || undefined, endpoint: r.endpoint, cost: r.cost, status: r.status,
      tokens: parseJson(r.tokens, {}),
    }));
  } catch {}
}

export function trackPendingRequest(model, provider, connectionId, signal = null) {
  const modelKey = provider ? `${model} (${provider})` : model;
  const { byModel, byAccount } = pendingRequests;
  const account = connectionId ? (byAccount[connectionId] ??= {}) : null;
  byModel[modelKey] = (byModel[modelKey] || 0) + 1;
  if (account) account[modelKey] = (account[modelKey] || 0) + 1;
  scheduleStatsEvent("pending");

  let released = false;
  const onAbort = () => release();
  const release = (error = false) => {
    if (released) return;
    released = true;
    signal?.removeEventListener("abort", onAbort);
    if (--byModel[modelKey] === 0) delete byModel[modelKey];
    if (account && --account[modelKey] === 0) {
      delete account[modelKey];
      if (!Object.keys(account).length) delete byAccount[connectionId];
    }
    if (error && provider) {
      lastErrorProvider.provider = provider.toLowerCase();
      lastErrorProvider.ts = Date.now();
    }
    scheduleStatsEvent("pending");
  };
  if (signal?.aborted) release();
  else signal?.addEventListener("abort", onAbort, { once: true });
  return release;
}

export async function getActiveRequests() {
  const activeRequests = [];
  const accountEntries = Object.entries(pendingRequests.byAccount);
  const connectionMap = accountEntries.length ? await getConnectionMapCached() : {};

  for (const [connectionId, models] of accountEntries) {
    for (const [modelKey, count] of Object.entries(models)) {
      if (count > 0) {
        const accountName = connectionMap[connectionId] || `Account ${connectionId.slice(0, 8)}...`;
        const match = modelKey.match(/^(.*) \((.*)\)$/);
        activeRequests.push({
          model: match ? match[1] : modelKey,
          provider: match ? match[2] : "unknown",
          account: accountName, count,
        });
      }
    }
  }

  await ensureRingInitialized();
  const seen = new Set();
  const recentRequests = [...recentRing.items]
    .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
    .map((e) => {
      const t = e.tokens || {};
      return {
        timestamp: e.timestamp, model: e.model, provider: e.provider || "",
        promptTokens: t.prompt_tokens || t.input_tokens || 0,
        completionTokens: t.completion_tokens || t.output_tokens || 0,
        status: e.status || "ok",
      };
    })
    .filter((e) => {
      if (e.promptTokens === 0 && e.completionTokens === 0) return false;
      const minute = e.timestamp ? e.timestamp.slice(0, 16) : "";
      const key = `${e.model}|${e.provider}|${e.promptTokens}|${e.completionTokens}|${minute}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 20);

  const errorProvider = (Date.now() - lastErrorProvider.ts < 10000) ? lastErrorProvider.provider : "";
  return { activeRequests, recentRequests, errorProvider, pending: pendingRequests };
}

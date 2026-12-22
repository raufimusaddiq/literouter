import { randomUUID } from "node:crypto";
import { getAdapter, getAdapterSync } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { fingerprintKey } from "open-sse/utils/keyFingerprint.js";
import { bucketOf, clearRollupKeyCache, getRollupKeyId, ROLLUP_RETENTION_MS } from "../usageRollup.js";
import { addBudgetSpend, noteBudgetSpend, noteLimitSpend, pruneBudgetSpend, settleBudgetSpend } from "./keyBudgetRepo.js";
import {
  pendingRequests,
  lastErrorProvider,
  statsEmitter,
  scheduleStatsEvent,
  pushToRing,
  trackPendingRequest,
  getActiveRequests,
} from "./usageLive.js";
import {
  sanitizeUsageEntry,
  getLocalDateKey,
  isLaterTs,
  dayKeyToFallbackTs,
  noteDayFallback,
  aggregateEntryToDay,
  emptyDay,
  isValidUsageDay,
  formatLogDate,
  calculateCost,
  inputCacheShare,
} from "./usageHelpers.js";

export { statsEmitter, trackPendingRequest, getActiveRequests };

function maskApiKey(key) {
  return fingerprintKey(key);
}

const PERIOD_MS = { "24h": 86400000, "7d": 604800000, "30d": 2592000000, "60d": 5184000000 };

const USAGE_BATCH_SIZE = Math.max(1, Number.parseInt(process.env.USAGE_BATCH_SIZE || "50", 10) || 50);
const USAGE_FLUSH_INTERVAL_MS = Math.max(10, Number.parseInt(process.env.USAGE_FLUSH_INTERVAL_MS || "100", 10) || 100);
const USAGE_MAX_BUFFERED = Math.max(USAGE_BATCH_SIZE, Number.parseInt(process.env.USAGE_MAX_BUFFERED || "5000", 10) || 5000);
const USAGE_RETRY_BASE_MS = Math.max(10, Number.parseInt(process.env.USAGE_RETRY_BASE_MS || "500", 10) || 500);
const USAGE_RETRY_MAX_MS = Math.max(USAGE_RETRY_BASE_MS, Number.parseInt(process.env.USAGE_RETRY_MAX_MS || "30000", 10) || 30000);
const USAGE_MAX_ATTEMPTS = Math.max(5, Number.parseInt(process.env.USAGE_MAX_ATTEMPTS || "6", 10) || 6);
const USAGE_RECOVERY_BASE_MS = Math.max(1000, USAGE_RETRY_BASE_MS);
const USAGE_TOMBSTONE_MAX_RAW = Number.parseInt(process.env.USAGE_TOMBSTONE_MAX ?? "", 10);
const USAGE_TOMBSTONE_MAX = Number.isFinite(USAGE_TOMBSTONE_MAX_RAW) ? Math.max(0, USAGE_TOMBSTONE_MAX_RAW) : 10000;
const USAGE_TOMBSTONE_RETENTION_RAW = Number.parseInt(process.env.USAGE_TOMBSTONE_RETENTION_MS ?? "", 10);
const USAGE_TOMBSTONE_RETENTION_MS = Number.isFinite(USAGE_TOMBSTONE_RETENTION_RAW) ? Math.max(0, USAGE_TOMBSTONE_RETENTION_RAW) : 30 * 86400000;

function retryDelay(attempt) {
  return Math.min(USAGE_RETRY_MAX_MS, USAGE_RETRY_BASE_MS * (2 ** Math.min(Math.max(0, attempt - 1), 10)));
}

if (!global._usageWriteBuffer) global._usageWriteBuffer = {};
const usageWriteBuffer = global._usageWriteBuffer;
usageWriteBuffer.items ??= [];
usageWriteBuffer.timer ??= null;
usageWriteBuffer.timerDueAt ??= 0;
usageWriteBuffer.flushing ??= false;
usageWriteBuffer.flushPromise ??= null;
usageWriteBuffer.degradedEvents ??= new Map();
usageWriteBuffer.degraded = usageWriteBuffer.degradedEvents.size > 0;
usageWriteBuffer.recoveryTimer ??= null;
usageWriteBuffer.recoveryAttempts ??= 0;
usageWriteBuffer.recoveryEvents ??= new Set();

function cancelJournalRecovery() {
  if (usageWriteBuffer.recoveryTimer) {
    clearTimeout(usageWriteBuffer.recoveryTimer);
    usageWriteBuffer.recoveryTimer = null;
  }
  usageWriteBuffer.recoveryAttempts = 0;
}

function scheduleJournalRecovery() {
  if (usageWriteBuffer.recoveryEvents.size === 0 || usageWriteBuffer.recoveryTimer) return;
  const override = Number(usageWriteBuffer.recoveryDelayMs);
  const hasOverride = Number.isFinite(override) && override >= 0;
  const base = hasOverride ? Math.max(1, override) : USAGE_RECOVERY_BASE_MS;
  const cap = Math.max(USAGE_RETRY_MAX_MS, base);
  const delay = Math.min(cap, base * (2 ** Math.min(usageWriteBuffer.recoveryAttempts, 10)));
  usageWriteBuffer.recoveryTimer = setTimeout(() => {
    usageWriteBuffer.recoveryTimer = null;
    usageWriteBuffer.recoveryAttempts = Math.min(usageWriteBuffer.recoveryAttempts + 1, 10);
    runJournalRecovery();
  }, delay);
  usageWriteBuffer.recoveryTimer?.unref?.();
}

async function runJournalRecovery() {
  if (usageWriteBuffer.recoveryPromise) {
    scheduleJournalRecovery();
    return;
  }
  try {
    await recoverUsageRetries({ background: true });
  } catch (error) {
    console.error("Failed to reconcile journaled usage retries:", error);
  }
  scheduleJournalRecovery();
}

export function isUsageAccountingDegraded(keyId = null) {
  if (usageWriteBuffer.recoveryBlocked) return true;
  if (usageWriteBuffer.items.length >= USAGE_MAX_BUFFERED) return true;
  const events = usageWriteBuffer.degradedEvents;
  if (!events || events.size === 0) return false;
  if (keyId == null) return true;
  for (const key of events.values()) {
    if (key === keyId || key === "*") return true;
  }
  return false;
}

function markItemDegraded(item) {
  if (item.degradedMarker !== undefined) return;
  const marker = item.entry?.eventId || item;
  item.degradedMarker = marker;
  if (usageWriteBuffer.degradedEvents.has(marker)) {
    usageWriteBuffer.degraded = true;
    return;
  }
  const key = item.entry?.budgetKeyId || item.entry?.limitKeyId || "*";
  usageWriteBuffer.degradedEvents.set(marker, key);
  usageWriteBuffer.degraded = true;
}

export function flagUnrecordedUsage(keyId, eventId) {
  if (!keyId || !eventId) return;
  if (usageWriteBuffer.degradedEvents.has(eventId)) return;
  usageWriteBuffer.degradedEvents.set(eventId, keyId);
  usageWriteBuffer.degraded = true;
}

function clearDegradedEvent(marker) {
  if (marker === undefined || marker === null) return;
  if (!usageWriteBuffer.degradedEvents.delete(marker)) return;
  usageWriteBuffer.degraded = usageWriteBuffer.degradedEvents.size > 0;
}

function clearItemDegraded(item) {
  const marker = item.degradedMarker;
  item.degradedMarker = undefined;
  if (marker !== undefined) clearDegradedEvent(marker);
}

export const __usageBuffer__ = {
  size: () => usageWriteBuffer.items.length,
  batchSize: USAGE_BATCH_SIZE,
  maxBuffered: USAGE_MAX_BUFFERED,
  isDegraded: () => usageWriteBuffer.degraded,
};

const MAX_CACHED_DAYS = 4;
const dailyWrites = new Map();

function quarantineDay(db, dateKey, data) {
  db.run(
    `INSERT INTO usageDailyQuarantine(dateKey, data, quarantinedAt) VALUES(?, ?, ?)
     ON CONFLICT(dateKey) DO UPDATE SET data = excluded.data, quarantinedAt = excluded.quarantinedAt`,
    [dateKey, String(data), new Date().toISOString()]
  );
}

function parseValidDay(data) {
  const day = parseJson(data, null);
  return isValidUsageDay(day) ? day : null;
}

function getCachedDay(db, dateKey) {
  const cached = dailyWrites.get(dateKey);
  if (cached) return cached;
  const row = db.get(`SELECT data FROM usageDaily WHERE dateKey = ?`, [dateKey]);
  if (!row) return emptyDay();
  const day = parseValidDay(row.data);
  if (day) return day;
  quarantineDay(db, dateKey, row.data);
  return emptyDay();
}

export function _resetUsageDailyCache() {
  dailyWrites.clear();
}

const tombstoneReadyDBs = new WeakSet();

function ensureEventTombstones(db) {
  if (tombstoneReadyDBs.has(db)) return true;
  try {
    db.run(`CREATE TABLE IF NOT EXISTS usageEventTombstones (eventId TEXT PRIMARY KEY, prunedAt TEXT NOT NULL)`);
    tombstoneReadyDBs.add(db);
    return true;
  } catch {
    return false;
  }
}

function writeUsageBatch(db, entries) {
  if (!entries.length) return [];

  const hasTombstones = ensureEventTombstones(db);
  const normalized = entries.map((rawEntry) => sanitizeUsageEntry(rawEntry));
  const eventIds = [...new Set(normalized.map((entry) => (typeof entry.eventId === "string" && entry.eventId ? entry.eventId : null)).filter(Boolean))];
  const existingEvents = new Map();
  const tombstoned = new Set();
  if (eventIds.length) {
    const placeholders = eventIds.map(() => "?").join(",");
    for (const row of db.all(`SELECT id, eventId, endpoint FROM usageHistory WHERE eventId IN (${placeholders})`, eventIds)) {
      existingEvents.set(row.eventId, { id: row.id, endpoint: row.endpoint });
    }
    if (hasTombstones) {
      for (const row of db.all(`SELECT eventId FROM usageEventTombstones WHERE eventId IN (${placeholders})`, eventIds)) {
        tombstoned.add(row.eventId);
      }
    }
  }

  const insertedEntries = [];
  const rollup = new Map();
  const daily = new Map();
  let insertedCount = 0;

  try {
  db.transaction(() => {
    for (const entry of normalized) {
      const eventId = typeof entry.eventId === "string" && entry.eventId ? entry.eventId : null;
      const tokens = entry.tokens || {};
      const promptTokens = tokens.prompt_tokens || tokens.input_tokens || 0;
      const completionTokens = tokens.completion_tokens || tokens.output_tokens || 0;

      if (eventId) {
        const existing = existingEvents.get(eventId);
        if (existing) {
          if (!existing.endpoint && entry.endpoint) {
            db.run(`UPDATE usageHistory SET endpoint = ? WHERE eventId = ?`, [entry.endpoint, eventId]);
            existing.endpoint = entry.endpoint;
          }
          continue;
        }
        if (tombstoned.has(eventId)) continue;
      }

      const insertResult = db.run(
        `INSERT INTO usageHistory(eventId, timestamp, provider, model, connectionId, apiKey, tenant, endpoint, promptTokens, completionTokens, cost, status, tokens, meta, latencyMs, ttftMs, errorText) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          eventId, entry.timestamp, entry.provider || null, entry.model || null,
          entry.connectionId || null, entry.apiKey || null, entry.tenant || null, entry.endpoint || null,
          promptTokens, completionTokens, entry.cost || 0, entry.status || "ok",
          stringifyJson(tokens), stringifyJson({}),
          Number.isFinite(entry.latencyMs) ? entry.latencyMs : null,
          Number.isFinite(entry.ttftMs) ? entry.ttftMs : null,
          entry.errorText ? String(entry.errorText).slice(0, 500) : null,
        ]
      );
      if (eventId) existingEvents.set(eventId, { id: insertResult?.lastInsertRowid ?? null, endpoint: entry.endpoint || null });

      insertedCount++;
      insertedEntries.push(entry);
      if (entry.budgetKeyId) addBudgetSpend(db, entry);

      const bucket = bucketOf(entry.timestamp);
      const rk = [bucket, entry.provider || "", entry.model || "", entry.connectionId || "", entry.apiKey || "", entry.endpoint || ""];
      const rkey = rk.join("\u0000");
      let g = rollup.get(rkey);
      if (!g) {
        g = { rk, n: 0, p: 0, c: 0, k: 0, cost: 0, first: entry.timestamp, last: entry.timestamp };
        rollup.set(rkey, g);
      }
      g.n++; g.p += promptTokens; g.c += completionTokens;
      g.k += tokens.cached_tokens || tokens.cache_read_input_tokens || 0;
      g.cost += entry.cost || 0;
      if (entry.timestamp < g.first) g.first = entry.timestamp;
      if (entry.timestamp > g.last) g.last = entry.timestamp;
    }

    for (const g of rollup.values()) {
      db.run(
        `INSERT INTO usageRollup(bucket, keyId, n, promptTokens, completionTokens, cachedTokens, cost, firstTs, lastTs)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(bucket, keyId) DO UPDATE SET
           n = n + excluded.n, promptTokens = promptTokens + excluded.promptTokens,
           completionTokens = completionTokens + excluded.completionTokens,
           cachedTokens = cachedTokens + excluded.cachedTokens, cost = cost + excluded.cost,
           firstTs = MIN(firstTs, excluded.firstTs), lastTs = MAX(lastTs, excluded.lastTs)`,
        [g.rk[0], getRollupKeyId(db, g.rk.slice(1)), g.n, g.p, g.c, g.k, g.cost, g.first, g.last]
      );
    }

    if (insertedCount > 0) {
      const cur = db.get(`SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'`);
      const next = (cur ? parseInt(cur.value, 10) : 0) + insertedCount;
      db.run(
        `INSERT INTO _meta(key, value) VALUES('totalRequestsLifetime', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [String(next)]
      );
    }

    for (const entry of insertedEntries) {
      const dateKey = getLocalDateKey(entry.timestamp);
      let day = daily.get(dateKey);
      if (!day) {
        day = getCachedDay(db, dateKey);
        daily.set(dateKey, day);
      }
      aggregateEntryToDay(day, entry);
    }
    for (const [dateKey, day] of daily) {
      db.run(
        `INSERT INTO usageDaily(dateKey, data) VALUES(?, ?) ON CONFLICT(dateKey) DO UPDATE SET data = excluded.data`,
        [dateKey, stringifyJson(day)]
      );
    }
  });
  for (const [dateKey, day] of daily) {
    dailyWrites.set(dateKey, day);
    if (dailyWrites.size > MAX_CACHED_DAYS) dailyWrites.delete(dailyWrites.keys().next().value);
  }
  } catch (err) {
    clearRollupKeyCache(db);
    for (const dateKey of daily.keys()) dailyWrites.delete(dateKey);
    throw err;
  }

  settleBudgetSpend(entries);

  return insertedEntries;
}

function onUsageBatchPersisted(insertedEntries) {
  if (!insertedEntries.length) return;
  for (const entry of insertedEntries) pushToRing(entry);
  scheduleStatsEvent("update", 250);
}

const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
let lastPruneAt = 0;

export async function pruneUsageHistory({ force = false, now = Date.now() } = {}) {
  if (!force && now - lastPruneAt < PRUNE_INTERVAL_MS) return 0;
  lastPruneAt = now;
  try {
    const rdb = await getAdapter();
    rdb.run(`DELETE FROM usageRollup WHERE bucket < ?`, [bucketOf(new Date(now - ROLLUP_RETENTION_MS).toISOString())]);
    pruneBudgetSpend(rdb, now);
  } catch (e) {
    console.error("[usageRepo] pruneUsageRollup failed:", e);
  }
  try {
    const { getSettings } = await import("./settingsRepo.js");
    const days = Number((await getSettings()).usageHistoryRetentionDays);
    if (!Number.isFinite(days) || days <= 0) return 0;
    const db = await getAdapter();
    const cutoff = new Date(now - days * 86400000).toISOString();
    if (ensureEventTombstones(db)) {
      db.run(
        `INSERT OR IGNORE INTO usageEventTombstones(eventId, prunedAt)
         SELECT eventId, ? FROM usageHistory WHERE eventId IS NOT NULL AND timestamp < ?`,
        [new Date(now).toISOString(), cutoff]
      );
      if (USAGE_TOMBSTONE_RETENTION_MS > 0) {
        db.run(`DELETE FROM usageEventTombstones WHERE prunedAt < ?`, [new Date(now - USAGE_TOMBSTONE_RETENTION_MS).toISOString()]);
      }
      db.run(
        `DELETE FROM usageEventTombstones WHERE eventId NOT IN (
           SELECT eventId FROM usageEventTombstones ORDER BY prunedAt DESC, eventId DESC LIMIT ?
         )`,
        [USAGE_TOMBSTONE_MAX]
      );
    }
    const res = db.run(`DELETE FROM usageHistory WHERE timestamp < ?`, [cutoff]);
    return res?.changes || 0;
  } catch (e) {
    console.error("[usageRepo] pruneUsageHistory failed:", e);
    return 0;
  }
}

function scheduleUsageFlush(delay = USAGE_FLUSH_INTERVAL_MS, hasReadyHint = false) {
  if (usageWriteBuffer.flushing) return;
  const now = Date.now();
  let wait = delay;
  if (!hasReadyHint) {
    let hasReady = false;
    let earliest = Infinity;
    for (const item of usageWriteBuffer.items) {
      if (!item.retryAfter || item.retryAfter <= now) {
        hasReady = true;
        break;
      }
      if (item.retryAfter < earliest) earliest = item.retryAfter;
    }
    wait = hasReady || earliest === Infinity ? delay : Math.max(10, earliest - now);
  }
  const dueAt = now + wait;
  if (usageWriteBuffer.timer) {
    if (usageWriteBuffer.timerDueAt > 0 && usageWriteBuffer.timerDueAt <= dueAt) return;
    clearTimeout(usageWriteBuffer.timer);
    usageWriteBuffer.timer = null;
  }
  usageWriteBuffer.timerDueAt = dueAt;
  usageWriteBuffer.timer = setTimeout(() => {
    usageWriteBuffer.timer = null;
    usageWriteBuffer.timerDueAt = 0;
    flushUsageQueue({ drainAll: false }).catch((e) => {
      console.error("Failed to flush usage stats:", e);
    });
  }, wait);
  usageWriteBuffer.timer?.unref?.();
}

function maybeFlushUsageQueue() {
  flushUsageQueue({ drainAll: false }).catch((e) => {
    console.error("Failed to flush usage stats:", e);
  });
}

function settlePersistedBatch(batch) {
  let journaledSettled = false;
  for (const item of batch) {
    if (item.journaled) {
      try {
        getAdapterSync().run("DELETE FROM usageRetry WHERE eventId = ?", [item.entry.eventId]);
      } catch (error) {
        console.error("Failed to clear persisted usage retry:", error);
      }
      if (usageWriteBuffer.recoveryEvents.delete(item.entry.eventId)) journaledSettled = true;
    }
    const eventId = item.entry?.eventId;
    if (eventId) clearDegradedEvent(eventId);
    clearItemDegraded(item);
    item.resolve?.(true);
  }
  if (journaledSettled) {
    if (usageWriteBuffer.recoveryEvents.size === 0) cancelJournalRecovery();
    else scheduleJournalRecovery();
  }
}

function journalFailedCharge(item) {
  const { entry } = item;
  if (item.journaled || !entry.budgetKeyId || !entry.eventId) return;
  try {
    const { eventId, timestamp, provider, model, connectionId, endpoint, tenant, tokens, cost, status, budgetKeyId, requirePricing } = entry;
    const data = JSON.stringify({
      eventId, timestamp, provider, model, connectionId, endpoint, tenant, tokens, cost, status, budgetKeyId,
      apiKey: fingerprintKey(entry.apiKey), requirePricing, pricingPending: item.pricingPending,
    });
    getAdapterSync().run("INSERT OR IGNORE INTO usageRetry(eventId, data) VALUES(?, ?)", [eventId, data]);
    item.journaled = true;
  } catch (error) {
    console.error("Could not journal failed charge; retrying in memory:", error);
  }
}

export async function recoverUsageRetries({ background = false } = {}) {
  if (usageWriteBuffer.recoveryPromise) return usageWriteBuffer.recoveryPromise;
  const run = (async () => {
    if (!background) usageWriteBuffer.recoveryBlocked = true;
    let hasRows = false;
    let queryError = null;
    let flushError = null;
    try {
      const db = await getAdapter();
      if (usageWriteBuffer.flushPromise) await usageWriteBuffer.flushPromise.catch(() => {});
      const queued = new Map();
      for (const item of usageWriteBuffer.items) {
        const eventId = item?.entry?.eventId;
        if (eventId && !queued.has(eventId)) queued.set(eventId, item);
      }
      const pageSize = Math.max(1, Math.min(USAGE_BATCH_SIZE, USAGE_MAX_BUFFERED));
      const pending = background ? [...usageWriteBuffer.recoveryEvents].filter((id) => !queued.has(id)) : null;
      const snapshot = background ? { n: pending.length } : db.get("SELECT COUNT(*) AS n, MAX(rowid) AS lastId FROM usageRetry");
      const maxPages = Math.max(background ? 0 : 1, Math.ceil(snapshot.n / pageSize));
      let cursor = 0;
      let pages = 0;
      while (pages < maxPages) {
        if (usageWriteBuffer.items.length + pageSize > USAGE_MAX_BUFFERED) {
          try {
            await flushUsageQueue();
          } catch (error) {
            flushError = error;
          }
          queued.clear();
          for (const item of usageWriteBuffer.items) queued.set(item.entry.eventId, item);
        }
        let rows;
        if (background) {
          const ids = pending.slice(pages * pageSize, (pages + 1) * pageSize);
          if (!ids.length || usageWriteBuffer.items.length >= USAGE_MAX_BUFFERED) break;
          rows = db.all(`SELECT rowid, eventId, data FROM usageRetry WHERE eventId IN (${ids.map(() => "?").join(",")})`, ids);
          const found = new Set(rows.map((row) => row.eventId));
          for (const id of ids) {
            if (!found.has(id)) usageWriteBuffer.recoveryEvents.delete(id);
          }
        } else {
          rows = db.all("SELECT rowid, eventId, data FROM usageRetry WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?", [cursor, snapshot.lastId, pageSize]);
          if (!rows.length) break;
          const last = rows[rows.length - 1];
          if (last.rowid == null) break;
          cursor = last.rowid;
        }
        pages++;
        if (!rows.length) continue;
        hasRows = true;
        for (const row of rows) {
          const existing = queued.get(row.eventId);
          if (existing) {
            existing.journaled = true;
            continue;
          }
          let keyId = null;
          const eventId = row.eventId || `usageRetry:${row.rowid}`;
          try {
            const parsed = JSON.parse(row.data);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid usage retry record");
            keyId = typeof parsed.budgetKeyId === "string" && parsed.budgetKeyId
              ? parsed.budgetKeyId
              : typeof parsed.limitKeyId === "string" && parsed.limitKeyId ? parsed.limitKeyId : null;
            if (
              typeof parsed.eventId !== "string" ||
              !parsed.eventId ||
              parsed.eventId !== row.eventId ||
              typeof parsed.budgetKeyId !== "string" ||
              !parsed.budgetKeyId ||
              parsed.budgetNoted !== undefined ||
              !parsed.tokens || typeof parsed.tokens !== "object" || Array.isArray(parsed.tokens) ||
              ["prompt_tokens", "completion_tokens", "input_tokens", "output_tokens"].some((name) =>
                parsed.tokens[name] != null && (!Number.isFinite(parsed.tokens[name]) || parsed.tokens[name] < 0)) ||
              (parsed.cost != null && (!Number.isFinite(parsed.cost) || parsed.cost < 0)) ||
              (parsed.pricingPending !== undefined && typeof parsed.pricingPending !== "boolean") ||
              typeof parsed.timestamp !== "string" ||
              !parsed.timestamp ||
              Number.isNaN(Date.parse(parsed.timestamp))
            ) throw new Error("Invalid usage retry record");
            const { pricingPending, ...entry } = parsed;
            if (usageWriteBuffer.items.length >= USAGE_MAX_BUFFERED) {
              flagUnrecordedUsage(parsed.budgetKeyId, parsed.eventId);
              usageWriteBuffer.recoveryEvents.add(parsed.eventId);
              scheduleJournalRecovery();
              continue;
            }
            if (background) {
              usageWriteBuffer.recoveryEvents.delete(entry.eventId);
              usageWriteBuffer.recoveryEvents.add(entry.eventId);
            }
            entry.limitKeyId = entry.budgetKeyId;
            const item = { entry, pricingPending, journaled: true, attempts: background ? USAGE_MAX_ATTEMPTS - 1 : 0 };
            markItemDegraded(item);
            usageWriteBuffer.items.push(item);
            queued.set(entry.eventId, item);
          } catch {
            if (!keyId && typeof row.data === "string") {
              const match = row.data.match(/"(?:budgetKeyId|limitKeyId)"\s*:\s*"((?:[^"\\]|\\.)*)"/);
              if (match) {
                try { keyId = JSON.parse(`"${match[1]}"`); } catch { keyId = match[1]; }
              }
            }
            if (keyId) flagUnrecordedUsage(keyId, eventId);
            console.error(`Retaining invalid usage retry record at row ${row.rowid}`);
          }
        }
        if (!background && rows.length < pageSize) break;
      }
      if (background && usageWriteBuffer.recoveryEvents.size === 0) cancelJournalRecovery();
    } catch (error) {
      queryError = error;
    } finally {
      if (!background) usageWriteBuffer.recoveryBlocked = false;
    }
    if (hasRows && usageWriteBuffer.items.length > 0) {
      try {
        await flushUsageQueue({ force: !background });
      } catch (error) {
        flushError = error;
      }
    }
    if (flushError) throw flushError;
    if (queryError) throw queryError;
  })();
  usageWriteBuffer.recoveryPromise = run.finally(() => {
    usageWriteBuffer.recoveryPromise = null;
  });
  return usageWriteBuffer.recoveryPromise;
}

function isPermanentIdentityError(error) {
  return error?.code === "USAGE_KEY_MISSING" || /API key (?:not found|identity missing)/i.test(String(error?.message || ""));
}

function itemIdentityKeyId(item) {
  const keyId = item?.entry?.budgetKeyId || item?.entry?.limitKeyId || item?.entry?.keyId;
  return typeof keyId === "string" && keyId ? keyId : null;
}

function noteJournaledRecovery(item) {
  const eventId = item?.entry?.eventId;
  if (!item?.journaled || !eventId || !itemIdentityKeyId(item)) return;
  usageWriteBuffer.recoveryEvents.add(eventId);
  scheduleJournalRecovery();
}

function discardUsageItem(item, error) {
  clearItemDegraded(item);
  settleBudgetSpend([item.entry]);
  flagUnrecordedUsage(itemIdentityKeyId(item), item.entry.eventId);
  noteJournaledRecovery(item);
  item.reject?.(error);
  console.error(`Usage event ${item.journaled ? "deferred to journal" : "rejected"} after ${item.attempts || 1} attempts:`, error);
}

function recordUsageFailure(item, error) {
  const permanent = isPermanentIdentityError(error);
  item.attempts = (item.attempts || 0) + 1;
  journalFailedCharge(item);
  const canDiscard = (permanent || item.attempts >= USAGE_MAX_ATTEMPTS) && (!item.entry.budgetKeyId || item.journaled);
  if (canDiscard) {
    discardUsageItem(item, error);
    return false;
  }
  item.retryAfter = Date.now() + retryDelay(item.attempts);
  markItemDegraded(item);
  console.error(`Failed to persist usage event (${item.attempts} attempts):`, error);
  return true;
}

function failUsageItem(item, error) {
  if (recordUsageFailure(item, error)) usageWriteBuffer.items.push(item);
}

export async function resolveKeyIdentity(prepared, rawApiKey) {
  if (prepared.budgetKeyId || prepared.limitKeyId) return;
  if (!rawApiKey) {
    if (prepared.apiKey) throw new Error("API key identity missing for usage accounting");
    return;
  }
  const { getApiKeyIdentityByKey } = await import("./apiKeysRepo.js");
  const identity = await getApiKeyIdentityByKey(rawApiKey);
  if (!identity) {
    const error = new Error("API key not found for usage accounting");
    error.code = "USAGE_KEY_MISSING";
    throw error;
  }
  if (!prepared.budgetKeyId) prepared.budgetKeyId = identity.id;
  if (!prepared.limitKeyId) prepared.limitKeyId = identity.id;
}

async function resolveKeyIdentityByFingerprint(prepared) {
  if (prepared.budgetKeyId || prepared.limitKeyId) return;
  const fingerprint = prepared.apiKey;
  if (!fingerprint) return;
  const { getApiKeys } = await import("./apiKeysRepo.js");
  const keys = await getApiKeys();
  const record = keys.find((key) => key.key && fingerprintKey(key.key) === fingerprint);
  if (!record) {
    const error = new Error("API key not found for usage accounting");
    error.code = "USAGE_KEY_MISSING";
    throw error;
  }
  if (!prepared.budgetKeyId) prepared.budgetKeyId = record.id;
  if (!prepared.limitKeyId) prepared.limitKeyId = record.id;
}

function resolveKeyIdentitySync(db, prepared) {
  if (prepared.budgetKeyId || prepared.limitKeyId) return;
  const fingerprint = prepared.apiKey;
  if (!fingerprint) return;
  const rows = db.all(`SELECT id, key FROM apiKeys`);
  const record = rows.find((row) => row.key && fingerprintKey(row.key) === fingerprint);
  if (!record) {
    const error = new Error("API key not found for usage accounting");
    error.code = "USAGE_KEY_MISSING";
    throw error;
  }
  if (!prepared.budgetKeyId) prepared.budgetKeyId = record.id;
  if (!prepared.limitKeyId) prepared.limitKeyId = record.id;
}

function notePreparedSpend(prepared) {
  if (prepared.budgetNoted) return;
  const keyId = prepared.budgetKeyId || prepared.limitKeyId;
  if (!keyId) return;
  const tokens = prepared.tokens || {};
  prepared.budgetTokens = (tokens.prompt_tokens || tokens.input_tokens || 0) + (tokens.completion_tokens || tokens.output_tokens || 0);
  prepared.budgetCost = Number(prepared.cost) || 0;
  const ts = Date.parse(prepared.timestamp);
  if (prepared.budgetKeyId) noteBudgetSpend({ keyId: prepared.budgetKeyId, tokens: prepared.budgetTokens, cost: prepared.budgetCost, ts });
  if (prepared.limitKeyId) noteLimitSpend({ keyId: prepared.limitKeyId, tokens: prepared.budgetTokens, cost: prepared.budgetCost, ts });
  prepared.budgetNoted = true;
}

async function resolveQueuedItem(item) {
  const prepared = item.entry;
  if (item.pricingPending) {
    prepared.cost = await calculateCost(prepared.provider, prepared.model, prepared.tokens, prepared.requirePricing);
    item.pricingPending = false;
  }
  if (item.lookupPending) {
    await resolveKeyIdentityByFingerprint(prepared);
    item.lookupPending = false;
  }
  notePreparedSpend(prepared);
}

export async function flushUsageQueue({ drainAll = true, force = false } = {}) {
  if (usageWriteBuffer.flushPromise) {
    await usageWriteBuffer.flushPromise;
    if (drainAll && usageWriteBuffer.items.length > 0) {
      return flushUsageQueue({ drainAll: true, force });
    }
    return usageWriteBuffer.items.length === 0;
  }

  if (usageWriteBuffer.timer) {
    clearTimeout(usageWriteBuffer.timer);
    usageWriteBuffer.timer = null;
  }
  usageWriteBuffer.timerDueAt = 0;
  if (usageWriteBuffer.items.length === 0) return true;

  usageWriteBuffer.flushing = true;
  usageWriteBuffer.flushPromise = (async () => {
    let db;
    try {
      db = await getAdapter();
    } catch (error) {
      const now = Date.now();
      for (let i = usageWriteBuffer.items.length - 1; i >= 0; i--) {
        if (!force && usageWriteBuffer.items[i].retryAfter > now) continue;
        if (!recordUsageFailure(usageWriteBuffer.items[i], error)) usageWriteBuffer.items.splice(i, 1);
      }
      throw error;
    }
    let anyFailure = false;
    let lastError = null;
    const attempted = new Set();
    while (true) {
      const now = Date.now();
      const batch = [];
      for (let i = 0; i < usageWriteBuffer.items.length && batch.length < USAGE_BATCH_SIZE;) {
        const item = usageWriteBuffer.items[i];
        if (!attempted.has(item) && (force || !item.retryAfter || item.retryAfter <= now)) {
          batch.push(usageWriteBuffer.items.splice(i, 1)[0]);
          attempted.add(item);
        } else {
          i++;
        }
      }
      if (!batch.length) break;

      const ready = [];
      for (const item of batch) {
        try {
          await resolveQueuedItem(item);
          ready.push(item);
        } catch (error) {
          if (!isPermanentIdentityError(error)) {
            anyFailure = true;
            lastError = error;
          }
          failUsageItem(item, error);
        }
      }
      if (!ready.length) {
        if (!drainAll) break;
        continue;
      }

      try {
        const inserted = writeUsageBatch(db, ready.map((item) => item.entry));
        onUsageBatchPersisted(inserted);
        settlePersistedBatch(ready);
        pruneUsageHistory();
      } catch (error) {
        if (ready.length > 1) {
          for (const item of ready) {
            try {
              const inserted = writeUsageBatch(db, [item.entry]);
              onUsageBatchPersisted(inserted);
              settlePersistedBatch([item]);
              pruneUsageHistory();
            } catch (itemError) {
              anyFailure = true;
              lastError = itemError;
              failUsageItem(item, itemError);
            }
          }
        } else {
          anyFailure = true;
          lastError = error;
          failUsageItem(ready[0], error);
        }
      }
      if (!drainAll) break;
    }

    if (anyFailure && lastError) throw lastError;
    return usageWriteBuffer.items.length === 0;
  })();

  try {
    return await usageWriteBuffer.flushPromise;
  } finally {
    usageWriteBuffer.flushing = false;
    usageWriteBuffer.flushPromise = null;
    if (usageWriteBuffer.items.length > 0) scheduleUsageFlush(USAGE_FLUSH_INTERVAL_MS);
  }
}

function drainUsageSync() {
  if (usageWriteBuffer.items.length === 0) return;
  if (usageWriteBuffer.timer) {
    clearTimeout(usageWriteBuffer.timer);
    usageWriteBuffer.timer = null;
  }
  usageWriteBuffer.timerDueAt = 0;
  const db = getAdapterSync();
  const queue = usageWriteBuffer.items.splice(0);
  while (queue.length > 0) {
    const batch = queue.splice(0, USAGE_BATCH_SIZE);
    const ready = [];
    for (const item of batch) {
      if (item.pricingPending) {
        usageWriteBuffer.items.push(item);
        continue;
      }
      if (item.lookupPending) {
        try {
          resolveKeyIdentitySync(db, item.entry);
          item.lookupPending = false;
        } catch (e) {
          console.error("Failed to resolve usage key on drain:", e);
          failUsageItem(item, e);
          continue;
        }
      }
      try {
        notePreparedSpend(item.entry);
        ready.push(item);
      } catch (e) {
        console.error("Failed to prepare usage event on drain:", e);
        failUsageItem(item, e);
      }
    }
    if (!ready.length) continue;
    try {
      const inserted = writeUsageBatch(db, ready.map((item) => item.entry));
      onUsageBatchPersisted(inserted);
      settlePersistedBatch(ready);
    } catch (e) {
      for (const item of ready) {
        item.reject?.(e);
        failUsageItem(item, e);
      }
      console.error("Failed to drain usage stats:", e);
    }
  }
}

globalThis.__liteRouterUsageDrainSync = drainUsageSync;

export async function saveRequestUsage(entry) {
  const prepared = {
    ...sanitizeUsageEntry(entry),
    eventId: typeof entry.eventId === "string" && entry.eventId ? entry.eventId : randomUUID(),
    timestamp: entry.timestamp || new Date().toISOString(),
  };
  const explicitKeyId = typeof entry.keyId === "string" && entry.keyId ? entry.keyId : null;
  if (explicitKeyId) {
    if (!prepared.budgetKeyId) prepared.budgetKeyId = explicitKeyId;
    if (!prepared.limitKeyId) prepared.limitKeyId = explicitKeyId;
  }

  let pricingPending = false;
  try {
    prepared.cost = await calculateCost(prepared.provider, prepared.model, prepared.tokens, prepared.requirePricing);
  } catch (e) {
    pricingPending = true;
    console.error("Failed to calculate usage cost:", e);
  }

  let lookupPending = false;
  try {
    await resolveKeyIdentity(prepared, entry.apiKey);
    if (!pricingPending) notePreparedSpend(prepared);
  } catch (e) {
    if (isPermanentIdentityError(e)) throw e;
    lookupPending = true;
    console.error("Failed to note key budget spend:", e);
  }

  return new Promise((resolve, reject) => {
    const item = {
      entry: prepared,
      resolve,
      reject,
      attempts: pricingPending || lookupPending ? 1 : 0,
      retryAfter: pricingPending || lookupPending ? Date.now() + retryDelay(1) : 0,
      pricingPending,
      lookupPending,
    };
    const enqueue = async () => {
      while (usageWriteBuffer.items.length >= USAGE_MAX_BUFFERED) {
        try { await flushUsageQueue({ drainAll: false }); } catch {}
        if (usageWriteBuffer.items.length >= USAGE_MAX_BUFFERED) {
          if (!pricingPending && !lookupPending) {
            try {
              const inserted = writeUsageBatch(getAdapterSync(), [prepared]);
              onUsageBatchPersisted(inserted);
              settlePersistedBatch([{ entry: prepared }]);
              resolve(true);
              return;
            } catch (error) {
              console.error("Failed to write usage at capacity:", error);
            }
          }
          journalFailedCharge(item);
          settleBudgetSpend([prepared]);
          flagUnrecordedUsage(itemIdentityKeyId(item), prepared.eventId);
          noteJournaledRecovery(item);
          throw new Error("Usage write queue is full");
        }
      }
      usageWriteBuffer.items.push(item);
      if (pricingPending || lookupPending) {
        journalFailedCharge(item);
        markItemDegraded(item);
      }
      if (usageWriteBuffer.items.length >= USAGE_BATCH_SIZE) {
        maybeFlushUsageQueue();
      } else {
        scheduleUsageFlush(USAGE_FLUSH_INTERVAL_MS, !(pricingPending || lookupPending));
      }
    };
    enqueue().catch((error) => {
      clearItemDegraded(item);
      reject(error);
    });
  });
}

const PARSED_DAY_LIMIT = 120;
const parsedDays = new Map();

function parseDay(dateKey, data) {
  const hit = parsedDays.get(dateKey);
  if (hit && hit.data === data) return hit.day;
  const parsed = parseJson(data, null);
  const day = isValidUsageDay(parsed) ? parsed : null;
  parsedDays.delete(dateKey);
  parsedDays.set(dateKey, { data, day });
  if (parsedDays.size > PARSED_DAY_LIMIT) parsedDays.delete(parsedDays.keys().next().value);
  return day;
}

function loadDaysInRange(adapter, maxDays) {
  let cutoffKey = null;
  if (maxDays != null) {
    const today = new Date();
    const cutoff = new Date(today.getFullYear(), today.getMonth(), today.getDate() - maxDays + 1);
    cutoffKey = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, "0")}-${String(cutoff.getDate()).padStart(2, "0")}`;
  }
  const rows = cutoffKey == null
    ? adapter.all(`SELECT dateKey, data FROM usageDaily`)
    : adapter.all(`SELECT dateKey, data FROM usageDaily WHERE dateKey >= ?`, [cutoffKey]);
  const days = new Map();
  for (const r of rows) {
    const day = parseDay(r.dateKey, r.data);
    if (day) days.set(r.dateKey, day);
  }
  return [...days].map(([dateKey, day]) => ({ dateKey, day }));
}

const LIVE_STATS_TTL_MS = Math.max(0, Number(process.env.LIVE_STATS_TTL_MS || 3000));
const liveAggCache = new Map();
const liveSnapshotCache = new Map();

function getLiveSnapshot(db, period, cutoff) {
  let byPeriod = liveSnapshotCache.get(db);
  if (!byPeriod) {
    byPeriod = new Map();
    liveSnapshotCache.set(db, byPeriod);
  }
  const hit = byPeriod.get(period);
  const now = Date.now();
  const stableCutoff = period === "today" || period === "all";
  if (hit && now - hit.at < LIVE_STATS_TTL_MS && (!stableCutoff || hit.cutoff === cutoff)) return hit;
  const snap = { at: now, cutoff };
  byPeriod.set(period, snap);
  return snap;
}

const ROLLUP_AGG = `SELECT k.provider, k.model, k.connectionId, k.apiKey, k.endpoint, r.n, r.promptTokens, r.completionTokens, r.cachedTokens, r.cost, r.firstTs, r.lastTs
  FROM (SELECT keyId, SUM(n) AS n, SUM(promptTokens) AS promptTokens, SUM(completionTokens) AS completionTokens,
          SUM(cachedTokens) AS cachedTokens, SUM(cost) AS cost, MIN(firstTs) AS firstTs, MAX(lastTs) AS lastTs
        FROM usageRollup WHERE bucket > ? GROUP BY keyId) r JOIN usageRollupKey k ON k.id = r.keyId`;

function computeLiveAggregate(db, cutoff) {
  const cb = bucketOf(cutoff);
  const upper = cb.slice(0, -1) + String.fromCharCode(cb.charCodeAt(cb.length - 1) + 1);
  const rolled = db.all(ROLLUP_AGG, [cb]);
  const partial = db.all(
    `SELECT COALESCE(provider,'') AS provider, COALESCE(model,'') AS model, COALESCE(connectionId,'') AS connectionId,
            COALESCE(apiKey,'') AS apiKey, COALESCE(endpoint,'') AS endpoint, COUNT(*) AS n,
            COALESCE(SUM(promptTokens),0) AS promptTokens, COALESCE(SUM(completionTokens),0) AS completionTokens,
            COALESCE(SUM(CASE WHEN json_valid(tokens) THEN COALESCE(NULLIF(json_extract(tokens,'$.cached_tokens'),0), json_extract(tokens,'$.cache_read_input_tokens'), 0) ELSE 0 END),0) AS cachedTokens, COALESCE(SUM(cost),0) AS cost, MIN(timestamp) AS firstTs, MAX(timestamp) AS lastTs
     FROM usageHistory WHERE timestamp >= ? AND timestamp < ?
     GROUP BY provider, model, connectionId, apiKey, endpoint`,
    [cutoff, upper]
  );
  const merged = new Map();
  for (const r of [...rolled, ...partial]) {
    const k = `${r.provider}\u0000${r.model}\u0000${r.connectionId}\u0000${r.apiKey}\u0000${r.endpoint}`;
    const m = merged.get(k);
    if (!m) { merged.set(k, { ...r }); continue; }
    m.n += r.n; m.promptTokens += r.promptTokens; m.completionTokens += r.completionTokens;
    m.cachedTokens += r.cachedTokens; m.cost += r.cost;
    if (r.firstTs < m.firstTs) m.firstTs = r.firstTs;
    if (r.lastTs > m.lastTs) m.lastTs = r.lastTs;
  }
  const nn = (v) => v || null;
  return [...merged.values()]
    .sort((a, b) => (a.firstTs < b.firstTs ? -1 : a.firstTs > b.firstTs ? 1 : 0))
    .map((r) => ({ ...r, provider: nn(r.provider), model: nn(r.model), connectionId: nn(r.connectionId), apiKey: nn(r.apiKey), endpoint: nn(r.endpoint), lastTs: r.lastTs }));
}

export function getLiveHistoryAggregate(db, period, cutoff) {
  const snap = getLiveSnapshot(db, period, cutoff);
  const hit = liveAggCache.get(period);
  if (hit && hit.dbRef === db && hit.snap === snap) return hit.rows;
  const rows = computeLiveAggregate(db, snap.cutoff);
  liveAggCache.set(period, { dbRef: db, snap, rows });
  return rows;
}

const cacheTotalsCache = new Map();

function cacheRatio(read, create) {
  const total = read + create;
  return total > 0 ? read / total : null;
}

export function getLiveCacheTotals(db, period, cutoff, provider = null) {
  const snap = getLiveSnapshot(db, period, cutoff);
  const key = provider ? `${period}\u0000${provider}` : period;
  const hit = cacheTotalsCache.get(key);
  if (hit && hit.dbRef === db && hit.snap === snap) return hit.totals;
  const row = db.get(
    `SELECT
       COALESCE(SUM(CASE WHEN json_valid(tokens) THEN COALESCE(NULLIF(json_extract(tokens,'$.cache_read_input_tokens'),0), json_extract(tokens,'$.cached_tokens'), 0) ELSE 0 END), 0) AS readTokens,
       COALESCE(SUM(CASE WHEN json_valid(tokens) THEN COALESCE(NULLIF(json_extract(tokens,'$.cache_creation_input_tokens'),0), json_extract(tokens,'$.prompt_tokens_details.cache_creation_tokens'), 0) ELSE 0 END), 0) AS createTokens
     FROM usageHistory WHERE timestamp >= ?${provider ? " AND provider = ?" : ""}`,
    provider ? [snap.cutoff, provider] : [snap.cutoff]
  );
  const totals = { readTokens: row?.readTokens || 0, createTokens: row?.createTokens || 0 };
  cacheTotalsCache.set(key, { dbRef: db, snap, totals });
  return totals;
}

export const GPT_CACHE_PROVIDERS = ["chatgpt", "openai"];

export function getLiveInputCacheTotals(db, period, cutoff, providers) {
  const snap = getLiveSnapshot(db, period, cutoff);
  const key = `${period}\u0000input:${providers.join(",")}`;
  const hit = cacheTotalsCache.get(key);
  if (hit && hit.dbRef === db && hit.snap === snap) return hit.totals;
  const row = db.get(
    `SELECT
       COALESCE(SUM(promptTokens), 0) AS inputTokens,
       COALESCE(SUM(CASE WHEN json_valid(tokens) THEN COALESCE(json_extract(tokens,'$.cached_tokens'), json_extract(tokens,'$.prompt_tokens_details.cached_tokens'), 0) ELSE 0 END), 0) AS cachedTokens
     FROM usageHistory WHERE timestamp >= ? AND provider IN (${providers.map(() => "?").join(",")})`,
    [snap.cutoff, ...providers]
  );
  const totals = { inputTokens: row?.inputTokens || 0, cachedTokens: row?.cachedTokens || 0 };
  cacheTotalsCache.set(key, { dbRef: db, snap, totals });
  return totals;
}

function applyGptCacheStats(stats, db, period, cutoff) {
  const gpt = getLiveInputCacheTotals(db, period, cutoff, GPT_CACHE_PROVIDERS);
  stats.gptCacheInputTokens = gpt.inputTokens;
  stats.gptCacheReadTokens = gpt.cachedTokens;
  stats.gptCacheEfficiency = inputCacheShare(gpt.cachedTokens, gpt.inputTokens);
}

export function _resetLiveStatsCache() { liveAggCache.clear(); cacheTotalsCache.clear(); liveSnapshotCache.clear(); }

export async function getUsageStats(period = "all") {
  const db = await getAdapter();

  const [{ getProviderConnections }, { getApiKeys }, { getProviderNodes }] = await Promise.all([
    import("./connectionsRepo.js"),
    import("./apiKeysRepo.js"),
    import("./nodesRepo.js"),
  ]);

  let allConnections = [];
  try { allConnections = await getProviderConnections({}, { clone: false }); } catch {}
  const connectionMap = {};
  for (const c of allConnections) connectionMap[c.id] = c.name || c.email || c.id;

  const providerNodeNameMap = {};
  try {
    const nodes = await getProviderNodes();
    for (const n of nodes) if (n.id && n.name) providerNodeNameMap[n.id] = n.name;
  } catch {}

  let allApiKeys = [];
  try { allApiKeys = await getApiKeys(); } catch {}
  const apiKeyMap = {};
  for (const k of allApiKeys) {
    if (k.key) apiKeyMap[fingerprintKey(k.key)] = { name: k.name, id: k.id, createdAt: k.createdAt };
  }

  const recentRows = db.all(`SELECT timestamp, provider, model, tokens, status FROM usageHistory ORDER BY id DESC LIMIT 100`);
  const seen = new Set();
  const recentRequests = recentRows
    .map((r) => {
      const t = parseJson(r.tokens, {}) || {};
      return {
        timestamp: r.timestamp, model: r.model, provider: r.provider || "",
        promptTokens: t.prompt_tokens || t.input_tokens || 0,
        completionTokens: t.completion_tokens || t.output_tokens || 0,
        cachedTokens: t.cached_tokens || t.cache_read_input_tokens || 0,
        status: r.status || "ok",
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

  const stats = {
    totalRequests: 0,
    totalPromptTokens: 0, totalCompletionTokens: 0, totalCachedTokens: 0, totalCost: 0,
    byProvider: {}, byModel: {}, byAccount: {}, byApiKey: {}, byEndpoint: {},
    last10Minutes: [],
    pending: pendingRequests,
    activeRequests: [],
    recentRequests,
    errorProvider: (Date.now() - lastErrorProvider.ts < 10000) ? lastErrorProvider.provider : "",
  };

  for (const [connectionId, models] of Object.entries(pendingRequests.byAccount)) {
    for (const [modelKey, count] of Object.entries(models)) {
      if (count > 0) {
        const accountName = connectionMap[connectionId] || `Account ${connectionId.slice(0, 8)}...`;
        const match = modelKey.match(/^(.*) \((.*)\)$/);
        stats.activeRequests.push({
          model: match ? match[1] : modelKey,
          provider: match ? match[2] : "unknown",
          account: accountName, count,
        });
      }
    }
  }

  const now = new Date();
  const currentMinuteStart = new Date(Math.floor(now.getTime() / 60000) * 60000);
  const tenMinutesAgo = new Date(currentMinuteStart.getTime() - 9 * 60 * 1000);
  const bucketMap = {};
  for (let i = 0; i < 10; i++) {
    const ts = currentMinuteStart.getTime() - (9 - i) * 60 * 1000;
    bucketMap[ts] = { requests: 0, promptTokens: 0, completionTokens: 0, cost: 0 };
    stats.last10Minutes.push(bucketMap[ts]);
  }
  const recent10 = db.all(
    `SELECT timestamp, promptTokens, completionTokens, cost FROM usageHistory WHERE timestamp >= ? AND timestamp <= ?`,
    [tenMinutesAgo.toISOString(), now.toISOString()]
  );
  for (const r of recent10) {
    const tt = new Date(r.timestamp).getTime();
    const minuteStart = Math.floor(tt / 60000) * 60000;
    if (bucketMap[minuteStart]) {
      bucketMap[minuteStart].requests++;
      bucketMap[minuteStart].promptTokens += r.promptTokens || 0;
      bucketMap[minuteStart].completionTokens += r.completionTokens || 0;
      bucketMap[minuteStart].cost += r.cost || 0;
    }
  }

  const useDailySummary = period !== "24h" && period !== "today";

  if (useDailySummary) {
    const periodDays = { "7d": 7, "30d": 30, "60d": 60 };
    const maxDays = periodDays[period] || null;
    const dayRows = loadDaysInRange(db, maxDays);
    const dayFallback = {};
    let measuredRead = 0;
    let measuredCreate = 0;

    for (const dr of dayRows) {
      const { dateKey, day } = dr;
      stats.totalPromptTokens += day.promptTokens || 0;
      stats.totalCompletionTokens += day.completionTokens || 0;
      stats.totalCachedTokens += day.cachedTokens || 0;
      stats.totalCost += day.cost || 0;
      if (typeof day.cacheCreationTokens === "number") {
        measuredRead += day.cachedTokens || 0;
        measuredCreate += day.cacheCreationTokens;
      }

      for (const [prov, p] of Object.entries(day.byProvider || {})) {
        if (!stats.byProvider[prov]) stats.byProvider[prov] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 };
        stats.byProvider[prov].requests += p.requests || 0;
        stats.byProvider[prov].promptTokens += p.promptTokens || 0;
        stats.byProvider[prov].completionTokens += p.completionTokens || 0;
        stats.byProvider[prov].cachedTokens += p.cachedTokens || 0;
        stats.byProvider[prov].cost += p.cost || 0;
      }

      for (const [mk, m] of Object.entries(day.byModel || {})) {
        const rawModel = m.rawModel || mk.split("|")[0];
        const provider = m.provider || mk.split("|")[1] || "";
        const statsKey = provider ? `${rawModel} (${provider})` : rawModel;
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        if (!stats.byModel[statsKey]) {
          stats.byModel[statsKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, lastUsed: null };
        }
        stats.byModel[statsKey].requests += m.requests || 0;
        stats.byModel[statsKey].promptTokens += m.promptTokens || 0;
        stats.byModel[statsKey].completionTokens += m.completionTokens || 0;
        stats.byModel[statsKey].cachedTokens += m.cachedTokens || 0;
        stats.byModel[statsKey].cost += m.cost || 0;
        if (isLaterTs(m.lastTs, stats.byModel[statsKey].lastUsed)) stats.byModel[statsKey].lastUsed = m.lastTs;
        else if (!m.lastTs) noteDayFallback(dayFallback, "byModel", statsKey, dateKey);
      }

      for (const [connId, a] of Object.entries(day.byAccount || {})) {
        const accountName = connectionMap[connId] || `Account ${connId.slice(0, 8)}...`;
        const rawModel = a.rawModel || "";
        const provider = a.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        const accountKey = `${rawModel} (${provider} - ${accountName})`;
        if (!stats.byAccount[accountKey]) {
          stats.byAccount[accountKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, connectionId: connId, accountName, lastUsed: null };
        }
        stats.byAccount[accountKey].requests += a.requests || 0;
        stats.byAccount[accountKey].promptTokens += a.promptTokens || 0;
        stats.byAccount[accountKey].completionTokens += a.completionTokens || 0;
        stats.byAccount[accountKey].cachedTokens += a.cachedTokens || 0;
        stats.byAccount[accountKey].cost += a.cost || 0;
        if (isLaterTs(a.lastTs, stats.byAccount[accountKey].lastUsed)) stats.byAccount[accountKey].lastUsed = a.lastTs;
        else if (!a.lastTs) noteDayFallback(dayFallback, "byAccount", accountKey, dateKey);
      }

      for (const ak of Object.values(day.byApiKey || {})) {
        const rawModel = ak.rawModel || "";
        const provider = ak.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        const apiKeyVal = ak.apiKey ? ak.apiKey.trim() : null;
        const apiKeyMasked = maskApiKey(apiKeyVal);
        const keyInfo = apiKeyMasked ? apiKeyMap[apiKeyMasked] : null;
        const keyName = keyInfo?.name || (apiKeyMasked || "Local (No API Key)");
        const apiKeyKey = apiKeyMasked || "local-no-key";
        const akKey = apiKeyMasked ? `${apiKeyMasked}|${rawModel}|${provider || "unknown"}` : "local-no-key";
        if (!stats.byApiKey[akKey]) {
          stats.byApiKey[akKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, apiKeyMasked, keyName, apiKeyKey, lastUsed: null };
        }
        stats.byApiKey[akKey].requests += ak.requests || 0;
        stats.byApiKey[akKey].promptTokens += ak.promptTokens || 0;
        stats.byApiKey[akKey].completionTokens += ak.completionTokens || 0;
        stats.byApiKey[akKey].cachedTokens += ak.cachedTokens || 0;
        stats.byApiKey[akKey].cost += ak.cost || 0;
        if (isLaterTs(ak.lastTs, stats.byApiKey[akKey].lastUsed)) stats.byApiKey[akKey].lastUsed = ak.lastTs;
        else if (!ak.lastTs) noteDayFallback(dayFallback, "byApiKey", akKey, dateKey);
      }

      for (const [epKey, ep] of Object.entries(day.byEndpoint || {})) {
        const endpoint = ep.endpoint || epKey.split("|")[0] || "Unknown";
        const rawModel = ep.rawModel || "";
        const provider = ep.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        if (!stats.byEndpoint[epKey]) {
          stats.byEndpoint[epKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, endpoint, rawModel, provider: providerDisplayName, lastUsed: null };
        }
        stats.byEndpoint[epKey].requests += ep.requests || 0;
        stats.byEndpoint[epKey].promptTokens += ep.promptTokens || 0;
        stats.byEndpoint[epKey].completionTokens += ep.completionTokens || 0;
        stats.byEndpoint[epKey].cachedTokens += ep.cachedTokens || 0;
        stats.byEndpoint[epKey].cost += ep.cost || 0;
        if (isLaterTs(ep.lastTs, stats.byEndpoint[epKey].lastUsed)) stats.byEndpoint[epKey].lastUsed = ep.lastTs;
        else if (!ep.lastTs) noteDayFallback(dayFallback, "byEndpoint", epKey, dateKey);
      }
    }

    const OVERLAY_WINDOW_MS = 2 * 86400000;
    const overlayCutoff = Math.max(
      maxDays ? Date.now() - maxDays * 86400000 : 0,
      Date.now() - OVERLAY_WINDOW_MS
    );
    const histRows = db.all(
      `SELECT MAX(timestamp) AS timestamp, provider, model, connectionId, apiKey, endpoint FROM usageHistory WHERE timestamp >= ? GROUP BY provider, model, connectionId, apiKey, endpoint`,
      [new Date(overlayCutoff).toISOString()]
    );
    for (const e of histRows) {
      const ts = e.timestamp;
      const modelKey = e.provider ? `${e.model} (${e.provider})` : e.model;
      if (stats.byModel[modelKey] && isLaterTs(ts, stats.byModel[modelKey].lastUsed)) stats.byModel[modelKey].lastUsed = ts;

      if (e.connectionId) {
        const accountName = connectionMap[e.connectionId] || `Account ${e.connectionId.slice(0, 8)}...`;
        const accountKey = `${e.model} (${e.provider} - ${accountName})`;
        if (stats.byAccount[accountKey] && isLaterTs(ts, stats.byAccount[accountKey].lastUsed)) stats.byAccount[accountKey].lastUsed = ts;
      }

      const apiKeyKey = (e.apiKey && typeof e.apiKey === "string")
        ? `${maskApiKey(e.apiKey)}|${e.model}|${e.provider || "unknown"}`
        : "local-no-key";
      if (stats.byApiKey[apiKeyKey] && isLaterTs(ts, stats.byApiKey[apiKeyKey].lastUsed)) stats.byApiKey[apiKeyKey].lastUsed = ts;

      const endpoint = e.endpoint || "Unknown";
      const endpointKey = `${endpoint}|${e.model}|${e.provider || "unknown"}`;
      if (stats.byEndpoint[endpointKey] && isLaterTs(ts, stats.byEndpoint[endpointKey].lastUsed)) stats.byEndpoint[endpointKey].lastUsed = ts;
    }

    for (const [dim, keys] of Object.entries(dayFallback)) {
      for (const [k, dk] of Object.entries(keys)) {
        const entry = stats[dim][k];
        if (entry && entry.lastUsed == null) entry.lastUsed = dayKeyToFallbackTs(dk);
      }
    }

    stats.totalCacheReadTokens = measuredRead;
    stats.totalCacheCreationTokens = measuredCreate;
    stats.cacheEfficiency = cacheRatio(measuredRead, measuredCreate);

    const claudeCutoff = new Date(maxDays ? Date.now() - maxDays * 86400000 : 0).toISOString();
    const claudeTotals = getLiveCacheTotals(db, period, claudeCutoff, "claude");
    stats.claudeCacheReadTokens = claudeTotals.readTokens;
    stats.claudeCacheCreationTokens = claudeTotals.createTokens;
    stats.claudeCacheEfficiency = cacheRatio(claudeTotals.readTokens, claudeTotals.createTokens);
    applyGptCacheStats(stats, db, period, claudeCutoff);
  } else {
    let cutoff;
    if (period === "today") {
      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);
      cutoff = startOfDay.toISOString();
    } else {
      cutoff = new Date(Date.now() - PERIOD_MS["24h"]).toISOString();
    }
    const filtered = getLiveHistoryAggregate(db, period, cutoff);

    for (const r of filtered) {
      const promptTokens = r.promptTokens || 0;
      const completionTokens = r.completionTokens || 0;
      const cachedTokens = r.cachedTokens || 0;
      const entryCost = r.cost || 0;
      const n = r.n || 1;
      const providerDisplayName = providerNodeNameMap[r.provider] || r.provider;

      stats.totalPromptTokens += promptTokens;
      stats.totalCompletionTokens += completionTokens;
      stats.totalCachedTokens += cachedTokens;
      stats.totalCost += entryCost;

      if (!stats.byProvider[r.provider]) stats.byProvider[r.provider] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 };
      stats.byProvider[r.provider].requests += n;
      stats.byProvider[r.provider].promptTokens += promptTokens;
      stats.byProvider[r.provider].completionTokens += completionTokens;
      stats.byProvider[r.provider].cachedTokens += cachedTokens;
      stats.byProvider[r.provider].cost += entryCost;

      const modelKey = r.provider ? `${r.model} (${r.provider})` : r.model;
      if (!stats.byModel[modelKey]) {
        stats.byModel[modelKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, lastUsed: r.lastTs };
      }
      stats.byModel[modelKey].requests += n;
      stats.byModel[modelKey].promptTokens += promptTokens;
      stats.byModel[modelKey].completionTokens += completionTokens;
      stats.byModel[modelKey].cachedTokens += cachedTokens;
      stats.byModel[modelKey].cost += entryCost;
      if (isLaterTs(r.lastTs, stats.byModel[modelKey].lastUsed)) stats.byModel[modelKey].lastUsed = r.lastTs;

      if (r.connectionId) {
        const accountName = connectionMap[r.connectionId] || `Account ${r.connectionId.slice(0, 8)}...`;
        const accountKey = `${r.model} (${r.provider} - ${accountName})`;
        if (!stats.byAccount[accountKey]) {
          stats.byAccount[accountKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, connectionId: r.connectionId, accountName, lastUsed: r.lastTs };
        }
        stats.byAccount[accountKey].requests += n;
        stats.byAccount[accountKey].promptTokens += promptTokens;
        stats.byAccount[accountKey].completionTokens += completionTokens;
        stats.byAccount[accountKey].cachedTokens += cachedTokens;
        stats.byAccount[accountKey].cost += entryCost;
        if (isLaterTs(r.lastTs, stats.byAccount[accountKey].lastUsed)) stats.byAccount[accountKey].lastUsed = r.lastTs;
      }

      if (r.apiKey && typeof r.apiKey === "string") {
        const apiKeyMasked = maskApiKey(r.apiKey);
        const keyInfo = apiKeyMap[apiKeyMasked];
        const keyName = keyInfo?.name || apiKeyMasked;
        const akKey = `${apiKeyMasked}|${r.model}|${r.provider || "unknown"}`;
        if (!stats.byApiKey[akKey]) {
          stats.byApiKey[akKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, apiKeyMasked, keyName, apiKeyKey: apiKeyMasked, lastUsed: r.lastTs };
        }
        const ake = stats.byApiKey[akKey];
        ake.requests += n; ake.promptTokens += promptTokens; ake.completionTokens += completionTokens; ake.cachedTokens += cachedTokens; ake.cost += entryCost;
        if (isLaterTs(r.lastTs, ake.lastUsed)) ake.lastUsed = r.lastTs;
      } else {
        if (!stats.byApiKey["local-no-key"]) {
          stats.byApiKey["local-no-key"] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, apiKeyMasked: null, keyName: "Local (No API Key)", apiKeyKey: "local-no-key", lastUsed: r.lastTs };
        }
        const ake = stats.byApiKey["local-no-key"];
        ake.requests += n; ake.promptTokens += promptTokens; ake.completionTokens += completionTokens; ake.cachedTokens += cachedTokens; ake.cost += entryCost;
        if (isLaterTs(r.lastTs, ake.lastUsed)) ake.lastUsed = r.lastTs;
      }

      const endpoint = r.endpoint || "Unknown";
      const epKey = `${endpoint}|${r.model}|${r.provider || "unknown"}`;
      if (!stats.byEndpoint[epKey]) {
        stats.byEndpoint[epKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, endpoint, rawModel: r.model, provider: providerDisplayName, lastUsed: r.lastTs };
      }
      const epe = stats.byEndpoint[epKey];
      epe.requests += n; epe.promptTokens += promptTokens; epe.completionTokens += completionTokens; epe.cachedTokens += cachedTokens; epe.cost += entryCost;
      if (isLaterTs(r.lastTs, epe.lastUsed)) epe.lastUsed = r.lastTs;
    }

    const cacheTotals = getLiveCacheTotals(db, period, cutoff);
    stats.totalCacheReadTokens = cacheTotals.readTokens;
    stats.totalCacheCreationTokens = cacheTotals.createTokens;
    stats.cacheEfficiency = cacheRatio(cacheTotals.readTokens, cacheTotals.createTokens);

    const claudeTotals = getLiveCacheTotals(db, period, cutoff, "claude");
    stats.claudeCacheReadTokens = claudeTotals.readTokens;
    stats.claudeCacheCreationTokens = claudeTotals.createTokens;
    stats.claudeCacheEfficiency = cacheRatio(claudeTotals.readTokens, claudeTotals.createTokens);
    applyGptCacheStats(stats, db, period, cutoff);
  }

  stats.totalRequests = Object.values(stats.byProvider).reduce((sum, p) => sum + (p.requests || 0), 0);

  return stats;
}

const EPOCH_MS = "CAST(ROUND((julianday(timestamp) - 2440587.5) * 86400000) AS INTEGER)";

function hourlyTotals(db, startTime, endTime, inclusiveEnd) {
  return db.all(
    `SELECT (${EPOCH_MS} - CAST(? AS INTEGER)) / 3600000 AS idx,
            COUNT(*) AS requests, COALESCE(SUM(COALESCE(promptTokens, 0) + COALESCE(completionTokens, 0)), 0) AS tokens,
            COALESCE(SUM(cost), 0) AS cost
     FROM usageHistory
     WHERE timestamp >= ? AND ${EPOCH_MS} ${inclusiveEnd ? "<=" : "<"} ?
     GROUP BY idx`,
    [startTime, new Date(startTime).toISOString(), endTime]
  );
}

function addBucket(bucket, row) {
  bucket.tokens += row.tokens;
  bucket.cost += row.cost;
  bucket.requests += row.requests;
}

export async function getChartData(period = "7d") {
  const db = await getAdapter();
  const now = Date.now();

  if (period === "today") {
    const bucketCount = 24;
    const bucketMs = 3600000;
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const startTime = startOfDay.getTime();
    const endTime = startTime + bucketCount * bucketMs;
    const labelFn = (ts) => new Date(ts).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
    const buckets = Array.from({ length: bucketCount }, (_, i) => ({ label: labelFn(startTime + i * bucketMs), tokens: 0, cost: 0, requests: 0 }));

    for (const r of hourlyTotals(db, startTime, endTime, false)) {
      if (r.idx >= 0 && r.idx < bucketCount) addBucket(buckets[r.idx], r);
    }
    return buckets;
  }

  if (period === "24h") {
    const bucketCount = 24;
    const bucketMs = 3600000;
    const labelFn = (ts) => new Date(ts).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
    const startTime = now - bucketCount * bucketMs;
    const buckets = Array.from({ length: bucketCount }, (_, i) => ({ label: labelFn(startTime + i * bucketMs), tokens: 0, cost: 0, requests: 0 }));

    for (const r of hourlyTotals(db, startTime, now, true)) {
      if (r.idx >= 0) addBucket(buckets[Math.min(r.idx, bucketCount - 1)], r);
    }
    return buckets;
  }

  const bucketCount = period === "7d" ? 7 : period === "30d" ? 30 : 60;
  const today = new Date();
  const labelFn = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });

  const dayMap = {};
  for (const r of loadDaysInRange(db, bucketCount)) dayMap[r.dateKey] = r.day;

  return Array.from({ length: bucketCount }, (_, i) => {
    const d = new Date(today);
    d.setDate(d.getDate() - (bucketCount - 1 - i));
    const dateKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const dayData = dayMap[dateKey];
    return {
      label: labelFn(d),
      tokens: dayData ? (dayData.promptTokens || 0) + (dayData.completionTokens || 0) : 0,
      cost: dayData ? (dayData.cost || 0) : 0,
      requests: dayData ? (dayData.requests || 0) : 0,
    };
  });
}

export async function getRecentLogs(limit = 200) {
  try {
    const db = await getAdapter();
    const rows = db.all(
      `SELECT timestamp, provider, model, connectionId, promptTokens, completionTokens, status, tokens FROM usageHistory ORDER BY id DESC LIMIT ?`,
      [limit],
    );
    if (!rows.length) return [];

    const connMap = {};
    try {
      const { getProviderConnections } = await import("./connectionsRepo.js");
      const connections = await getProviderConnections({}, { clone: false });
      for (const c of connections) connMap[c.id] = c.name || c.email || "";
    } catch {}

    return rows.map((r) => {
      const ts = formatLogDate(new Date(r.timestamp));
      const p = r.provider?.toUpperCase() || "-";
      const m = r.model || "-";
      const account = connMap[r.connectionId] || (r.connectionId ? r.connectionId.slice(0, 8) : "-");
      const tk = r.tokens ? parseJson(r.tokens, {}) : {};
      const sent = r.promptTokens ?? tk.prompt_tokens ?? "-";
      const received = r.completionTokens ?? tk.completion_tokens ?? "-";
      return `${ts} | ${m} | ${p} | ${account} | ${sent} | ${received} | ${r.status || "-"}`;
    });
  } catch (e) {
    console.error("[usageRepo] getRecentLogs failed:", e.message);
    return [];
  }
}

export async function getApiKeyUsageRows(now = Date.now()) {
  const db = await getAdapter();
  const since = new Date(now - PERIOD_MS["24h"]).toISOString();
  const lastUsedRows = await db.all(
    `WITH RECURSIVE ks(k) AS (
       SELECT MIN(apiKey) FROM usageHistory WHERE apiKey IS NOT NULL AND apiKey <> ''
       UNION ALL
       SELECT (SELECT MIN(apiKey) FROM usageHistory WHERE apiKey > ks.k) FROM ks WHERE ks.k IS NOT NULL
     )
     SELECT k AS apiKey, (SELECT MAX(timestamp) FROM usageHistory WHERE apiKey = ks.k) AS lastUsed
     FROM ks WHERE k IS NOT NULL`,
  );
  if (!lastUsedRows.length) return [];
  const countRows = await db.all(
    `SELECT apiKey, COUNT(*) AS requests24h FROM usageHistory
     WHERE timestamp >= ? AND apiKey IS NOT NULL AND apiKey <> '' GROUP BY apiKey`,
    [since],
  );
  const counts = new Map(countRows.map((r) => [r.apiKey, r.requests24h]));
  return lastUsedRows.map((r) => ({ apiKey: r.apiKey, requests24h: counts.get(r.apiKey) || 0, lastUsed: r.lastUsed }));
}

export async function getConnectionUsageTotals(connectionId, sinceIso) {
  if (!connectionId || !sinceIso) return null;
  try {
    const db = await getAdapter();
    const row = db.get(
      `SELECT COUNT(*) AS requests,
              COALESCE(SUM(promptTokens), 0) AS promptTokens,
              COALESCE(SUM(completionTokens), 0) AS completionTokens,
              COALESCE(SUM(cost), 0) AS cost
         FROM usageHistory
        WHERE connectionId = ? AND timestamp >= ?`,
      [connectionId, sinceIso],
    );
    if (!row) return null;
    return {
      requests: Number(row.requests) || 0,
      promptTokens: Number(row.promptTokens) || 0,
      completionTokens: Number(row.completionTokens) || 0,
      cost: Number(row.cost) || 0,
    };
  } catch {
    return null;
  }
}

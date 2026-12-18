import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import m001 from "../../src/lib/db/migrations/001-initial.js";
import m008 from "../../src/lib/db/migrations/008-usage-event-id.js";
import { getAdapter } from "../../src/lib/db/driver.js";
import { createApiKey, deleteApiKey, flushUsageQueue, saveRequestUsage } from "../../src/lib/db/index.js";
import { __usageBuffer__, _resetLiveStatsCache, _resetUsageDailyCache, isUsageAccountingDegraded, recoverUsageRetries } from "../../src/lib/db/repos/usageRepo.js";
import { aggregateEntryToDay, emptyDay, getLocalDateKey } from "../../src/lib/db/repos/usageHelpers.js";
import { budgetWindow } from "../../src/lib/db/repos/keyBudgetRepo.js";
import { getVerifiedApiKeyRecord } from "../../src/sse/services/keyAccess.js";
import { acquireChatAdmission } from "../../src/sse/services/chatAdmission.js";
import { saveUsageStats } from "../../open-sse/handlers/chatCore/requestDetail.js";

function memoryAdapter() {
  const raw = new Database(":memory:");
  return {
    raw,
    exec(sql) { raw.exec(sql); },
    run(sql, params = []) {
      const result = raw.prepare(sql).run(...params);
      return { changes: Number(result.changes ?? 0), lastInsertRowid: Number(result.lastInsertRowid ?? 0) };
    },
    get(sql, params = []) {
      return raw.prepare(sql).get(...params) ?? null;
    },
    all(sql, params = []) {
      return raw.prepare(sql).all(...params);
    },
    close() {
      raw.close();
    },
  };
}

function snapshotLifetime(adapter) {
  return adapter.get(`SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'`);
}

function restoreLifetime(adapter, snapshot) {
  if (snapshot) {
    adapter.run(`INSERT INTO _meta(key, value) VALUES('totalRequestsLifetime', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [snapshot.value]);
  } else {
    adapter.run(`DELETE FROM _meta WHERE key = 'totalRequestsLifetime'`);
  }
}

function snapshotDay(adapter, dateKey) {
  return adapter.get(`SELECT data FROM usageDaily WHERE dateKey = ?`, [dateKey]);
}

function restoreDay(adapter, dateKey, snapshot) {
  if (snapshot) {
    adapter.run(`INSERT INTO usageDaily(dateKey, data) VALUES(?, ?) ON CONFLICT(dateKey) DO UPDATE SET data = excluded.data`, [dateKey, snapshot.data]);
  } else {
    adapter.run(`DELETE FROM usageDaily WHERE dateKey = ?`, [dateKey]);
  }
}

function cleanupModel(adapter, model) {
  const rk = adapter.get(`SELECT id FROM usageRollupKey WHERE model = ?`, [model]);
  if (rk) {
    adapter.run(`DELETE FROM usageRollup WHERE keyId = ?`, [rk.id]);
    adapter.run(`DELETE FROM usageRollupKey WHERE id = ?`, [rk.id]);
  }
  adapter.run(`DELETE FROM usageHistory WHERE model = ?`, [model]);
}

async function waitForBuffered(initialSize, expected) {
  for (let i = 0; i < 400; i++) {
    if (__usageBuffer__.size() >= initialSize + expected) return;
    await Bun.sleep(5);
  }
  throw new Error(`usage buffer did not reach ${initialSize + expected}`);
}

describe("usage accounting migration", () => {
  it("adds unique event IDs without rebuilding or replacing prior daily totals", () => {
    const adapter = memoryAdapter();
    try {
      adapter.run(`CREATE TABLE usageHistory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        provider TEXT,
        model TEXT,
        connectionId TEXT,
        apiKey TEXT,
        endpoint TEXT,
        promptTokens INTEGER DEFAULT 0,
        completionTokens INTEGER DEFAULT 0,
        cost REAL DEFAULT 0,
        status TEXT,
        tokens TEXT,
        meta TEXT,
        latencyMs INTEGER,
        ttftMs INTEGER,
        errorText TEXT
      )`);
      adapter.run(`CREATE TABLE usageDaily (dateKey TEXT PRIMARY KEY, data TEXT NOT NULL)`);
      const ts = "2026-02-03T10:00:00.000Z";
      const dateKey = getLocalDateKey(ts);
      const otherDateKey = getLocalDateKey("2026-02-04T10:00:00.000Z");
      const priorDay = JSON.stringify({ requests: 99, promptTokens: 999, customMarker: "keep" });
      adapter.run(`INSERT INTO usageDaily(dateKey, data) VALUES(?, ?)`, [dateKey, priorDay]);
      adapter.run(`INSERT INTO usageDaily(dateKey, data) VALUES(?, ?)`, [otherDateKey, "null"]);
      for (const prompt of [10, 15]) {
        adapter.run(
          `INSERT INTO usageHistory(timestamp, provider, model, promptTokens, completionTokens, cost, status, tokens, meta) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [ts, "audit-provider", "audit-model", prompt, 5, 0.1, "ok", JSON.stringify({ prompt_tokens: prompt, completion_tokens: 5 }), "{}"]
        );
      }
      const missingDateKey = getLocalDateKey("2026-02-05T10:00:00.000Z");
      m008.up(adapter);
      m008.up(adapter);
      const rows = adapter.all(`SELECT dateKey, data FROM usageDaily ORDER BY dateKey`);
      expect(rows).toEqual([
        { dateKey, data: priorDay },
        { dateKey: otherDateKey, data: "null" },
      ]);
      expect(adapter.get(`SELECT data FROM usageDaily WHERE dateKey = ?`, [missingDateKey])).toBeNull();
      expect(adapter.all(`SELECT id FROM usageHistory ORDER BY id`)).toHaveLength(2);
      expect(adapter.all(`SELECT eventId FROM usageHistory`)).toEqual([{ eventId: null }, { eventId: null }]);
      adapter.run(`UPDATE usageHistory SET eventId = 'same-event' WHERE id = 1`);
      expect(() => adapter.run(`UPDATE usageHistory SET eventId = 'same-event' WHERE id = 2`)).toThrow();
    } finally {
      adapter.close();
    }
  });

  it("upgrades an unversioned usageHistory through 001 and 008 without index failure", () => {
    const adapter = memoryAdapter();
    try {
      adapter.run(`CREATE TABLE usageHistory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        provider TEXT,
        model TEXT,
        connectionId TEXT,
        apiKey TEXT,
        endpoint TEXT,
        promptTokens INTEGER DEFAULT 0,
        completionTokens INTEGER DEFAULT 0,
        cost REAL DEFAULT 0,
        status TEXT,
        tokens TEXT,
        meta TEXT,
        latencyMs INTEGER,
        ttftMs INTEGER,
        errorText TEXT
      )`);
      adapter.run(
        `INSERT INTO usageHistory(timestamp, provider, model, promptTokens, completionTokens, cost, status, tokens, meta) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ["2026-02-03T10:00:00.000Z", "audit-provider", "audit-model", 10, 5, 0.1, "ok", "{}", "{}"]
      );
      m001.up(adapter);
      m008.up(adapter);
      const index = adapter.get(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_uh_eventId'`);
      expect(index?.name).toBe("idx_uh_eventId");
      expect(adapter.all(`SELECT id, eventId FROM usageHistory`)).toEqual([{ id: 1, eventId: null }]);
    } finally {
      adapter.close();
    }
  });
});

describe("usage accounting writes", () => {
  it("refuses disabled, replaced and deleted keys even with a populated lookup cache", async () => {
    const adapter = await getAdapter();
    const key = await createApiKey(`audit-identity-${crypto.randomUUID()}`, "audit-machine");
    try {
      expect((await getVerifiedApiKeyRecord(key.key)).id).toBe(key.id);
      adapter.run(`UPDATE apiKeys SET isActive = 0 WHERE id = ?`, [key.id]);
      expect(await getVerifiedApiKeyRecord(key.key)).toBeNull();
      adapter.run(`UPDATE apiKeys SET isActive = 1, key = ? WHERE id = ?`, [crypto.randomUUID(), key.id]);
      expect(await getVerifiedApiKeyRecord(key.key)).toBeNull();
      adapter.run(`DELETE FROM apiKeys WHERE id = ?`, [key.id]);
      expect(await getVerifiedApiKeyRecord(key.key)).toBeNull();
    } finally {
      await deleteApiKey(key.id);
    }
  });

  it("keeps distinct same-ms events, deduplicates replays, persists spend and daily once", async () => {
    const adapter = await getAdapter();
    const model = `audit-${crypto.randomUUID()}`;
    const key = await createApiKey(model, "audit-machine");
    const ts = "2099-03-04T05:06:07.000Z";
    const dateKey = getLocalDateKey(ts);
    const lifetime = snapshotLifetime(adapter);
    const priorDay = snapshotDay(adapter, dateKey);
    const base = {
      provider: "audit-provider",
      model,
      connectionId: "audit-conn",
      apiKey: key.key,
      endpoint: "/v1/chat",
      timestamp: ts,
      tokens: { prompt_tokens: 10, completion_tokens: 5 },
      status: "ok",
    };
    try {
      await Promise.all([
        saveRequestUsage({ ...base, eventId: "event-a" }),
        saveRequestUsage({ ...base, eventId: "event-b" }),
        saveRequestUsage({ ...base, eventId: "event-a" }),
      ]);
      await flushUsageQueue({ drainAll: true, force: true });
      const rows = adapter.all(`SELECT eventId FROM usageHistory WHERE model = ?`, [model]);
      expect(rows.map((row) => row.eventId).sort()).toEqual(["event-a", "event-b"]);
      const day = JSON.parse(adapter.get(`SELECT data FROM usageDaily WHERE dateKey = ?`, [dateKey]).data);
      expect(day.requests).toBe(2);
      expect(day.promptTokens).toBe(20);
      expect(day.completionTokens).toBe(10);
      const spend = adapter.get(
        `SELECT tokens, cost FROM apiKeyBudgetSpend WHERE keyId = ? AND window = ?`,
        [key.id, budgetWindow("day", Date.parse(ts))]
      );
      expect(spend.tokens).toBe(30);
      expect(spend.cost).toBeCloseTo(0);
    } finally {
      cleanupModel(adapter, model);
      restoreDay(adapter, dateKey, priorDay);
      adapter.run(`DELETE FROM apiKeyBudgetSpend WHERE keyId = ?`, [key.id]);
      restoreLifetime(adapter, lifetime);
      await deleteApiKey(key.id);
      _resetUsageDailyCache();
      _resetLiveStatsCache();
    }
  });

  it("backs off failed attempts, preserves the event past three retries and writes once", async () => {
    const adapter = await getAdapter();
    const model = `audit-retry-${crypto.randomUUID()}`;
    const trigger = `audit_fail_${crypto.randomUUID().replaceAll("-", "_")}`;
    const key = await createApiKey(model, "audit-machine");
    const access = { keyId: key.id, limit: { type: "tokens", value: 1, reset: "never" } };
    const { lease } = acquireChatAdmission(access);
    const attempt = lease.createAttempt();
    const eventId = attempt.eventId;
    const ts = new Date().toISOString();
    const dateKey = getLocalDateKey(ts);
    const lifetime = snapshotLifetime(adapter);
    const priorDay = snapshotDay(adapter, dateKey);
    let pending;
    try {
      adapter.run(`CREATE TRIGGER ${trigger} BEFORE INSERT ON usageHistory WHEN NEW.model = '${model}' BEGIN SELECT RAISE(ABORT, 'transient'); END`);
      const initialSize = __usageBuffer__.size();
      pending = saveUsageStats({
        accountingAttempt: attempt,
        silent: true,
        provider: "audit-provider",
        model,
        tokens: { prompt_tokens: 1, completion_tokens: 1 },
      });
      lease.finish();
      expect(acquireChatAdmission(access).response.status).toBe(429);
      await waitForBuffered(initialSize, 1);
      for (let i = 0; i < 4; i++) {
        await expect(flushUsageQueue({ drainAll: false, force: true })).rejects.toThrow();
        expect(isUsageAccountingDegraded()).toBe(true);
        expect(acquireChatAdmission(access).response.status).toBe(503);
      }
      expect(await flushUsageQueue({ drainAll: false })).toBe(false);
      const journal = adapter.get("SELECT data FROM usageRetry WHERE eventId = ?", [eventId]);
      expect(JSON.parse(journal.data).budgetKeyId).toBe(key.id);
      expect(journal.data).not.toContain(key.key);
      expect(adapter.all(`SELECT id FROM usageHistory WHERE model = ?`, [model])).toHaveLength(0);
      adapter.run(`DROP TRIGGER ${trigger}`);
      await expect(flushUsageQueue({ drainAll: true, force: true })).resolves.toBe(true);
      await expect(pending).resolves.toBe(true);
      await lease.released;
      expect(adapter.get("SELECT data FROM usageRetry WHERE eventId = ?", [eventId])).toBeNull();
      adapter.run("INSERT INTO usageRetry(eventId, data) VALUES(?, ?)", [eventId, journal.data]);
      await recoverUsageRetries();
      expect(adapter.get("SELECT data FROM usageRetry WHERE eventId = ?", [eventId])).toBeNull();
      expect(adapter.get(`SELECT tokens FROM apiKeyBudgetSpend WHERE keyId = ? AND window = ?`, [key.id, budgetWindow("day", Date.parse(ts))]).tokens).toBe(2);
      expect(isUsageAccountingDegraded()).toBe(false);
      expect(adapter.all(`SELECT eventId FROM usageHistory WHERE model = ?`, [model])).toEqual([{ eventId }]);
    } finally {
      adapter.run(`DROP TRIGGER IF EXISTS ${trigger}`);
      adapter.run(`DELETE FROM apiKeyBudgetSpend WHERE keyId = ?`, [key.id]);
      await deleteApiKey(key.id);
      cleanupModel(adapter, model);
      restoreDay(adapter, dateKey, priorDay);
      restoreLifetime(adapter, lifetime);
      _resetUsageDailyCache();
      _resetLiveStatsCache();
    }
  });

  it("isolates a poisoned event so healthy events in the same batch persist", async () => {
    const adapter = await getAdapter();
    const badModel = `audit-bad-${crypto.randomUUID()}`;
    const goodModel = `audit-good-${crypto.randomUUID()}`;
    const trigger = `audit_isolate_${crypto.randomUUID().replaceAll("-", "_")}`;
    const ts = "2099-05-06T05:06:07.000Z";
    const dateKey = getLocalDateKey(ts);
    const lifetime = snapshotLifetime(adapter);
    const priorDay = snapshotDay(adapter, dateKey);
    let badPending;
    let goodPending;
    try {
      adapter.run(`CREATE TRIGGER ${trigger} BEFORE INSERT ON usageHistory WHEN NEW.model = '${badModel}' BEGIN SELECT RAISE(ABORT, 'poison'); END`);
      const initialSize = __usageBuffer__.size();
      badPending = saveRequestUsage({
        eventId: `bad-${crypto.randomUUID()}`,
        provider: "audit-provider",
        model: badModel,
        timestamp: ts,
        tokens: { prompt_tokens: 1, completion_tokens: 1 },
      });
      goodPending = saveRequestUsage({
        eventId: `good-${crypto.randomUUID()}`,
        provider: "audit-provider",
        model: goodModel,
        timestamp: ts,
        tokens: { prompt_tokens: 2, completion_tokens: 2 },
      });
      await waitForBuffered(initialSize, 2);
      await expect(flushUsageQueue({ drainAll: false, force: true })).rejects.toThrow();
      expect(adapter.all(`SELECT id FROM usageHistory WHERE model = ?`, [goodModel])).toHaveLength(1);
      expect(adapter.all(`SELECT id FROM usageHistory WHERE model = ?`, [badModel])).toHaveLength(0);
      expect(isUsageAccountingDegraded()).toBe(true);
      await expect(goodPending).resolves.toBe(true);
      adapter.run(`DROP TRIGGER ${trigger}`);
      await expect(flushUsageQueue({ drainAll: true, force: true })).resolves.toBe(true);
      await expect(badPending).resolves.toBe(true);
      expect(isUsageAccountingDegraded()).toBe(false);
      expect(adapter.all(`SELECT id FROM usageHistory WHERE model = ?`, [badModel])).toHaveLength(1);
    } finally {
      adapter.run(`DROP TRIGGER IF EXISTS ${trigger}`);
      cleanupModel(adapter, badModel);
      cleanupModel(adapter, goodModel);
      restoreDay(adapter, dateKey, priorDay);
      restoreLifetime(adapter, lifetime);
      _resetUsageDailyCache();
      _resetLiveStatsCache();
    }
  });

  it("quarantines a null daily total without rolling back history", async () => {
    const adapter = await getAdapter();
    const model = `audit-null-day-${crypto.randomUUID()}`;
    const eventId = `null-day-${crypto.randomUUID()}`;
    const ts = "2099-07-08T05:06:07.000Z";
    const dateKey = getLocalDateKey(ts);
    const lifetime = snapshotLifetime(adapter);
    const priorDay = snapshotDay(adapter, dateKey);
    try {
      adapter.run(
        `INSERT INTO usageDaily(dateKey, data) VALUES(?, ?) ON CONFLICT(dateKey) DO UPDATE SET data = excluded.data`,
        [dateKey, "null"]
      );
      _resetUsageDailyCache();
      await saveRequestUsage({
        eventId,
        provider: "audit-provider",
        model,
        timestamp: ts,
        tokens: { prompt_tokens: 2, completion_tokens: 1 },
      });
      await flushUsageQueue({ drainAll: true, force: true });
      expect(adapter.all(`SELECT eventId FROM usageHistory WHERE model = ?`, [model])).toEqual([{ eventId }]);
      const day = JSON.parse(adapter.get(`SELECT data FROM usageDaily WHERE dateKey = ?`, [dateKey]).data);
      expect(day.requests).toBe(1);
      expect(day.promptTokens).toBe(2);
      const quarantined = adapter.get(`SELECT data FROM usageDailyQuarantine WHERE dateKey = ?`, [dateKey]);
      expect(quarantined?.data).toBe("null");
    } finally {
      adapter.run(`DELETE FROM usageDailyQuarantine WHERE dateKey = ?`, [dateKey]);
      cleanupModel(adapter, model);
      restoreDay(adapter, dateKey, priorDay);
      restoreLifetime(adapter, lifetime);
      _resetUsageDailyCache();
      _resetLiveStatsCache();
    }
  });

  it("persists a healthy event while another event waits for retry", async () => {
    const adapter = await getAdapter();
    const badModel = `audit-retry-bad-${crypto.randomUUID()}`;
    const goodModel = `audit-retry-good-${crypto.randomUUID()}`;
    const trigger = `audit_retry_iso_${crypto.randomUUID().replaceAll("-", "_")}`;
    const ts = "2099-08-09T05:06:07.000Z";
    const dateKey = getLocalDateKey(ts);
    const lifetime = snapshotLifetime(adapter);
    const priorDay = snapshotDay(adapter, dateKey);
    let badPending;
    let goodPending;
    try {
      adapter.run(`CREATE TRIGGER ${trigger} BEFORE INSERT ON usageHistory WHEN NEW.model = '${badModel}' BEGIN SELECT RAISE(ABORT, 'transient'); END`);
      const initialSize = __usageBuffer__.size();
      badPending = saveRequestUsage({
        eventId: `retry-bad-${crypto.randomUUID()}`,
        provider: "audit-provider",
        model: badModel,
        timestamp: ts,
        tokens: { prompt_tokens: 1, completion_tokens: 1 },
      });
      await waitForBuffered(initialSize, 1);
      await expect(flushUsageQueue({ drainAll: false, force: true })).rejects.toThrow();
      expect(isUsageAccountingDegraded()).toBe(true);
      goodPending = saveRequestUsage({
        eventId: `retry-good-${crypto.randomUUID()}`,
        provider: "audit-provider",
        model: goodModel,
        timestamp: ts,
        tokens: { prompt_tokens: 2, completion_tokens: 2 },
      });
      await waitForBuffered(initialSize, 2);
      await expect(flushUsageQueue({ drainAll: false })).resolves.toBe(false);
      await expect(goodPending).resolves.toBe(true);
      expect(adapter.all(`SELECT id FROM usageHistory WHERE model = ?`, [goodModel])).toHaveLength(1);
      expect(isUsageAccountingDegraded()).toBe(true);
      adapter.run(`DROP TRIGGER ${trigger}`);
      await expect(flushUsageQueue({ drainAll: true, force: true })).resolves.toBe(true);
      await expect(badPending).resolves.toBe(true);
      expect(isUsageAccountingDegraded()).toBe(false);
    } finally {
      adapter.run(`DROP TRIGGER IF EXISTS ${trigger}`);
      cleanupModel(adapter, badModel);
      cleanupModel(adapter, goodModel);
      restoreDay(adapter, dateKey, priorDay);
      restoreLifetime(adapter, lifetime);
      _resetUsageDailyCache();
      _resetLiveStatsCache();
    }
  });

  it("carries an explicit admitted key ID into budget spend", async () => {
    const adapter = await getAdapter();
    const model = `audit-key-${crypto.randomUUID()}`;
    const key = await createApiKey(model, "audit-machine");
    const ts = "2099-06-07T05:06:07.000Z";
    const dateKey = getLocalDateKey(ts);
    const lifetime = snapshotLifetime(adapter);
    const priorDay = snapshotDay(adapter, dateKey);
    try {
      await saveRequestUsage({
        eventId: `key-${crypto.randomUUID()}`,
        keyId: key.id,
        provider: "audit-provider",
        model,
        timestamp: ts,
        tokens: { prompt_tokens: 4, completion_tokens: 3 },
      });
      await flushUsageQueue({ drainAll: true, force: true });
      const spend = adapter.get(
        `SELECT tokens FROM apiKeyBudgetSpend WHERE keyId = ? AND window = ?`,
        [key.id, budgetWindow("day", Date.parse(ts))]
      );
      expect(spend.tokens).toBe(7);
    } finally {
      cleanupModel(adapter, model);
      restoreDay(adapter, dateKey, priorDay);
      adapter.run(`DELETE FROM apiKeyBudgetSpend WHERE keyId = ?`, [key.id]);
      restoreLifetime(adapter, lifetime);
      await deleteApiKey(key.id);
      _resetUsageDailyCache();
      _resetLiveStatsCache();
    }
  });
});

describe("usage accounting daily aggregation", () => {
  propTest(
    "two same-millisecond identical entries add independently",
    property(gen.int({ min: 0, max: 100000 }), gen.int({ min: 0, max: 100000 }), (prompt, completion) => {
      const day = emptyDay();
      const entry = {
        timestamp: "2026-03-04T05:06:07.000Z",
        provider: "audit-provider",
        model: "audit-model",
        tokens: { prompt_tokens: prompt, completion_tokens: completion },
        cost: 0.25,
      };
      aggregateEntryToDay(day, { ...entry, eventId: "a" });
      aggregateEntryToDay(day, { ...entry, eventId: "b" });
      expect(day.requests).toBe(2);
      expect(day.promptTokens).toBe(prompt * 2);
      expect(day.completionTokens).toBe(completion * 2);
      expect(day.cost).toBeCloseTo(0.5);
    })
  );
});

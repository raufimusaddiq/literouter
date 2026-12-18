import { describe, expect, it } from "bun:test";
import { getAdapter } from "../../src/lib/db/driver.js";
import { createApiKey, deleteApiKey } from "../../src/lib/db/index.js";
import { _resetLiveStatsCache, _resetUsageDailyCache, isUsageAccountingDegraded, recoverUsageRetries } from "../../src/lib/db/repos/usageRepo.js";
import { getLocalDateKey } from "../../src/lib/db/repos/usageHelpers.js";
import { budgetWindow } from "../../src/lib/db/repos/keyBudgetRepo.js";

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

describe("usage retry recovery hardening", () => {
  it("isolates malformed rows, keeps them retained and fails closed only for their key", async () => {
    const adapter = await getAdapter();
    const tag = crypto.randomUUID();
    const model = `review-recovery-${tag}`;
    const ts = "2099-09-10T05:06:07.000Z";
    const dateKey = getLocalDateKey(ts);
    const lifetime = snapshotLifetime(adapter);
    const priorDay = snapshotDay(adapter, dateKey);
    const goodKey = await createApiKey(`review-good-${tag}`, "review");
    const badKey = await createApiKey(`review-bad-${tag}`, "review");
    const goodEvent = `review-good-event-${tag}`;
    const badJsonEvent = `review-bad-json-${tag}`;
    const mismatchEvent = `review-mismatch-${tag}`;
    try {
      adapter.run("INSERT INTO usageRetry(eventId, data) VALUES(?, ?)", [
        badJsonEvent,
        `{"eventId":"${badJsonEvent}","budgetKeyId":"${badKey.id}","timestamp":"${ts}"`,
      ]);
      adapter.run("INSERT INTO usageRetry(eventId, data) VALUES(?, ?)", [
        mismatchEvent,
        JSON.stringify({
          eventId: `other-${tag}`,
          timestamp: ts,
          provider: "review-provider",
          model,
          tokens: { prompt_tokens: 1, completion_tokens: 1 },
          cost: 0,
          status: "ok",
          budgetKeyId: badKey.id,
        }),
      ]);
      adapter.run("INSERT INTO usageRetry(eventId, data) VALUES(?, ?)", [
        goodEvent,
        JSON.stringify({
          eventId: goodEvent,
          timestamp: ts,
          provider: "review-provider",
          model,
          tokens: { prompt_tokens: 3, completion_tokens: 2 },
          cost: 0,
          status: "ok",
          budgetKeyId: goodKey.id,
          pricingPending: false,
        }),
      ]);
      await recoverUsageRetries();
      expect(globalThis._usageWriteBuffer.recoveryBlocked).toBe(false);
      expect(adapter.get("SELECT data FROM usageRetry WHERE eventId = ?", [goodEvent])).toBeNull();
      expect(adapter.get("SELECT data FROM usageRetry WHERE eventId = ?", [badJsonEvent])).not.toBeNull();
      expect(adapter.get("SELECT data FROM usageRetry WHERE eventId = ?", [mismatchEvent])).not.toBeNull();
      expect(adapter.all("SELECT eventId FROM usageHistory WHERE model = ?", [model])).toEqual([{ eventId: goodEvent }]);
      expect(isUsageAccountingDegraded(badKey.id)).toBe(true);
      expect(isUsageAccountingDegraded(goodKey.id)).toBe(false);
      await recoverUsageRetries();
      expect(adapter.all("SELECT eventId FROM usageHistory WHERE model = ?", [model])).toEqual([{ eventId: goodEvent }]);
      const spend = adapter.get(
        `SELECT tokens FROM apiKeyBudgetSpend WHERE keyId = ? AND window = ?`,
        [goodKey.id, budgetWindow("day", Date.parse(ts))]
      );
      expect(spend.tokens).toBe(5);
      for (const id of [badJsonEvent, mismatchEvent]) {
        const repaired = { eventId: id, budgetKeyId: badKey.id, timestamp: ts, provider: "review-provider", model, tokens: { prompt_tokens: 1 }, cost: 0 };
        adapter.run("UPDATE usageRetry SET data = ? WHERE eventId = ?", [JSON.stringify(repaired), id]);
        await recoverUsageRetries();
        expect(isUsageAccountingDegraded(badKey.id)).toBe(id === badJsonEvent);
      }
    } finally {
      adapter.run(`DELETE FROM usageRetry WHERE eventId IN (?, ?, ?)`, [goodEvent, badJsonEvent, mismatchEvent]);
      adapter.run(`DELETE FROM apiKeyBudgetSpend WHERE keyId IN (?, ?)`, [goodKey.id, badKey.id]);
      cleanupModel(adapter, model);
      restoreDay(adapter, dateKey, priorDay);
      restoreLifetime(adapter, lifetime);
      await deleteApiKey(goodKey.id);
      await deleteApiKey(badKey.id);
      _resetUsageDailyCache();
      _resetLiveStatsCache();
    }
  });

  it("clears recoveryBlocked when reading retry rows throws", async () => {
    const adapter = await getAdapter();
    const originalAll = adapter.all;
    adapter.all = (sql, params) => {
      if (String(sql).includes("FROM usageRetry")) throw new Error("retry read failed");
      return originalAll.call(adapter, sql, params);
    };
    try {
      await expect(recoverUsageRetries()).rejects.toThrow("retry read failed");
      expect(globalThis._usageWriteBuffer.recoveryBlocked).toBe(false);
    } finally {
      adapter.all = originalAll;
    }
  });
});

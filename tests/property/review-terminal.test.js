import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { getAdapter } from "../../src/lib/db/driver.js";
import { createApiKey, deleteApiKey, flushUsageQueue, saveRequestUsage } from "../../src/lib/db/index.js";
import { clearBudgetSpend, getBudgetSpend } from "../../src/lib/db/repos/keyBudgetRepo.js";
import { __usageBuffer__, _resetLiveStatsCache, _resetUsageDailyCache, isUsageAccountingDegraded, recoverUsageRetries } from "../../src/lib/db/repos/usageRepo.js";
import { getLocalDateKey } from "../../src/lib/db/repos/usageHelpers.js";
import { acquireChatAdmission } from "../../src/sse/services/chatAdmission.js";

function cleanupModel(adapter, model) {
  const rk = adapter.get(`SELECT id FROM usageRollupKey WHERE model = ?`, [model]);
  if (rk) {
    adapter.run(`DELETE FROM usageRollup WHERE keyId = ?`, [rk.id]);
    adapter.run(`DELETE FROM usageRollupKey WHERE id = ?`, [rk.id]);
  }
  adapter.run(`DELETE FROM usageHistory WHERE model = ?`, [model]);
}

describe("terminal usage failures", () => {
  it("drops an unknown key without growing the queue or blocking other keys", async () => {
    const adapter = await getAdapter();
    const eventId = `unknown-${randomUUID()}`;
    const model = `review-unknown-${randomUUID()}`;
    const initialSize = __usageBuffer__.size();
    let settled;
    try {
      const pending = saveRequestUsage({
        eventId,
        provider: "audit-provider",
        model,
        timestamp: "2099-11-12T05:06:07.000Z",
        apiKey: `lr-unknown-${randomUUID()}`,
        tokens: { prompt_tokens: 1, completion_tokens: 1 },
      });
      settled = pending.then(() => ({ ok: true }), (error) => error);
      await expect(flushUsageQueue({ drainAll: true, force: true })).resolves.toBe(true);
      const error = await settled;
      expect(error?.code).toBe("USAGE_KEY_MISSING");
      expect(__usageBuffer__.size()).toBe(initialSize);
      expect(isUsageAccountingDegraded()).toBe(false);
      expect(adapter.get(`SELECT data FROM usageRetry WHERE eventId = ?`, [eventId])).toBeNull();
      const access = {
        keyId: `other-${randomUUID()}`,
        keyName: "other",
        budget: { period: "day", maxTokens: 100, maxCost: null },
        limit: null,
      };
      const admission = acquireChatAdmission(access, {});
      expect(admission.ok).toBe(true);
      await admission.lease.finish({ waitAccounting: false });
    } finally {
      adapter.run(`DELETE FROM usageRetry WHERE eventId = ?`, [eventId]);
      cleanupModel(adapter, model);
    }
  });

  it("bounds retries for a persistent bad charge while keeping durable recovery and single spend", async () => {
    const adapter = await getAdapter();
    const model = `review-poison-${randomUUID()}`;
    const eventId = `poison-${randomUUID()}`;
    const trigger = `review_poison_${randomUUID().replaceAll("-", "_")}`;
    const ts = "2099-11-13T05:06:07.000Z";
    const dateKey = getLocalDateKey(ts);
    const lifetime = adapter.get(`SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'`);
    const priorDay = adapter.get(`SELECT data FROM usageDaily WHERE dateKey = ?`, [dateKey]);
    const key = await createApiKey(model, "review-machine");
    const initialSize = __usageBuffer__.size();
    let outcome;
    try {
      adapter.run(`CREATE TRIGGER ${trigger} BEFORE INSERT ON usageHistory WHEN NEW.model = '${model}' BEGIN SELECT RAISE(ABORT, 'poison'); END`);
      const pending = saveRequestUsage({
        eventId,
        keyId: key.id,
        apiKey: key.key,
        provider: "audit-provider",
        model,
        timestamp: ts,
        tokens: { prompt_tokens: 1, completion_tokens: 1 },
      });
      outcome = pending.then(() => ({ ok: true }), (error) => error);
      for (let i = 0; i < 400 && __usageBuffer__.size() === initialSize; i++) await Bun.sleep(5);
      expect(__usageBuffer__.size()).toBeGreaterThan(initialSize);
      for (let i = 0; i < 20 && __usageBuffer__.size() > initialSize; i++) {
        await flushUsageQueue({ drainAll: false, force: true }).catch(() => {});
      }
      expect(__usageBuffer__.size()).toBe(initialSize);
      expect((await outcome)?.message).toContain("poison");
      expect(adapter.all(`SELECT id FROM usageHistory WHERE model = ?`, [model])).toHaveLength(0);
      expect(isUsageAccountingDegraded(key.id)).toBe(true);
      expect(isUsageAccountingDegraded("unrelated")).toBe(false);
      expect((await getBudgetSpend(key.id, "day", Date.parse(ts))).tokens).toBe(0);
      const journal = adapter.get(`SELECT data FROM usageRetry WHERE eventId = ?`, [eventId]);
      expect(JSON.parse(journal.data).budgetKeyId).toBe(key.id);
      expect(journal.data).not.toContain(key.key);
      adapter.run(`DROP TRIGGER ${trigger}`);
      await recoverUsageRetries();
      expect(adapter.get(`SELECT data FROM usageRetry WHERE eventId = ?`, [eventId])).toBeNull();
      expect(adapter.all(`SELECT eventId FROM usageHistory WHERE model = ?`, [model])).toEqual([{ eventId }]);
      expect((await getBudgetSpend(key.id, "day", Date.parse(ts))).tokens).toBe(2);
      expect(adapter.get(`SELECT tokens FROM apiKeyBudgetSpend WHERE keyId = ?`, [key.id]).tokens).toBe(2);
      expect(isUsageAccountingDegraded(key.id)).toBe(false);
    } finally {
      adapter.run(`DROP TRIGGER IF EXISTS ${trigger}`);
      adapter.run(`DELETE FROM usageRetry WHERE eventId = ?`, [eventId]);
      clearBudgetSpend(key.id);
      adapter.run(`DELETE FROM apiKeyBudgetSpend WHERE keyId = ?`, [key.id]);
      cleanupModel(adapter, model);
      if (priorDay) adapter.run(`INSERT INTO usageDaily(dateKey, data) VALUES(?, ?) ON CONFLICT(dateKey) DO UPDATE SET data = excluded.data`, [dateKey, priorDay.data]);
      else adapter.run(`DELETE FROM usageDaily WHERE dateKey = ?`, [dateKey]);
      if (lifetime) adapter.run(`INSERT INTO _meta(key, value) VALUES('totalRequestsLifetime', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [lifetime.value]);
      else adapter.run(`DELETE FROM _meta WHERE key = 'totalRequestsLifetime'`);
      await deleteApiKey(key.id);
      _resetUsageDailyCache();
      _resetLiveStatsCache();
    }
  });

  it("automatically reconciles an exhausted journaled charge without blocking unrelated keys", async () => {
    const adapter = await getAdapter();
    const model = `review-auto-${randomUUID()}`;
    const eventId = `auto-${randomUUID()}`;
    const trigger = `review_auto_${randomUUID().replaceAll("-", "_")}`;
    const ts = "2099-11-14T05:06:07.000Z";
    const dateKey = getLocalDateKey(ts);
    const lifetime = adapter.get(`SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'`);
    const priorDay = adapter.get(`SELECT data FROM usageDaily WHERE dateKey = ?`, [dateKey]);
    const key = await createApiKey(model, "review-machine");
    const initialSize = __usageBuffer__.size();
    const buffer = globalThis._usageWriteBuffer;
    const priorDelay = buffer.recoveryDelayMs;
    const deferred = { entry: { eventId: randomUUID() }, attempts: 1, retryAfter: Date.now() + 60000 };
    buffer.recoveryDelayMs = 100;
    let outcome;
    try {
      adapter.run(`CREATE TRIGGER ${trigger} BEFORE INSERT ON usageHistory WHEN NEW.model = '${model}' BEGIN SELECT RAISE(ABORT, 'poison'); END`);
      const pending = saveRequestUsage({
        eventId,
        keyId: key.id,
        apiKey: key.key,
        provider: "audit-provider",
        model,
        timestamp: ts,
        tokens: { prompt_tokens: 1, completion_tokens: 1 },
      });
      outcome = pending.then(() => ({ ok: true }), (error) => error);
      for (let i = 0; i < 400 && __usageBuffer__.size() === initialSize; i++) await Bun.sleep(5);
      expect(__usageBuffer__.size()).toBeGreaterThan(initialSize);
      for (let i = 0; i < 20 && __usageBuffer__.size() > initialSize; i++) {
        await flushUsageQueue({ drainAll: false, force: true }).catch(() => {});
      }
      expect(__usageBuffer__.size()).toBe(initialSize);
      expect((await outcome)?.message).toContain("poison");
      expect(isUsageAccountingDegraded(key.id)).toBe(true);
      expect(isUsageAccountingDegraded("unrelated")).toBe(false);
      expect(buffer.recoveryEvents.has(eventId)).toBe(true);
      expect(buffer.recoveryTimer).not.toBeNull();
      const unrelated = acquireChatAdmission({
        keyId: `other-${randomUUID()}`,
        keyName: "other",
        budget: { period: "day", maxTokens: 100, maxCost: null },
        limit: null,
      }, {});
      expect(unrelated.ok).toBe(true);
      await unrelated.lease.finish({ waitAccounting: false });
      expect(adapter.get(`SELECT data FROM usageRetry WHERE eventId = ?`, [eventId])).not.toBeNull();
      buffer.items.push(deferred);
      for (let i = 0; i < 200 && (!buffer.recoveryAttempts || buffer.recoveryPromise); i++) await Bun.sleep(5);
      expect(buffer.recoveryAttempts).toBeGreaterThan(0);
      expect(buffer.recoveryTimer).not.toBeNull();
      expect(buffer.items.some((item) => item.entry.eventId === eventId)).toBe(false);
      expect(isUsageAccountingDegraded(key.id)).toBe(true);
      expect(adapter.get(`SELECT data FROM usageRetry WHERE eventId = ?`, [eventId])).not.toBeNull();
      adapter.run(`DROP TRIGGER ${trigger}`);
      let recovered = false;
      for (let i = 0; i < 400; i++) {
        if (!isUsageAccountingDegraded(key.id) && adapter.get(`SELECT data FROM usageRetry WHERE eventId = ?`, [eventId]) === null) {
          recovered = true;
          break;
        }
        await Bun.sleep(5);
      }
      expect(recovered).toBe(true);
      expect(buffer.items.includes(deferred)).toBe(true);
      expect(deferred.attempts).toBe(1);
      expect(adapter.all(`SELECT eventId FROM usageHistory WHERE model = ?`, [model])).toEqual([{ eventId }]);
      expect((await getBudgetSpend(key.id, "day", Date.parse(ts))).tokens).toBe(2);
      expect(adapter.get(`SELECT tokens FROM apiKeyBudgetSpend WHERE keyId = ?`, [key.id]).tokens).toBe(2);
      expect(isUsageAccountingDegraded(key.id)).toBe(false);
      expect(isUsageAccountingDegraded("unrelated")).toBe(false);
      expect(buffer.recoveryEvents.size).toBe(0);
      expect(buffer.recoveryTimer).toBeNull();
      expect(buffer.recoveryAttempts).toBe(0);
      expect(buffer.recoveryBlocked).toBeFalsy();
    } finally {
      adapter.run(`DROP TRIGGER IF EXISTS ${trigger}`);
      adapter.run(`DELETE FROM usageRetry WHERE eventId = ?`, [eventId]);
      const index = buffer.items.indexOf(deferred);
      if (index !== -1) buffer.items.splice(index, 1);
      if (!buffer.items.length && buffer.timer) {
        clearTimeout(buffer.timer);
        buffer.timer = null;
        buffer.timerDueAt = 0;
      }
      buffer.recoveryEvents.delete(eventId);
      if (!buffer.recoveryEvents.size) {
        clearTimeout(buffer.recoveryTimer);
        buffer.recoveryTimer = null;
        buffer.recoveryAttempts = 0;
      }
      if (priorDelay === undefined) delete buffer.recoveryDelayMs;
      else buffer.recoveryDelayMs = priorDelay;
      clearBudgetSpend(key.id);
      adapter.run(`DELETE FROM apiKeyBudgetSpend WHERE keyId = ?`, [key.id]);
      cleanupModel(adapter, model);
      if (priorDay) adapter.run(`INSERT INTO usageDaily(dateKey, data) VALUES(?, ?) ON CONFLICT(dateKey) DO UPDATE SET data = excluded.data`, [dateKey, priorDay.data]);
      else adapter.run(`DELETE FROM usageDaily WHERE dateKey = ?`, [dateKey]);
      if (lifetime) adapter.run(`INSERT INTO _meta(key, value) VALUES('totalRequestsLifetime', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [lifetime.value]);
      else adapter.run(`DELETE FROM _meta WHERE key = 'totalRequestsLifetime'`);
      await deleteApiKey(key.id);
      _resetUsageDailyCache();
      _resetLiveStatsCache();
    }
  });
});

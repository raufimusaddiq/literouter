import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import m007 from "../../src/lib/db/migrations/007-key-limits.js";
import { fingerprintKey } from "../../open-sse/utils/keyFingerprint.js";
import { limitPeriodBounds, limitPeriodKey } from "../../src/shared/utils/keyLimits.js";
import { budgetWindow, addBudgetSpend, clearBudgetSpend, noteLimitSpend, pruneBudgetSpend, settleBudgetSpend } from "../../src/lib/db/repos/keyBudgetRepo.js";
import { getApiKeyPeriodUsage } from "../../src/lib/db/repos/apiKeysRepo.js";
import { getAdapter } from "../../src/lib/db/driver.js";
import * as db from "../../src/lib/db/index.js";

function memoryAdapter() {
  const raw = new Database(":memory:");
  return {
    raw,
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
    transaction(fn) {
      return raw.transaction(fn)();
    },
    close() {
      raw.close();
    },
  };
}

const LIMIT_RESETS = ["never", "daily", "weekly", "monthly"];

function expectedUsage(rows, reset, now) {
  const { start } = limitPeriodBounds(reset, now);
  return rows.reduce((sum, row) => {
    if (start && Date.parse(row.ts) < start.getTime()) return sum;
    return { tokens: sum.tokens + row.tokens, cost: sum.cost + row.cost };
  }, { tokens: 0, cost: 0 });
}

describe("key limit accounting migration", () => {
  it("seeds every limit window once from retained history and keeps budgets", () => {
    const adapter = memoryAdapter();
    try {
      adapter.run(`CREATE TABLE apiKeys (id TEXT PRIMARY KEY, key TEXT NOT NULL)`);
      adapter.run(`CREATE TABLE usageHistory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        apiKey TEXT,
        promptTokens INTEGER DEFAULT 0,
        completionTokens INTEGER DEFAULT 0,
        cost REAL DEFAULT 0
      )`);
      adapter.run(`CREATE TABLE apiKeyBudgetSpend (
        keyId TEXT NOT NULL,
        window TEXT NOT NULL,
        tokens INTEGER NOT NULL DEFAULT 0,
        cost REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (keyId, window)
      )`);

      const now = new Date();
      const day = budgetWindow("day", now.getTime());
      const month = budgetWindow("month", now.getTime());
      adapter.run(`INSERT INTO apiKeyBudgetSpend VALUES(?, ?, ?, ?)`, ["k1", day, 99, 9.9]);
      adapter.run(`INSERT INTO apiKeyBudgetSpend VALUES(?, ?, ?, ?)`, ["k1", month, 88, 8.8]);
      adapter.run(`INSERT INTO apiKeyBudgetSpend VALUES(?, ?, ?, ?)`, ["k1", "never", 1, 0.01]);
      adapter.run(`INSERT INTO apiKeyBudgetSpend VALUES(?, ?, ?, ?)`, ["k1", limitPeriodKey("weekly", now), 9999, 9.99]);

      const rows = [
        { ts: now.toISOString(), tokens: 10, cost: 0.1 },
        { ts: new Date(now.getTime() - 2 * 86400000).toISOString(), tokens: 20, cost: 0.2 },
        { ts: new Date(now.getTime() - 20 * 86400000).toISOString(), tokens: 30, cost: 0.3 },
        { ts: new Date(now.getTime() - 400 * 86400000).toISOString(), tokens: 40, cost: 0.4 },
      ];
      const rawKey = "sk-accounting-alpha";
      adapter.run(`INSERT INTO apiKeys VALUES(?, ?)`, ["k1", rawKey]);
      adapter.run(`INSERT INTO apiKeys VALUES(?, ?)`, ["k2", "sk-accounting-beta"]);
      adapter.run(`INSERT INTO apiKeys VALUES(?, ?)`, ["k3", "sk-accounting-empty"]);
      for (const row of rows) {
        adapter.run(
          `INSERT INTO usageHistory(timestamp, apiKey, promptTokens, completionTokens, cost) VALUES(?, ?, ?, ?, ?)`,
          [row.ts, fingerprintKey(rawKey), row.tokens, 0, row.cost],
        );
      }
      adapter.run(
        `INSERT INTO usageHistory(timestamp, apiKey, promptTokens, completionTokens, cost) VALUES(?, ?, ?, ?, ?)`,
        [now.toISOString(), fingerprintKey("sk-accounting-beta"), 7, 0, 0.7],
      );

      m007.up(adapter);

      const read = (keyId, window) => adapter.get(
        `SELECT tokens, cost FROM apiKeyBudgetSpend WHERE keyId = ? AND window = ?`,
        [keyId, window],
      );

      expect(read("k1", day)).toEqual({ tokens: 99, cost: 9.9 });
      expect(read("k1", month)).toEqual({ tokens: 88, cost: 8.8 });

      const never = expectedUsage(rows, "never", now);
      expect(read("k1", "never").tokens).toBe(never.tokens);
      expect(read("k1", "never").cost).toBeCloseTo(never.cost);
      expect(read("k1", limitPeriodKey("weekly", now)).tokens).toBe(9999);
      expect(read("k1", limitPeriodKey("weekly", now)).cost).toBeCloseTo(9.99);

      for (const reset of ["daily", "monthly"]) {
        const expected = expectedUsage(rows, reset, now);
        const actual = read("k1", limitPeriodKey(reset, now));
        expect(actual.tokens).toBe(expected.tokens);
        expect(actual.cost).toBeCloseTo(expected.cost);
      }
      expect(read("k2", "never").tokens).toBe(7);
      expect(read("k2", limitPeriodKey("daily", now)).tokens).toBe(7);
      expect(adapter.all(`SELECT * FROM apiKeyBudgetSpend WHERE keyId = 'k3'`)).toEqual([]);

      const before = adapter.all(`SELECT keyId, window, tokens, cost FROM apiKeyBudgetSpend ORDER BY keyId, window`);
      m007.up(adapter);
      const after = adapter.all(`SELECT keyId, window, tokens, cost FROM apiKeyBudgetSpend ORDER BY keyId, window`);
      expect(after).toEqual(before);
    } finally {
      adapter.close();
    }
  });
});

describe("key limit accounting windows", () => {
  it("records every limit window and survives pruning", () => {
    const adapter = memoryAdapter();
    try {
      adapter.run(`CREATE TABLE apiKeyBudgetSpend (
        keyId TEXT NOT NULL,
        window TEXT NOT NULL,
        tokens INTEGER NOT NULL DEFAULT 0,
        cost REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (keyId, window)
      )`);
      const now = new Date();
      addBudgetSpend(adapter, {
        budgetKeyId: "key-windows",
        limitKeyId: "key-windows",
        timestamp: now.toISOString(),
        budgetTokens: 12,
        budgetCost: 0.5,
      });
      const rows = adapter.all(`SELECT window, tokens, cost FROM apiKeyBudgetSpend WHERE keyId = 'key-windows'`);
      expect(rows).toHaveLength(6);
      for (const reset of LIMIT_RESETS) {
        expect(rows.some((row) => row.window === limitPeriodKey(reset, now))).toBe(true);
      }
      expect(rows.some((row) => row.window === budgetWindow("day", now.getTime()))).toBe(true);
      expect(rows.some((row) => row.window === budgetWindow("month", now.getTime()))).toBe(true);
      for (const row of rows) {
        expect(row.tokens).toBe(12);
        expect(row.cost).toBeCloseTo(0.5);
      }

      pruneBudgetSpend(adapter, now.getTime() + 400 * 86400000);
      expect(adapter.get(`SELECT tokens, cost FROM apiKeyBudgetSpend WHERE keyId = 'key-windows' AND window = 'never'`)).toEqual({ tokens: 12, cost: 0.5 });
    } finally {
      adapter.close();
    }
  });

  it("adds pending spend to every window and settles it exactly once", async () => {
    const adapter = await getAdapter();
    const keyId = `accounting-${crypto.randomUUID()}`;
    const now = new Date();
    const timestamp = now.toISOString();
    clearBudgetSpend(keyId);
    try {
      addBudgetSpend(adapter, {
        limitKeyId: keyId,
        timestamp,
        budgetTokens: 2,
        budgetCost: 0.25,
      });
      noteLimitSpend({ keyId, tokens: 7, cost: 1.5, ts: Date.parse(timestamp) });
      for (const reset of LIMIT_RESETS) {
        const usage = await getApiKeyPeriodUsage({ id: keyId, key: "unused" }, reset, now);
        expect(usage.tokens).toBe(9);
        expect(usage.cost).toBeCloseTo(1.75);
      }

      settleBudgetSpend([{ limitKeyId: keyId, timestamp, budgetTokens: 7, budgetCost: 1.5 }]);
      for (const reset of LIMIT_RESETS) {
        const usage = await getApiKeyPeriodUsage({ id: keyId, key: "unused" }, reset, now);
        expect(usage).toEqual({ tokens: 2, cost: 0.25 });
      }
    } finally {
      clearBudgetSpend(keyId);
      adapter.run(`DELETE FROM apiKeyBudgetSpend WHERE keyId = ?`, [keyId]);
    }
  });
});

describe("stored invalid key limits", () => {
  it("keeps invalid columns on unrelated edits and fails closed on export", async () => {
    const created = await db.createApiKey(`accounting-${crypto.randomUUID()}`, "accounting-machine");
    const adapter = await getAdapter();
    try {
      adapter.run(
        `UPDATE apiKeys SET limitType = 'usd', limitValue = 0, limitReset = 'yearly', expiresAt = 'not-a-date' WHERE id = ?`,
        [created.id],
      );
      const invalid = await db.getApiKeyById(created.id);
      expect(invalid.limit).toBeNull();
      expect(invalid.limitInvalid).toBe(true);

      const edited = await db.updateApiKey(created.id, { name: "accounting-renamed" });
      expect(edited.limitInvalid).toBe(true);
      expect(adapter.get(`SELECT limitType, limitValue, limitReset, expiresAt FROM apiKeys WHERE id = ?`, [created.id]))
        .toEqual({ limitType: "usd", limitValue: 0, limitReset: "yearly", expiresAt: "not-a-date" });
      await expect(db.exportDb()).rejects.toThrow(/apiKeys/);

      const cleared = await db.updateApiKey(created.id, { limit: null, expiresAt: null });
      expect(cleared.limit).toBeNull();
      expect(cleared.limitInvalid).toBe(false);
      expect(adapter.get(`SELECT limitType, limitValue, limitReset, expiresAt FROM apiKeys WHERE id = ?`, [created.id]))
        .toEqual({ limitType: null, limitValue: null, limitReset: null, expiresAt: null });
    } finally {
      await db.deleteApiKey(created.id);
    }
  });
});

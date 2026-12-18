import { describe, expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  GPT_CACHE_PROVIDERS,
  _resetLiveStatsCache,
  getLiveCacheTotals,
  getLiveHistoryAggregate,
  getLiveInputCacheTotals,
} from "../../src/lib/db/repos/usageRepo.js";

function makeDb() {
  const queries = [];
  return {
    queries,
    get(sql, params) {
      queries.push({ sql, params });
      return { readTokens: 1, createTokens: 2, inputTokens: 3, cachedTokens: 4 };
    },
    all(sql, params) {
      queries.push({ sql, params });
      return [];
    },
  };
}

function historyQueries(db) {
  return db.queries.filter((q) => q.sql.includes("FROM usageHistory WHERE timestamp >= ?"));
}

describe("live usage stats cache", () => {
  test("moving periods share one snapshot cutoff across keys and providers", () => {
    const db = makeDb();
    _resetLiveStatsCache();
    const first = getLiveCacheTotals(db, "24h", "2026-01-01T00:00:00.000Z", "claude");
    const second = getLiveCacheTotals(db, "24h", "2026-01-01T00:00:01.000Z", "claude");
    expect(second).toBe(first);
    getLiveCacheTotals(db, "24h", "2026-01-01T00:00:02.000Z");
    getLiveInputCacheTotals(db, "24h", "2026-01-01T00:00:03.000Z", GPT_CACHE_PROVIDERS);
    getLiveHistoryAggregate(db, "24h", "2026-01-01T00:00:04.000Z");
    const reads = historyQueries(db);
    expect(reads.length).toBe(4);
    expect(reads.every((q) => q.params[0] === "2026-01-01T00:00:00.000Z")).toBe(true);
  });

  test("today snapshot refreshes when the local day cutoff changes", () => {
    const db = makeDb();
    _resetLiveStatsCache();
    getLiveCacheTotals(db, "today", "2026-01-01T00:00:00.000Z");
    getLiveCacheTotals(db, "today", "2026-01-01T00:00:00.000Z");
    expect(db.queries.length).toBe(1);
    getLiveCacheTotals(db, "today", "2026-01-02T00:00:00.000Z");
    expect(db.queries.length).toBe(2);
    expect(db.queries[1].params[0]).toBe("2026-01-02T00:00:00.000Z");
  });

  test("snapshots expire after ttl and stay isolated per db", () => {
    const dbA = makeDb();
    const dbB = makeDb();
    const realNow = Date.now;
    const base = realNow();
    const ttl = Math.max(0, Number(process.env.LIVE_STATS_TTL_MS || 3000));
    Date.now = () => base;
    try {
      _resetLiveStatsCache();
      getLiveCacheTotals(dbA, "7d", "A1");
      getLiveCacheTotals(dbB, "7d", "B1");
      expect(dbA.queries.length).toBe(1);
      expect(dbB.queries.length).toBe(1);
      expect(dbA.queries[0].params[0]).toBe("A1");
      expect(dbB.queries[0].params[0]).toBe("B1");
      Date.now = () => base + ttl + 1;
      getLiveCacheTotals(dbA, "7d", "A2");
      expect(dbA.queries.length).toBe(2);
      expect(dbA.queries[1].params[0]).toBe("A2");
    } finally {
      Date.now = realNow;
      _resetLiveStatsCache();
    }
  });

  propTest(
    "moving period reads reuse the first snapshot cutoff",
    property(gen.int({ min: 0, max: 100_000 }), gen.int({ min: 0, max: 100_000 }), (a, b) => {
      const db = makeDb();
      _resetLiveStatsCache();
      const first = `2026-01-01T00:00:${String(a % 60).padStart(2, "0")}.000Z`;
      const next = `2026-01-01T00:01:${String(b % 60).padStart(2, "0")}.000Z`;
      getLiveCacheTotals(db, "30d", first);
      getLiveCacheTotals(db, "30d", next, "claude");
      const reads = historyQueries(db);
      expect(reads.length).toBe(2);
      expect(reads.every((q) => q.params[0] === first)).toBe(true);
    }),
  );
});

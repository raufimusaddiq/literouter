import { fingerprintKey } from "open-sse/utils/keyFingerprint.js";
import { limitPeriodBounds, limitPeriodKey } from "@/shared/utils/keyLimits.js";

const LIMIT_RESETS = ["never", "daily", "weekly", "monthly"];

function hasTable(db, name) {
  return !!db.get(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`, [name]);
}

function columnNames(db, table) {
  try {
    return new Set(db.all(`PRAGMA table_info(${table})`).map((r) => r.name));
  } catch {
    return new Set();
  }
}

function seedKey(db, key, now) {
  const fingerprint = fingerprintKey(key.key);
  if (!fingerprint) return;
  const daily = limitPeriodBounds("daily", now).start.toISOString();
  const weekly = limitPeriodBounds("weekly", now).start.toISOString();
  const monthly = limitPeriodBounds("monthly", now).start.toISOString();
  const row = db.get(
    `SELECT
       COALESCE(SUM(promptTokens + completionTokens), 0) AS neverTokens,
       COALESCE(SUM(cost), 0) AS neverCost,
       COALESCE(SUM(CASE WHEN timestamp >= ? THEN promptTokens + completionTokens ELSE 0 END), 0) AS dailyTokens,
       COALESCE(SUM(CASE WHEN timestamp >= ? THEN cost ELSE 0 END), 0) AS dailyCost,
       COALESCE(SUM(CASE WHEN timestamp >= ? THEN promptTokens + completionTokens ELSE 0 END), 0) AS weeklyTokens,
       COALESCE(SUM(CASE WHEN timestamp >= ? THEN cost ELSE 0 END), 0) AS weeklyCost,
       COALESCE(SUM(CASE WHEN timestamp >= ? THEN promptTokens + completionTokens ELSE 0 END), 0) AS monthlyTokens,
       COALESCE(SUM(CASE WHEN timestamp >= ? THEN cost ELSE 0 END), 0) AS monthlyCost
     FROM usageHistory WHERE apiKey = ?`,
    [daily, daily, weekly, weekly, monthly, monthly, fingerprint],
  );
  if (!row) return;
  const values = {
    never: [row.neverTokens, row.neverCost],
    daily: [row.dailyTokens, row.dailyCost],
    weekly: [row.weeklyTokens, row.weeklyCost],
    monthly: [row.monthlyTokens, row.monthlyCost],
  };
  for (const reset of LIMIT_RESETS) {
    const [tokens, cost] = values[reset];
    if (!tokens && !cost) continue;
    db.run(
      `INSERT INTO apiKeyBudgetSpend(keyId, window, tokens, cost) VALUES(?, ?, ?, ?)
       ON CONFLICT(keyId, window) DO UPDATE SET tokens = MAX(tokens, excluded.tokens), cost = MAX(cost, excluded.cost)`,
      [key.id, limitPeriodKey(reset, now), tokens, cost],
    );
  }
}

export default {
  version: 7,
  name: "key-limits",
  up(db) {
    const cols = columnNames(db, "apiKeys");
    if (cols.size) {
      if (!cols.has("note")) db.run(`ALTER TABLE apiKeys ADD COLUMN note TEXT`);
      if (!cols.has("limitType")) db.run(`ALTER TABLE apiKeys ADD COLUMN limitType TEXT`);
      if (!cols.has("limitValue")) db.run(`ALTER TABLE apiKeys ADD COLUMN limitValue REAL`);
      if (!cols.has("limitReset")) db.run(`ALTER TABLE apiKeys ADD COLUMN limitReset TEXT`);
      if (!cols.has("expiresAt")) db.run(`ALTER TABLE apiKeys ADD COLUMN expiresAt TEXT`);
    }
    const history = hasTable(db, "usageHistory");
    if (history) {
      db.run(`CREATE INDEX IF NOT EXISTS idx_usageHistory_apiKey_timestamp ON usageHistory(apiKey, timestamp)`);
    }
    db.run(
      `CREATE TABLE IF NOT EXISTS apiKeyBudgetSpend (
        keyId TEXT NOT NULL,
        window TEXT NOT NULL,
        tokens INTEGER NOT NULL DEFAULT 0,
        cost REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (keyId, window)
      )`,
    );
    if (!cols.size || !history) return;
    const now = new Date();
    for (const key of db.all(`SELECT id, key FROM apiKeys`)) seedKey(db, key, now);
  },
};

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

export default {
  version: 8,
  name: "usage-event-id",
  up(db) {
    if (hasTable(db, "usageHistory")) {
      const cols = columnNames(db, "usageHistory");
      if (!cols.has("eventId")) db.run(`ALTER TABLE usageHistory ADD COLUMN eventId TEXT`);
      db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_uh_eventId ON usageHistory(eventId) WHERE eventId IS NOT NULL`);
    }
    db.run(`CREATE TABLE IF NOT EXISTS usageEventTombstones (eventId TEXT PRIMARY KEY, prunedAt TEXT NOT NULL)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_uht_prunedAt ON usageEventTombstones(prunedAt)`);
    db.run(`CREATE TABLE IF NOT EXISTS usageDailyQuarantine (dateKey TEXT PRIMARY KEY, data TEXT NOT NULL, quarantinedAt TEXT NOT NULL)`);
    db.run(`CREATE TABLE IF NOT EXISTS usageRetry (eventId TEXT PRIMARY KEY, data TEXT NOT NULL)`);
  },
};

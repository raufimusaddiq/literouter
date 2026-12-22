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
  version: 9,
  name: "usage-tenant",
  up(db) {
    if (!hasTable(db, "usageHistory")) return;
    const cols = columnNames(db, "usageHistory");
    if (!cols.has("tenant")) db.run(`ALTER TABLE usageHistory ADD COLUMN tenant TEXT`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_uh_apiKey_tenant_ts ON usageHistory(apiKey, tenant, timestamp)`);
  },
};

import { bumpConfigVersion } from "../configVersion.js";
import { digestEqual, digestSecret } from "@/shared/utils/safeEqual.js";
import { getAdapter } from "../driver.js";
import { keyAccessFromColumns, keyAccessToColumns } from "@/shared/utils/keyAccess.js";
import { budgetToColumns, storedBudget } from "@/shared/utils/keyBudget.js";
import { isKeyExpired, limitPeriodBounds, validateKeyLimitInput } from "@/shared/utils/keyLimits.js";
import { clearBudgetSpend, getLimitSpend } from "./keyBudgetRepo.js";
import { fingerprintKey } from "open-sse/utils/keyFingerprint.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";

const keyCache = global.__liteRouterApiKeyCache ??= { rows: null, expiresAt: 0 };
const CACHE_TTL_MS = 5000;
function invalidateApiKeyCache() { keyCache.rows = null; keyCache.expiresAt = 0; bumpConfigVersion(); }

function findRowByKey(rows, keyDigest) {
  let found = null;
  for (const row of rows) {
    if (digestEqual(row.keyDigest, keyDigest) && !found) found = row;
  }
  return found;
}

async function allKeys() {
  if (keyCache.rows && keyCache.expiresAt > Date.now()) return keyCache.rows;
  const db = await getAdapter();
  keyCache.rows = db.all(`SELECT id, key, name, isActive, accessRestricted, accessAllow, budgetPeriod, budgetMaxTokens, budgetMaxCost, limitType, limitValue, limitReset, expiresAt FROM apiKeys`).map((row) => {
    const { key, ...meta } = row;
    return { ...meta, keyDigest: digestSecret(key) };
  });
  keyCache.expiresAt = Date.now() + CACHE_TTL_MS;
  return keyCache.rows;
}

function storedLimit(row) {
  const present = row.limitType != null || row.limitValue != null || row.limitReset != null;
  if (!present) return { limit: null, invalid: false };
  const checked = validateKeyLimitInput({
    limit: { type: row.limitType, value: row.limitValue, reset: row.limitReset || "never" },
  });
  return checked.ok
    ? { limit: checked.value.limit, invalid: false }
    : { limit: null, invalid: true };
}

function limitToColumns(limit) {
  return limit ? [limit.type, limit.value, limit.reset] : [null, null, null];
}

function rowToKey(row) {
  if (!row) return null;
  const stored = storedBudget(row.budgetPeriod, row.budgetMaxTokens, row.budgetMaxCost);
  const storedLimits = storedLimit(row);
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    note: row.note || null,
    machineId: row.machineId,
    isActive: row.isActive === 1 || row.isActive === true,
    createdAt: row.createdAt,
    access: keyAccessFromColumns(row.accessRestricted, row.accessAllow),
    budget: stored.budget,
    budgetInvalid: stored.invalid,
    limit: storedLimits.limit,
    limitInvalid: storedLimits.invalid,
    expiresAt: row.expiresAt || null,
  };
}

export async function getApiKeys() {
  const db = await getAdapter();
  const rows = db.all(`SELECT * FROM apiKeys ORDER BY createdAt ASC`);
  return rows.map(rowToKey);
}

export async function getApiKeyById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
  return rowToKey(row);
}

export async function getApiKeyByKey(key) {
  if (!key) return null;
  const keyDigest = digestSecret(key);
  const cached = findRowByKey(await allKeys(), keyDigest);
  if (!cached) return null;
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM apiKeys WHERE id = ?`, [cached.id]);
  if (!row || !digestEqual(digestSecret(row.key), keyDigest)) return null;
  return rowToKey(row);
}

export async function getApiKeyIdentityByKey(key) {
  if (!key) return null;
  const row = findRowByKey(await allKeys(), digestSecret(key));
  return row ? { id: row.id } : null;
}

export async function createApiKey(name, machineId, limits = {}) {
  if (!machineId) throw new Error("machineId is required");
  const db = await getAdapter();
  const { generateApiKeyWithMachine } = await import("@/shared/utils/apiKey");
  const result = generateApiKeyWithMachine(machineId);
  const apiKey = {
    id: crypto.randomUUID(),
    name,
    note: null,
    key: result.key,
    machineId,
    isActive: true,
    createdAt: new Date().toISOString(),
    access: { restricted: false, allow: [] },
    budget: null,
    limit: limits.limit || null,
    expiresAt: limits.expiresAt || null,
  };
  const cols = keyAccessToColumns(KEY_ACCESS_UNRESTRICTED);
  db.run(
    `INSERT INTO apiKeys(id, key, name, note, machineId, isActive, createdAt, accessRestricted, accessAllow, limitType, limitValue, limitReset, expiresAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [apiKey.id, apiKey.key, apiKey.name, apiKey.note, apiKey.machineId, 1, apiKey.createdAt, cols.accessRestricted, cols.accessAllow,
      ...limitToColumns(apiKey.limit), apiKey.expiresAt]
  );
  invalidateApiKeyCache();
  return apiKey;
}

export async function updateApiKey(id, data) {
  const db = await getAdapter();
  let result = null;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
    if (!row) return;
    const merged = { ...rowToKey(row), ...data };
    const cols = keyAccessToColumns(merged.access);
    const budget = Object.hasOwn(data, "budget")
      ? budgetToColumns(data.budget)
      : { budgetPeriod: row.budgetPeriod, budgetMaxTokens: row.budgetMaxTokens, budgetMaxCost: row.budgetMaxCost };
    const limit = Object.hasOwn(data, "limit")
      ? limitToColumns(data.limit)
      : [row.limitType, row.limitValue, row.limitReset];
    const expiresAt = Object.hasOwn(data, "expiresAt") ? data.expiresAt || null : row.expiresAt;
    db.run(
      `UPDATE apiKeys SET key = ?, name = ?, note = ?, machineId = ?, isActive = ?, accessRestricted = ?, accessAllow = ?, budgetPeriod = ?, budgetMaxTokens = ?, budgetMaxCost = ?, limitType = ?, limitValue = ?, limitReset = ?, expiresAt = ? WHERE id = ?`,
      [merged.key, merged.name, merged.note || null, merged.machineId, merged.isActive ? 1 : 0, cols.accessRestricted, cols.accessAllow, budget.budgetPeriod, budget.budgetMaxTokens, budget.budgetMaxCost,
        ...limit, expiresAt, id]
    );
    result = rowToKey(db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]));
  });
  invalidateApiKeyCache();
  return result;
}

export async function deleteApiKey(id) {
  const db = await getAdapter();
  let changes = 0;
  db.transaction(() => {
    db.run(`DELETE FROM apiKeyBudgetSpend WHERE keyId = ?`, [id]);
    changes = db.run(`DELETE FROM apiKeys WHERE id = ?`, [id])?.changes ?? 0;
  });
  clearBudgetSpend(id);
  invalidateApiKeyCache();
  return changes > 0;
}

export async function validateApiKey(key) {
  const record = await getApiKeyByKey(key);
  return Boolean(record?.isActive && !isKeyExpired(record));
}

export async function getApiKeyPeriodUsage(keyOrRecord, reset, now = new Date()) {
  const record = typeof keyOrRecord === "string" ? await getApiKeyByKey(keyOrRecord) : keyOrRecord;
  if (record?.id) return getLimitSpend(record.id, reset, now.getTime());
  const key = typeof keyOrRecord === "string" ? keyOrRecord : keyOrRecord?.key;
  const fingerprint = fingerprintKey(key);
  if (!fingerprint) return { cost: 0, tokens: 0 };
  const db = await getAdapter();
  const { start } = limitPeriodBounds(reset, now);
  const row = db.get(
    `SELECT COALESCE(SUM(cost), 0) AS cost, COALESCE(SUM(promptTokens + completionTokens), 0) AS tokens
     FROM usageHistory WHERE apiKey = ?${start ? " AND timestamp >= ?" : ""}`,
    start ? [fingerprint, start.toISOString()] : [fingerprint]
  );
  return { cost: row?.cost || 0, tokens: row?.tokens || 0 };
}

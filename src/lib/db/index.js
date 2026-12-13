import { getAdapter } from "./driver.js";
import { bumpConfigVersion } from "./configVersion.js";
import { stringifyJson, parseJson } from "./helpers/jsonCol.js";
import { keyAccessFromColumns, keyAccessToColumns, validateKeyAccessInput } from "@/shared/utils/keyAccess.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";
import { budgetToColumns, storedBudget, validateKeyBudgetInput } from "@/shared/utils/keyBudget.js";
import { validateKeyLimitInput } from "@/shared/utils/keyLimits.js";

export {
  getSettings, updateSettings, isCloudEnabled, getCloudUrl, exportSettings,
} from "./repos/settingsRepo.js";

export {
  getProviderConnections, getProviderConnectionById,
  createProviderConnection, updateProviderConnection, mutateProviderConnection,
  deleteProviderConnection, deleteProviderConnectionsByProvider,
  reorderProviderConnections, cleanupProviderConnections,
} from "./repos/connectionsRepo.js";

export {
  getProviderNodes, getProviderNodeById,
  createProviderNode, updateProviderNode, deleteProviderNode,
} from "./repos/nodesRepo.js";

export {
  getProxyPools, getProxyPoolById,
  createProxyPool, updateProxyPool, deleteProxyPool,
} from "./repos/proxyPoolsRepo.js";

export {
  getApiKeys, getApiKeyById, getApiKeyByKey, createApiKey, updateApiKey, deleteApiKey, validateApiKey, getApiKeyPeriodUsage,
} from "./repos/apiKeysRepo.js";

export {
  getCombos, getComboById, getComboByName,
  createCombo, updateCombo, deleteCombo,
} from "./repos/combosRepo.js";

export {
  getModelAliases, setModelAlias, deleteModelAlias,
  getCustomModels, addCustomModel, deleteCustomModel,
} from "./repos/aliasRepo.js";

export {
  getPricing, getPricingForModel, updatePricing, resetPricing, resetAllPricing,
} from "./repos/pricingRepo.js";

export {
  getDisabledModels, getDisabledByProvider, disableModels, enableModels,
} from "./repos/disabledModelsRepo.js";

export {
  statsEmitter, trackPendingRequest, getActiveRequests,
  saveRequestUsage, flushUsageQueue, getUsageStats, getChartData,
  getRecentLogs, getApiKeyUsageRows, getConnectionUsageTotals,
} from "./repos/usageRepo.js";

export {
  saveRequestDetail, getRequestDetails, getRequestDetailById, getDistinctProviders,
  flushRequestDetails,
  ensureShutdownHandler as ensureRequestDetailShutdownHandler,
} from "./repos/requestDetailsRepo.js";

function exportedBudget(row) {
  if (row.budgetPeriod == null) return {};
  const { budget, invalid } = storedBudget(row.budgetPeriod, row.budgetMaxTokens, row.budgetMaxCost);
  return { budget: invalid ? { period: row.budgetPeriod, maxTokens: row.budgetMaxTokens, maxCost: row.budgetMaxCost } : budget };
}

function exportedLimit(row) {
  const present = row.limitType != null || row.limitValue != null || row.limitReset != null || row.expiresAt != null;
  if (!present) return { limit: null, expiresAt: null };
  const checked = validateKeyLimitInput({
    limit: row.limitType != null || row.limitValue != null || row.limitReset != null
      ? { type: row.limitType, value: row.limitValue, reset: row.limitReset || "never" }
      : null,
    expiresAt: row.expiresAt,
  });
  if (!checked.ok) throw new Error(`apiKeys ${row.id}: ${checked.error}`);
  return { limit: checked.value.limit ?? null, expiresAt: checked.value.expiresAt ?? null };
}

export async function exportDb() {
  const db = await getAdapter();
  const { exportSettings } = await import("./repos/settingsRepo.js");

  const out = {
    settings: await exportSettings(),
    apiKeyBudgetSpend: db.all(`SELECT keyId, window, tokens, cost FROM apiKeyBudgetSpend`),
    providerConnections: db.all(`SELECT * FROM providerConnections`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, provider: r.provider, authType: r.authType, name: r.name, email: r.email, priority: r.priority, isActive: r.isActive === 1, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    providerNodes: db.all(`SELECT * FROM providerNodes`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, type: r.type, name: r.name, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    proxyPools: db.all(`SELECT * FROM proxyPools`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, isActive: r.isActive === 1, testStatus: r.testStatus, createdAt: r.createdAt, updatedAt: r.updatedAt })),
    apiKeys: db.all(`SELECT * FROM apiKeys`).map((r) => ({ id: r.id, key: r.key, name: r.name, note: r.note || null, machineId: r.machineId, isActive: r.isActive === 1, createdAt: r.createdAt, access: keyAccessFromColumns(r.accessRestricted, r.accessAllow), ...exportedBudget(r), ...exportedLimit(r) })),
    combos: db.all(`SELECT * FROM combos`).map((r) => ({ id: r.id, name: r.name, kind: r.kind, models: parseJson(r.models, []), createdAt: r.createdAt, updatedAt: r.updatedAt })),
    modelAliases: {},
    customModels: [],
    pricing: {},
  };

  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'modelAliases'`)) out.modelAliases[r.key] = parseJson(r.value);
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'customModels'`)) out.customModels.push(parseJson(r.value));
  for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'pricing'`)) out.pricing[r.key] = parseJson(r.value);

  return out;
}

export async function importDb(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Invalid database payload");
  }
  const db = await getAdapter();

  db.transaction(() => {
    db.run(`DELETE FROM settings`);
    db.run(`DELETE FROM providerConnections`);
    db.run(`DELETE FROM providerNodes`);
    db.run(`DELETE FROM proxyPools`);
    db.run(`DELETE FROM apiKeys`);
    db.run(`DELETE FROM apiKeyBudgetSpend`);
    db.run(`DELETE FROM combos`);
    db.run(`DELETE FROM kv WHERE scope IN ('modelAliases', 'customModels', 'pricing')`);

    if (payload.settings) {
      const settings = { ...payload.settings };
      for (const key of ["tunnelEnabled", "tunnelUrl", "tunnelProvider", "tailscaleEnabled", "tailscaleUrl", "tunnelDashboardAccess", "mitmRouterBaseUrl", "mitmSudoEncrypted"]) delete settings[key];
      db.run(`INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`, [stringifyJson(settings)]);
    }

    for (const c of payload.providerConnections || []) {
      const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ...rest } = c;
      db.run(
        `INSERT OR REPLACE INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, provider, authType || "oauth", name || null, email || null, priority || null, isActive === false ? 0 : 1, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const n of payload.providerNodes || []) {
      const { id, type, name, createdAt, updatedAt, ...rest } = n;
      db.run(
        `INSERT OR REPLACE INTO providerNodes(id, type, name, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [id, type || null, name || null, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const p of payload.proxyPools || []) {
      const { id, isActive, testStatus, createdAt, updatedAt, ...rest } = p;
      db.run(
        `INSERT OR REPLACE INTO proxyPools(id, isActive, testStatus, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [id, isActive === false ? 0 : 1, testStatus || "unknown", stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
      );
    }
    for (const k of payload.apiKeys || []) {
      let access = KEY_ACCESS_UNRESTRICTED;
      if (k.access !== undefined) {
        const checked = validateKeyAccessInput(k.access);
        if (!checked.ok) throw new Error(`apiKeys ${k.id}: ${checked.error}`);
        access = checked.value;
      }
      let budget = null;
      if (k.budget !== undefined && k.budget !== null) {
        const checkedBudget = validateKeyBudgetInput(k.budget);
        if (!checkedBudget.ok) throw new Error(`apiKeys ${k.id}: ${checkedBudget.error}`);
        budget = checkedBudget.value;
      }
      let limit = null;
      let expiresAt = null;
      if (k.limit !== undefined || k.expiresAt !== undefined) {
        const checkedLimit = validateKeyLimitInput({ limit: k.limit, expiresAt: k.expiresAt });
        if (!checkedLimit.ok) throw new Error(`apiKeys ${k.id}: ${checkedLimit.error}`);
        limit = checkedLimit.value.limit ?? null;
        expiresAt = checkedLimit.value.expiresAt ?? null;
      }
      const cols = keyAccessToColumns(access);
      const budgetCols = budgetToColumns(budget);
      db.run(
        `INSERT OR REPLACE INTO apiKeys(id, key, name, note, machineId, isActive, createdAt, accessRestricted, accessAllow, budgetPeriod, budgetMaxTokens, budgetMaxCost, limitType, limitValue, limitReset, expiresAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [k.id, k.key, k.name || null, k.note || null, k.machineId || null, k.isActive === false ? 0 : 1, k.createdAt || new Date().toISOString(), cols.accessRestricted, cols.accessAllow, budgetCols.budgetPeriod, budgetCols.budgetMaxTokens, budgetCols.budgetMaxCost, limit?.type || null, limit?.value || null, limit?.reset || null, expiresAt]
      );
    }
    for (const { keyId, window, tokens, cost } of payload.apiKeyBudgetSpend || []) {
      if (typeof keyId !== "string" || typeof window !== "string" || !Number.isSafeInteger(tokens) || tokens < 0 || !Number.isFinite(cost) || cost < 0) {
        throw new Error("Invalid API key usage counter");
      }
      db.run(`INSERT INTO apiKeyBudgetSpend(keyId, window, tokens, cost) VALUES(?, ?, ?, ?)`, [keyId, window, tokens, cost]);
    }
    for (const c of payload.combos || []) {
      db.run(
        `INSERT OR REPLACE INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
        [c.id, c.name, c.kind || null, stringifyJson(c.models || []), c.createdAt || new Date().toISOString(), c.updatedAt || new Date().toISOString()]
      );
    }
    for (const [a, m] of Object.entries(payload.modelAliases || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('modelAliases', ?, ?)`, [a, stringifyJson(m)]);
    }
    for (const m of payload.customModels || []) {
      const k = `${m.providerAlias}|${m.id}|${m.type || "llm"}`;
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('customModels', ?, ?)`, [k, stringifyJson(m)]);
    }
    for (const [provider, models] of Object.entries(payload.pricing || {})) {
      db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('pricing', ?, ?)`, [provider, stringifyJson(models || {})]);
    }
  });

  invalidateRuntimeCaches();

  return await exportDb();
}

function invalidateRuntimeCaches() {
  bumpConfigVersion();
  if (global.__liteRouterSettingsCache) { global.__liteRouterSettingsCache.raw = null; global.__liteRouterSettingsCache.merged = null; }
  if (global.__liteRouterConnectionCache) { global.__liteRouterConnectionCache.rows = null; global.__liteRouterConnectionCache.expiresAt = 0; global.__liteRouterConnectionCache.versionCheckedAt = 0; }
  if (global.__liteRouterComboCache) { global.__liteRouterComboCache.rows = null; global.__liteRouterComboCache.expiresAt = 0; }
  if (global.__liteRouterApiKeyCache) { global.__liteRouterApiKeyCache.rows = null; global.__liteRouterApiKeyCache.expiresAt = 0; }
  if (global.__liteRouterProviderNodeCache) { global.__liteRouterProviderNodeCache.rows = null; global.__liteRouterProviderNodeCache.expiresAt = 0; }
  if (global.__liteRouterProxyPoolCache) { global.__liteRouterProxyPoolCache.rows = null; global.__liteRouterProxyPoolCache.expiresAt = 0; }
  global.__liteRouterKvCache?.clear?.();
  if (global.__liteRouterPricingCache) { global.__liteRouterPricingCache.value = null; global.__liteRouterPricingCache.expiresAt = 0; }
}

export async function initDb() {
  await getAdapter();
}

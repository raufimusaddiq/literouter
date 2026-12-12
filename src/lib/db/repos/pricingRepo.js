import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { makeKv, invalidateKvScope } from "../helpers/kvStore.js";

const pricingKv = makeKv("pricing");
const CACHE_TTL_MS = 5000;

const cache = global.__liteRouterPricingCache ??= { value: null, expiresAt: 0 };

function invalidate() {
  cache.value = null;
  cache.expiresAt = 0;
}

async function getUserPricing() {
  return await pricingKv.getAll();
}

export async function getPricing() {
  const now = Date.now();
  if (cache.value && cache.expiresAt > now) return cache.value;

  const userPricing = await getUserPricing();
  const { PROVIDER_PRICING } = await import("open-sse/providers/pricing.js");
  const merged = {};

  for (const [provider, models] of Object.entries(PROVIDER_PRICING)) {
    merged[provider] = { ...models };
    if (userPricing[provider]) {
      for (const [model, pricing] of Object.entries(userPricing[provider])) {
        merged[provider][model] = merged[provider][model]
          ? { ...merged[provider][model], ...pricing }
          : pricing;
      }
    }
  }

  for (const [provider, models] of Object.entries(userPricing)) {
    if (!merged[provider]) {
      merged[provider] = { ...models };
    } else {
      for (const [model, pricing] of Object.entries(models)) {
        if (!merged[provider][model]) merged[provider][model] = pricing;
      }
    }
  }

  const { getCatalogPrices } = await import("open-sse/providers/catalogOverride.js");
  for (const [key, pricing] of Object.entries(getCatalogPrices())) {
    const sep = key.indexOf(":");
    if (sep <= 0) continue;
    const provider = key.slice(0, sep);
    const model = key.slice(sep + 1);
    if (!merged[provider]) merged[provider] = {};
    if (!merged[provider][model]) merged[provider][model] = pricing;
  }

  cache.value = merged;
  cache.expiresAt = now + CACHE_TTL_MS;
  return merged;
}

export async function getPricingForModel(provider, model) {
  if (!model) return null;
  const userPricing = await getUserPricing();
  const { getPricingForModel: resolveConst, PROVIDER_PRICING, getRuntimePricingForModel } = await import("open-sse/providers/pricing.js");
  const override = provider && userPricing[provider]?.[model];
  const fallback = provider && PROVIDER_PRICING[provider]?.[model];
  if (override) return fallback ? { ...fallback, ...override } : override;
  const runtime = provider && getRuntimePricingForModel(provider, model);
  if (runtime) return runtime;
  if (fallback) return fallback;
  const { getCatalogPricing } = await import("open-sse/providers/catalogOverride.js");
  const synced = getCatalogPricing(provider, model);
  if (synced) return synced;
  return resolveConst(provider, model);
}

export async function updatePricing(pricingData) {
  const db = await getAdapter();
  db.transaction(() => {
    for (const [provider, models] of Object.entries(pricingData)) {
      const row = db.get(`SELECT value FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
      const current = row ? (parseJson(row.value, {}) || {}) : {};
      const merged = { ...current };
      for (const [model, pricing] of Object.entries(models)) {
        merged[model] = pricing;
      }
      db.run(
        `INSERT INTO kv(scope, key, value) VALUES('pricing', ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
        [provider, stringifyJson(merged)]
      );
    }
  });
  invalidateKvScope("pricing");
  invalidate();
  return await getUserPricing();
}

export async function resetPricing(provider, model) {
  if (!provider) return await getUserPricing();
  const db = await getAdapter();
  db.transaction(() => {
    if (!model) {
      db.run(`DELETE FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
      return;
    }
    const row = db.get(`SELECT value FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
    const current = row ? (parseJson(row.value, {}) || {}) : {};
    delete current[model];
    if (Object.keys(current).length === 0) {
      db.run(`DELETE FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
    } else {
      db.run(
        `INSERT INTO kv(scope, key, value) VALUES('pricing', ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
        [provider, stringifyJson(current)]
      );
    }
  });
  invalidateKvScope("pricing");
  invalidate();
  return await getUserPricing();
}

export async function resetAllPricing() {
  await pricingKv.clear();
  invalidate();
  return {};
}

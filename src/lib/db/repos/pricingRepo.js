import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { makeKv, invalidateKvScope } from "../helpers/kvStore.js";
import { findModelKey } from "open-sse/providers/modelCatalogKeys.js";

const pricingKv = makeKv("pricing");
const CACHE_TTL_MS = 5000;

const cache = global.__liteRouterPricingCache ??= { value: null, expiresAt: 0 };

function invalidate() {
  cache.value = null;
  cache.expiresAt = 0;
}

function hasPositiveRate(pricing) {
  if (!pricing || typeof pricing !== "object") return false;
  for (const field of ["input", "output", "cached", "reasoning", "cache_creation"]) {
    if (typeof pricing[field] === "number" && pricing[field] > 0) return true;
  }
  return pricing.long_context ? hasPositiveRate(pricing.long_context) : false;
}

async function getUserPricing() {
  return await pricingKv.getAll();
}

export async function getPricing() {
  const now = Date.now();
  if (cache.value && cache.expiresAt > now) return cache.value;

  const { PROVIDER_PRICING, getRuntimePricingEntries } = await import("open-sse/providers/pricing.js");
  const merged = {};
  for (const [provider, models] of Object.entries(PROVIDER_PRICING)) {
    merged[provider] = { ...models };
  }

  const { getCatalogPrices } = await import("open-sse/providers/catalogOverride.js");
  for (const [key, pricing] of Object.entries(getCatalogPrices())) {
    const sep = key.indexOf(":");
    if (sep <= 0) continue;
    const provider = key.slice(0, sep);
    const model = key.slice(sep + 1);
    if (!merged[provider]) merged[provider] = {};
    const targetKey = findModelKey(merged[provider], model) || model;
    const existing = merged[provider][targetKey];
    if (!existing || (!hasPositiveRate(existing) && hasPositiveRate(pricing))) {
      merged[provider][targetKey] = pricing;
    }
  }

  for (const [provider, models] of Object.entries(getRuntimePricingEntries())) {
    if (!merged[provider]) merged[provider] = {};
    for (const [model, pricing] of Object.entries(models)) {
      const targetKey = findModelKey(merged[provider], model) || model;
      merged[provider][targetKey] = pricing;
    }
  }

  const userPricing = await getUserPricing();
  for (const [provider, models] of Object.entries(userPricing)) {
    if (!merged[provider]) merged[provider] = {};
    for (const [model, pricing] of Object.entries(models)) {
      merged[provider][model] = merged[provider][model]
        ? { ...merged[provider][model], ...pricing }
        : pricing;
    }
  }

  cache.value = merged;
  cache.expiresAt = now + CACHE_TTL_MS;
  return merged;
}

async function resolvePricingBase(provider, model) {
  const { getPricingForModel: resolveConst, getProviderPricingForModel, getRuntimePricingForModel } = await import("open-sse/providers/pricing.js");
  const runtime = provider && getRuntimePricingForModel(provider, model);
  if (runtime) return runtime;
  const fallback = provider && getProviderPricingForModel(provider, model);
  if (fallback && hasPositiveRate(fallback)) return fallback;
  const { getCatalogPricing } = await import("open-sse/providers/catalogOverride.js");
  const synced = provider && getCatalogPricing(provider, model);
  if (synced && (!fallback || hasPositiveRate(synced))) return synced;
  if (fallback) return fallback;
  return resolveConst(provider, model);
}

export async function getPricingForModel(provider, model) {
  if (!model) return null;
  const override = provider && (await getUserPricing())[provider]?.[model];
  const base = await resolvePricingBase(provider, model);
  if (override) return base ? { ...base, ...override } : override;
  return base;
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

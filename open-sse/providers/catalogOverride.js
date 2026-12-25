
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "@/lib/dataDir.js";
import { PROVIDER_ALIASES, modelIdParts } from "./modelCatalogKeys.js";

export const CATALOG_FILE = path.join(DATA_DIR, "model-catalog.json");
export const CATALOG_VERSION = 3;

const EMPTY = { models: {}, providers: {}, prices: {} };
const STAT_TTL_MS = 5000;
let cache = EMPTY;
let cachedMtime = -1;
let lastCheckedAt = 0;

function baseId(model) {
  if (!model) return "";
  const withoutVendor = model.includes("/") ? model.split("/").pop() : model;
  return withoutVendor.toLowerCase().split(":")[0];
}

function load() {
  const now = Date.now();
  if (lastCheckedAt > 0 && now - lastCheckedAt < STAT_TTL_MS) return cache;
  lastCheckedAt = now;
  let mtime;
  try {
    mtime = fs.statSync(CATALOG_FILE).mtimeMs;
  } catch {
    cache = EMPTY;
    cachedMtime = -1;
    return cache;
  }
  if (mtime === cachedMtime) return cache;

  cachedMtime = mtime;
  try {
    const parsed = JSON.parse(fs.readFileSync(CATALOG_FILE, "utf8"));
    cache = { models: parsed?.models || {}, providers: parsed?.providers || {}, prices: parsed?.prices || {} };
  } catch {
    cache = EMPTY;
  }
  return cache;
}

export function getCatalogModalities(provider, model) {
  if (!provider) return null;
  return load().models[`${provider}:${baseId(model)}`] || null;
}

export function getCatalogLimits(provider, model) {
  const byProvider = provider && load().providers[provider];
  if (!byProvider) return null;
  return byProvider[model] || byProvider[baseId(model)] || null;
}

export function getCatalogPrices() {
  return load().prices;
}

export function getCatalogPricing(provider, model) {
  if (!provider || !model) return null;
  const prices = load().prices;
  const providers = [provider];
  const alias = PROVIDER_ALIASES[provider];
  if (alias && alias !== provider) providers.push(alias);
  const { bases, suffix } = modelIdParts(model);
  for (const id of providers) {
    for (const base of bases) {
      const exact = prices[`${id}:${base}${suffix}`];
      if (exact) return exact;
    }
  }
  if (!suffix || suffix === ":free") return null;
  for (const id of providers) {
    for (const base of bases) {
      const paid = prices[`${id}:${base}`];
      if (paid) return paid;
    }
  }
  return null;
}

export function invalidateCatalog() {
  cachedMtime = -1;
  lastCheckedAt = 0;
}

export async function installCatalogSource() {
  const { setCatalogSource } = await import("./capabilities.js");
  const { getKenariProviderLive } = await import("./kenariCatalog.js");
  setCatalogSource({
    getModalities: getCatalogModalities,
    getLimits: getCatalogLimits,
    getProviderLive: getKenariProviderLive,
  });
}

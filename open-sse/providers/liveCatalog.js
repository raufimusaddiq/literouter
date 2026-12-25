import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "@/lib/dataDir.js";

export const LIVE_CATALOG_VERSION = 1;

const EMPTY = Object.freeze({});
const LIMIT_KEYS = ["contextWindow", "maxOutput"];
const MODALITY_KEYS = ["vision", "pdf", "audioInput", "videoInput"];

function createLiveCatalog(filename) {
  const file = path.join(DATA_DIR, filename);
  let cache = EMPTY;
  let cachedMtime = -1;

  function load() {
    let mtime;
    try {
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      cache = EMPTY;
      cachedMtime = -1;
      return cache;
    }
    if (mtime === cachedMtime) return cache;

    cachedMtime = mtime;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      const models = parsed?.models;
      cache = models && typeof models === "object" && !Array.isArray(models) ? models : EMPTY;
    } catch {
      cache = EMPTY;
    }
    return cache;
  }

  return { file, load, invalidate: () => { cachedMtime = -1; } };
}

const CATALOGS = {
  kenari: createLiveCatalog("kenari-catalog.json"),
  openkodo: createLiveCatalog("openkodo-catalog.json"),
};

const catalogFor = (provider) => (Object.hasOwn(CATALOGS, provider) ? CATALOGS[provider] : null);

export const liveCatalogFile = (provider) => catalogFor(provider)?.file;

export function invalidateLiveCatalog(provider) {
  catalogFor(provider)?.invalidate();
}

function entryFor(table, model) {
  if (typeof model !== "string" || !model) return null;
  if (Object.hasOwn(table, model)) return table[model] || null;
  const bare = (model.includes("/") ? model.split("/").pop() : model).toLowerCase();
  if (bare !== model && Object.hasOwn(table, bare)) return table[bare] || null;
  const colon = bare.lastIndexOf(":");
  const base = colon > 0 && Object.hasOwn(table, bare.slice(0, colon)) ? table[bare.slice(0, colon)] : null;
  return Array.isArray(base?.reasoningLevels) && base.reasoningLevels.includes(bare.slice(colon + 1)) ? base : null;
}

export function listLiveCatalogModels(provider) {
  const table = catalogFor(provider)?.load() || EMPTY;
  const ids = Object.keys(table);
  if (!ids.length) return null;
  return ids.map((id) => ({ id, ...table[id] }));
}

export function getProviderLive(provider, model) {
  const catalog = catalogFor(provider);
  if (!catalog) return null;
  const entry = entryFor(catalog.load(), model);
  if (!entry || typeof entry !== "object") return null;
  const out = {};
  for (const key of LIMIT_KEYS) if (entry[key] > 0) out[key] = entry[key];
  for (const key of MODALITY_KEYS) if (entry[key] === true) out[key] = true;
  if (typeof entry.reasoning === "boolean") out.reasoning = entry.reasoning;
  if (typeof entry.reasoningToggle === "boolean") out.reasoningToggle = entry.reasoningToggle;
  if (Array.isArray(entry.reasoningLevels) && entry.reasoningLevels.length) out.reasoningLevels = entry.reasoningLevels;
  return Object.keys(out).length ? out : null;
}

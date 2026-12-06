export const CLAUDE_CATALOG_TTL_MS = 10 * 60 * 1000;

export function readClaudeCatalog(connection) {
  const catalog = connection?.providerSpecificData?.claudeCatalog;
  return catalog && Array.isArray(catalog.models) ? catalog : null;
}

export function normalizeInitModels(models) {
  if (!Array.isArray(models)) return [];
  const seen = new Set();
  const out = [];
  for (const model of models) {
    const id = typeof model?.value === "string" ? model.value.trim() : "";
    if (!id || id === "default" || seen.has(id)) continue;
    seen.add(id);
    const entry = { id, name: model.displayName || id };
    if (typeof model.resolvedModel === "string" && model.resolvedModel) entry.resolvedModel = model.resolvedModel;
    out.push(entry);
  }
  return out;
}

export function mergeClaudeCatalogModels(saved, fresh) {
  const result = new Map();
  for (const model of saved || []) {
    if (model?.id) result.set(model.id, { ...model });
  }
  const listed = new Set();
  for (const model of fresh || []) {
    if (!model?.id) continue;
    listed.add(model.id);
    const own = result.get(model.id);
    result.set(model.id, {
      ...model,
      ...Number.isFinite(model.contextWindow) || !Number.isFinite(own?.contextWindow)
        ? {}
        : { contextWindow: own.contextWindow },
      hidden: false,
    });
  }
  for (const [id, model] of result) {
    if (!listed.has(id) && model.hidden !== true) result.set(id, { ...model, hidden: true });
  }
  return [...result.values()];
}

export function isClaudeCatalogFresh(catalog, now = Date.now()) {
  const at = catalog ? Date.parse(catalog.fetchedAt || "") : Number.NaN;
  return Number.isFinite(at) && now - at < CLAUDE_CATALOG_TTL_MS;
}

function baseModelId(modelId) {
  return String(modelId).replace(/\[[^\]]*\]$/, "");
}

export function catalogListsModel(catalog, modelId) {
  if (!catalog?.models?.length || !modelId) return false;
  const base = baseModelId(modelId);
  return catalog.models.some((model) => !model.hidden
    && (model.id === modelId || model.id === base || model.resolvedModel === modelId || model.resolvedModel === base));
}

export function unionClaudeCatalogs(catalogs) {
  const byKey = new Map();
  for (const catalog of catalogs) {
    for (const model of catalog?.models || []) {
      if (!model?.id) continue;
      const key = model.resolvedModel || model.id;
      const listed = model.hidden !== true;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, {
          id: key,
          name: listed ? model.name || key : null,
          listed,
          contextWindow: Number.isFinite(model.contextWindow) ? model.contextWindow : null,
        });
        continue;
      }
      if (listed) {
        existing.listed = true;
        if (!existing.name) existing.name = model.name || key;
      }
      if (existing.contextWindow === null && Number.isFinite(model.contextWindow)) {
        existing.contextWindow = model.contextWindow;
      }
    }
  }
  return [...byKey.values()].map((model) => ({
    id: model.id,
    name: model.name || model.id,
    ...(model.contextWindow !== null ? { contextWindow: model.contextWindow } : {}),
    ...(model.listed ? {} : { deprecated: true }),
  }));
}
import { applyQoderModelNames } from "@/shared/utils/providerCustomModels";
import { getModelKind } from "@/shared/constants/models";

export const TYPED_KINDS = new Set(["systemone"]);

export function buildStandardProviderModels({
  alias,
  hardcodedModels,
  customModels = [],
  modelAliases = {},
  kindFilter = null,
}) {
  const typed = TYPED_KINDS.has(kindFilter);
  const catalog = typed
    ? hardcodedModels.filter((m) => getModelKind(m) === kindFilter)
    : hardcodedModels;
  const catalogIds = new Set(catalog.map((m) => m.id));

  const aliasModels = typed ? [] : Object.entries(modelAliases).flatMap(([name, value]) => {
    if (!value.startsWith(`${alias}/`)) return [];
    const id = value.slice(alias.length + 1);
    if (catalogIds.has(id) || (catalog.length > 0 && name !== id)) return [];
    return [{ id, name, value, isCustom: true }];
  });

  const aliasIds = new Set(aliasModels.map((m) => m.id));
  const registeredModels = customModels
    .filter((m) => m.providerAlias === alias && !catalogIds.has(m.id) && !aliasIds.has(m.id))
    .filter((m) => !typed || getModelKind(m) === kindFilter)
    .map((m) => ({ id: m.id, name: m.name || m.id, value: `${alias}/${m.id}`, kind: getModelKind(m), isCustom: true }));

  const merged = [
    ...applyQoderModelNames(catalog, customModels, alias).map((m) => ({
      id: m.id,
      name: m.name,
      value: `${alias}/${m.id}`,
      kind: getModelKind(m),
    })),
    ...aliasModels,
    ...registeredModels,
  ];

  const seen = new Set();
  const unique = merged.filter((m) => {
    if (seen.has(m.value)) return false;
    seen.add(m.value);
    return true;
  });

  if (kindFilter) return unique;
  return unique.filter((m) => m.isCustom || !m.kind || m.kind === "llm");
}

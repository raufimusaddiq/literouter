import { PROVIDER_MODELS, PROVIDER_ID_TO_ALIAS, getModelKind } from "@/shared/constants/models";
import {
  ALIAS_TO_ID,
  AI_PROVIDERS,
  FREE_PROVIDERS,
  getProviderAlias,
  resolveProviderId,
  ID_TO_ALIAS,
  isAnthropicCompatibleProvider,
  isOpenAICompatibleProvider,
} from "@/shared/constants/providers";
import { getProviderConnections, getCombos, getCustomModels, getModelAliases } from "@/lib/localDb";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { getKeyAccessContext, filterModelsListForKey } from "@/sse/services/keyAccess.js";
import { fanOutSeats } from "@/sse/services/comboSeats.js";
import { resolveKiroModels } from "open-sse/services/kiroModels.js";
import { resolveKimchiModels } from "open-sse/services/kimchiModels.js";
import { resolveQoderModels, routableQoderModels } from "open-sse/services/qoderModels.js";
import { resolveCopilotModels } from "open-sse/services/copilotModels.js";
import { resolveClinepassModels, resolveClineModels } from "open-sse/services/clinepassModels.js";
import { resolveGrokCliModels } from "open-sse/services/grokCliModels.js";
import { resolveCursorModels } from "open-sse/services/cursorModels.js";
import { resolveZedModels } from "open-sse/shared/zedAuth.js";
import { resolveCommandCodeModels } from "open-sse/services/commandcodeModels.js";
import { resolveOpencodeFreeModels } from "open-sse/services/opencodeFreeModels.js";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { noteUntrackedModel } from "open-sse/providers/trackingGaps.js";
import { isClaudeOAuthConnection } from "@/lib/claudeAgent/install.js";
import { readClaudeCatalog, unionClaudeCatalogs } from "open-sse/services/claudeCatalog.js";
import { updateProviderCredentials } from "@/sse/services/tokenRefresh";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import {
  aggregateComboCapabilities,
  capabilitiesFromServiceKind,
  getCapabilitiesForModel,
} from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { toAnthropicModelList } from "open-sse/utils/anthropicModels.js";
import { buildErrorBody, resolveErrorFormat } from "open-sse/utils/error.js";
import { FORMATS } from "open-sse/translator/formats.js";
import { MAX_COMBO_DEPTH } from "open-sse/config/runtimeConfig.js";
import { nextUrl } from "@/server/http.js";
import { getAzureDeploymentPool } from "open-sse/providers/azureDeployment.js";

const ALIAS_TO_PROVIDER_ID = {
  ...Object.fromEntries(
    Object.entries(PROVIDER_ID_TO_ALIAS).map(([id, alias]) => [alias, id])
  ),
  ...Object.fromEntries(
    Object.entries(ID_TO_ALIAS).map(([id, alias]) => [alias, id])
  ),
  ...ALIAS_TO_ID,
};

function splitSeat(seat) {
  const slash = seat.indexOf("/");
  if (slash <= 0) return null;
  return {
    alias: seat.slice(0, slash),
    model: seat.slice(slash + 1).replace(/\([^()]+\)\s*$/, "").trim(),
  };
}

function makeComboSeatResolver(nestedComboModels) {
  let depth = 0;
  const comboSeatCapabilities = (seat) => {
    const parts = splitSeat(seat);
    if (!parts) {
      const nested = nestedComboModels?.get(seat);
      if (!nested || depth >= MAX_COMBO_DEPTH) return null;
      depth += 1;
      try {
        return aggregateComboCapabilities(nested, nestedComboModels, comboSeatCapabilities);
      } finally {
        depth -= 1;
      }
    }
    return getCapabilitiesForModel(resolveProviderId(parts.alias), parts.model);
  };
  return comboSeatCapabilities;
}

const LIVE_MODEL_RESOLVERS = {
  opencode: async (_conn, { skipDynamicFetch } = {}) => {
    if (skipDynamicFetch) return null;
    const live = await resolveOpencodeFreeModels();
    if (!live?.models?.length) return null;
    const liveIds = new Set(live.models.map((m) => m.id));
    return { models: [...live.models, ...getModelsByProviderId("opencode").filter((m) => !liveIds.has(m.id))] };
  },
  kiro: async (conn) => {
    const result = await resolveKiroModels({
      accessToken: conn.accessToken,
      refreshToken: conn.refreshToken,
      providerSpecificData: conn.providerSpecificData || {}
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  qoder: async (conn) => {
    const result = await resolveQoderModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
      refreshToken: conn.refreshToken,
      email: conn.email,
      displayName: conn.displayName,
      providerSpecificData: conn.providerSpecificData || {}
    });
    const models = routableQoderModels(result);
    if (!models.length) return null;
    return { models: models.map((m) => ({ id: m.id, name: m.name })) };
  },
  kimchi: async (conn) => {
    const result = await resolveKimchiModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
      providerSpecificData: conn.providerSpecificData || {}
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  github: async (conn) => {
    const result = await resolveCopilotModels({
      accessToken: conn.accessToken,
      refreshToken: conn.refreshToken,
      providerSpecificData: conn.providerSpecificData || {}
    }, {
      log: console,
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(conn.id, {
          copilotToken: refreshed.copilotToken,
          copilotTokenExpiresAt: refreshed.copilotTokenExpiresAt,
          existingProviderSpecificData: conn.providerSpecificData || {},
        });
      },
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  clinepass: async (conn) => {
    const result = await resolveClinepassModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  cline: async (conn) => {
    const result = await resolveClineModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  "grok-cli": async (conn) => {
    const proxy = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
    const result = await resolveGrokCliModels({
      ...conn,
      connectionId: conn.id,
    }, {
      log: console,
      proxyOptions: {
        connectionProxyEnabled: proxy.connectionProxyEnabled === true,
        connectionProxyUrl: proxy.connectionProxyUrl || "",
        connectionNoProxy: proxy.connectionNoProxy || "",
        vercelRelayUrl: proxy.vercelRelayUrl || "",
        proxyPoolId: proxy.proxyPoolId || null,
        strictProxy: proxy.strictProxy === true,
      },
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(conn.id, {
          ...refreshed,
          existingProviderSpecificData: conn.providerSpecificData || {},
        });
      },
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  cursor: async (conn) => {
    const result = await resolveCursorModels({
      accessToken: conn.accessToken,
      providerSpecificData: conn.providerSpecificData || {},
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  zed: async (conn) => {
    const result = await resolveZedModels({
      accessToken: conn.accessToken,
      providerSpecificData: conn.providerSpecificData || {},
    });
    if (!result?.models?.length) return null;
    return {
      models: result.models
        .filter((m) => !m.isDisabled)
        .map((m) => ({
          id: m.id,
          name: m.name,
          capabilities: m.supportsTools ? { tools: true } : undefined,
        })),
    };
  },
  commandcode: async () => {
    const result = await resolveCommandCodeModels();
    if (!result?.models?.length) return null;
    return { models: result.models.map(({ id, name }) => ({ id, name })) };
  },
  claude: async (conn) => {
    if (!isClaudeOAuthConnection(conn)) return null;
    const claudeConnections = await getProviderConnections({ provider: "claude", isActive: true });
    const catalogs = claudeConnections
      .filter(isClaudeOAuthConnection)
      .map(readClaudeCatalog)
      .filter((catalog) => catalog?.models?.length);
    if (!catalogs.length) return null;
    const union = unionClaudeCatalogs(catalogs);
    const unionIds = new Set(union.map((model) => model.id));
    const staticExtras = getModelsByProviderId("claude")
      .filter((model) => !unionIds.has(model.id))
      .map((model) => ({ id: model.id, name: model.name || model.id, deprecated: true }));
    return { models: [...union, ...staticExtras] };
  },
};

const parseOpenAIStyleModels = (data) => {
  if (Array.isArray(data)) return data;
  return data?.data || data?.models || data?.results || [];
};

const INTERNAL_MODELS_FETCH_HEADER = "x-9r-internal-models-fetch";

export const LLM_KIND = "llm";

export const MODEL_TYPE_TO_KIND = {
  image: "image",
  tts: "tts",
  embedding: "embedding",
  stt: "stt",
  imageToText: "imageToText",
  video: "video",
  systemone: "systemone",
};

function modelKind(model) {
  const k = model?.kind || model?.type;
  if (!k) return LLM_KIND;
  return MODEL_TYPE_TO_KIND[k] || LLM_KIND;
}

function inferKindFromUnknownModelId(modelId) {
  const lower = String(modelId).toLowerCase();
  if (/embed/.test(lower)) return "embedding";
  if (/tts|speech|audio|voice/.test(lower)) return "tts";
  if (/image|imagen|dall-?e|flux|sdxl|sd-|stable-diffusion/.test(lower)) return "image";
  return LLM_KIND;
}

async function fetchCompatibleModelIds(connection) {
  if (!connection?.apiKey) return [];

  const baseUrl = typeof connection?.providerSpecificData?.baseUrl === "string"
    ? connection.providerSpecificData.baseUrl.trim().replace(/\/$/, "")
    : "";

  if (!baseUrl) return [];

  let url = `${baseUrl}/models`;
  const headers = {
    "Content-Type": "application/json",
  };

  if (isOpenAICompatibleProvider(connection.provider)) {
    headers.Authorization = `Bearer ${connection.apiKey}`;
  } else if (isAnthropicCompatibleProvider(connection.provider)) {
    if (url.endsWith("/messages/models")) {
      url = url.slice(0, -9);
    } else if (url.endsWith("/messages")) {
      url = `${url.slice(0, -9)}/models`;
    }
    headers["x-api-key"] = connection.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    headers.Authorization = `Bearer ${connection.apiKey}`;
  } else {
    return [];
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    const response = await fetch(url, {
      method: "GET",
      headers: { ...headers, [INTERNAL_MODELS_FETCH_HEADER]: "1" },
      cache: "no-store",
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (!response.ok) return [];

    const data = await response.json();
    const rawModels = parseOpenAIStyleModels(data);

    return Array.from(
      new Set(
        rawModels
          .map((model) => model?.id || model?.name || model?.model)
          .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "")
      )
    );
  } catch {
    return [];
  }
}

function providerMatchesKinds(providerId, kindFilter, candidateModels) {
  const provider = AI_PROVIDERS[providerId];
  const kinds = Array.isArray(provider?.serviceKinds) && provider.serviceKinds.length > 0
    ? provider.serviceKinds
    : [LLM_KIND];
  if (kinds.length === 1 && kinds[0] === "systemone") return kindFilter.includes("systemone");
  if (kindFilter.some((k) => kinds.includes(k))) return true;
  const models = candidateModels
    || (PROVIDER_MODELS[PROVIDER_ID_TO_ALIAS[providerId] || providerId] || []);
  return models.some((model) => {
    const modelId = typeof model === "string" ? model : model.id;
    if (!modelId) return false;
    return kindFilter.includes(modelKind(model) === LLM_KIND
      ? inferKindFromUnknownModelId(modelId)
      : modelKind(model));
  });
}

function comboMatchesKinds(combo, kindFilter) {
  const kind = combo?.kind || LLM_KIND;
  return kindFilter.includes(kind);
}

function seatThinkingLevels(seat) {
  const parts = splitSeat(seat);
  if (!parts) return null;
  return getThinkingLevels(resolveProviderId(parts.alias), parts.model);
}

function comboSeatLimits(seats, combosByName, comboSeatNestedNames, visiting = new Set()) {
  let contextWindow = Infinity;
  let maxOutput = Infinity;
  for (const seat of seats) {
    if (typeof seat !== "string") continue;
    const nested = splitSeat(seat) ? null : combosByName.get(seat);
    if (nested) {
      if (visiting.has(seat)) continue;
      visiting.add(seat);
      const nestedLimits = comboSeatLimits(
        Array.isArray(nested.models) ? nested.models : [],
        combosByName,
        comboSeatNestedNames,
        visiting,
      );
      visiting.delete(seat);
      if (Number.isFinite(nestedLimits.contextWindow)) contextWindow = Math.min(contextWindow, nestedLimits.contextWindow);
      if (Number.isFinite(nestedLimits.maxOutput)) maxOutput = Math.min(maxOutput, nestedLimits.maxOutput);
      continue;
    }
    const caps = aggregateComboCapabilities([seat], null, makeComboSeatResolver(comboSeatNestedNames));
    if (Number.isFinite(caps?.contextWindow)) contextWindow = Math.min(contextWindow, caps.contextWindow);
    if (Number.isFinite(caps?.maxOutput)) maxOutput = Math.min(maxOutput, caps.maxOutput);
  }

  return {
    contextWindow: Number.isFinite(contextWindow) ? contextWindow : undefined,
    maxOutput: Number.isFinite(maxOutput) ? maxOutput : undefined,
  };
}

function buildModelLimit(contextWindow, maxOutput) {
  const limit = {};
  if (Number.isFinite(contextWindow)) limit.context = contextWindow;
  if (Number.isFinite(maxOutput)) limit.output = maxOutput;
  return Object.keys(limit).length > 0 ? limit : null;
}

export async function buildModelsList(kindFilter, options = {}) {
  const skipDynamicFetch = options.skipDynamicFetch === true;
  let connections = [];
  try {
    connections = await getProviderConnections({}, { clone: false });
    connections = connections.filter(c => c.isActive !== false);
  } catch (e) {
    console.log("Could not fetch providers, returning all models");
  }

  let combos = [];
  try {
    combos = await getCombos();
  } catch (e) {
    console.log("Could not fetch combos");
  }

  let customModels = [];
  try {
    customModels = await getCustomModels();
  } catch (e) {
    console.log("Could not fetch custom models");
  }

  let modelAliases = {};
  try {
    modelAliases = await getModelAliases();
  } catch (e) {
    console.log("Could not fetch model aliases");
  }

  let disabledByAlias = {};
  try {
    disabledByAlias = await getDisabledModels();
  } catch (e) {
    console.log("Could not fetch disabled models");
  }
  const isDisabled = (alias, modelId) => Array.isArray(disabledByAlias[alias]) && disabledByAlias[alias].includes(modelId);

  const activeConnectionByProvider = new Map();
  for (const conn of connections) {
    if (!activeConnectionByProvider.has(conn.provider)) {
      activeConnectionByProvider.set(conn.provider, structuredClone(conn));
    }
  }

  for (const [id, provider] of Object.entries(FREE_PROVIDERS || {})) {
    if (provider?.noAuth && !activeConnectionByProvider.has(id)) {
      activeConnectionByProvider.set(id, {
        id: "noauth",
        provider: id,
        isActive: true,
      });
    }
  }

  const models = [];
  const combosByName = new Map(
    combos.filter((c) => typeof c?.name === "string").map((c) => [c.name, c]),
  );
  const comboSeatNestedNames = new Map(
    [...combosByName.entries()]
      .filter(([, combo]) => Array.isArray(combo.models))
      .map(([name, combo]) => [name, combo.models]),
  );

  const comboNames = new Set(combosByName.keys());

  if (connections.length === 0) {
    for (const [alias, providerModels] of Object.entries(PROVIDER_MODELS)) {
      const providerId = ALIAS_TO_PROVIDER_ID[alias] || alias;
      if (!providerMatchesKinds(providerId, kindFilter)) continue;
      for (const model of providerModels) {
        if (!kindFilter.includes(modelKind(model))) continue;
        if (isDisabled(alias, model.id) || isDisabled(providerId, model.id)) continue;
        models.push({
          id: `${alias}/${model.id}`,
          object: "model",
          owned_by: alias,
        });
      }
    }

    for (const customModel of customModels) {
      if (!customModel?.id || (customModel.type && customModel.type !== "llm")) continue;
      if (!kindFilter.includes(LLM_KIND)) continue;
      const providerAlias = customModel.providerAlias;
      if (!providerAlias) continue;

      const modelId = String(customModel.id).trim();
      if (!modelId) continue;

      models.push({
        id: `${providerAlias}/${modelId}`,
        object: "model",
        owned_by: providerAlias,
      });
    }
  } else {
    for (const [providerId, conn] of activeConnectionByProvider.entries()) {
      const staticAlias = PROVIDER_ID_TO_ALIAS[providerId] || providerId;
      const outputAlias = (
        conn?.providerSpecificData?.prefix
        || getProviderAlias(providerId)
        || staticAlias
      ).trim();
      const providerModels = PROVIDER_MODELS[staticAlias] || [];
      let enabledModels = conn?.providerSpecificData?.enabledModels;
      if (providerId === "azure") {
        const pooledModels = connections.filter((connection) => connection.provider === providerId)
          .flatMap((connection) => getAzureDeploymentPool(connection.providerSpecificData));
        enabledModels = [...(Array.isArray(enabledModels) ? enabledModels : []), ...pooledModels];
      }
      const hasExplicitEnabledModels =
        Array.isArray(enabledModels) && enabledModels.length > 0;
      const isCompatibleProvider =
        isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId);
      const catalogProvider = isCompatibleProvider ? outputAlias : providerId;
      if (!providerMatchesKinds(
        providerId,
        kindFilter,
        hasExplicitEnabledModels ? enabledModels : undefined,
      )) continue;

      const staticModelKindById = new Map(
        providerModels.map((m) => [m.id, modelKind(m)])
      );
      let liveModelKindById = new Map();
      let liveCapabilitiesById = new Map();
      let liveContextById = new Map();
      let liveDeprecatedIds = new Set();

      let rawModelIds = hasExplicitEnabledModels
        ? Array.from(
            new Set(
              enabledModels.filter(
                (modelId) => typeof modelId === "string" && modelId.trim() !== "",
              ),
            ),
          )
        : providerModels.map((model) => model.id);

      if (isCompatibleProvider && rawModelIds.length === 0 && !skipDynamicFetch) {
        rawModelIds = await fetchCompatibleModelIds(conn);
      }

      const liveResolver = LIVE_MODEL_RESOLVERS[providerId];
      if (liveResolver && !hasExplicitEnabledModels) {
        try {
          const live = await liveResolver(conn, { skipDynamicFetch });
          if (live?.models?.length) {
            rawModelIds = live.models.map((m) => m.id);
            for (const model of live.models) noteUntrackedModel(providerId, model.id, "v1-models");
            liveModelKindById = new Map(
              live.models
                .filter((m) => m?.id)
                .map((m) => [m.id, modelKind(m)])
            );
            liveCapabilitiesById = new Map(
              live.models
                .filter((m) => m?.id && m.capabilities)
                .map((m) => [m.id, m.capabilities])
            );
            liveContextById = new Map(
              live.models
                .filter((m) => m?.id && Number.isFinite(m.contextWindow))
                .map((m) => [m.id, m.contextWindow])
            );
            liveDeprecatedIds = new Set(
              live.models.filter((m) => m?.deprecated).map((m) => m.id)
            );
          }
        } catch (err) {
          console.log(`Live model fetch failed for ${providerId}: ${err?.message || err}`);
        }
      }

      const modelIds = rawModelIds
        .map((modelId) => {
          if (modelId.startsWith(`${outputAlias}/`)) {
            return modelId.slice(outputAlias.length + 1);
          }
          if (modelId.startsWith(`${staticAlias}/`)) {
            return modelId.slice(staticAlias.length + 1);
          }
          if (modelId.startsWith(`${providerId}/`)) {
            return modelId.slice(providerId.length + 1);
          }
          return modelId;
        })
        .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

      const customModelKindById = new Map();
      const customModelIds = customModels
        .filter((m) => {
          if (!m?.id) return false;
          const kind = getModelKind(m) || LLM_KIND;
          if (!kindFilter.includes(kind) && !(kind === "imageToText" && kindFilter.includes(LLM_KIND))) return false;
          const alias = m.providerAlias;
          return alias === staticAlias || alias === outputAlias || alias === providerId;
        })
        .map((m) => {
          const modelId = String(m.id).trim();
          if (modelId) customModelKindById.set(modelId, getModelKind(m) || LLM_KIND);
          return modelId;
        })
        .filter((modelId) => modelId !== "");

      const aliasModelIds = Object.values(modelAliases || {})
        .filter((fullModel) => {
          if (typeof fullModel !== "string" || !fullModel.includes("/")) return false;
          return (
            fullModel.startsWith(`${outputAlias}/`) ||
            fullModel.startsWith(`${staticAlias}/`) ||
            fullModel.startsWith(`${providerId}/`)
          );
        })
        .map((fullModel) => {
          if (fullModel.startsWith(`${outputAlias}/`)) {
            return fullModel.slice(outputAlias.length + 1);
          }
          if (fullModel.startsWith(`${staticAlias}/`)) {
            return fullModel.slice(staticAlias.length + 1);
          }
          if (fullModel.startsWith(`${providerId}/`)) {
            return fullModel.slice(providerId.length + 1);
          }
          return fullModel;
        })
        .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

      const mergedModelIds = Array.from(new Set([...modelIds, ...customModelIds, ...aliasModelIds]));

      for (const modelId of mergedModelIds) {
        const customKind = customModelKindById.get(modelId);
        const liveKind = liveModelKindById.get(modelId);
        const kind = customKind || liveKind || staticModelKindById.get(modelId) || inferKindFromUnknownModelId(modelId);
        const allowAsLlm = kind === "imageToText" && kindFilter.includes(LLM_KIND);
        if (!kindFilter.includes(kind) && !allowAsLlm) continue;
        if (isDisabled(outputAlias, modelId) || isDisabled(staticAlias, modelId) || isDisabled(providerId, modelId)) continue;

        const model = {
          id: `${outputAlias}/${modelId}`,
          object: "model",
          owned_by: outputAlias,
        };
        const caps = liveCapabilitiesById.get(modelId)
          || capabilitiesFromServiceKind(customKind || liveKind)
          || (kind === LLM_KIND ? getCapabilitiesForModel(providerId, modelId, catalogProvider) : null);
        if (caps) model.capabilities = caps;
        if (kind === LLM_KIND || allowAsLlm) {
          let contextWindow = liveContextById.get(modelId) ?? caps?.contextWindow;
          let maxOutput = caps?.maxOutput;
          if (!Number.isFinite(contextWindow) || !Number.isFinite(maxOutput)) {
            const fallback = getCapabilitiesForModel(providerId, modelId, catalogProvider);
            if (!Number.isFinite(contextWindow)) contextWindow = fallback.contextWindow;
            if (!Number.isFinite(maxOutput)) maxOutput = fallback.maxOutput;
          }
          if (Number.isFinite(contextWindow)) model.context_length = contextWindow;
          if (Number.isFinite(maxOutput)) model.max_completion_tokens = maxOutput;
          const limit = buildModelLimit(contextWindow, maxOutput);
          if (limit) model.limit = limit;
          const thinkingLevels = getThinkingLevels(providerId, modelId);
          if (Array.isArray(thinkingLevels) && thinkingLevels.length > 0) model.thinking_levels = thinkingLevels;
        }
        if (liveDeprecatedIds.has(modelId)) model.deprecated = true;
        models.push(model);
      }

    }
  }

  const providerModelIds = models.map((m) => m.id);
  const comboEntries = [];

  for (const combo of combos) {
    if (!comboMatchesKinds(combo, kindFilter)) continue;
    const entry = {
      id: combo.name,
      object: "model",
      owned_by: "combo",
    };
    if (combo.kind === "webSearch" || combo.kind === "webFetch") {
      entry.kind = combo.kind;
    } else {
      const seats = fanOutSeats(Array.isArray(combo.models) ? combo.models : [], providerModelIds, comboNames, modelAliases);
      const caps = aggregateComboCapabilities(seats, combosByName, makeComboSeatResolver(comboSeatNestedNames));
      if (caps) entry.capabilities = caps;
      const { contextWindow, maxOutput } = comboSeatLimits(seats, combosByName, comboSeatNestedNames);
      if (Number.isFinite(contextWindow)) entry.context_length = contextWindow;
      if (Number.isFinite(maxOutput)) entry.max_completion_tokens = maxOutput;
      const comboLimit = buildModelLimit(contextWindow, maxOutput);
      if (comboLimit) entry.limit = comboLimit;
      const thinkingLevels = seats.length ? seatThinkingLevels(seats[0]) : null;
      if (Array.isArray(thinkingLevels) && thinkingLevels.length > 0) entry.thinking_levels = thinkingLevels;
    }
    comboEntries.push(entry);
  }

  const dedupedModels = [];
  const seenModelIds = new Set();
  for (const model of [...comboEntries, ...models]) {
    if (!model?.id || seenModelIds.has(model.id)) continue;
    seenModelIds.add(model.id);
    dedupedModels.push(model);
  }

  return dedupedModels;
}

export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

export async function GET(request) {
  try {
    const skipDynamicFetch = request?.headers?.get(INTERNAL_MODELS_FETCH_HEADER) === "1";
    const kind = nextUrl(request).searchParams?.get("kind");
    const kindFilter = kind ? [kind] : [LLM_KIND];
    const data = await filterModelsListForKey(
      await getKeyAccessContext(request),
      await buildModelsList(kindFilter, { skipDynamicFetch })
    );
    if (request.headers.get("anthropic-version")) {
      const params = nextUrl(request).searchParams;
      return Response.json(
        toAnthropicModelList(data, {
          limit: params?.get("limit"),
          afterId: params?.get("after_id"),
          beforeId: params?.get("before_id"),
        }),
        { headers: { "Access-Control-Allow-Origin": "*" } }
      );
    }
    return Response.json({ object: "list", data }, {
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  } catch (error) {
    console.log("Error fetching models:", error);
    const format = request.headers.get("anthropic-version") ? FORMATS.CLAUDE : resolveErrorFormat(null);
    return Response.json(buildErrorBody(500, error.message, format), { status: 500 });
  }
}

import { proxyAwareFetch } from "../utils/proxyFetch.js";
import minimaxProvider from "../providers/registry/minimax.js";
import minimaxCnProvider from "../providers/registry/minimax-cn.js";

const TTL_MS = 10 * 60 * 1000;
const RETRY_MS = 30_000;
const MAX_ACCOUNTS = 128;
const FETCH_TIMEOUT_MS = 5000;

const REGIONS = {
  minimax: {
    provider: minimaxProvider,
    openai: "https://api.minimax.io/v1/models",
    anthropic: "https://api.minimax.io/anthropic/v1/models",
  },
  "minimax-cn": {
    provider: minimaxCnProvider,
    openai: "https://api.minimaxi.com/v1/models",
    anthropic: "https://api.minimaxi.com/anthropic/v1/models",
  },
};

const cache = new Map();
const transientConnections = new WeakMap();

function catalogCacheKey(connection) {
  const { provider, id, updatedAt } = connection;
  if (id && updatedAt) return JSON.stringify([provider, id, updatedAt]);
  if (!transientConnections.has(connection)) transientConnections.set(connection, crypto.randomUUID());
  return JSON.stringify([provider, transientConnections.get(connection)]);
}

async function fetchModels(url, headers, options) {
  try {
    const init = {
      headers,
      redirect: "error",
      cache: "no-store",
      signal: options.signal,
    };
    const response = options.fetchImpl
      ? await options.fetchImpl(url, init, options.proxyOptions)
      : await proxyAwareFetch(url, init, options.proxyOptions);
    if (!response.ok) return null;
    const { data } = await response.json();
    if (!Array.isArray(data)) return null;
    const models = [];
    for (const model of data) {
      const id = typeof model?.id === "string" ? model.id.trim() : "";
      if (!id) continue;
      const displayName = typeof model.display_name === "string" ? model.display_name.trim() : "";
      models.push({ id, ...(displayName ? { display_name: displayName } : {}) });
    }
    return models.length ? models : null;
  } catch {
    return null;
  }
}

export async function resolveMiniMaxModels(connection, options = {}) {
  const key = connection?.apiKey;
  const region = REGIONS[connection?.provider];
  if (!key || !Object.hasOwn(REGIONS, connection.provider)) return null;

  const settings = typeof options === "function" ? { fetchImpl: options } : options;
  const cacheKey = catalogCacheKey(connection);
  const previous = cache.get(cacheKey);
  if (previous?.pending) return previous.pending;
  if (previous?.expiresAt > Date.now()) return previous.result;

  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const signal = settings.signal ? AbortSignal.any([settings.signal, timeout]) : timeout;
  const fetchOptions = { ...settings, signal };

  const pending = (async () => {
    const [openai, anthropic] = await Promise.all([
      fetchModels(region.openai, { Authorization: `Bearer ${key}` }, fetchOptions),
      fetchModels(region.anthropic, {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      }, fetchOptions),
    ]);
    const lists = {
      openai: openai ?? previous?.lists?.openai,
      anthropic: anthropic ?? previous?.lists?.anthropic,
    };
    const names = new Map();
    for (const model of [...(lists.openai ?? []), ...(lists.anthropic ?? [])]) {
      names.set(model.id, model.display_name || names.get(model.id) || model.id);
    }

    const byId = new Map(region.provider.models.map((model) => [model.id, model]));
    for (const [id, name] of names) {
      const existing = byId.get(id);
      byId.set(id, { ...existing, id, name: name === id ? existing?.name || id : name });
    }
    const result = names.size ? { models: [...byId.values()] } : null;
    cache.set(cacheKey, {
      result,
      lists,
      expiresAt: Date.now() + (openai && anthropic ? TTL_MS : RETRY_MS),
    });
    return result;
  })();

  if (cache.size >= MAX_ACCOUNTS && !previous) cache.delete(cache.keys().next().value);
  cache.set(cacheKey, { pending });
  return pending;
}

import { getSettings, getProviderNodeById, getProviderNodes, getCustomModels } from "@/lib/db/index.js";
import { SSE_NO_COMPRESS_HEADERS } from "open-sse/utils/sseConstants.js";
import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { PROVIDERS, resolveProviderId } from "open-sse/providers/index.js";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { getKeyAccessContext, enforceKeyAccess, enforceKeyAccessResolved, enforceKeyBudget } from "../services/keyAccess.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { extractUsageFromResponse, saveUsageStats } from "open-sse/handlers/chatCore/requestDetail.js";
import { trackPendingRequest } from "@/lib/usageDb.js";
import { parseTenantLabel } from "@/shared/utils/tenant.js";
import { stripReasoningSuffix } from "open-sse/providers/modelCatalogKeys.js";

const FALLBACK_STATUSES = new Set([401, 403, 408, 429, 500, 502, 503, 504, 529]);

export const FORWARDED_REQUEST_HEADERS = [
  "Idempotency-Key",
  "TypeSafe-Danger-Zone-Images",
  "TypeSafe-Danger-Zone-Long-Context",
];

export function pickForwardedHeaders(request) {
  const headers = {};
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers[name] = value;
  }
  return headers;
}

export function systemOneError(status, message, headers = {}) {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", ...headers },
  });
}

function queryModelFrom(source) {
  if (!source) return "";
  if (typeof source === "string") {
    const trimmed = source.trim();
    if (!trimmed) return "";
    const queryIndex = trimmed.indexOf("?");
    if (queryIndex !== -1) {
      const value = new URLSearchParams(trimmed.slice(queryIndex + 1)).get("model");
      return value ? value.trim() : "";
    }
    if (trimmed.includes("=")) {
      const value = new URLSearchParams(trimmed).get("model");
      if (value !== null) return value.trim();
    }
    return trimmed;
  }
  if (typeof source.searchParams?.get === "function") {
    const value = source.searchParams.get("model");
    return typeof value === "string" ? value.trim() : "";
  }
  if (typeof source.url === "string") {
    try {
      const value = new URL(source.url).searchParams.get("model");
      return typeof value === "string" ? value.trim() : "";
    } catch {
      return "";
    }
  }
  if (typeof source.get === "function" && typeof source.headers === "undefined") {
    const value = source.get("model");
    return typeof value === "string" ? value.trim() : "";
  }
  if (typeof source.queryModel === "string") return source.queryModel.trim();
  if (typeof source.model === "string") return source.model.trim();
  return "";
}

export function isSystemOneModelAllowed(provider, model, { entry = null, customModels = [], isCustomNode = false } = {}) {
  if (isCustomNode) return true;
  const modelId = stripReasoningSuffix(model);
  const isCustom = customModels.some((m) => m?.id === modelId
    && (m.providerAlias === provider || resolveProviderId(m.providerAlias) === provider)
    && (m.kind || m.type) === "systemone");
  if (isCustom) return true;
  const entryKind = entry?.kind || entry?.type || null;
  if (entryKind) return entryKind === "systemone";
  return ((provider === "typesafe" || provider === "opencode" || provider === "opencode-go") && /^jev-/.test(modelId))
    || (provider === "subq" && /^subq-snap-/.test(modelId));
}

export async function normalizeSystemOneRequest(body, querySource = null) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Request body must be a JSON object" };
  }

  const hasBodyModel = Object.prototype.hasOwnProperty.call(body, "model");
  if (hasBodyModel && typeof body.model !== "string") {
    return { error: "Invalid model" };
  }
  const bodyModel = hasBodyModel ? body.model.trim() : "";
  if (hasBodyModel && !bodyModel) {
    return { error: "Missing model" };
  }
  const queryModel = queryModelFrom(querySource);
  if (bodyModel && queryModel && bodyModel !== queryModel) {
    return { error: "Model in body and query must match" };
  }
  const rawModel = bodyModel || queryModel || "jev-latest";

  const [prefix, ...rest] = rawModel.split("/");
  const provider = rest.length
    ? (isCustomSystemOneProvider(prefix) ? prefix : await resolveSystemOneNodeByPrefix(prefix) || resolveProviderId(prefix))
    : "typesafe";
  const model = rest.length ? rest.join("/") : rawModel;
  const config = PROVIDERS[provider];
  const isCustomNode = isCustomSystemOneProvider(provider);
  if (!model || (!config?.systemOneTransport && config?.format !== "systemone" && !config?.systemoneConfig && !isCustomNode)) {
    return { error: `Unsupported System One provider or model: ${rawModel}` };
  }
  const modelId = stripReasoningSuffix(model);
  const models = isCustomNode ? [] : getModelsByProviderId(provider);
  const entry = isCustomNode ? null : models.find((candidate) => candidate.id === modelId);
  const customModels = isCustomNode || entry ? [] : await getCustomModels();
  if (!isSystemOneModelAllowed(provider, modelId, { entry, customModels, isCustomNode })) {
    return { error: `Unsupported model for ${provider}: ${model}` };
  }
  if (!Object.prototype.hasOwnProperty.call(body, "state")) {
    return { error: "Missing state" };
  }
  const shape = entry ? entry.payloadShape || "questions" : null;
  if (shape) {
    if (!isNonEmptyMap(body[shape])) return { error: `${shape} must be a non-empty object` };
  } else if (!isNonEmptyMap(body.questions) && !isNonEmptyMap(body.fields)) {
    return { error: "questions or fields must be a non-empty object" };
  }

  const upstreamModel = (config?.systemOneTransport || config?.systemoneConfig) && entry?.upstreamModelId ? entry.upstreamModelId : modelId;
  return { provider, model: modelId, body: { ...body, model: upstreamModel } };
}

function isNonEmptyMap(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0;
}

export function unwrapSystemOneEnvelope(payload, wrapper) {
  const inner = wrapper && payload && typeof payload === "object" ? payload[wrapper] : null;
  if (inner && typeof inner === "object" && inner.answers && !payload.answers) return inner;
  return payload;
}

export function isCustomSystemOneProvider(providerId) {
  return typeof providerId === "string" && providerId.startsWith("systemone-");
}

export async function resolveSystemOneNodeByPrefix(displayPrefix) {
  const nodes = await getProviderNodes({ type: "systemone" });
  const node = nodes.find((n) => n.prefix === displayPrefix);
  return node?.id || null;
}

function buildUpstreamForm(form, body) {
  const out = new FormData();
  out.append("request", new Blob([JSON.stringify(body)], { type: "application/json" }));
  for (const [name, value] of form.entries()) {
    if (name === "request") continue;
    if (typeof value === "string") out.append(name, value);
    else if (value && typeof value.name === "string" && value.name) out.append(name, value, value.name);
    else out.append(name, value);
  }
  return out;
}

function copyHeaders(response) {
  const headers = { "access-control-allow-origin": "*" };
  const excluded = new Set([
    "connection", "keep-alive", "transfer-encoding", "upgrade", "content-length", "content-encoding",
    "access-control-allow-origin", "set-cookie", "www-authenticate",
  ]);
  response.headers.forEach((value, name) => {
    if (!excluded.has(name.toLowerCase())) headers[name.toLowerCase()] = value;
  });
  if ((headers["content-type"] || "").includes("text/event-stream")) {
    for (const [k, v] of Object.entries(SSE_NO_COMPRESS_HEADERS)) headers[k.toLowerCase()] = v;
  }
  return headers;
}

async function readFailure(response) {
  const text = await response.text().catch(() => "");
  let message = text || `Upstream error: ${response.status}`;
  try {
    const parsed = JSON.parse(text);
    message = parsed?.error?.message || parsed?.message || message;
  } catch {}
  return { text, message };
}

function recordSystemOneUsage(payload, provider, model, connectionId, apiKey, tenant = null) {
  try {
    const usage = extractUsageFromResponse(payload);
    saveUsageStats({
      provider,
      model,
      tokens: usage,
      connectionId,
      apiKey,
      tenant,
      endpoint: "/v1/systemone",
      silent: true,
    });
  } catch {}
}

export async function handleSystemOne(request) {
  const contentEncoding = request.headers.get("content-encoding");
  if (contentEncoding && contentEncoding.trim().toLowerCase() !== "identity") {
    return systemOneError(415, "Unsupported Content-Encoding");
  }
  const contentType = (request.headers.get("content-type") || "").toLowerCase();
  const isMultipart = contentType.startsWith("multipart/form-data");
  let parsedBody;
  let formParts = null;
  if (isMultipart) {
    let form;
    try {
      form = await request.formData();
    } catch {
      return systemOneError(400, "Invalid multipart body");
    }
    const rawRequest = form.get("request");
    if (rawRequest == null) return systemOneError(400, "Missing request part");
    let requestText;
    if (typeof rawRequest === "string") requestText = rawRequest;
    else if (typeof rawRequest.text === "function") {
      try {
        requestText = await rawRequest.text();
      } catch {
        return systemOneError(400, "Invalid JSON body");
      }
    } else {
      return systemOneError(400, "Invalid JSON body");
    }
    try {
      parsedBody = JSON.parse(requestText);
    } catch {
      return systemOneError(400, "Invalid JSON body");
    }
    formParts = form;
  } else {
    try {
      parsedBody = await request.json();
    } catch {
      return systemOneError(400, "Invalid JSON body");
    }
  }
  const clientApiKey = extractApiKey(request);
  const tenant = parseTenantLabel(request.headers.get("x-tenant"));
  const settings = await getSettings();
  if (settings.requireApiKey && (!clientApiKey || !(await isValidApiKey(clientApiKey)))) {
    return systemOneError(401, clientApiKey ? "Invalid API key" : "Missing API key");
  }

  let queryModel = "";
  try {
    queryModel = new URL(request.url).searchParams.get("model")?.trim() || "";
  } catch {}
  const bodyModelForAccess = typeof parsedBody?.model === "string" ? parsedBody.model.trim() : "";
  const accessModel = bodyModelForAccess || queryModel || "jev-latest";
  const qualifiedAccessModel = accessModel.includes("/") ? accessModel : `typesafe/${accessModel}`;
  const keyAccess = await getKeyAccessContext(request);
  const preAccessDenied = await enforceKeyAccess(keyAccess, qualifiedAccessModel);
  if (preAccessDenied) return preAccessDenied;
  const keyBudgetDenied = await enforceKeyBudget(keyAccess);
  if (keyBudgetDenied) return keyBudgetDenied;

  const input = await normalizeSystemOneRequest(parsedBody, queryModel);
  if (input.error) return systemOneError(400, input.error);

  const { provider, model, body } = input;
  const resolvedAccessDenied = await enforceKeyAccessResolved(keyAccess, `${provider}/${model}`, provider, model);
  if (resolvedAccessDenied) return resolvedAccessDenied;

  const customNode = isCustomSystemOneProvider(provider) ? await getProviderNodeById(provider) : null;
  if (isCustomSystemOneProvider(provider) && !customNode) {
    return systemOneError(400, `Unknown System One provider: ${provider}`);
  }
  const excluded = new Set();
  let lastFailure = null;
  const maxAttempts = Math.max(1, Number(process.env.MAX_ACCOUNT_FALLBACK_ATTEMPTS) || 10);

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const credentials = await getProviderCredentials(provider, excluded, model);
    if (!credentials || credentials.allRateLimited) {
      if (lastFailure) {
        return new Response(lastFailure.text, {
          status: lastFailure.status,
          headers: lastFailure.headers,
        });
      }
      const retryAfter = credentials?.retryAfter
        ? Math.max(Math.ceil((new Date(credentials.retryAfter).getTime() - Date.now()) / 1000), 1)
        : null;
      return systemOneError(429, credentials?.lastError || `No active credentials for provider: ${provider}`, retryAfter ? { "Retry-After": String(retryAfter) } : {});
    }

    const config = customNode
      ? { baseUrl: customNode.baseUrl, format: customNode.apiType === "responses" ? "openai-responses" : "openai" }
      : PROVIDERS[provider];
    const systemOneBaseUrl = config.systemOneTransport?.baseUrl || config.systemoneConfig?.baseUrl || config.baseUrl || "";
    const systemOneUrl = systemOneBaseUrl
      .replace("{accountId}", encodeURIComponent(credentials.providerSpecificData?.accountId || ""))
      .replace("{model}", model);
    const proxyOptions = credentials.providerSpecificData || null;
    const releasePending = trackPendingRequest(model, provider, credentials.connectionId, request.signal);
    try {
      const headers = {
        ...pickForwardedHeaders(request),
        Authorization: `Bearer ${credentials.apiKey || credentials.accessToken}`,
      };
      let upstreamBody;
      if (isMultipart) {
        upstreamBody = buildUpstreamForm(formParts, body);
      } else {
        headers["Content-Type"] = "application/json";
        upstreamBody = JSON.stringify(body);
      }
      const response = await proxyAwareFetch(systemOneUrl, {
        method: "POST",
        headers,
        body: upstreamBody,
        signal: request.signal,
      }, proxyOptions);

      if (response.ok) {
        await clearAccountError(credentials.connectionId, credentials, model);
        const wrapper = config.systemOneTransport?.responseWrapper || config.systemoneConfig?.responseWrapper;
        if (!wrapper) {
          response.clone().json()
            .then((payload) => recordSystemOneUsage(payload, provider, model, credentials.connectionId, clientApiKey, tenant))
            .catch(() => {});
          return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers: copyHeaders(response),
          });
        }
        const text = await response.text();
        let payload = null;
        try {
          payload = JSON.parse(text);
        } catch {}
        const unwrapped = unwrapSystemOneEnvelope(payload, wrapper);
        const inner = payload && typeof payload === "object" ? payload[wrapper] : null;
        const usagePayload = payload?.usage
          ? payload
          : inner?.usage
            ? inner
            : unwrapped;
        if (usagePayload) recordSystemOneUsage(usagePayload, provider, model, credentials.connectionId, clientApiKey, tenant);
        return new Response(unwrapped === payload ? text : JSON.stringify(unwrapped), {
          status: response.status,
          statusText: response.statusText,
          headers: copyHeaders(response),
        });
      }

      const failure = await readFailure(response);
      lastFailure = { ...failure, status: response.status, headers: copyHeaders(response) };
      if (!FALLBACK_STATUSES.has(response.status)) {
        return new Response(failure.text, { status: response.status, headers: lastFailure.headers });
      }

      const fallback = await markAccountUnavailable(credentials.connectionId, response.status, failure.message, provider, model);
      if (!fallback.shouldFallback) {
        return new Response(failure.text, { status: response.status, headers: lastFailure.headers });
      }
      excluded.add(credentials.connectionId);
    } catch (error) {
      if (request.signal?.aborted || error?.name === "AbortError") {
        return systemOneError(499, "Client closed request");
      }
      lastFailure = {
        text: JSON.stringify({ error: { message: error.message || "Upstream request failed" } }),
        status: 502,
        headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      };
      const fallback = await markAccountUnavailable(credentials.connectionId, 502, error.message, provider, model);
      if (!fallback.shouldFallback) return new Response(lastFailure.text, { status: 502, headers: lastFailure.headers });
      excluded.add(credentials.connectionId);
    } finally {
      releasePending();
    }
  }

  return lastFailure
    ? new Response(lastFailure.text, { status: lastFailure.status, headers: lastFailure.headers })
    : systemOneError(503, "All provider accounts unavailable");
}

import {
  STALE_SOCKET_ERROR_CODES,
  NON_STALE_SOCKET_ERROR_CODES,
  STALE_SOCKET_ERROR_SUBSTRINGS,
  isFreshSocketReplayEnabled,
  UNDICI_BACKSTOP_MS,
} from "../config/runtimeConfig.js";
import { dbg } from "./debugLog.js";

const nativeFetch = globalThis.fetch;
const NATIVE_FETCH = Symbol.for("literouter.nativeFetch");
if (!globalThis[NATIVE_FETCH]) globalThis[NATIVE_FETCH] = nativeFetch;
const SYSTEM_CA = Symbol.for("literouter.systemCaList");

export const NODE_FETCH_DEFAULT_HEADERS = Object.freeze({
  "accept-encoding": "gzip, deflate",
  "accept-language": "*",
  "sec-fetch-mode": "cors",
  "user-agent": "node",
});

const CACHE_MODE_HEADERS = {
  "no-store": { "cache-control": "no-cache", pragma: "no-cache" },
  reload: { "cache-control": "no-cache", pragma: "no-cache" },
  "no-cache": { "cache-control": "max-age=0" },
};

function isPlainHeaders(headers) {
  return headers === undefined || headers === null || (typeof headers === "object" && !Array.isArray(headers) && !(headers instanceof Headers));
}

function withNodeDefaults(url, options) {
  const cache = options?.cache ?? (url instanceof Request ? url.cache : undefined);
  const defaults = Object.entries({ ...NODE_FETCH_DEFAULT_HEADERS, ...CACHE_MODE_HEADERS[cache] });
  if (!(url instanceof Request) && isPlainHeaders(options?.headers)) {
    const headers = { ...options?.headers };
    const present = new Set(Object.keys(headers).map((k) => k.toLowerCase()));
    for (const [name, value] of defaults) if (!present.has(name)) headers[name] = value;
    return { ...options, headers };
  }
  const headers = new Headers(url instanceof Request ? url.headers : undefined);
  if (options?.headers) new Headers(options.headers).forEach((value, name) => headers.set(name, value));
  for (const [name, value] of defaults) if (!headers.has(name)) headers.set(name, value);
  return { ...options, headers };
}

function originalFetch(url, rawOptions) {
  const options = withNodeDefaults(url, rawOptions);
  const system = globalThis[SYSTEM_CA];
  const ca = options?.tls?.ca;
  const callerCa = Array.isArray(ca) ? ca.length > 0 : Boolean(ca);
  if (!system || callerCa) return nativeFetch(url, options);
  return nativeFetch(url, { ...options, tls: { ...options?.tls, ca: system } });
}

export function isStaleSocketError(error) {
  if (!error || error.name === "AbortError") return false;
  const code = error?.cause?.code || error?.code || "";
  if (NON_STALE_SOCKET_ERROR_CODES.has(code)) return false;
  if (STALE_SOCKET_ERROR_CODES.has(code)) return true;
  const msg = `${error?.message || ""} ${error?.cause?.message || ""}`.toLowerCase();
  return STALE_SOCKET_ERROR_SUBSTRINGS.some((sub) => msg.includes(sub));
}

function isBodyReplaySafe(body) {
  return body == null || typeof body === "string" || body instanceof URLSearchParams;
}

const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS", "TRACE", "PUT", "DELETE"]);

function hasIdempotencyKey(headers) {
  if (!headers) return false;
  try {
    const normalized = headers instanceof Headers ? headers : new Headers(headers);
    return Boolean(normalized.get("idempotency-key") || normalized.get("x-idempotency-key"));
  } catch {
    return false;
  }
}

function isReplaySafeRequest(options, url) {
  if (!isBodyReplaySafe(options?.body)) return false;
  const method = String(options?.method || (url && typeof url === "object" ? url.method : "") || "GET").toUpperCase();
  return IDEMPOTENT_METHODS.has(method) || hasIdempotencyKey(options?.headers);
}

function isUnsentProxyError(error) {
  if (!error || error.name === "AbortError") return false;
  const code = error?.cause?.code || error?.code || "";
  return NON_STALE_SOCKET_ERROR_CODES.has(code);
}

const BACKSTOP_PHASES = {
  headers: { name: "HeadersTimeoutError", code: "UND_ERR_HEADERS_TIMEOUT", message: "Headers Timeout Error" },
  body: { name: "BodyTimeoutError", code: "UND_ERR_BODY_TIMEOUT", message: "Body Timeout Error" },
};

function backstopTimeoutError(phase) {
  const { name, code, message } = BACKSTOP_PHASES[phase];
  const cause = Object.assign(new Error(message), { name, code });
  return Object.assign(new TypeError("fetch failed"), { cause });
}

function wrapBodyWithIdleBackstop(response, arm, disarm, callerSignal) {
  if (!(response instanceof Response) || !response.body) {
    disarm();
    return response;
  }
  disarm();
  const reader = response.body.getReader();
  const body = new ReadableStream({
    async pull(controller) {
      arm("body");
      const onAbort = () => disarm();
      callerSignal?.addEventListener("abort", onAbort, { once: true });
      try {
        const { done, value } = await reader.read();
        disarm();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (err) {
        disarm();
        try { controller.error(err); } catch {}
      } finally {
        callerSignal?.removeEventListener("abort", onAbort);
      }
    },
    async cancel(reason) {
      disarm();
      try { await reader.cancel(reason); } catch {}
    },
  }, { highWaterMark: 0 });
  const wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  try { Object.defineProperty(wrapped, "url", { value: response.url }); } catch {}
  return wrapped;
}

async function fetchWithBackstop(url, options) {
  const controller = new AbortController();
  let timer = null;
  const callerSignal = options?.signal;
  const disarm = () => { if (timer) { clearTimeout(timer); timer = null; } };
  const arm = (phase) => {
    disarm();
    timer = setTimeout(() => {
      timer = null;
      controller.abort(backstopTimeoutError(phase));
    }, UNDICI_BACKSTOP_MS);
    timer.unref?.();
  };
  const onCallerAbort = () => disarm();
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal;
  arm("headers");
  try {
    const response = await originalFetch(url, { ...options, signal });
    return wrapBodyWithIdleBackstop(response, arm, disarm, callerSignal);
  } catch (err) {
    disarm();
    throw err;
  } finally {
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }
}

function budgetExhaustedError() {
  const error = new Error("Outbound request send budget exhausted");
  error.code = "OUTBOUND_BUDGET_EXHAUSTED";
  return error;
}

function claimSend(budget) {
  if (budget && !budget.claim()) throw budgetExhaustedError();
}

async function fetchWithStaleReplay(url, options, forceFreshSocket = false, budget = null) {
  const send = async (fresh) => {
    claimSend(budget);
    return fetchWithBackstop(url, fresh ? { ...options, keepalive: false } : options);
  };
  try {
    return await send(forceFreshSocket);
  } catch (err) {
    if (
      !forceFreshSocket
      && !options?.signal?.aborted
      && isReplaySafeRequest(options, url)
      && isFreshSocketReplayEnabled()
      && isStaleSocketError(err)
      && (!budget || budget.canSend())
    ) {
      dbg("FETCH", `stale keep-alive socket (${err.cause?.code || err.code || err.message}), retrying on fresh socket: ${url}`);
      return send(true);
    }
    throw err;
  }
}

function normalizeString(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

function shouldBypassByNoProxy(targetUrl, noProxyValue) {
  const noProxy = normalizeString(noProxyValue);
  if (!noProxy) return false;

  let hostname;
  try { hostname = new URL(targetUrl).hostname.toLowerCase(); } catch { return false; }
  const patterns = noProxy.split(",").map((p) => p.trim().toLowerCase()).filter(Boolean);

  return patterns.some((pattern) => {
    if (pattern === "*") return true;
    if (pattern.startsWith(".")) return hostname.endsWith(pattern) || hostname === pattern.slice(1);
    return hostname === pattern || hostname.endsWith(`.${pattern}`);
  });
}

function getEnvProxyUrl(targetUrl) {
  const noProxy = process.env.NO_PROXY || process.env.no_proxy;
  if (shouldBypassByNoProxy(targetUrl, noProxy)) return null;

  let protocol;
  try { protocol = new URL(targetUrl).protocol; } catch { return null; }

  if (protocol === "https:") {
    return process.env.HTTPS_PROXY || process.env.https_proxy ||
      process.env.ALL_PROXY || process.env.all_proxy;
  }

  return process.env.HTTP_PROXY || process.env.http_proxy ||
    process.env.ALL_PROXY || process.env.all_proxy;
}

function normalizeProxyUrl(proxyUrl) {
  const normalizedInput = normalizeString(proxyUrl);
  if (!normalizedInput) return null;

  try {

    new URL(normalizedInput);
    return normalizedInput;
  } catch {
    return `http://${normalizedInput}`;
  }
}

function resolveConnectionProxyUrl(targetUrl, proxyOptions) {
  const enabled = proxyOptions?.enabled === true || proxyOptions?.connectionProxyEnabled === true;
  if (!enabled) return null;

  const proxyUrlRaw = normalizeString(proxyOptions?.url ?? proxyOptions?.connectionProxyUrl);
  if (!proxyUrlRaw) return null;

  const noProxy = normalizeString(proxyOptions?.noProxy ?? proxyOptions?.connectionNoProxy);
  if (noProxy && shouldBypassByNoProxy(targetUrl, noProxy)) return null;

  return normalizeProxyUrl(proxyUrlRaw);
}

export function resolveProxyUrl(targetUrl, proxyOptions) {
  const connectionProxyUrl = resolveConnectionProxyUrl(targetUrl, proxyOptions);
  const envProxyUrl = connectionProxyUrl ? null : normalizeProxyUrl(getEnvProxyUrl(targetUrl));
  return connectionProxyUrl || envProxyUrl;
}

export function proxyIntended(proxyOptions) {
  return Boolean(
    proxyOptions?.proxyPoolId
    || proxyOptions?.enabled === true
    || proxyOptions?.connectionProxyEnabled === true
    || normalizeString(proxyOptions?.url ?? proxyOptions?.connectionProxyUrl),
  );
}

export { normalizeString };

let nodeProxyWarned = false;

function guardProxyRuntime(proxyOptions) {
  if (process.versions.bun) return;
  const message = "[ProxyFetch] Proxy routing requires the Bun runtime; fetch ignores the proxy option on Node";
  if (proxyOptions?.strictProxy === true) throw new Error(`${message} (strictProxy=true)`);
  if (nodeProxyWarned) return;
  nodeProxyWarned = true;
  console.warn(`${message}; sending direct`);
}

export async function proxyAwareFetch(url, options = {}, proxyOptions = null, budget = null) {
  if (options?.proxy) {
    claimSend(budget);
    return fetchWithBackstop(url, options);
  }

  const targetUrl = typeof url === "string" ? url : url.toString();

  const vercelRelayUrl = normalizeString(proxyOptions?.vercelRelayUrl);
  if (vercelRelayUrl) {
    const parsed = new URL(targetUrl);
    const baseHeaders = options.headers instanceof Headers
      ? Object.fromEntries(options.headers.entries())
      : { ...(options.headers || {}) };
    const relayHeaders = {
      ...baseHeaders,
      "x-relay-target": `${parsed.protocol}//${parsed.host}`,
      "x-relay-path": `${parsed.pathname}${parsed.search}`,
    };
    claimSend(budget);
    return fetchWithBackstop(vercelRelayUrl, { ...options, headers: relayHeaders });
  }

  const proxyUrl = resolveProxyUrl(targetUrl, proxyOptions);

  if (proxyUrl) {
    guardProxyRuntime(proxyOptions);
    try {
      return await fetchWithStaleReplay(url, { ...options, proxy: proxyUrl }, proxyOptions?.forceFreshSocket === true, budget);
    } catch (proxyError) {
      if (proxyOptions?.strictProxy === true) {
        throw new Error(`[ProxyFetch] Proxy required but failed (strictProxy=true): ${proxyError.message}`);
      }
      if (options?.signal?.aborted) throw proxyError;
      if (budget && !budget.canSend()) throw proxyError;
      if (!isUnsentProxyError(proxyError)) throw proxyError;
      console.warn(`[ProxyFetch] Proxy failed, falling back to direct: ${proxyError.message}`);
      return fetchWithStaleReplay(url, options, proxyOptions?.forceFreshSocket === true, budget);
    }
  }

  if (proxyOptions?.strictProxy === true && proxyIntended(proxyOptions)) {
    throw new Error("[ProxyFetch] Proxy required but none resolved (strictProxy=true)");
  }

  const forceFreshSocket = proxyOptions?.forceFreshSocket === true;
  return fetchWithStaleReplay(url, options, forceFreshSocket, budget);
}

async function patchedFetch(url, options = {}) {
  return proxyAwareFetch(url, options, null);
}

if (globalThis.fetch === globalThis[NATIVE_FETCH] || globalThis.fetch === patchedFetch) {
  globalThis.fetch = patchedFetch;
}

export default patchedFetch;

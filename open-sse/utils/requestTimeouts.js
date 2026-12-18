import { setTimeout as sleep } from "node:timers/promises";
import { proxyAwareFetch } from "./proxyFetch.js";
import { FETCH_CONNECT_TIMEOUT_MS, NON_STREAM_TOTAL_TIMEOUT_MS, STREAM_STALL_TIMEOUT_MS, REFRESH_TIMEOUT_MS } from "../config/runtimeConfig.js";

export const GATEWAY_TIMEOUT_CODE = "GATEWAY_TIMEOUT";

export class GatewayTimeoutError extends Error {
  constructor(message, phase = "total") {
    super(message);
    this.name = "TimeoutError";
    this.code = GATEWAY_TIMEOUT_CODE;
    this.status = 504;
    this.phase = phase;
  }
}

export function isGatewayTimeout(error) {
  return error?.code === GATEWAY_TIMEOUT_CODE;
}

export const BODY_TOO_LARGE_CODE = "BODY_TOO_LARGE";

export class BodyTooLargeError extends Error {
  constructor(message, maxBytes = null) {
    super(message);
    this.name = "BodyTooLargeError";
    this.code = BODY_TOO_LARGE_CODE;
    this.status = 502;
    this.maxBytes = maxBytes;
  }
}

export function isBodyTooLarge(error) {
  return error?.code === BODY_TOO_LARGE_CODE;
}

export function isAbortError(error) {
  return error?.name === "AbortError" && !isGatewayTimeout(error);
}

export function rethrowIfGatewayAbort(error) {
  if (isGatewayTimeout(error) || isAbortError(error)) throw error;
}

export function createRequestSignal(parentSignal, { stream, headersTimeoutMs = FETCH_CONNECT_TIMEOUT_MS, totalTimeoutMs = NON_STREAM_TOTAL_TIMEOUT_MS, deadline = null } = {}) {
  const ctrl = new AbortController();
  const phase = stream ? "headers" : "total";
  const ms = stream ? headersTimeoutMs : totalTimeoutMs;
  const message = stream ? `upstream sent no response headers within ${ms}ms` : `upstream did not finish within ${ms}ms`;
  let timer = null;
  let onParentAbort = null;
  const clear = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (onParentAbort) {
      parentSignal?.removeEventListener?.("abort", onParentAbort);
      onParentAbort = null;
    }
  };
  if (!parentSignal?.aborted) {
    const remainingMs = deadline == null ? null : deadline - Date.now();
    if (remainingMs != null && remainingMs <= 0) {
      ctrl.abort(new GatewayTimeoutError(message, phase));
    } else {
      const delayMs = ms > 0 ? (remainingMs == null ? ms : Math.min(ms, remainingMs)) : remainingMs;
      if (delayMs > 0) {
        timer = setTimeout(() => {
          timer = null;
          if (onParentAbort) {
            parentSignal?.removeEventListener?.("abort", onParentAbort);
            onParentAbort = null;
          }
          ctrl.abort(new GatewayTimeoutError(message, phase));
        }, delayMs);
        timer.unref?.();
        onParentAbort = clear;
        parentSignal?.addEventListener?.("abort", onParentAbort, { once: true });
      }
    }
  }
  const signal = parentSignal ? AbortSignal.any([parentSignal, ctrl.signal]) : ctrl.signal;
  return {
    signal,
    headersArrived: () => { if (stream) clear(); },
    dispose: clear,
    timeoutError: () => {
      const reason = ctrl.signal.reason;
      return ctrl.signal.aborted && !parentSignal?.aborted && isGatewayTimeout(reason) ? reason : null;
    },
  };
}

export function createRequestBudget({ maxSends = Infinity } = {}) {
  let sends = 0;
  return {
    maxSends,
    get sends() { return sends; },
    remaining: () => Math.max(0, maxSends - sends),
    canSend: () => sends < maxSends,
    claim: () => {
      if (sends >= maxSends) return false;
      sends++;
      return true;
    },
  };
}

function disposeOnBodyEnd(response, dispose) {
  if (!(response instanceof Response) || !response.body) {
    dispose();
    return response;
  }
  const reader = response.body.getReader();
  let disposed = false;
  const finish = () => {
    if (!disposed) {
      disposed = true;
      dispose();
    }
  };
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        finish();
        try { controller.error(error); } catch {}
      }
    },
    async cancel(reason) {
      finish();
      try { await reader.cancel(reason); } catch {}
    },
  }, { highWaterMark: 0 });
  const wrapped = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  try { Object.defineProperty(wrapped, "url", { value: response.url }); } catch {}
  return wrapped;
}

export async function fetchWithTimeouts(url, init, proxyOptions, { signal, stream, headersTimeoutMs, totalTimeoutMs, deadline = null, budget = null } = {}) {
  const req = createRequestSignal(signal, { stream, headersTimeoutMs, totalTimeoutMs, deadline });
  try {
    throwIfAborted(req.signal);
    const response = await proxyAwareFetch(url, { ...init, signal: req.signal }, proxyOptions, budget);
    req.headersArrived();
    return disposeOnBodyEnd(response, req.dispose);
  } catch (error) {
    req.dispose();
    const timeout = req.timeoutError();
    if (timeout) throw timeout;
    throw error;
  }
}

export function refreshSignal(parentSignal, ms = REFRESH_TIMEOUT_MS) {
  const t = AbortSignal.timeout(ms);
  return parentSignal ? AbortSignal.any([parentSignal, t]) : t;
}

export function abortableSleep(ms, signal) {
  return sleep(ms, undefined, signal ? { signal } : undefined);
}

export function throwIfAborted(signal) {
  if (signal?.aborted) {
    const reason = signal.reason;
    if (reason instanceof Error) throw reason;
    const err = new Error("Request aborted");
    err.name = "AbortError";
    throw err;
  }
}

export async function readWithIdleTimeout(reader, { signal, timeoutMs = STREAM_STALL_TIMEOUT_MS, message = "upstream stalled" } = {}) {
  throwIfAborted(signal);
  let timer;
  let onAbort;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new GatewayTimeoutError(message, "idle")), timeoutMs);
    onAbort = () => { try { throwIfAborted(signal); } catch (e) { reject(e); } };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([reader.read(), guard]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", onAbort);
  }
}

export async function readBodyBounded(response, { signal, idleMs = STREAM_STALL_TIMEOUT_MS, totalMs = NON_STREAM_TOTAL_TIMEOUT_MS, message = "upstream stalled", maxBytes = Infinity } = {}) {
  const body = response?.body;
  if (!body?.getReader) {
    const text = await response.text();
    if (Number.isFinite(maxBytes) && new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new BodyTooLargeError("Upstream response body limit exceeded", maxBytes);
    }
    return text;
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const deadline = Date.now() + totalMs;
  let text = "";
  let bytes = 0;
  try {
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new GatewayTimeoutError(`upstream body not finished within ${totalMs}ms`, "total");
      const { done, value } = await readWithIdleTimeout(reader, { signal, timeoutMs: Math.min(idleMs, remaining), message });
      if (done) break;
      bytes += value?.byteLength ?? 0;
      if (bytes > maxBytes) throw new BodyTooLargeError(`Upstream response body limit exceeded (max ${maxBytes} bytes)`, maxBytes);
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } catch (error) {
    try { reader.cancel(error).catch(() => {}); } catch {}
    throw error;
  } finally {
    try { reader.releaseLock(); } catch {}
  }
}

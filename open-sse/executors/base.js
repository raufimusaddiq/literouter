import { HTTP_STATUS, DEFAULT_RETRY_CONFIG, resolveRetryEntry, FETCH_CONNECT_TIMEOUT_MS, NON_STREAM_TOTAL_TIMEOUT_MS } from "../config/runtimeConfig.js";
import { shouldRefreshCredentials } from "../services/oauthCredentialManager.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { dbg } from "../utils/debugLog.js";
import { createRequestSignal, createRequestBudget, abortableSleep, throwIfAborted } from "../utils/requestTimeouts.js";
import { stringifyWellFormed } from "../utils/wellFormedJson.js";
import { ANTHROPIC_API_VERSION, OPENAI_COMPAT_BASE, ANTHROPIC_COMPAT_BASE } from "../providers/shared.js";
import { resolveOpenAICompatibleApiType } from "../services/provider.js";

export function discardResponse(response) {
  response?.body?.cancel?.().catch?.(() => {});
}

export class BaseExecutor {
  constructor(provider, config) {
    this.provider = provider;
    this.config = config;
    this.noAuth = config?.noAuth || false;
  }

  getProvider() {
    return this.provider;
  }

  getBaseUrls() {
    return this.config.baseUrls || (this.config.baseUrl ? [this.config.baseUrl] : []);
  }

  getFallbackCount() {
    return this.getBaseUrls().length || 1;
  }

  getMaxSends() {
    const fallbackCount = this.getFallbackCount();
    const retryConfig = { ...DEFAULT_RETRY_CONFIG, ...this.config.retry };
    const maxRetries = Object.values(retryConfig).reduce((max, entry) => Math.max(max, resolveRetryEntry(entry).attempts || 0), 0);
    return Math.max(fallbackCount, 1 + maxRetries);
  }

  buildUrl(model, stream, urlIndex = 0, credentials = null) {
    if (this.provider?.startsWith?.("openai-compatible-")) {
      const baseUrl = credentials?.providerSpecificData?.baseUrl || OPENAI_COMPAT_BASE;
      const normalized = baseUrl.replace(/\/$/, "");
      const path = resolveOpenAICompatibleApiType(this.provider, credentials) === "responses" ? "/responses" : "/chat/completions";
      return `${normalized}${path}`;
    }
    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      const baseUrl = credentials?.providerSpecificData?.baseUrl || ANTHROPIC_COMPAT_BASE;
      const normalized = baseUrl.replace(/\/$/, "");
      return `${normalized}/messages`;
    }
    const baseUrls = this.getBaseUrls();
    return baseUrls[urlIndex] || baseUrls[0] || this.config.baseUrl;
  }

  buildHeaders(credentials, stream = true) {
    const headers = {
      "Content-Type": "application/json",
      ...this.config.headers
    };

    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      if (credentials.apiKey) {
        headers["x-api-key"] = credentials.apiKey;
      } else if (credentials.accessToken) {
        headers["Authorization"] = `Bearer ${credentials.accessToken}`;
      }
      if (!headers["anthropic-version"]) {
        headers["anthropic-version"] = ANTHROPIC_API_VERSION;
      }
    } else {
      if (credentials.accessToken) {
        headers["Authorization"] = `Bearer ${credentials.accessToken}`;
      } else if (credentials.apiKey) {
        headers["Authorization"] = `Bearer ${credentials.apiKey}`;
      }
    }

    if (stream) {
      headers["Accept"] = "text/event-stream";
    }

    return headers;
  }

  transformRequest(model, body, stream, credentials) {
    return body;
  }

  shouldRetry(status, urlIndex) {
    return status === HTTP_STATUS.RATE_LIMITED && urlIndex + 1 < this.getFallbackCount();
  }

  async refreshCredentials(credentials, log, proxyOptions = null) {
    return null;
  }

  needsRefresh(credentials) {
    return shouldRefreshCredentials(this.provider, credentials);
  }

  parseError(response, bodyText) {
    return { status: response.status, message: bodyText || `HTTP ${response.status}` };
  }

  async execute({ model, body, stream, credentials, signal, log, proxyOptions = null, budget: sharedBudget = null, deadline: sharedDeadline = null }) {
    const fallbackCount = this.getFallbackCount();
    let lastError = null;
    let lastStatus = 0;
    const retryAttemptsByUrl = {};
    const forceFreshSocketByUrl = {};

    const retryConfig = { ...DEFAULT_RETRY_CONFIG, ...this.config.retry };
    const budget = sharedBudget || createRequestBudget({ maxSends: this.getMaxSends() });
    const providerTimeoutMs = this.config?.timeoutMs;
    const timeoutMs = providerTimeoutMs || FETCH_CONNECT_TIMEOUT_MS;
    const totalTimeoutMs = providerTimeoutMs || NON_STREAM_TOTAL_TIMEOUT_MS;
    const deadline = sharedDeadline ?? Date.now() + (stream ? timeoutMs : totalTimeoutMs);

    const tryRetry = async (urlIndex, statusKey, reason, response = null, beforeSleep = null) => {
      const { attempts, delayMs } = resolveRetryEntry(retryConfig[statusKey]);
      if (attempts <= 0 || retryAttemptsByUrl[urlIndex] >= attempts || !budget.canSend()) return false;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return false;
      let waitMs = delayMs;
      if (response && this.computeRetryDelay) {
        const dynamic = await this.computeRetryDelay(response, retryAttemptsByUrl[urlIndex] + 1, delayMs);
        if (dynamic === false) return false;
        if (dynamic != null) waitMs = dynamic;
      }
      const deadlineMs = deadline - Date.now();
      if (deadlineMs <= 0) return false;
      retryAttemptsByUrl[urlIndex]++;
      log?.debug?.("RETRY", `${reason} retry ${retryAttemptsByUrl[urlIndex]}/${attempts} after ${waitMs / 1000}s`);
      discardResponse(response);
      beforeSleep?.();
      await abortableSleep(Math.min(waitMs, deadlineMs), signal);
      return true;
    };

    for (let urlIndex = 0; urlIndex < fallbackCount; urlIndex++) {
      if (!budget.canSend()) break;
      const url = this.buildUrl(model, stream, urlIndex, credentials, body);
      const transformedBody = this.transformRequest(model, body, stream, credentials);
      const headers = this.buildHeaders(credentials, stream, url, model, transformedBody);

      if (!retryAttemptsByUrl[urlIndex]) retryAttemptsByUrl[urlIndex] = 0;

      if (this.beforeUpstreamFetch) {
        const local = await this.beforeUpstreamFetch(transformedBody, { model, body, stream, credentials, url });
        if (local) return { response: local, url, headers, transformedBody, budget, deadline };
      }

      throwIfAborted(signal);
      const reqSignal = createRequestSignal(signal, { stream, headersTimeoutMs: timeoutMs, totalTimeoutMs, deadline });
      const mergedSignal = reqSignal.signal;

      try {
        throwIfAborted(mergedSignal);
        const bodyStr = stringifyWellFormed(transformedBody);
        const fetchT0 = Date.now();
        dbg("FETCH", `${this.provider.toUpperCase()} → ${url} | body=${bodyStr.length}B | ${stream ? "headersTimeout" : "totalTimeout"}=${stream ? timeoutMs : totalTimeoutMs}ms`);
        const attemptProxyOptions = forceFreshSocketByUrl[urlIndex]
          ? { ...(proxyOptions || {}), forceFreshSocket: true }
          : proxyOptions;
        const response = await proxyAwareFetch(url, {
          method: "POST",
          headers,
          body: bodyStr,
          signal: mergedSignal
        }, attemptProxyOptions, budget);
        reqSignal.headersArrived();
        const ct = response.headers?.get?.("content-type") || "";
        const cl = response.headers?.get?.("content-length") || "?";
        dbg("FETCH", `${this.provider.toUpperCase()} ← ${response.status} | ttft=${Date.now() - fetchT0}ms | ct=${ct} | cl=${cl}`);

        const retryAllowed = this.beforeUpstreamRetry
          ? await this.beforeUpstreamRetry(response, { model, body, credentials, urlIndex, transformedBody })
          : true;

        if (retryAllowed && await tryRetry(urlIndex, response.status, `status ${response.status}`, response, reqSignal.dispose)) {
          if (response.status === HTTP_STATUS.BAD_GATEWAY || response.status === HTTP_STATUS.REQUEST_TIMEOUT) forceFreshSocketByUrl[urlIndex] = true;
          urlIndex--;
          continue;
        }

        if (retryAllowed && budget.canSend() && this.shouldRetry(response.status, urlIndex)) {
          log?.debug?.("RETRY", `${response.status} on ${url}, trying fallback ${urlIndex + 1}`);
          lastStatus = response.status;
          discardResponse(response);
          reqSignal.dispose();
          continue;
        }

        return { response, url, headers, transformedBody, dispose: reqSignal.dispose, budget, deadline };
      } catch (error) {
        reqSignal.dispose();
        lastError = error;
        const timeout = reqSignal.timeoutError();
        dbg("FETCH", `${this.provider.toUpperCase()} ✖ ${error.name}: ${error.message}${timeout ? ` (${timeout.phase} timeout)` : ""}`);
        if (timeout) throw timeout;
        if (error.name === "AbortError" || signal?.aborted) throw error;
        if (error.code === "OUTBOUND_BUDGET_EXHAUSTED") throw error;

        if (await tryRetry(urlIndex, HTTP_STATUS.BAD_GATEWAY, `network "${error.message}"`)) {
          forceFreshSocketByUrl[urlIndex] = true;
          urlIndex--;
          continue;
        }

        if (urlIndex + 1 < fallbackCount && budget.canSend()) {
          log?.debug?.("RETRY", `Error on ${url}, trying fallback ${urlIndex + 1}`);
          continue;
        }
        throw error;
      }
    }

    throw lastError || new Error(`All ${fallbackCount} URLs failed with status ${lastStatus}`);
  }
}

export default BaseExecutor;

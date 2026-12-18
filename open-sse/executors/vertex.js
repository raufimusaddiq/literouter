import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { parseVertexSaJson, refreshVertexToken, refreshGoogleToken } from "../services/tokenRefresh.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { createRequestSignal, createRequestBudget, throwIfAborted } from "../utils/requestTimeouts.js";
import { FETCH_CONNECT_TIMEOUT_MS, NON_STREAM_TOTAL_TIMEOUT_MS } from "../config/runtimeConfig.js";

const projectIdCache = new Map();

function parseVertexAdcJson(apiKey) {
  if (typeof apiKey !== "string") return null;
  try {
    const parsed = JSON.parse(apiKey);
    if (
      parsed.type === "authorized_user" &&
      parsed.client_id &&
      parsed.client_secret &&
      parsed.refresh_token
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

async function resolveProjectId(apiKey, { signal = null, proxyOptions = null, deadline = null, budget = null } = {}) {
  if (projectIdCache.has(apiKey)) return projectIdCache.get(apiKey);

  const req = createRequestSignal(signal, { stream: false, deadline });
  try {
    throwIfAborted(req.signal);
    const res = await proxyAwareFetch(
      `https://aiplatform.googleapis.com/v1/publishers/google/models/__probe__:generateContent?key=${apiKey}`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", signal: req.signal },
      proxyOptions,
      budget
    );
    const json = await res.json().catch((error) => {
      const timeout = req.timeoutError();
      if (timeout) throw timeout;
      if (req.signal.aborted) throw error;
      return null;
    });
    const msg = json?.[0]?.error?.message || json?.error?.message || "";
    const match = msg.match(/projects\/([^/]+)\//);
    const projectId = match?.[1] || null;

    if (projectId) projectIdCache.set(apiKey, projectId);
    return projectId;
  } catch (error) {
    const timeout = req.timeoutError();
    if (timeout) throw timeout;
    throw error;
  } finally {
    req.dispose();
  }
}

export class VertexExecutor extends BaseExecutor {
  constructor(providerId = "vertex") {
    super(providerId, PROVIDERS[providerId] || {});
  }

  buildUrl(model, stream, urlIndex = 0, credentials = null) {
    const saJson = parseVertexSaJson(credentials?.apiKey);
    const adcJson = parseVertexAdcJson(credentials?.apiKey);
    const usesOAuth = !!saJson || !!adcJson || !!credentials?.accessToken;
    const projectId =
      saJson?.project_id ||
      adcJson?.quota_project_id ||
      credentials?.providerSpecificData?.projectId;

    if (this.provider === "vertex-partner") {
      if (!projectId) throw new Error("Vertex partner models require a project_id. Add it in providerSpecificData or use Service Account JSON.");
      const url = `https://aiplatform.googleapis.com/v1/projects/${projectId}/locations/global/endpoints/openapi/chat/completions`;
      return url;
    }

    const action = stream ? "streamGenerateContent" : "generateContent";

    if (usesOAuth) {
      if (!projectId) {
        throw new Error(
          "Vertex OAuth/ADC requires a project_id. " +
          "Add quota_project_id to your ADC JSON or set providerSpecificData.projectId."
        );
      }
      const location = credentials?.providerSpecificData?.location || "us-central1";
      let url = `https://aiplatform.googleapis.com/v1/projects/${projectId}/locations/${location}/publishers/google/models/${model}:${action}`;
      if (stream) url += "?alt=sse";
      return url;
    }

    const location = credentials?.providerSpecificData?.location || "global";
    let url = projectId
      ? `https://aiplatform.googleapis.com/v1/projects/${projectId}/locations/${location}/publishers/google/models/${model}:${action}`
      : `https://aiplatform.googleapis.com/v1/publishers/google/models/${model}:${action}`;
    if (stream) url += "?alt=sse";
    return url;
  }

  buildHeaders(credentials, stream = true) {
    const headers = { "Content-Type": "application/json" };

    if (credentials.accessToken) {
      headers["Authorization"] = `Bearer ${credentials.accessToken}`;
    } else if (credentials.apiKey && !parseVertexSaJson(credentials.apiKey) && !parseVertexAdcJson(credentials.apiKey)) {
      headers["x-goog-api-key"] = credentials.apiKey;
    }

    if (stream) headers["Accept"] = "text/event-stream";

    return headers;
  }

  async refreshCredentials(credentials, log) {
    const saJson = parseVertexSaJson(credentials?.apiKey);
    if (!saJson) return null;

    const result = await refreshVertexToken(saJson, log);
    if (!result) return null;

    return { accessToken: result.accessToken, expiresAt: result.expiresAt };
  }

  async execute(args) {
    const { credentials, signal, log, proxyOptions = null } = args;
    const saJson = parseVertexSaJson(credentials?.apiKey);
    const adcJson = parseVertexAdcJson(credentials?.apiKey);
    const providerTimeoutMs = this.config?.timeoutMs;
    const timeoutMs = providerTimeoutMs || FETCH_CONNECT_TIMEOUT_MS;
    const totalTimeoutMs = providerTimeoutMs || NON_STREAM_TOTAL_TIMEOUT_MS;
    const budget = args.budget || createRequestBudget({ maxSends: this.getMaxSends() + 1 });
    const deadline = args.deadline ?? Date.now() + (args.stream ? timeoutMs : totalTimeoutMs);
    const sharedArgs = { ...args, budget, deadline };

    if (saJson) {
      const result = await refreshVertexToken(saJson, log, { signal, deadline });
      if (!result?.accessToken) throw new Error("Vertex: failed to mint access token from Service Account JSON");
      credentials.accessToken = result.accessToken;
    }

    if (adcJson) {
      const result = await refreshGoogleToken(
        adcJson.refresh_token,
        adcJson.client_id,
        adcJson.client_secret,
        log,
        { signal, deadline }
      );
      if (!result?.accessToken) throw new Error("Vertex: failed to refresh access token from ADC JSON (authorized_user)");
      credentials.accessToken = result.accessToken;
    }

    if (this.provider === "vertex-partner" && !saJson && !adcJson && !credentials?.providerSpecificData?.projectId) {
      const projectId = await resolveProjectId(credentials.apiKey, { signal, proxyOptions, deadline, budget });
      if (!projectId) throw new Error("Vertex: could not resolve project_id from API key. Please add it manually in provider settings.");
      log?.debug?.("VERTEX", `Resolved project_id: ${projectId}`);
      credentials.providerSpecificData = { ...credentials.providerSpecificData, projectId };
    }

    return super.execute(sharedArgs);
  }
}

export default VertexExecutor;

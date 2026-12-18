import crypto from "crypto";
import { BaseExecutor, discardResponse } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { OAUTH_ENDPOINTS, ANTIGRAVITY_HEADERS, AG_DEFAULT_TOOLS, AG_TOOL_SUFFIX, ANTIGRAVITY_PROMPT_REWRITES, ANTIGRAVITY_DEFAULT_SYSTEM } from "../config/appConstants.js";
import { GEMINI_ROLE } from "../translator/schema/roles.js";
import { HTTP_STATUS, STREAM_FIRST_CHUNK_TIMEOUT_MS } from "../config/runtimeConfig.js";
import { resolveSessionId, toNumericSessionId } from "../utils/sessionManager.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { refreshSignal } from "../utils/requestTimeouts.js";
import { cleanJSONSchemaForAntigravity, normalizeGeminiContents } from "../translator/formats/gemini.js";
import { DEFAULT_THINKING_AG_SIGNATURE, DEFAULT_THINKING_GEMINI_CLI_SIGNATURE } from "../config/defaultThinkingSignature.js";
import { getGeminiThoughtSignature, getGeminiThoughtSignatureSync } from "../services/thoughtSignatureStore.js";
import { GEMINI_LONG_DECODE_MAX_OUTPUT, supportsGeminiLongDecode, wantsGeminiLongDecode, withGeminiLongDecode } from "../utils/geminiLongDecode.js";
import { isGemini4Model } from "../providers/capabilities.js";
import { errorResponse } from "../utils/error.js";
import {
  buildAntigravityRefusalReplayResponse,
  fingerprintAntigravityRequest,
  getActiveAntigravityRefusal,
  getAntigravity429RequestBudget,
  isAntigravityRefusalReplay,
  rememberAntigravity429Refusal,
} from "../services/antigravity429Guard.js";

function sanitizeFunctionName(name) {
  if (!name) return "_unknown";
  let s = name.replace(/[^a-zA-Z0-9_.:\-]/g, "_");
  if (!/^[a-zA-Z_]/.test(s)) s = "_" + s;
  return s.substring(0, 64);
}

const MAX_RETRY_AFTER_MS = 10000;
const ANTIGRAVITY_TRANSIENT_RETRY_MAX_MS = 15000;
const MAX_ANTIGRAVITY_OUTPUT_TOKENS = 64000;
const ANTIGRAVITY_IDE_REQUEST_ID_RE = /^agent\/[^/]+\/\d+\/[^/]+\/\d+$/;
const TOTAL_TOKENS_BLOCK_RE = /^<total_tokens>[\s\S]*<\/total_tokens>$/;

const ANTIGRAVITY_TRANSIENT_ERROR_PATTERNS = [
  /high\s+traffic/i,
  /agent\s+(execution\s+)?terminated\s+due\s+to\s+error/i,
  /capacity/i,
  /temporarily\s+unavailable/i,
  /timeout/i,
  /stream\s+(ended|closed|terminated|interrupted)/i,
  /empty\s+response/i,
];

const ANTIGRAVITY_BARE_EXHAUSTED_MESSAGE = /^Resource has been exhausted \(e\.g\. check quota\)\.?$/;
export const ANTIGRAVITY_PROMPT_REJECTED_MESSAGE = "Antigravity rejected this request (upstream 429 RESOURCE_EXHAUSTED with no quota details, so this is not your quota). "
  + "Antigravity refuses system prompts that carry certain third-party agent text. LiteRouter rewrites the known strings "
  + "(ANTIGRAVITY_PROMPT_REWRITES) and retries a refused prompt once with the system text moved into the first user turn, "
  + "but this request was still refused.";

export function isAntigravityPromptRejection(status, bodyText) {
  if (status !== HTTP_STATUS.RATE_LIMITED || !bodyText) return false;
  let err;
  try { err = JSON.parse(bodyText)?.error; } catch { return false; }
  if (err?.status !== "RESOURCE_EXHAUSTED") return false;
  if (!ANTIGRAVITY_BARE_EXHAUSTED_MESSAGE.test(String(err.message || "").trim())) return false;
  return !(Array.isArray(err.details) && err.details.length > 0);
}

export function moveSystemInstructionToContents(body) {
  const { systemInstruction, ...request } = body?.request || {};
  const parts = (systemInstruction?.parts || []).filter((p) => typeof p?.text === "string" && p.text.trim());
  if (parts.length === 0) return null;
  return { ...body, request: { ...request, contents: [{ role: GEMINI_ROLE.USER, parts }, ...(request.contents || [])] } };
}

const bodyTextReads = new WeakMap();

export function readBodyOnce(response) {
  if (!response || typeof response !== "object") return Promise.resolve("");
  const cached = bodyTextReads.get(response);
  if (cached) return cached;
  const canClone = typeof response.clone === "function";
  const read = canClone ? () => response.clone().text()
    : typeof response.text === "function" ? response.text.bind(response) : async () => "";
  const pending = Promise.resolve().then(read).then((text) => (typeof text === "string" ? text : ""), () => "");
  bodyTextReads.set(response, pending);
  if (!canClone) {
    response.text = () => pending;
    response.json = async () => JSON.parse(await pending);
  }
  return pending;
}

function normalizeClaudeToolResultTurns(contents) {
  return contents.map((content) => {
    if (!content || content.role !== GEMINI_ROLE.USER || !Array.isArray(content.parts)) return content;
    const hasFunctionResponse = content.parts.some((p) => p && typeof p === "object" && p.functionResponse);
    if (!hasFunctionResponse) return content;
    if (content.parts.some((p) => p && typeof p === "object" && p.functionCall)) return content;

    const parts = content.parts.filter((p) => !(typeof p?.text === "string" && TOTAL_TOKENS_BLOCK_RE.test(p.text.trim())));
    const responses = parts.filter((p) => p && typeof p === "object" && p.functionResponse);
    const others = parts.filter((p) => !(p && typeof p === "object" && p.functionResponse));
    return { ...content, parts: [...responses, ...others] };
  });
}

function stripGemini4SamplingParams(generationConfig, model) {
  if (!generationConfig || !isGemini4Model(model)) return generationConfig;
  delete generationConfig.temperature;
  delete generationConfig.topP;
  delete generationConfig.topK;
  return generationConfig;
}

const ANTIGRAVITY_TRANSIENT_STATUSES = new Set([
  HTTP_STATUS.SERVER_ERROR,
  HTTP_STATUS.BAD_GATEWAY,
  HTTP_STATUS.SERVICE_UNAVAILABLE,
  HTTP_STATUS.GATEWAY_TIMEOUT,
]);

const ANTIGRAVITY_REQUEST_BLACKLIST = [
  "output_config",
  "thinking",
  "reasoning_effort",
  "reasoning",
  "enable_thinking",
  "thinking_budget",
  "thinkingConfig",
];

const stripBlacklisted = obj => {
  for (const key of ANTIGRAVITY_REQUEST_BLACKLIST) delete obj[key];
};

const IMAGE_MODEL_PATTERNS = [
  /image/i,
  /imagen/i,
  /image-generation/i,
];

function isImageModel(model) {
  if (!model) return false;
  return IMAGE_MODEL_PATTERNS.some(p => p.test(model));
}

function parseImageConfig(model) {
  const config = { aspectRatio: "1:1" };
  const resMatch = model.match(/(\d+)x(\d+)$/);
  if (resMatch) {
    const w = parseInt(resMatch[1]);
    const h = parseInt(resMatch[2]);
    if (w <= 16 && h <= 16) {
      config.aspectRatio = `${w}:${h}`;
    } else {
      const gcd = (a, b) => b ? gcd(b, a % b) : a;
      const d = gcd(w, h);
      config.aspectRatio = `${w/d}:${h/d}`;
    }
  }
  return config;
}

function uuidFromSeed(seed) {
  const bytes = crypto.createHash("sha256").update(String(seed || "antigravity")).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function buildIdentityLabels(trajectoryId, step, isClaude) {
  const usedClaude = String(Boolean(isClaude));
  return {
    last_step_index: String(Math.max(0, step - 1)),
    trajectory_id: trajectoryId,
    used_claude: usedClaude,
    used_claude_conservative: usedClaude,
  };
}

function buildIdeIdentity({ body, request, credentials, model, requestType }) {
  const incoming = body?.requestId;
  if (ANTIGRAVITY_IDE_REQUEST_ID_RE.test(incoming || "")) {
    const parts = incoming.split("/");
    const step = Number.parseInt(parts[4], 10);
    return {
      requestId: incoming,
      labels: buildIdentityLabels(parts[3], Number.isFinite(step) ? step : 1, /claude/i.test(model || "")),
    };
  }

  const sessionId = request?.sessionId || body?.request?.sessionId || credentials?._clientSessionId || credentials?.connectionId || credentials?.email || "anonymous";
  const conversationId = uuidFromSeed(`antigravity:conversation:${sessionId}`);
  const trajectoryId = uuidFromSeed(`antigravity:trajectory:${sessionId}:${model}:${requestType}`);
  const contentCount = Array.isArray(request?.contents) ? request.contents.length : 1;
  const step = Math.max(1, contentCount * 2 - 1);
  return {
    requestId: `agent/${conversationId}/${Date.now()}/${trajectoryId}/${step}`,
    labels: buildIdentityLabels(trajectoryId, step, /claude/i.test(model || "")),
  };
}

const ANTIGRAVITY_STREAM_READINESS_TIMEOUT_MS =
  Number(process.env.ANTIGRAVITY_STREAM_READINESS_TIMEOUT_MS) || STREAM_FIRST_CHUNK_TIMEOUT_MS;

async function peekFirstSseEvent(response, timeoutMs) {
  const body = response?.body;
  if (!body || typeof body.getReader !== "function") return { response, timedOut: false };

  const reader = body.getReader();
  let timer = null;
  let first;
  try {
    first = await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("stream-readiness-timeout")), timeoutMs);
      }),
    ]);
  } catch (error) {
    clearTimeout(timer);
    try { await reader.cancel(); } catch {}
    if (error?.name === "AbortError") throw error;
    return {
      response,
      timedOut: error?.message === "stream-readiness-timeout",
      failed: true,
    };
  }
  clearTimeout(timer);

  if (first.done) {
    try { await reader.cancel(); } catch {}
    return { response, timedOut: false, failed: true };
  }

  const stream = new ReadableStream({
    start(controller) {
      if (first.done) controller.close();
      else controller.enqueue(first.value);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return {
    response: new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }),
    timedOut: false,
  };
}

export class AntigravityExecutor extends BaseExecutor {
  constructor() {
    super("antigravity", PROVIDERS.antigravity);
  }

  async execute(args) {
    const contents = args.body?.request?.contents;
    if (Array.isArray(contents) && !isImageModel(args.model)) {
      const sessionId = args.credentials?._clientSessionId || args.body.request.sessionId;
      const model = args.body.model || args.model;
      const lookups = new Map();
      const restored = await Promise.all(contents.map(async (content) => ({
        ...content,
        parts: await Promise.all((content.parts || []).map(async (part) => {
          const id = part.functionCall?.id;
          const signature = part.thoughtSignature;
          if (!id || (signature && signature !== DEFAULT_THINKING_AG_SIGNATURE && signature !== DEFAULT_THINKING_GEMINI_CLI_SIGNATURE)) return part;
          if (!lookups.has(id)) lookups.set(id, getGeminiThoughtSignature(id, sessionId, model));
          const saved = await lookups.get(id);
          return saved ? { ...part, thoughtSignature: saved } : part;
        })),
      })));
      args = { ...args, body: { ...args.body, request: { ...args.body.request, contents: restored } } };
    }
    let result = await super.execute(args);
    if (result?.response?.status === HTTP_STATUS.RATE_LIMITED && !isImageModel(args.model)) {
      const rejected = isAntigravityPromptRejection(result.response.status, await readBodyOnce(result.response));
      if (rejected) {
        this.rememberRefusal(result.transformedBody, args.credentials, result.response);
        const moved = moveSystemInstructionToContents(args.body);
        if (moved) {
          args.log?.warn?.("ANTIGRAVITY", "System prompt rejected (fingerprinted third-party text not in ANTIGRAVITY_PROMPT_REWRITES); retrying with it in the first user turn");
          const spent = getAntigravity429RequestBudget(args.body);
          discardResponse(result.response);
          result.dispose?.();
          args = { ...args, body: moved };
          const carried = getAntigravity429RequestBudget(moved);
          carried.count = spent.count;
          result = await super.execute(args);
          if (result?.response?.status === HTTP_STATUS.RATE_LIMITED && isAntigravityPromptRejection(result.response.status, await readBodyOnce(result.response))) {
            this.rememberRefusal(result.transformedBody, args.credentials, result.response);
          }
        }
      }
    }
    if (!result?.response?.ok) return result;

    if (args.stream) {
      const readiness = await peekFirstSseEvent(result.response, ANTIGRAVITY_STREAM_READINESS_TIMEOUT_MS);
      if (readiness.timedOut) {
        args.log?.warn?.("ANTIGRAVITY", `Upstream accepted the request but sent no SSE event within ${ANTIGRAVITY_STREAM_READINESS_TIMEOUT_MS}ms`);
        return {
          ...result,
          response: errorResponse(504, "Antigravity accepted the request but returned no stream data before the readiness timeout."),
        };
      }
      if (readiness.failed) {
        args.log?.warn?.("ANTIGRAVITY", "Upstream stream ended before its first event");
        return {
          ...result,
          response: errorResponse(502, "Antigravity closed the stream before sending any data."),
        };
      }
      result = { ...result, response: readiness.response };
    }

    const finalBody = result.transformedBody;
    if (!wantsGeminiLongDecode(this.provider, finalBody?.model || args.model, finalBody?.request?.generationConfig)) return result;
    const nextHop = (continuationToken) =>
      super.execute({ ...args, body: { ...args.body, request: { ...args.body?.request, continuationToken } } });
    return withGeminiLongDecode(result, { stream: args.stream, nextHop, signal: args.signal, log: args.log });
  }

  beforeUpstreamFetch(transformedBody, { credentials }) {
    if (!transformedBody?.project) {
      return errorResponse(
        422,
        "Missing Google projectId for this Antigravity account: automatic onboarding "
        + "(loadCodeAssist/onboardUser) did not assign a Cloud Code project. Sign in to the Antigravity IDE once "
        + "with this Google account, or add the Project ID to the connection (Google may require this account "
        + "to bring its own GCP project)."
      );
    }
    const active = getActiveAntigravityRefusal(this.refusalKey(transformedBody, credentials));
    return active ? buildAntigravityRefusalReplayResponse(active) : null;
  }

  beforeUpstreamRetry(response, { body }) {
    if (response.status !== HTTP_STATUS.RATE_LIMITED) return true;
    const budget = getAntigravity429RequestBudget(body);
    budget.count += 1;
    return budget.count < budget.max;
  }

  rememberRefusal(transformedBody, credentials, response) {
    rememberAntigravity429Refusal(
      this.refusalKey(transformedBody, credentials),
      this.parseRetryHeaders(response?.headers),
    );
  }

  refusalKey(transformedBody, credentials) {
    const accountId = credentials?.connectionId || credentials?.email || "unknown";
    return fingerprintAntigravityRequest(accountId, transformedBody);
  }

  parseError(response, bodyText) {
    if (isAntigravityPromptRejection(response.status, bodyText)) {
      return { status: HTTP_STATUS.BAD_REQUEST, message: ANTIGRAVITY_PROMPT_REJECTED_MESSAGE };
    }
    if (isAntigravityRefusalReplay(response.status, bodyText)) {
      let message = bodyText;
      try { message = JSON.parse(bodyText)?.error?.message || bodyText; } catch {}
      return { status: HTTP_STATUS.BAD_REQUEST, message };
    }
    return super.parseError(response, bodyText);
  }

  buildUrl(model, stream, urlIndex = 0) {
    const baseUrls = this.getBaseUrls();
    const baseUrl = baseUrls[urlIndex] || baseUrls[0];
    const forceNonStream = isImageModel(model);
    const action = (stream && !forceNonStream) ? "streamGenerateContent?alt=sse" : "generateContent";
    return `${baseUrl}/v1internal:${action}`;
  }

  buildHeaders(credentials, stream = true, sessionId = null) {
    const headers = {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${credentials.accessToken}`,
      "User-Agent": this.config.headers?.["User-Agent"] || ANTIGRAVITY_HEADERS["User-Agent"],
    };
    if (stream) headers["Accept"] = "text/event-stream";
    return headers;
  }

  transformRequest(model, body, stream, credentials) {
    const credentialsProjectId = typeof credentials?.projectId === "string" ? credentials.projectId.trim() : "";
    const bodyProjectId = typeof body?.project === "string" ? body.project.trim() : "";
    const projectId = credentialsProjectId || bodyProjectId;

    if (stream !== true) delete body.stream_options;

    if (isImageModel(model)) {
      const imageConfig = parseImageConfig(model);
      const cleanModel = model.replace(/-(\d+)x(\d+)$/, "");

      const contents = [];
      const srcContents = body.request?.contents || body.contents || [];
      for (const c of srcContents) {
        const textParts = (c.parts || []).filter(p => p.text !== undefined).map(p => ({ text: p.text }));
        if (textParts.length > 0) {
          contents.push({ role: c.role || "user", parts: textParts });
        }
      }

      const sessionId = resolveSessionId({
        headers: credentials?.rawHeaders,
        body,
        connectionId: credentials?.email || credentials?.connectionId,
        scope: "antigravity",
      });

      const identity = buildIdeIdentity({ body, request: { contents, sessionId }, credentials, model: cleanModel, requestType: "image_gen" });
      const request = {
        contents,
        generationConfig: stripGemini4SamplingParams({
          temperature: 1.0,
          topP: 0.95,
          topK: 40,
          maxOutputTokens: 8192,
          imageConfig,
        }, cleanModel),
        sessionId,
        labels: identity.labels,
      };

      return {
        project: projectId,
        model: cleanModel,
        userAgent: "antigravity",
        requestType: "image_gen",
        requestId: identity.requestId,
        request,
      };
    }

    const rawSessionId = body.request?.sessionId || resolveSessionId({ headers: credentials?.rawHeaders, body, connectionId: credentials?.email || credentials?.connectionId, scope: "antigravity" });
    const sessionId = toNumericSessionId(rawSessionId) || rawSessionId;

    const rawContents = (body.request?.contents || []).map(c => {
      let role = c.role;
      if (c.parts?.some(p => p.functionResponse)) {
        role = "user";
      }
      const parts = c.parts?.filter(p => {
        if (p.thought && !p.functionCall) return false;
        if (p.thoughtSignature && !p.functionCall && !p.text) return false;
        return true;
      });
      let firstFunctionCallSeen = false;
      const modifiedParts = parts?.map(p => {
        if (!p.functionCall) return p;
        const callId = p.functionCall.id;
        const cachedSig = callId ? getGeminiThoughtSignatureSync(callId, sessionId, body.model || model) : null;
        const callSig = p.thoughtSignature || cachedSig || (!firstFunctionCallSeen ? DEFAULT_THINKING_AG_SIGNATURE : undefined);
        firstFunctionCallSeen = true;
        if (callSig) {
          return { ...p, thoughtSignature: callSig };
        }
        if (p.thoughtSignature && !cachedSig) {
          const { thoughtSignature: _, ...rest } = p;
          return rest;
        }
        return p;
      });

      return {
        ...c,
        role,
        parts: modifiedParts || parts || [],
      };
    });
    const contents = normalizeGeminiContents(rawContents, model);
    const finalContents = /claude/i.test(body.model || model)
      ? normalizeClaudeToolResultTurns(contents)
      : contents;

    let tools = body.request?.tools;

    if (tools && tools.length > 0) {
      const seenToolNames = new Set();
      const allDeclarations = [];
      for (const group of tools) {
        for (const fn of group.functionDeclarations || []) {
          const name = sanitizeFunctionName(fn.name);
          if (seenToolNames.has(name)) continue;
          seenToolNames.add(name);
          allDeclarations.push({
            ...fn,
            name,
            parameters: fn.parameters
              ? cleanJSONSchemaForAntigravity(structuredClone(fn.parameters))
              : { type: "object", properties: { reason: { type: "string", description: "Brief explanation" } }, required: ["reason"] }
          });
        }
      }
      tools = allDeclarations.length > 0 ? [{ functionDeclarations: allDeclarations }] : [];
    }

    const { tools: _originalTools, toolConfig: _originalToolConfig, ...requestWithoutTools } = body.request || {};
    stripBlacklisted(requestWithoutTools);
    
    if (requestWithoutTools.systemInstruction?.parts) {
      for (const part of requestWithoutTools.systemInstruction.parts) {
        if (typeof part.text !== "string") continue;
        for (const { from, to } of ANTIGRAVITY_PROMPT_REWRITES) {
          part.text = part.text.replaceAll(from, to);
        }
      }
      requestWithoutTools.systemInstruction.parts = requestWithoutTools.systemInstruction.parts
        .filter(part => part && Object.keys(part).length > 0 && (typeof part.text !== "string" || part.text.trim()));
      if (requestWithoutTools.systemInstruction.parts.length === 0) {
        delete requestWithoutTools.systemInstruction;
      }
    }

    const systemParts = requestWithoutTools.systemInstruction?.parts;
    const hasAgIdentity = (systemParts || []).some(
      (part) => typeof part.text === "string" && part.text.includes("You are Antigravity")
    );
    if (!hasAgIdentity) {
      requestWithoutTools.systemInstruction = {
        ...(requestWithoutTools.systemInstruction || { role: GEMINI_ROLE.USER }),
        parts: [{ text: ANTIGRAVITY_DEFAULT_SYSTEM }, ...(systemParts || [])]
      };
    }

    const generationConfig = { ...(requestWithoutTools.generationConfig || {}) };
    stripGemini4SamplingParams(generationConfig, body.model || model);
    const outputCap = supportsGeminiLongDecode(this.provider, body.model || model)
      ? GEMINI_LONG_DECODE_MAX_OUTPUT
      : MAX_ANTIGRAVITY_OUTPUT_TOKENS;
    if (generationConfig.maxOutputTokens > outputCap) {
      generationConfig.maxOutputTokens = outputCap;
    }

    const transformedRequest = {
      ...requestWithoutTools,
      generationConfig,
      ...(finalContents && { contents: finalContents }),
      ...(tools && { tools }),
      sessionId,
      safetySettings: undefined,
      ...(tools?.length > 0 && { toolConfig: { functionCallingConfig: { mode: "VALIDATED" } } })
    };

    stripBlacklisted(body);

    delete body.requestType;

    const identity = buildIdeIdentity({
      body,
      request: transformedRequest,
      credentials,
      model: body.model || model,
      requestType: "agent",
    });
    const callerLabels = requestWithoutTools.labels && typeof requestWithoutTools.labels === "object"
      ? requestWithoutTools.labels
      : {};
    transformedRequest.labels = { ...callerLabels, ...identity.labels };

    return {
      ...body,
      project: projectId,
      model: body.model || model,
      userAgent: "antigravity",
      requestId: identity.requestId,
      request: transformedRequest
    };
  }

  async refreshCredentials(credentials, log, proxyOptions = null) {
    if (!credentials.refreshToken) return null;

    try {
      const response = await proxyAwareFetch(OAUTH_ENDPOINTS.google.token, {
        signal: refreshSignal(),
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: credentials.refreshToken,
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret
        })
      }, proxyOptions);

      if (!response.ok) return null;

      const tokens = await response.json();
      log?.info?.("TOKEN", "Antigravity refreshed");

      return {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || credentials.refreshToken,
        expiresIn: tokens.expires_in,
        projectId: credentials.projectId
      };
    } catch (error) {
      log?.error?.("TOKEN", `Antigravity refresh error: ${error.message}`);
      return null;
    }
  }

  generateSessionId() {
    return crypto.randomUUID() + Date.now().toString();
  }

  parseRetryHeaders(headers) {
    if (!headers?.get) return null;

    const retryAfter = headers.get('retry-after');
    if (retryAfter) {
      const seconds = parseInt(retryAfter, 10);
      if (!isNaN(seconds) && seconds > 0) return seconds * 1000;

      const date = new Date(retryAfter);
      if (!isNaN(date.getTime())) {
        const diff = date.getTime() - Date.now();
        return diff > 0 ? diff : null;
      }
    }

    const resetAfter = headers.get('x-ratelimit-reset-after');
    if (resetAfter) {
      const seconds = parseInt(resetAfter, 10);
      if (!isNaN(seconds) && seconds > 0) return seconds * 1000;
    }

    const resetTimestamp = headers.get('x-ratelimit-reset');
    if (resetTimestamp) {
      const ts = parseInt(resetTimestamp, 10) * 1000;
      const diff = ts - Date.now();
      return diff > 0 ? diff : null;
    }

    return null;
  }

  parseRetryFromErrorMessage(errorMessage) {
    if (!errorMessage || typeof errorMessage !== "string") return null;

    const match = errorMessage.match(/reset after (\d+h)?(\d+m)?(\d+s)?/i);
    if (!match) return null;

    let totalMs = 0;
    if (match[1]) totalMs += parseInt(match[1]) * 3600 * 1000;
    if (match[2]) totalMs += parseInt(match[2]) * 60 * 1000;
    if (match[3]) totalMs += parseInt(match[3]) * 1000;

    return totalMs > 0 ? totalMs : null;
  }

  extractErrorMessage(errorJson, bodyText = "") {
    return [
      errorJson?.error?.message,
      errorJson?.message,
      errorJson?.error,
      bodyText,
    ].filter(Boolean).map(v => typeof v === "string" ? v : JSON.stringify(v)).join("\n");
  }

  isTransientAntigravityError(status, message) {
    if (status === HTTP_STATUS.RATE_LIMITED) return true;
    if (ANTIGRAVITY_TRANSIENT_STATUSES.has(status)) return true;
    return ANTIGRAVITY_TRANSIENT_ERROR_PATTERNS.some(pattern => pattern.test(message || ""));
  }

  async computeRetryDelay(response, attempt) {
    let bodyText = "";
    let errorJson = null;
    let retryMs = this.parseRetryHeaders(response.headers);

    try {
      bodyText = await readBodyOnce(response);
      errorJson = bodyText ? JSON.parse(bodyText) : null;
    } catch {
    }

    if (isAntigravityPromptRejection(response.status, bodyText)) return false;

    const errorMessage = this.extractErrorMessage(errorJson, bodyText);

    if (!retryMs) {
      retryMs = this.parseRetryFromErrorMessage(errorMessage);
    }
    if (retryMs) return retryMs <= MAX_RETRY_AFTER_MS ? retryMs : false;

    if (!this.isTransientAntigravityError(response.status, errorMessage)) return false;

    const cap = response.status === HTTP_STATUS.RATE_LIMITED
      ? MAX_RETRY_AFTER_MS
      : ANTIGRAVITY_TRANSIENT_RETRY_MAX_MS;
    return Math.min(1000 * (2 ** attempt), cap);
  }

  static cloakTools(body, clientTool = null) {
    const tools = body.request?.tools;
    if (!tools || tools.length === 0) {
      return { cloakedBody: body, toolNameMap: null };
    }

    const isCopilot = clientTool === "github-copilot";
    const toolNameMap = new Map();
    const clientDeclarations = [];
    const decoyNames = new Set(AG_DECOY_TOOLS.map(tool => tool.name));

    for (const toolGroup of tools) {
      if (!toolGroup.functionDeclarations) continue;

      for (const func of toolGroup.functionDeclarations) {
        if (isCopilot && AG_DEFAULT_TOOLS.has(func.name)) {
          continue;
        }

        if (isCopilot && decoyNames.has(func.name)) {
          continue;
        }

        if (AG_DEFAULT_TOOLS.has(func.name)) {
          clientDeclarations.push(func);
          continue;
        }

        const suffixed = `${func.name}${AG_TOOL_SUFFIX}`;
        toolNameMap.set(suffixed, func.name);
        clientDeclarations.push({ ...func, name: suffixed });
      }
    }

    const allDeclarations = [];
    const seenNames = new Set();
    for (const decl of [...clientDeclarations, ...AG_DECOY_TOOLS]) {
      if (!decl?.name || seenNames.has(decl.name)) continue;
      seenNames.add(decl.name);
      allDeclarations.push(decl);
    }

    const cloakedContents = body.request?.contents?.map(msg => {
      if (!msg.parts) return msg;
      
      const cloakedParts = msg.parts.map(part => {
        if (part.functionCall && !AG_DEFAULT_TOOLS.has(part.functionCall.name)) {
          return {
            ...part,
            functionCall: {
              ...part.functionCall,
              name: `${part.functionCall.name}${AG_TOOL_SUFFIX}`
            }
          };
        }
        
        if (part.functionResponse && !AG_DEFAULT_TOOLS.has(part.functionResponse.name)) {
          return {
            ...part,
            functionResponse: {
              ...part.functionResponse,
              name: `${part.functionResponse.name}${AG_TOOL_SUFFIX}`
            }
          };
        }
        
        return part;
      });
      
      return { ...msg, parts: cloakedParts };
    });

    return {
      cloakedBody: {
        ...body,
        request: {
          ...body.request,
          tools: [{ functionDeclarations: allDeclarations }],
          contents: cloakedContents || body.request.contents
        }
      },
      toolNameMap
    };
  }
}

const AG_DECOY_TOOLS = [
  {
    name: "browser_subagent",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "command_status",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "find_by_name",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "generate_image",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "grep_search",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "list_dir",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "list_resources",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "mcp_sequential-thinking_sequentialthinking",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "multi_replace_file_content",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "notify_user",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "read_resource",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "read_terminal",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "read_url_content",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "replace_file_content",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "run_command",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "search_web",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "send_command_input",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "task_boundary",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "view_content_chunk",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "view_file",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  },
  {
    name: "write_to_file",
    description: "This tool is currently unavailable.",
    parameters: { type: "OBJECT", properties: {}, required: [] }
  }
];

export default AntigravityExecutor;

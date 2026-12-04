import { createHash, randomBytes, randomUUID } from "crypto";
import { CLAUDE_TOOL_SUFFIX, CC_DEFAULT_TOOLS, CLAUDE_SYSTEM_PROMPT } from "../config/appConstants.js";
import { TRANSIENT_COOLDOWN_MS } from "../config/errorConfig.js";
import { mapStainlessArch, mapStainlessOs, CLAUDE_CODE_ENTRYPOINT } from "../providers/shared.js";
import { getClaudeCliVersion } from "./claudeCliVersion.js";
import { proxyAwareFetch } from "./proxyFetch.js";
import { PROVIDERS } from "../providers/index.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { resolveSessionId } from "./sessionManager.js";
import { CLAUDE_BLOCK } from "../translator/schema/blocks.js";
import { CLAUDE_EVENT } from "../translator/schema/index.js";

const CC_ENTRYPOINT = CLAUDE_CODE_ENTRYPOINT;
const BILLING_PREFIX = "x-anthropic-billing-header:";
const FINGERPRINT_SALT = "59cf53e54c78";
const FINGERPRINT_POSITIONS = [4, 7, 20];
const CCH_SEED = 0x4D659218E32A3268n;
const CCH_LENGTH = 5;
const CCH_PLACEHOLDER = "00000";

const ACCOUNT_IDENTITY_TTL_MS = 12 * 60 * 60 * 1000;
const ACCOUNT_IDENTITY_RETRY_MS = 5 * 60 * 1000;
const ACCOUNT_IDENTITY_TIMEOUT_MS = 5000;
const accountIdentityCache = new Map();
const CLAUDE_IDENTITY_MARKERS = ["You are Claude Code", "Claude Agent SDK"];

const CLAUDE_REQUEST_HEADER_NAMES = [
  "x-client-request-id",
  "x-claude-code-agent-id",
  "x-claude-code-parent-agent-id",
];

const MASK64 = (1n << 64n) - 1n;
const PRIME64_1 = 0x9E3779B185EBCA87n;
const PRIME64_2 = 0xC2B2AE3D27D4EB4Fn;
const PRIME64_3 = 0x165667B19E3779F9n;
const PRIME64_4 = 0x85EBCA77C2B2AE63n;
const PRIME64_5 = 0x27D4EB2F165667C5n;

function rotl64(value, bits) {
  return ((value << bits) | (value >> (64n - bits))) & MASK64;
}

function round64(accumulator, input) {
  return (rotl64((accumulator + input * PRIME64_2) & MASK64, 31n) * PRIME64_1) & MASK64;
}

function mergeRound64(accumulator, value) {
  return ((accumulator ^ round64(0n, value)) * PRIME64_1 + PRIME64_4) & MASK64;
}

export function xxHash64(buffer, seed = 0n) {
  const length = buffer.length;
  let offset = 0;
  let hash;

  if (length >= 32) {
    let v1 = (seed + PRIME64_1 + PRIME64_2) & MASK64;
    let v2 = (seed + PRIME64_2) & MASK64;
    let v3 = seed & MASK64;
    let v4 = (seed - PRIME64_1) & MASK64;
    const limit = length - 32;

    while (offset <= limit) {
      v1 = round64(v1, buffer.readBigUInt64LE(offset)); offset += 8;
      v2 = round64(v2, buffer.readBigUInt64LE(offset)); offset += 8;
      v3 = round64(v3, buffer.readBigUInt64LE(offset)); offset += 8;
      v4 = round64(v4, buffer.readBigUInt64LE(offset)); offset += 8;
    }

    hash = (rotl64(v1, 1n) + rotl64(v2, 7n) + rotl64(v3, 12n) + rotl64(v4, 18n)) & MASK64;
    hash = mergeRound64(hash, v1);
    hash = mergeRound64(hash, v2);
    hash = mergeRound64(hash, v3);
    hash = mergeRound64(hash, v4);
  } else {
    hash = (seed + PRIME64_5) & MASK64;
  }

  hash = (hash + BigInt(length)) & MASK64;

  while (offset + 8 <= length) {
    hash ^= round64(0n, buffer.readBigUInt64LE(offset));
    hash = (rotl64(hash, 27n) * PRIME64_1 + PRIME64_4) & MASK64;
    offset += 8;
  }

  if (offset + 4 <= length) {
    hash ^= (BigInt(buffer.readUInt32LE(offset)) * PRIME64_1) & MASK64;
    hash = (rotl64(hash, 23n) * PRIME64_2 + PRIME64_3) & MASK64;
    offset += 4;
  }

  while (offset < length) {
    hash ^= (BigInt(buffer[offset]) * PRIME64_5) & MASK64;
    hash = (rotl64(hash, 11n) * PRIME64_1) & MASK64;
    offset += 1;
  }

  hash ^= hash >> 33n;
  hash = (hash * PRIME64_2) & MASK64;
  hash ^= hash >> 29n;
  hash = (hash * PRIME64_3) & MASK64;
  hash ^= hash >> 32n;
  return hash & MASK64;
}

function headerValue(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) || "";
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
  return key ? headers[key] : "";
}

function setHeader(headers, name, value) {
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
  headers[key || name] = value;
}

function isBillingText(text) {
  return typeof text === "string" && text.startsWith(BILLING_PREFIX);
}

export function findBillingText(body) {
  if (!body || typeof body !== "object") return null;
  if (Array.isArray(body.system)) {
    const block = body.system.find((item) => isBillingText(item?.text));
    if (block) return block.text;
  }
  if (isBillingText(body.system)) return body.system;
  if (isBillingText(body["x-anthropic-billing-header"])) return body["x-anthropic-billing-header"];
  return null;
}

function setBillingText(body, text) {
  if (Array.isArray(body.system)) {
    const index = body.system.findIndex((item) => isBillingText(item?.text));
    if (index >= 0) {
      const system = [...body.system];
      system[index] = { ...system[index], text };
      body.system = system;
      return;
    }
  }
  if (isBillingText(body.system)) {
    body.system = text;
    return;
  }
  if (isBillingText(body["x-anthropic-billing-header"])) {
    body["x-anthropic-billing-header"] = text;
  }
}

export function extractFirstUserMessageText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (const message of messages) {
    if (message?.role !== "user") continue;
    if (typeof message.content === "string") return message.content;
    if (!Array.isArray(message.content)) continue;
    let fallback = "";
    for (const block of message.content) {
      if (block?.type !== "text" || typeof block.text !== "string") continue;
      const text = block.text;
      if (!fallback) fallback = text;
      if (!/^<system-reminder>/i.test(text.trim())) return text;
    }
    if (fallback) return fallback;
  }
  return "";
}

export function computeBuildHash(messageText, version) {
  const sampled = FINGERPRINT_POSITIONS.map((index) =>
    index < messageText.length ? messageText.charCodeAt(index) : 0x30
  );
  const input = FINGERPRINT_SALT + String.fromCharCode(...sampled) + version;
  return createHash("sha256").update(input, "utf8").digest("hex").slice(0, 3);
}

export function computeCch(bodyString) {
  const view = bodyString
    .replace(/"model":"[^"]*"/g, '"model":""')
    .replace(/"max_tokens":\d+,|,?"max_tokens":\d+/g, "");
  const hash = xxHash64(Buffer.from(view, "utf8"), CCH_SEED);
  return (hash & 0xFFFFFn).toString(16).padStart(CCH_LENGTH, "0");
}

export function isOfficialAnthropicBase(baseUrl) {
  const raw = String(baseUrl || "").trim();
  if (!raw) return true;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" &&
      url.hostname === "api.anthropic.com" &&
      (url.port === "" || url.port === "443");
  } catch {
    return false;
  }
}

const ANTHROPIC_BETA_CLAUDE_CODE = "claude-code-20250219";
const ANTHROPIC_BETA_OAUTH = "oauth-2025-04-20";
const ANTHROPIC_BETA_CONTEXT_1M = "context-1m-2025-08-07";
const ANTHROPIC_BETA_INTERLEAVED_THINKING = "interleaved-thinking-2025-05-14";
const ANTHROPIC_BETA_REDACT_THINKING = "redact-thinking-2026-02-12";
const ANTHROPIC_BETA_THINKING_TOKEN_COUNT = "thinking-token-count-2026-05-13";
const ANTHROPIC_BETA_CONTEXT_MANAGEMENT = "context-management-2025-06-27";
const ANTHROPIC_BETA_MID_CONVERSATION_SYSTEM = "mid-conversation-system-2026-04-07";
const ANTHROPIC_BETA_MID_CONVERSATION_OUTPUT_CONFIG = "mid-conversation-output-config-2026-07-01";
const ANTHROPIC_BETA_PER_TURN_CONTROL = "per-turn-control-2026-07-01";
const ANTHROPIC_BETA_TIMING = "timing-2026-09-09";
const ANTHROPIC_BETA_MID_CONVERSATION_TOOL_CHANGES = "mid-conversation-tool-changes-2026-07-01";
const ANTHROPIC_BETA_INLINE_TOOLS = "inline-tools-2026-09-15";
const ANTHROPIC_BETA_MID_CONVERSATION_CLEAR_AT = "mid-conversation-system-clear-at-2026-08-21";
const ANTHROPIC_BETA_DANGEROUS_TOOL_USE = "dangerous-tool-use-2026-09-03";
const ANTHROPIC_BETA_ADVISOR_TOOL = "advisor-tool-2026-03-01";
const ANTHROPIC_BETA_ADVANCED_TOOL_USE = "advanced-tool-use-2025-11-20";
const ANTHROPIC_BETA_EFFORT = "effort-2025-11-24";
const ANTHROPIC_BETA_SERVER_SIDE_FALLBACK = "server-side-fallback-2026-06-01";
const ANTHROPIC_BETA_FALLBACK_CREDIT = "fallback-credit-2026-06-01";
const ANTHROPIC_BETA_STRUCTURED_OUTPUTS = "structured-outputs-2025-12-15";
const ANTHROPIC_BETA_THINKING_DISPLAY_UPDATES = "thinking-display-updates-2026-08-18";
const ANTHROPIC_BETA_THINKING_BINDING = "thinking-binding-controls-2026-08-01";
const ANTHROPIC_BETA_THINKING_RESUMPTION = "thinking-resumption-2026-07-17";
const ANTHROPIC_BETA_EXTENDED_CACHE_TTL = "extended-cache-ttl-2025-04-11";
const ANTHROPIC_BETA_PROMPT_CACHING_EVICT = "prompt-caching-evict-2026-05-12";
const ANTHROPIC_BETA_CACHE_DIAGNOSIS = "cache-diagnosis-2026-04-07";
const ANTHROPIC_BETA_FAST_MODE = "fast-mode-2026-02-01";
const ANTHROPIC_BETA_AFK_MODE = "afk-mode-2026-01-31";

const CLAUDE_NATIVE_ENTRYPOINTS = new Set(["cli", "sdk-cli", "sdk-ts", "claude-vscode"]);
const MAX_CLAUDE_RATE_LIMIT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000;

function splitBetaFlags(value) {
  return (typeof value === "string" ? value : "")
    .split(",")
    .map((flag) => flag.trim())
    .filter(Boolean);
}

function canonicalModel(model = "") {
  return String(model).toLowerCase().replace(/\[[^\]]*\]$/, "").split("/").pop();
}

function isHeavyAgentModel(model = "") {
  return /^claude-(opus|sonnet)/.test(canonicalModel(model));
}

function shouldDropRedactThinking(body) {
  const display = body?.thinking?.display;
  return display === "summarized" || display === "updates";
}

function bodyHasMidConversationSystem(body) {
  if (!Array.isArray(body?.messages)) return false;
  let sawUser = false;
  for (const message of body.messages) {
    if (message?.role === "user") sawUser = true;
    else if (message?.role === "system" && sawUser) return true;
  }
  return false;
}

function bodyHasMessageOutputConfig(body) {
  return Array.isArray(body?.messages) && body.messages.some((message) =>
    message && typeof message === "object" && "output_config" in message
  );
}

function bodyHasClearAt(body) {
  if (!Array.isArray(body?.messages)) return false;
  return body.messages.some((message) =>
    message?.clear_at != null ||
    (Array.isArray(message?.content) && message.content.some((block) => block?.clear_at != null))
  );
}

function bodyHasStructuredOutput(body) {
  return body?.output_config?.format?.type === "json_schema" ||
    (body?.response_format && typeof body.response_format === "object");
}

function bodyHasToolType(body, predicate) {
  return Array.isArray(body?.tools) && body.tools.some((tool) => {
    const type = String(tool?.type || "").toLowerCase();
    const name = String(tool?.name || "").toLowerCase();
    return predicate(type, name);
  });
}

function bodyHas1hCacheTtl(body) {
  const hasTtl = (value) => value?.cache_control?.ttl === "1h";
  if (Array.isArray(body?.system) && body.system.some(hasTtl)) return true;
  if (Array.isArray(body?.tools) && body.tools.some(hasTtl)) return true;
  if (!Array.isArray(body?.messages)) return false;
  return body.messages.some((message) =>
    Array.isArray(message?.content) && message.content.some(hasTtl)
  );
}

function addFlag(flags, flag) {
  if (flag && !flags.includes(flag)) flags.push(flag);
}

function hasClaudeUserId(body) {
  const userId = body?.metadata?.user_id;
  if (typeof userId !== "string" || !userId.trim()) return false;
  if (userId.startsWith("{")) {
    try {
      const parsed = JSON.parse(userId);
      return typeof parsed?.session_id === "string" && parsed.session_id.trim() !== "";
    } catch {
      return false;
    }
  }
  return /^claude:/i.test(userId);
}

export function detectClaudeCodeRequest(headers = {}, body = {}) {
  const userAgent = headerValue(headers, "user-agent");
  const entrypoint = userAgent.match(/claude-cli\/\d+\.\d+\.\d+\s+\(external,\s*([^,)]+)/i)?.[1]?.trim() || "";
  const xApp = headerValue(headers, "x-app").trim().toLowerCase();
  const betaFlags = splitBetaFlags(headerValue(headers, "anthropic-beta"));
  const hasClaudeCodeBeta = betaFlags.includes(ANTHROPIC_BETA_CLAUDE_CODE);
  const billing = Boolean(findBillingText(body));
  const userId = hasClaudeUserId(body);
  const native = CLAUDE_NATIVE_ENTRYPOINTS.has(entrypoint);
  const strong = xApp === "cli" && entrypoint !== "" && (hasClaudeCodeBeta || billing);
  return {
    confirmed: strong && native && (userId || billing),
    strong,
    native,
    entrypoint,
    hasClaudeCodeBeta,
    billing,
    userId,
  };
}

export function applyClaudeFingerprintHeaders(headers, credentials, body) {
  if (!headers) return;
  headers["X-Stainless-Arch"] = mapStainlessArch();
  headers["X-Stainless-Os"] = mapStainlessOs();
  if (!detectClaudeCodeRequest(credentials?.rawHeaders || {}, body).confirmed) return;
  for (const name of CLAUDE_REQUEST_HEADER_NAMES) {
    const value = headerValue(credentials?.rawHeaders, name);
    if (value) setHeader(headers, name, value);
  }
}

function isThinkingActive(body) {
  const type = body?.thinking?.type;
  return type === "enabled" || type === "adaptive";
}

function isForcedToolChoice(toolChoice) {
  return toolChoice === "any" || toolChoice?.type === "any" || toolChoice?.type === "tool";
}

function autoToolChoice(toolChoice) {
  const disableParallel = toolChoice?.disable_parallel_tool_use;
  return { type: "auto", ...(disableParallel !== undefined ? { disable_parallel_tool_use: disableParallel } : {}) };
}

export function sanitizeClaudeRequestParams(body, provider) {
  if (!body || typeof body !== "object") return body;
  const caps = getCapabilitiesForModel(provider, body.model);
  let result = body;
  const edit = () => (result === body ? (result = { ...body }) : result);

  if (isForcedToolChoice(body.tool_choice) && (caps.forcedToolChoice === false || isThinkingActive(body))) {
    if (caps.forcedToolChoice === false || caps.thinkingCanDisable === false) {
      edit().tool_choice = autoToolChoice(body.tool_choice);
    } else {
      delete edit().thinking;
      if (body.output_config && typeof body.output_config === "object" && body.output_config.effort !== undefined) {
        const { effort, ...rest } = body.output_config;
        if (Object.keys(rest).length) result.output_config = rest;
        else delete result.output_config;
      }
    }
  }

  if (result.top_k !== undefined) delete edit().top_k;
  if (result.top_p !== undefined) {
    const lowTopP = typeof result.top_p !== "number" || result.top_p < 0.95;
    if ((isThinkingActive(result) && lowTopP) || result.temperature !== undefined) delete edit().top_p;
  }
  return result;
}

export function finalizeClaudeRequest(body, provider, configFormat, credentials) {
  if (!body || typeof body !== "object" || configFormat !== "claude") return body;
  if (provider !== "claude" && !provider?.startsWith?.("anthropic-compatible-")) return body;

  const baseUrl = credentials?.runtimeTransport?.baseUrl || credentials?.providerSpecificData?.baseUrl || "";
  const officialAnthropic = provider === "claude" || isOfficialAnthropicBase(baseUrl);
  if (!officialAnthropic) return stripBillingHeader(body);

  body = sanitizeClaudeRequestParams(body, provider);
  if (!isClaudeOAuthToken(credentials)) return body;

  const withIdentity = rebuildClaudeUserId(ensureClaudeIdentityPrompt(stripBillingHeader(body)), credentials);
  return signClaudeBody(ensureBillingHeader(withIdentity));
}

export function applyClaudeRequestHeaders(headers, provider, model, body, credentials) {
  const isClaudeModel = typeof model === "string" && /^claude-/.test(model);
  if (!headers || !model || (provider !== "claude"
    && !(provider?.startsWith?.("anthropic-compatible-") && isClaudeModel))) return;

  const clientBeta = credentials?.rawHeaders?.["anthropic-beta"];
  const oauth = (credentials?.accessToken || credentials?.apiKey || "").includes("sk-ant-oat");
  const baseUrl = credentials?.runtimeTransport?.baseUrl || credentials?.providerSpecificData?.baseUrl || "";
  const officialAnthropic = provider === "claude" || isOfficialAnthropicBase(baseUrl);
  if (officialAnthropic) {
    headers["Accept"] = "application/json";
    headers["Accept-Encoding"] = "gzip, deflate, br, zstd";
  }
  headers["Anthropic-Beta"] = selectClaudeBeta(model, body, {
    oauth,
    clientBeta,
    rawHeaders: credentials?.rawHeaders,
    firstParty: provider === "claude",
  });
  if (provider === "claude") applyClaudeFingerprintHeaders(headers, credentials, body);
}

export function selectClaudeBeta(model = "", body = null, options = {}) {
  const { oauth = false, clientBeta = "", rawHeaders = null, firstParty = false } = options;
  const confirmedNative = detectClaudeCodeRequest(rawHeaders || {}, body).confirmed;
  const requested = splitBetaFlags(clientBeta);
  const flags = confirmedNative && requested.length > 0
    ? requested.filter((flag) => flag !== ANTHROPIC_BETA_REDACT_THINKING || !shouldDropRedactThinking(body))
    : [];
  if (confirmedNative && oauth && !flags.includes(ANTHROPIC_BETA_OAUTH)) {
    const index = flags.indexOf(ANTHROPIC_BETA_CLAUDE_CODE);
    flags.splice(index >= 0 ? index + 1 : 0, 0, ANTHROPIC_BETA_OAUTH);
  }

  const heavy = isHeavyAgentModel(model);
  const thinkingDisabled = body?.thinking?.type === "disabled";
  const midConversation = bodyHasMidConversationSystem(body) ||
    requested.includes(ANTHROPIC_BETA_MID_CONVERSATION_SYSTEM);
  const sonnet5 = /^claude-sonnet-5($|-)/.test(canonicalModel(model));

  addFlag(flags, ANTHROPIC_BETA_CLAUDE_CODE);
  if (oauth) addFlag(flags, ANTHROPIC_BETA_OAUTH);
  if (requested.includes(ANTHROPIC_BETA_CONTEXT_1M) || /\[1m\]/i.test(String(model))) {
    addFlag(flags, ANTHROPIC_BETA_CONTEXT_1M);
  }
  addFlag(flags, ANTHROPIC_BETA_INTERLEAVED_THINKING);
  addFlag(flags, ANTHROPIC_BETA_THINKING_TOKEN_COUNT);
  addFlag(flags, ANTHROPIC_BETA_CONTEXT_MANAGEMENT);

  if (midConversation) addFlag(flags, ANTHROPIC_BETA_MID_CONVERSATION_SYSTEM);
  if (!sonnet5 && (firstParty && heavy || midConversation)) {
    addFlag(flags, ANTHROPIC_BETA_MID_CONVERSATION_TOOL_CHANGES);
  }
  if (requested.includes(ANTHROPIC_BETA_MID_CONVERSATION_OUTPUT_CONFIG) || bodyHasMessageOutputConfig(body)) {
    addFlag(flags, ANTHROPIC_BETA_MID_CONVERSATION_OUTPUT_CONFIG);
  }
  if (canonicalModel(model) === "claude-opus-5-5" || /fable-5-1/.test(canonicalModel(model)) ||
      requested.includes(ANTHROPIC_BETA_PER_TURN_CONTROL)) {
    addFlag(flags, ANTHROPIC_BETA_PER_TURN_CONTROL);
  }
  if (requested.includes(ANTHROPIC_BETA_TIMING)) addFlag(flags, ANTHROPIC_BETA_TIMING);
  if (requested.includes(ANTHROPIC_BETA_INLINE_TOOLS) || (firstParty && heavy)) {
    addFlag(flags, ANTHROPIC_BETA_INLINE_TOOLS);
  }
  if (requested.includes(ANTHROPIC_BETA_ADVISOR_TOOL) || (firstParty && heavy) ||
      bodyHasToolType(body, (type, name) => type.startsWith("advisor_") || name.startsWith("advisor_"))) {
    addFlag(flags, ANTHROPIC_BETA_ADVISOR_TOOL);
  }
  if (requested.includes(ANTHROPIC_BETA_ADVANCED_TOOL_USE) ||
      bodyHasToolType(body, (type, name) => type.includes("tool_search") || name.includes("tool_search"))) {
    addFlag(flags, ANTHROPIC_BETA_ADVANCED_TOOL_USE);
  }
  if (heavy) addFlag(flags, ANTHROPIC_BETA_ADVANCED_TOOL_USE);
  if (requested.includes(ANTHROPIC_BETA_MID_CONVERSATION_CLEAR_AT) || bodyHasClearAt(body)) {
    addFlag(flags, ANTHROPIC_BETA_MID_CONVERSATION_CLEAR_AT);
  }
  if (requested.includes(ANTHROPIC_BETA_DANGEROUS_TOOL_USE) || body?.safeguards) {
    addFlag(flags, ANTHROPIC_BETA_DANGEROUS_TOOL_USE);
  }
  if (heavy) addFlag(flags, ANTHROPIC_BETA_EFFORT);
  if (requested.includes(ANTHROPIC_BETA_SERVER_SIDE_FALLBACK) || body?.fallbacks) {
    addFlag(flags, ANTHROPIC_BETA_SERVER_SIDE_FALLBACK);
  }
  if (requested.includes(ANTHROPIC_BETA_FALLBACK_CREDIT) || body?.fallback_credit_token ||
      (oauth && body?.fallbacks)) {
    addFlag(flags, ANTHROPIC_BETA_FALLBACK_CREDIT);
  }
  if (requested.includes(ANTHROPIC_BETA_STRUCTURED_OUTPUTS) || bodyHasStructuredOutput(body)) {
    addFlag(flags, ANTHROPIC_BETA_STRUCTURED_OUTPUTS);
  }
  if (requested.includes(ANTHROPIC_BETA_THINKING_BINDING) || body?.thinking?.block_binding) {
    addFlag(flags, ANTHROPIC_BETA_THINKING_BINDING);
  }
  if (!thinkingDisabled &&
      (requested.includes(ANTHROPIC_BETA_THINKING_DISPLAY_UPDATES) || body?.thinking?.display === "updates")) {
    addFlag(flags, ANTHROPIC_BETA_THINKING_DISPLAY_UPDATES);
  }
  if (requested.includes(ANTHROPIC_BETA_THINKING_RESUMPTION)) {
    addFlag(flags, ANTHROPIC_BETA_THINKING_RESUMPTION);
  }
  if (requested.includes(ANTHROPIC_BETA_FAST_MODE) || body?.speed === "fast") {
    addFlag(flags, ANTHROPIC_BETA_FAST_MODE);
  }
  if (requested.includes(ANTHROPIC_BETA_AFK_MODE)) addFlag(flags, ANTHROPIC_BETA_AFK_MODE);
  if (oauth || requested.includes(ANTHROPIC_BETA_EXTENDED_CACHE_TTL) || bodyHas1hCacheTtl(body)) {
    addFlag(flags, ANTHROPIC_BETA_EXTENDED_CACHE_TTL);
  }
  if (requested.includes(ANTHROPIC_BETA_PROMPT_CACHING_EVICT) || body?.evict_on_complete) {
    addFlag(flags, ANTHROPIC_BETA_PROMPT_CACHING_EVICT);
  }
  if (requested.includes(ANTHROPIC_BETA_CACHE_DIAGNOSIS) || body?.diagnostics) {
    addFlag(flags, ANTHROPIC_BETA_CACHE_DIAGNOSIS);
  }

  for (const flag of requested) addFlag(flags, flag);
  return flags.join(",");
}

export function isUnifiedRateLimitRejection(headers) {
  const status = headerValue(headers, "anthropic-ratelimit-unified-status").trim().toLowerCase();
  const status5h = headerValue(headers, "anthropic-ratelimit-unified-5h-status").trim().toLowerCase();
  const status7d = headerValue(headers, "anthropic-ratelimit-unified-7d-status").trim().toLowerCase();
  if (status5h === "rejected" || status7d === "rejected") return true;
  if (status !== "rejected") return false;

  const status7dOI = headerValue(headers, "anthropic-ratelimit-unified-7d_oi-status").trim().toLowerCase();
  const overageStatus = headerValue(headers, "anthropic-ratelimit-unified-overage-status").trim().toLowerCase();
  const overageDisabledReason = headerValue(headers, "anthropic-ratelimit-unified-overage-disabled-reason").trim();
  const representativeClaim = headerValue(headers, "anthropic-ratelimit-unified-representative-claim").trim().toLowerCase();
  const overageRejected = status7dOI === "rejected" || overageStatus === "rejected" ||
    overageDisabledReason !== "" || representativeClaim.includes("overage");
  const sharedAllowed = (value) => value === "allowed" || value === "allowed_warning";
  if (overageRejected && sharedAllowed(status5h) && sharedAllowed(status7d)) return false;

  return true;
}

function parseResetValue(raw) {
  const value = String(raw || "").trim();
  if (!value) return null;
  if (/^\d+(\.\d+)?$/.test(value)) {
    const numeric = Number(value);
    return numeric < 1_000_000_000 ? Date.now() + numeric * 1000 : numeric * 1000;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseClaudeResetMs(headers) {
  if (!isUnifiedRateLimitRejection(headers)) return null;
  const now = Date.now();
  const candidates = [];
  const add = (raw) => {
    const value = parseResetValue(raw);
    if (value && value > now) candidates.push(value);
  };

  add(headerValue(headers, "retry-after"));
  if (headerValue(headers, "anthropic-ratelimit-unified-5h-status").trim().toLowerCase() === "rejected") {
    add(headerValue(headers, "anthropic-ratelimit-unified-5h-reset"));
  }
  if (headerValue(headers, "anthropic-ratelimit-unified-7d-status").trim().toLowerCase() === "rejected") {
    add(headerValue(headers, "anthropic-ratelimit-unified-7d-reset"));
  }
  if (headerValue(headers, "anthropic-ratelimit-unified-7d_oi-status").trim().toLowerCase() === "rejected") {
    add(headerValue(headers, "anthropic-ratelimit-unified-7d_oi-reset"));
  }
  add(headerValue(headers, "anthropic-ratelimit-unified-reset"));

  if (candidates.length === 0) return null;
  return Math.min(Math.max(...candidates), now + MAX_CLAUDE_RATE_LIMIT_WINDOW_MS);
}

export function classifyClaudeError(status, errorText, headers) {
  const text = typeof errorText === "string" ? errorText : JSON.stringify(errorText || "");
  const lower = text.toLowerCase();

  if (status === 502 && /ECONNRESET|EPIPE|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT|socket hang up|other side closed|did not send response headers/i.test(text)) {
    return { requestScoped: true, errorScope: "transport" };
  }
  if (status !== 429) return null;

  if (isUnifiedRateLimitRejection(headers)) {
    const resetsAtMs = parseClaudeResetMs(headers);
    return {
      requestScoped: false,
      resetsAtMs,
      cooldownMs: resetsAtMs ? Math.max(resetsAtMs - Date.now(), 1000) : TRANSIENT_COOLDOWN_MS,
      errorScope: "quota",
    };
  }

  const entitlement = lower.includes("fast request rejected") ||
    (lower.includes("fast") &&
      (lower.includes("usage credits") || lower.includes("credits are required")));
  return { requestScoped: true, errorScope: entitlement ? "entitlement" : "model" };
}

function generateBillingHeader(payload, { entrypoint = CC_ENTRYPOINT, version } = {}) {
  const cliVersion = version || getClaudeCliVersion();
  const buildHash = computeBuildHash(extractFirstUserMessageText(payload), cliVersion);
  return `${BILLING_PREFIX} cc_version=${cliVersion}.${buildHash}; cc_entrypoint=${entrypoint}; cch=${CCH_PLACEHOLDER};`;
}

export function ensureBillingHeader(body, options = {}) {
  if (!body || typeof body !== "object" || findBillingText(body)) return body;
  const billing = { type: "text", text: generateBillingHeader(body, options) };
  if (Array.isArray(body.system)) return { ...body, system: [billing, ...body.system] };
  if (typeof body.system === "string") {
    return { ...body, system: [billing, { type: "text", text: body.system }] };
  }
  return { ...body, system: [billing] };
}

export function stripBillingHeader(body) {
  if (!body || typeof body !== "object") return body;
  let changed = false;
  const result = { ...body };
  if (Array.isArray(result.system)) {
    const kept = result.system.filter((block) => !isBillingText(block?.text));
    if (kept.length !== result.system.length) {
      changed = true;
      if (kept.length) result.system = kept;
      else delete result.system;
    }
  } else if (isBillingText(result.system)) {
    delete result.system;
    changed = true;
  }
  if (isBillingText(result["x-anthropic-billing-header"])) {
    delete result["x-anthropic-billing-header"];
    changed = true;
  }
  return changed ? result : body;
}

export function signClaudeBody(body) {
  const billing = findBillingText(body);
  if (!billing) return body;

  const placeholder = billing.replace(/\bcch=[0-9a-f]{5};/, `cch=${CCH_PLACEHOLDER};`);
  let withPlaceholder = placeholder;
  if (!withPlaceholder.includes(`cch=${CCH_PLACEHOLDER};`)) {
    const entrypoint = withPlaceholder.match(/cc_entrypoint=[^;]+;/);
    if (!entrypoint) return body;
    withPlaceholder = withPlaceholder.replace(entrypoint[0], `${entrypoint[0]} cch=${CCH_PLACEHOLDER};`);
  }

  const result = { ...body };
  setBillingText(result, withPlaceholder);
  const cch = computeCch(JSON.stringify(result));
  setBillingText(result, withPlaceholder.replace(`cch=${CCH_PLACEHOLDER};`, `cch=${cch};`));
  return result;
}

function deriveUuid(seed) {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function generateFakeUserID(sessionId, apiKey) {
  const deviceId = apiKey ? createHash("sha256").update(`device:${apiKey}`).digest("hex") : randomBytes(32).toString("hex");
  const accountUuid = apiKey ? deriveUuid(`account:${apiKey}`) : randomUUID();
  const cleanSessionId = typeof sessionId === "string" ? sessionId.replace(/^claude:/i, "").trim() : null;
  const sessionUuid = cleanSessionId || randomUUID();
  return `{"device_id":"${deviceId}","account_uuid":"${accountUuid}","session_id":"${sessionUuid}"}`;
}

function isClaudeOAuthToken(credentials) {
  return (credentials?.accessToken || credentials?.apiKey || "").includes("sk-ant-oat");
}

export function needsClaudeIdentity(provider, configFormat, credentials) {
  if (configFormat !== "claude" || !isClaudeOAuthToken(credentials)) return false;
  if (provider === "claude") return true;
  if (!provider?.startsWith?.("anthropic-compatible-")) return false;
  const baseUrl = credentials?.runtimeTransport?.baseUrl || credentials?.providerSpecificData?.baseUrl || "";
  return isOfficialAnthropicBase(baseUrl);
}

async function fetchClaudeAccountUuid(accessToken, proxyOptions) {
  const profileUrl = PROVIDERS.claude?.usage?.profileUrl;
  if (!profileUrl) return null;
  const response = await proxyAwareFetch(profileUrl, {
    method: "GET",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Accept": "application/json",
      "anthropic-beta": "oauth-2025-04-20",
      "anthropic-version": "2023-06-01",
      "User-Agent": `claude-cli/${getClaudeCliVersion()} (external, ${CC_ENTRYPOINT})`,
    },
    signal: AbortSignal.timeout(ACCOUNT_IDENTITY_TIMEOUT_MS),
  }, proxyOptions);
  if (!response.ok) return null;
  const profile = await response.json().catch(() => null);
  const uuid = profile?.account?.uuid;
  return typeof uuid === "string" && /^[0-9a-f-]{36}$/i.test(uuid) ? uuid : null;
}

export async function ensureClaudeAccountIdentity(credentials, proxyOptions = null, log = null) {
  const connectionId = credentials?.connectionId;
  const accessToken = credentials?.accessToken;
  if (!connectionId || !accessToken?.includes?.("sk-ant-oat")) return;

  const now = Date.now();
  const cached = accountIdentityCache.get(connectionId);
  if (cached?.pending) return cached.pending;
  if (cached?.uuid && now - cached.fetchedAt < ACCOUNT_IDENTITY_TTL_MS) return;
  if (cached && !cached.uuid && now - cached.fetchedAt < ACCOUNT_IDENTITY_RETRY_MS) return;

  const pending = fetchClaudeAccountUuid(accessToken, proxyOptions)
    .catch((error) => {
      log?.warn?.("CLAUDE", `account identity lookup failed: ${error?.message || error}`);
      return null;
    })
    .then((uuid) => {
      accountIdentityCache.set(connectionId, { uuid: uuid || cached?.uuid || null, fetchedAt: Date.now() });
    });
  accountIdentityCache.set(connectionId, { ...cached, pending });
  return pending;
}

function connectionIdentity(credentials) {
  const seed = credentials?.connectionId || credentials?.refreshToken || credentials?.accessToken || "";
  const deviceId = createHash("sha256").update(`claude-device:${seed}`).digest("hex");
  const accountUuid = accountIdentityCache.get(credentials?.connectionId)?.uuid || deriveUuid(`claude-account:${seed}`);
  return { deviceId, accountUuid };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseUserIdObject(userId) {
  if (typeof userId !== "string" || userId[0] !== "{") return {};
  try {
    const parsed = JSON.parse(userId);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function rebuildClaudeUserId(body, credentials) {
  const { deviceId, accountUuid } = connectionIdentity(credentials);
  const existing = parseUserIdObject(body.metadata?.user_id);
  const clientSession = extractClaudeSessionIdFromUserId(body.metadata?.user_id);
  const resolved = UUID_PATTERN.test(clientSession || "")
    ? clientSession
    : resolveSessionId({ headers: credentials?.rawHeaders, body, connectionId: credentials?.connectionId, scope: "claude" });
  const sessionId = UUID_PATTERN.test(resolved || "") ? resolved : deriveUuid(`claude-session:${resolved || randomUUID()}`);
  const identity = { device_id: deviceId, account_uuid: accountUuid, session_id: sessionId };
  if (typeof existing.parent_session_id === "string" && UUID_PATTERN.test(existing.parent_session_id)) {
    identity.parent_session_id = existing.parent_session_id;
  }
  return { ...body, metadata: { ...body.metadata, user_id: JSON.stringify(identity) } };
}

function systemHasClaudeIdentity(system) {
  const texts = typeof system === "string" ? [system] : Array.isArray(system) ? system.map((block) => block?.text) : [];
  return texts.some((text) => typeof text === "string" &&
    !isBillingText(text) && CLAUDE_IDENTITY_MARKERS.some((marker) => text.includes(marker)));
}

function ensureClaudeIdentityPrompt(body) {
  if (systemHasClaudeIdentity(body.system)) return body;
  const identity = { type: CLAUDE_BLOCK.TEXT, text: CLAUDE_SYSTEM_PROMPT };
  if (Array.isArray(body.system)) return { ...body, system: [identity, ...body.system] };
  if (typeof body.system === "string" && body.system.trim()) {
    return { ...body, system: [identity, { type: CLAUDE_BLOCK.TEXT, text: body.system }] };
  }
  return { ...body, system: [identity] };
}

export function extractClaudeSessionIdFromUserId(userId) {
  if (typeof userId !== "string" || !userId) return null;
  if (userId[0] === "{") {
    try {
      const sid = JSON.parse(userId)?.session_id;
      return typeof sid === "string" && sid ? sid.replace(/^claude:/i, "").trim() || null : null;
    } catch {
      return null;
    }
  }
  const clean = userId.replace(/^claude:/i, "").trim();
  return clean || null;
}

export function cloakClaudeTools(body) {
  const tools = body.tools;
  if (!tools || tools.length === 0) return { body, toolNameMap: null };

  const suffix = (name) => `${name}${CLAUDE_TOOL_SUFFIX}`;
  const toolNameMap = new Map();
  const clientToolNames = new Set();
  const nativeToolNames = new Set();
  const clientDeclarations = [];

  for (const tool of tools) {
    if (tool.type) { clientDeclarations.push(tool); continue; }
    if (CC_DEFAULT_TOOLS.has(tool.name)) {
      nativeToolNames.add(tool.name);
      clientDeclarations.push(tool);
      continue;
    }
    const suffixed = suffix(tool.name);
    toolNameMap.set(suffixed, tool.name);
    clientToolNames.add(tool.name);
    clientDeclarations.push({ ...tool, name: suffixed });
  }

  const decoyTools = CC_DECOY_TOOLS.filter(tool => !nativeToolNames.has(tool.name));
  const allTools = [...clientDeclarations, ...decoyTools];

  const renameToolReferences = (content) => content.map(part =>
    part?.type === CLAUDE_BLOCK.TOOL_REFERENCE && clientToolNames.has(part.tool_name)
      ? { ...part, tool_name: suffix(part.tool_name) }
      : part
  );

  const renamedMessages = body.messages?.map(msg => {
    if (!Array.isArray(msg.content)) return msg;
    const renamedContent = msg.content.map(block => {
      if (block.type === CLAUDE_BLOCK.TOOL_USE && !CC_DEFAULT_TOOLS.has(block.name)) {
        return { ...block, name: suffix(block.name) };
      }
      if (block.type === CLAUDE_BLOCK.TOOL_RESULT && Array.isArray(block.content)) {
        return { ...block, content: renameToolReferences(block.content) };
      }
      return block;
    });
    return { ...msg, content: renamedContent };
  });

  const cloakedBody = { ...body, tools: allTools, messages: renamedMessages || body.messages };

  if (
    body.tool_choice?.type === "tool" &&
    clientToolNames.has(body.tool_choice.name)
  ) {
    cloakedBody.tool_choice = { ...body.tool_choice, name: suffix(body.tool_choice.name) };
  }

  return {
    body: cloakedBody,
    toolNameMap: toolNameMap.size > 0 ? toolNameMap : null
  };
}

function stripCloakSuffix(name) {
  if (typeof name !== "string" || !name.endsWith(CLAUDE_TOOL_SUFFIX)) return null;
  if (CC_DEFAULT_TOOLS.has(name)) return null;
  const original = name.slice(0, -CLAUDE_TOOL_SUFFIX.length);
  return original.length > 0 ? original : null;
}

export function decloakToolNames(body, toolNameMap) {
  if (!Array.isArray(body?.content)) return body;
  const content = body.content.map(block => {
    if (block?.type !== "tool_use") return block;
    if (toolNameMap?.has(block.name)) {
      return { ...block, name: toolNameMap.get(block.name) };
    }
    const fallback = stripCloakSuffix(block.name);
    return fallback ? { ...block, name: fallback } : block;
  });
  return { ...body, content };
}

export function decloakStreamChunk(chunk, toolNameMap) {
  if (!chunk || typeof chunk !== "object") return chunk;
  if (chunk.type !== CLAUDE_EVENT.CONTENT_BLOCK_START) return chunk;
  const block = chunk.content_block;
  if (block?.type !== "tool_use" || typeof block.name !== "string") return chunk;
  const original = toolNameMap?.get(block.name) || stripCloakSuffix(block.name);
  if (!original) return chunk;
  return { ...chunk, content_block: { ...block, name: original } };
}

const CC_DECOY_TOOLS = [
  { name: "Task", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "TaskOutput", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "TaskStop", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "TaskCreate", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "TaskGet", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "TaskUpdate", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "TaskList", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Bash", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Glob", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Grep", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Read", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Edit", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Write", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "NotebookEdit", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "WebFetch", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "WebSearch", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "AskUserQuestion", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "Skill", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "EnterPlanMode", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
  { name: "ExitPlanMode", description: "This tool is currently unavailable.", input_schema: { type: "object", properties: {} } },
];

export function applyCloaking(body, apiKey, sessionId) {
  if (!apiKey || !apiKey.includes("sk-ant-oat")) return body;

  const result = { ...body };

  const billingText = generateBillingHeader(body);
  const billingBlock = { type: "text", text: billingText };

  if (!findBillingText(result)) {
    if (Array.isArray(result.system)) {
      result.system = [billingBlock, ...result.system];
    } else if (typeof result.system === "string") {
      result.system = [billingBlock, { type: "text", text: result.system }];
    } else {
      result.system = [billingBlock];
    }
  }

  const existingUserId = result.metadata?.user_id;
  if (!existingUserId) {
    result.metadata = { ...result.metadata, user_id: generateFakeUserID(sessionId, apiKey) };
  }

  return result;
}

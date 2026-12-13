import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { refreshProviderCredentials } from "../services/oauthCredentialManager.js";
import { resolveSessionId } from "../utils/sessionManager.js";

const CHATGPT_UNSUPPORTED_FIELDS = [
  "background", "max_output_tokens", "max_tool_calls", "metadata",
  "moderation", "multi_agent", "prompt", "prompt_cache_retention", "safety_identifier",
  "temperature", "top_logprobs", "top_p", "truncation", "user",
  "stream_options",
];

function toRequiredInput(input) {
  if (typeof input !== "string") return input;
  return [{ role: "user", content: [{ type: "input_text", text: input }] }];
}

function foldSystemRole(input) {
  if (!Array.isArray(input)) return input;
  return input.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    if (item.role === "system" && (!item.type || item.type === "message")) {
      return { ...item, role: "developer" };
    }
    return item;
  });
}

const FAST_SUFFIX = "-fast";

export function splitFastModel(model) {
  if (typeof model !== "string" || !model.endsWith(FAST_SUFFIX) || model.length === FAST_SUFFIX.length) {
    return { model, fast: false };
  }
  return { model: model.slice(0, -FAST_SUFFIX.length), fast: true };
}

export function parseChatgptCatalog(data) {
  const entries = Array.isArray(data?.models) ? data.models : [];
  return entries
    .filter((entry) => entry?.visibility === "list" && typeof entry.slug === "string" && entry.slug)
    .flatMap((entry) => {
      const name = entry.display_name || entry.slug;
      const fastTier = Array.isArray(entry.service_tiers)
        ? entry.service_tiers.find((tier) => tier?.id === "priority")
        : null;
      const base = { id: entry.slug, name };
      if (!fastTier || entry.slug.endsWith(FAST_SUFFIX)) return [base];
      return [base, { id: `${entry.slug}${FAST_SUFFIX}`, name: `${name} ${fastTier.name || "Fast"}` }];
    });
}

const SESSION_HEADERS = ["session-id", "thread-id", "x-client-request-id"];

export function sessionAffinityValue(value) {
  if (typeof value !== "string") return null;
  const clean = value.replace(/[^\x21-\x7e]/g, "").slice(0, 200);
  return clean || null;
}

export class ChatgptExecutor extends BaseExecutor {
  constructor() {
    super("chatgpt", PROVIDERS.chatgpt);
  }

  async refreshCredentials(credentials, log) {
    if (!credentials?.refreshToken) return null;
    return refreshProviderCredentials("chatgpt", credentials, log);
  }

  buildHeaders(credentials, stream = true, url = null, model = null, transformedBody = null) {
    const headers = super.buildHeaders(credentials, stream);
    const affinity = sessionAffinityValue(transformedBody?.prompt_cache_key);
    if (affinity) for (const name of SESSION_HEADERS) headers[name] = affinity;
    return headers;
  }

  transformRequest(model, body, stream, credentials) {
    const next = { ...(body || {}) };
    if (typeof next.prompt_cache_key !== "string" || !next.prompt_cache_key.trim()) {
      const sessionId = resolveSessionId({
        headers: credentials?.rawHeaders,
        body: next,
        connectionId: credentials?.connectionId,
        scope: "chatgpt",
      });
      if (sessionId) next.prompt_cache_key = sessionId;
    }
    const requested = typeof next.model === "string" ? next.model : model;
    const { model: upstreamModel, fast } = splitFastModel(requested);
    next.model = upstreamModel;
    next.store = false;
    delete next.conversation;
    delete next.previous_response_id;
    next.stream = true;
    if (fast || next.service_tier === "fast") next.service_tier = "priority";

    for (const field of CHATGPT_UNSUPPORTED_FIELDS) delete next[field];
    next.input = foldSystemRole(toRequiredInput(next.input));
    if (typeof next.instructions === "string") {
      const instructions = next.instructions;
      delete next.instructions;
      if (instructions.trim()) {
        const rest = Array.isArray(next.input) ? next.input : next.input == null ? [] : [next.input];
        next.input = [{ role: "developer", content: [{ type: "input_text", text: instructions }] }, ...rest];
      }
    }
    if (Array.isArray(next.tools) && Array.isArray(next.input)) {
      const local = next.tools.filter(tool => tool.type === "function" || tool.type === "custom");
      if (local.length) {
        next.tools = next.tools.filter(tool => tool.type !== "function" && tool.type !== "custom");
        if (!next.tools.length) delete next.tools;
        if (next.tool_choice === "required" || ["function", "custom", "allowed_tools"].includes(next.tool_choice?.type)) {
          delete next.tool_choice;
        }
        next.input = [{ type: "additional_tools", role: "developer", tools: local }, ...next.input];
      }
    }
    return next;
  }
}

import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { refreshProviderCredentials } from "../services/oauthCredentialManager.js";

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

export class ChatgptExecutor extends BaseExecutor {
  constructor() {
    super("chatgpt", PROVIDERS.chatgpt);
  }

  async refreshCredentials(credentials, log) {
    if (!credentials?.refreshToken) return null;
    return refreshProviderCredentials("chatgpt", credentials, log);
  }

  transformRequest(model, body) {
    const next = { ...(body || {}) };
    const requested = typeof next.model === "string" ? next.model : model;
    const fast = requested === "gpt-6.3-astra-fast";
    next.model = fast ? "gpt-6.3-astra" : requested;
    next.store = false;
    delete next.conversation;
    delete next.previous_response_id;
    next.stream = true;
    if (fast || next.service_tier === "fast") next.service_tier = "priority";

    for (const field of CHATGPT_UNSUPPORTED_FIELDS) delete next[field];
    next.input = foldSystemRole(toRequiredInput(next.input));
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

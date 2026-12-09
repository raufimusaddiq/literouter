import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { errorResponse } from "../../utils/error.js";
import { FORMATS } from "../../translator/formats.js";
import { HTTP_STATUS } from "../../config/runtimeConfig.js";
import { ANTHROPIC_IMAGE_MAX_BYTES, ANTHROPIC_DOCUMENT_MAX_BYTES } from "../../config/mediaConfig.js";
import { normalizeString } from "../../utils/proxyFetch.js";
import { CLAUDE_AGENT_DIR, isClaudeSetupTokenConnection } from "@/lib/claudeAgent/install.js";

export const MCP_SERVER_NAME = "literouter";
export const TOOL_PREFIX = "mcp__literouter__";
export const TOOL_NAME_LIMIT = 64;
export const MAX_RESULT_SIZE_CHARS = 500_000;
export const ATTACHMENT_NOTICE = "Attached document or image follows.";
export const BILLING_PREFIX = "x-anthropic-billing-header:";
export const NOT_INSTALLED_MESSAGE = "Claude Agent runtime is not installed yet — installing it now, retry shortly";

export function agentWorkDir(scope) {
  const name = String(scope || "shared").replace(/[^a-zA-Z0-9_-]/g, "_") || "shared";
  const dir = path.join(CLAUDE_AGENT_DIR, "runs", "cwd", name);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export const ISOLATION_ENV = {
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  DISABLE_AUTO_COMPACT: "1",
  CLAUDE_CODE_ENABLE_AWAY_SUMMARY: "0",
  ENABLE_TOOL_SEARCH: "false",
  CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1",
  CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
  MAX_MCP_OUTPUT_TOKENS: "200000",
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  DISABLE_AUTOUPDATER: "1",
  CLAUDE_CODE_ENTRYPOINT: "literouter",
};

export const UNSET_ENV = [
  "CLAUDE_CODE_SIMPLE",
  "CLAUDE_CODE_EFFORT_LEVEL",
  "MCP_TOOL_TIMEOUT",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
];

export function shortToolName(name) {
  const limit = TOOL_NAME_LIMIT - TOOL_PREFIX.length;
  if (name.length <= limit && /^[a-zA-Z0-9_-]+$/.test(name)) return name;
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 10);
  return name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, limit - 11) + "_" + hash;
}

export function buildToolNameMap(tools) {
  const map = new Map();
  for (const tool of tools) {
    map.set(TOOL_PREFIX + shortToolName(String(tool.name)), tool.name);
  }
  return map;
}

export function resultText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((block) => (block?.type === "text" ? block.text : "")).filter(Boolean).join("\n");
  }
  return "";
}

export function attachmentNotice(block) {
  if (block?.type !== "image" && block?.type !== "document") return null;
  const source = block.source;
  if (source?.type !== "base64" || typeof source.data !== "string") return null;
  const limit = block.type === "image" ? ANTHROPIC_IMAGE_MAX_BYTES : ANTHROPIC_DOCUMENT_MAX_BYTES;
  const bytes = Math.floor((source.data.length * 3) / 4);
  if (bytes <= limit) return null;
  const mb = Number((bytes / (1024 * 1024)).toFixed(1));
  return `[${block.type} omitted: ${mb} MB exceeds the ${limit / (1024 * 1024)} MB limit]`;
}

export function renderCheckpoint(messages) {
  const blocks = [];
  let first = true;
  for (const message of messages) {
    const role = message?.role === "assistant" ? "assistant" : "user";
    const content = message?.content;
    const parts = [];
    const media = [];
    const hoist = (block) => {
      const notice = attachmentNotice(block);
      media.push(notice ? { type: "text", text: notice } : block);
    };
    if (typeof content === "string") {
      if (content.trim()) parts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) parts.push(block.text);
        else if (block?.type === "tool_use") parts.push(`<tool_call id="${block.id}" name="${block.name}">${JSON.stringify(block.input ?? {})}</tool_call>`);
        else if (block?.type === "tool_result") {
          const errorAttr = block.is_error ? " is_error=\"true\"" : "";
          parts.push(`<tool_result id="${block.tool_use_id}"${errorAttr}>${resultText(block.content)}</tool_result>`);
          if (Array.isArray(block.content)) {
            for (const nested of block.content) if (nested?.type === "image" || nested?.type === "document") hoist(nested);
          }
        } else if (block?.type === "image" || block?.type === "document") hoist(block);
      }
    }
    if (parts.length) {
      blocks.push({ type: "text", text: `${first ? "<conversation-checkpoint>\n" : ""}${role}: ${parts.join("\n")}` });
      first = false;
    }
    blocks.push(...media);
  }
  return blocks;
}

const CHECKPOINT_CACHE = { type: "ephemeral", ttl: "1h" };

export function buildPromptContent(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  let latestIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") { latestIndex = i; break; }
  }
  const latest = latestIndex >= 0 ? messages[latestIndex] : { role: "user", content: "" };
  const prior = messages.filter((_, i) => i !== latestIndex);
  const content = renderCheckpoint(prior);

  for (let i = content.length - 1; i >= 0; i--) {
    const text = content[i].type === "text" ? content[i].text : "";
    if (typeof text === "string" && (text.startsWith("<conversation-checkpoint>") || text.startsWith("user: ") || text.startsWith("assistant: "))) {
      content[i].cache_control = { ...CHECKPOINT_CACHE };
      break;
    }
  }

  const latestContent = latest.content;
  if (typeof latestContent === "string") {
    if (latestContent.trim()) content.push({ type: "text", text: latestContent });
  } else if (Array.isArray(latestContent)) {
    content.push(...latestContent.map((block) => {
      if (!block || typeof block !== "object" || !block.cache_control) return block;
      const { cache_control, ...rest } = block;
      return rest;
    }));
  }
  if (!content.length) content.push({ type: "text", text: " " });
  return content;
}

export function promptFor(body) {
  const content = buildPromptContent(body);
  return (async function* () {
    yield { type: "user", uuid: randomUUID(), message: { role: "user", content }, parent_tool_use_id: null };
  })();
}

export function systemTextOf(body) {
  const system = body.system;
  if (typeof system === "string") return system.trim();
  if (!Array.isArray(system)) return "";
  return system
    .filter((block) => block?.type === "text" && typeof block.text === "string" && !block.text.startsWith(BILLING_PREFIX))
    .map((block) => block.text.trim())
    .filter(Boolean)
    .join("\n\n");
}

export function jsonSchemaAsZod(inputSchema) {
  const schema = inputSchema && typeof inputSchema === "object" ? inputSchema : { type: "object", properties: {} };
  return {
    _zod: { def: { type: "object" }, toJSONSchema: () => structuredClone(schema), run: (value) => value },
    parse: (value) => value,
    safeParse: (value) => ({ success: true, data: value }),
  };
}

export function buildToolServer(sdk, tools, pending = null) {
  const nameMap = buildToolNameMap(tools);
  const definitions = tools.map((tool) => {
    const definition = sdk.tool(
      shortToolName(String(tool.name)),
      tool.description ?? "",
      jsonSchemaAsZod(tool.input_schema),
      pending ? () => pending.handler() : () => new Promise(() => {}),
      { annotations: { readOnlyHint: false }, alwaysLoad: true },
    );
    return { ...definition, _meta: { ...definition._meta, "anthropic/maxResultSizeChars": MAX_RESULT_SIZE_CHARS } };
  });
  return { server: sdk.createSdkMcpServer({ name: MCP_SERVER_NAME, tools: definitions }), nameMap };
}

export function buildToolHooks(pending) {
  return {
    PreToolUse: [{
      hooks: [async (input) => {
        if (input?.hook_event_name === "PreToolUse") pending.hook(input.tool_use_id);
        return {};
      }],
    }],
    PostToolUse: [{
      hooks: [async (input) => {
        if (input?.hook_event_name !== "PostToolUse") return {};
        const replacement = pending.after(input.tool_use_id);
        return replacement
          ? { hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: replacement } }
          : {};
      }],
    }],
  };
}

export function buildSystemPrompt(body, toolCount) {
  const parts = [];
  const systemText = systemTextOf(body);
  if (systemText) parts.push(systemText);
  if (toolCount > 0) parts.push(`Your tools are named ${TOOL_PREFIX}<name>.`);
  const append = parts.join("\n\n");
  return append
    ? { type: "preset", preset: "claude_code", append }
    : { type: "preset", preset: "claude_code" };
}

export function buildOptions({ info, profileDir, body, model, toolServer, pending, cwd, signal, proxyOptions, proxyUrl, persist, credentials, fork }) {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: profileDir, ...ISOLATION_ENV };
  for (const name of UNSET_ENV) env[name] = undefined;
  if (isClaudeSetupTokenConnection(credentials) && credentials.accessToken) env.CLAUDE_CODE_OAUTH_TOKEN = credentials.accessToken;
  if (persist) env.CLAUDE_CODE_POLISHED_DEWDROP = "drop";
  if (proxyUrl) {
    env.HTTPS_PROXY = proxyUrl;
    env.HTTP_PROXY = proxyUrl;
    const noProxy = normalizeString(proxyOptions?.noProxy ?? proxyOptions?.connectionNoProxy);
    if (noProxy) env.NO_PROXY = noProxy;
  }
  if (body.max_tokens) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(body.max_tokens);
  const options = {
    pathToClaudeCodeExecutable: info.claudePath,
    env,
    settingSources: [],
    settings: { disableAllHooks: true },
    strictMcpConfig: true,
    skills: [],
    tools: [],
    permissionMode: "dontAsk",
    allowedTools: [`${TOOL_PREFIX}*`],
    includePartialMessages: true,
    persistSession: persist === true,
    cwd,
    model,
    systemPrompt: buildSystemPrompt(body, toolServer?.nameMap.size ?? 0),
    mcpServers: toolServer ? { [MCP_SERVER_NAME]: toolServer.server } : {},
  };
  if (persist) {
    options.verbatimPrompts = true;
    options.sessionId = randomUUID();
    if (fork) {
      options.resume = fork.resume;
      options.resumeSessionAt = fork.resumeSessionAt;
      options.forkSession = true;
    }
    if (pending) options.hooks = buildToolHooks(pending);
  }
  const effort = body.thinking?.effort ?? body.output_config?.effort ?? body.reasoning_effort;
  if (effort !== undefined && effort !== null) options.effort = effort;
  if (body.thinking && body.thinking.type !== "disabled") options.thinking = { type: "adaptive", display: "summarized" };
  const abortController = new AbortController();
  if (signal) {
    if (signal.aborted) abortController.abort(signal.reason);
    else signal.addEventListener("abort", () => abortController.abort(signal.reason), { once: true });
  }
  options.abortController = abortController;
  return options;
}

export function normalizeResetsAt(resetsAt) {
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt)) return null;
  return resetsAt > 1e12 ? resetsAt : resetsAt * 1000;
}

export function classifySdkMessage(message) {
  if (message.type === "rate_limit_event") {
    if (message.rate_limit_info?.status !== "rejected") return null;
    return { kind: "limit", resetsAtMs: normalizeResetsAt(message.rate_limit_info.resetsAt) };
  }
  if (message.type === "result") {
    if (message.subtype === "success") return { kind: "end" };
    const text = [...(message.errors ?? []), message.subtype ?? ""].join(" ").toLowerCase();
    if (/limit|usage|credit/.test(text)) return { kind: "limit", resetsAtMs: null };
    if (/auth|credential|login|oauth/.test(text)) return { kind: "auth" };
    return { kind: "error", message: message.errors?.join("; ") || message.subtype };
  }
  if (message.type === "assistant" && message.error) {
    if (message.error === "authentication_failed") return { kind: "auth" };
    if (message.error === "rate_limit") return { kind: "limit", resetsAtMs: null };
    return { kind: "error", message: message.error };
  }
  if (message.type === "stream_event" && message.parent_tool_use_id === null) return { kind: "stream" };
  return null;
}

export function limitResponse(resetsAtMs) {
  const headers = { "anthropic-ratelimit-unified-status": "rejected" };
  let message = "Claude Code plan limit reached";
  if (resetsAtMs && resetsAtMs > Date.now()) {
    headers["retry-after"] = String(Math.max(1, Math.ceil((resetsAtMs - Date.now()) / 1000)));
    headers["anthropic-ratelimit-unified-reset"] = new Date(resetsAtMs).toISOString();
    message += ` (resets at ${new Date(resetsAtMs).toISOString()})`;
  }
  return errorResponse(HTTP_STATUS.RATE_LIMITED, message, headers, FORMATS.CLAUDE);
}

export function authResponse() {
  return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Claude Code credentials were rejected — reconnect the account", null, FORMATS.CLAUDE);
}

export function notInstalledResponse() {
  return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, NOT_INSTALLED_MESSAGE, null, FORMATS.CLAUDE);
}

export function maskProxyUrl(proxyUrl) {
  try {
    const parsed = new URL(proxyUrl);
    const port = parsed.port ? `:${parsed.port}` : "";
    return `${parsed.protocol}//${parsed.hostname}${port}`;
  } catch {
    return "<unparseable proxy url>";
  }
}

export function sseFrame(event) {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function rewriteEventNames(event, nameMap) {
  if (event?.type !== "content_block_start") return event;
  const block = event.content_block;
  if (block?.type !== "tool_use" || typeof block.name !== "string") return event;
  const original = nameMap.get(block.name);
  return original ? { ...event, content_block: { ...block, name: original } } : event;
}

export function isOurToolUseEvent(event, nameMap) {
  return event?.type === "content_block_start"
    && event.content_block?.type === "tool_use"
    && nameMap.has(event.content_block.name);
}

export function rewriteAssistantMessage(message, nameMap) {
  if (!message || !Array.isArray(message.content)) return message;
  return {
    ...message,
    content: message.content.map((block) => {
      if (block?.type !== "tool_use" || typeof block.name !== "string") return block;
      const original = nameMap.get(block.name);
      return original ? { ...block, name: original } : block;
    }),
  };
}

export function hasOurToolUse(message, nameMap) {
  const content = message?.message?.content;
  return Array.isArray(content) && content.some((block) => block?.type === "tool_use" && nameMap.has(block.name));
}

export async function closeSession(session) {
  try { await session.interrupt?.(); } catch {}
  try { session.close?.(); } catch {}
}

function canonicalBlock(block) {
  if (!block || typeof block !== "object") return { type: "text", text: String(block ?? "") };
  if (block.type === "tool_use") return { type: "tool_use", id: block.id ?? null, name: block.name ?? "", input: block.input ?? {} };
  if (block.type === "tool_result") return { type: "tool_result", tool_use_id: block.tool_use_id ?? null, is_error: block.is_error === true, content: canonicalContent(block.content) };
  if (block.type === "image") return { type: "image", source: block.source ?? null };
  if (block.type === "document") return { type: "document", source: block.source ?? null };
  if (block.type === "thinking") return { type: "thinking", thinking: block.thinking ?? "" };
  if (block.type === "redacted_thinking") return { type: "redacted_thinking", data: block.data ?? "" };
  return { type: block.type ?? "text", text: typeof block.text === "string" ? block.text : "" };
}

export function canonicalContent(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) return content.map(canonicalBlock);
  return [];
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) sorted[key] = canonicalValue(value[key]);
    }
    return sorted;
  }
  return value;
}

export function messageFingerprint(message) {
  const role = message?.role === "assistant" ? "assistant" : "user";
  const canonical = canonicalValue([role, canonicalContent(message?.content)]);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function matchSeenPrefix(hashes, seen) {
  let matched = 0;
  while (matched < seen.length && matched < hashes.length && seen[matched] === hashes[matched]) matched += 1;
  return matched;
}

export function launchKey(body, model) {
  const tools = Array.isArray(body.tools) ? body.tools : [];
  return JSON.stringify([systemTextOf(body), tools.map((tool) => tool?.name).sort(), model, body.max_tokens ?? null]);
}
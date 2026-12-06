import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { BaseExecutor } from "./base.js";
import { DefaultExecutor } from "./default.js";
import { PROVIDERS } from "../config/providers.js";
import { errorResponse } from "../utils/error.js";
import { FORMATS } from "../translator/formats.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";
import { throwIfAborted } from "../utils/requestTimeouts.js";
import { CLAUDE_AGENT_DIR, getInstallInfo, ensureClaudeAgentInstalled, isClaudeOAuthConnection } from "@/lib/claudeAgent/install.js";
import { loadClaudeAgentSdk } from "@/lib/claudeAgent/loader.js";
import { resolveProxyUrl, proxyIntended, normalizeString } from "../utils/proxyFetch.js";

const MCP_SERVER_NAME = "literouter";
const TOOL_PREFIX = "mcp__literouter__";
const TOOL_NAME_LIMIT = 64;
const MAX_RUNS_PER_CONNECTION = 4;
const MAX_CONCURRENT_RUNS = 8;
const BILLING_PREFIX = "x-anthropic-billing-header:";
const NOT_INSTALLED_MESSAGE = "Claude Agent runtime is not installed yet — installing it now, retry shortly";

const ISOLATION_ENV = {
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

const UNSET_ENV = [
  "CLAUDE_CODE_SIMPLE",
  "CLAUDE_CODE_EFFORT_LEVEL",
  "MCP_TOOL_TIMEOUT",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
];

let totalRunning = 0;
const runningByConnection = new Map();
const runWaiters = [];

function canStartRun(connectionId) {
  if (totalRunning >= MAX_CONCURRENT_RUNS) return false;
  return (runningByConnection.get(connectionId) ?? 0) < MAX_RUNS_PER_CONNECTION;
}

function beginRun(connectionId) {
  totalRunning += 1;
  runningByConnection.set(connectionId, (runningByConnection.get(connectionId) ?? 0) + 1);
}

function endRun(connectionId) {
  totalRunning -= 1;
  const used = (runningByConnection.get(connectionId) ?? 1) - 1;
  if (used > 0) runningByConnection.set(connectionId, used);
  else runningByConnection.delete(connectionId);
  for (;;) {
    const index = runWaiters.findIndex((waiter) => canStartRun(waiter.connectionId));
    if (index === -1) break;
    const [waiter] = runWaiters.splice(index, 1);
    waiter.detach();
    beginRun(waiter.connectionId);
    waiter.resolve(() => endRun(waiter.connectionId));
  }
}

function abortError() {
  const error = new Error("Request aborted");
  error.name = "AbortError";
  return error;
}

async function acquireRunSlot(connectionId, signal) {
  if (signal?.aborted) throw abortError();
  if (canStartRun(connectionId)) {
    beginRun(connectionId);
    return () => endRun(connectionId);
  }
  return new Promise((resolve, reject) => {
    const waiter = {
      connectionId,
      resolve,
      detach: () => signal?.removeEventListener("abort", onAbort),
    };
    function onAbort() {
      const index = runWaiters.indexOf(waiter);
      if (index >= 0) {
        runWaiters.splice(index, 1);
        reject(abortError());
      }
    }
    runWaiters.push(waiter);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function shortToolName(name) {
  const limit = TOOL_NAME_LIMIT - TOOL_PREFIX.length;
  if (name.length <= limit && /^[a-zA-Z0-9_-]+$/.test(name)) return name;
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 10);
  return name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, limit - 11) + "_" + hash;
}

function buildToolNameMap(tools) {
  const map = new Map();
  for (const tool of tools) {
    map.set(TOOL_PREFIX + shortToolName(String(tool.name)), tool.name);
  }
  return map;
}

function resultText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((block) => (block?.type === "text" ? block.text : "")).filter(Boolean).join("\n");
  }
  return "";
}

function renderCheckpoint(messages) {
  const lines = [];
  const images = [];
  for (const message of messages) {
    const role = message?.role === "assistant" ? "assistant" : "user";
    const content = message?.content;
    if (typeof content === "string") {
      if (content.trim()) lines.push(`${role}: ${content}`);
      continue;
    }
    if (!Array.isArray(content)) continue;
    const parts = [];
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) parts.push(block.text);
      else if (block?.type === "tool_use") parts.push(`<tool_call id="${block.id}" name="${block.name}">${JSON.stringify(block.input ?? {})}</tool_call>`);
      else if (block?.type === "tool_result") {
        const errorAttr = block.is_error ? " is_error=\"true\"" : "";
        parts.push(`<tool_result id="${block.tool_use_id}"${errorAttr}>${resultText(block.content)}</tool_result>`);
        if (Array.isArray(block.content)) {
          for (const nested of block.content) if (nested?.type === "image") images.push(nested);
        }
      } else if (block?.type === "image") images.push(block);
    }
    if (parts.length) lines.push(`${role}: ${parts.join("\n")}`);
  }
  const text = lines.length ? `<conversation-checkpoint>\n${lines.join("\n")}\n</conversation-checkpoint>` : "";
  return { text, images };
}

function buildPromptContent(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  let latestIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") { latestIndex = i; break; }
  }
  const latest = latestIndex >= 0 ? messages[latestIndex] : { role: "user", content: "" };
  const prior = messages.filter((_, i) => i !== latestIndex);
  const { text: checkpoint, images } = renderCheckpoint(prior);
  const content = [];
  if (checkpoint) content.push({ type: "text", text: checkpoint });
  content.push(...images);
  const latestContent = latest.content;
  if (typeof latestContent === "string") {
    if (latestContent.trim()) content.push({ type: "text", text: latestContent });
  } else if (Array.isArray(latestContent)) {
    content.push(...latestContent);
  }
  if (!content.length) content.push({ type: "text", text: " " });
  return content;
}

function promptFor(body) {
  const content = buildPromptContent(body);
  return (async function* () {
    yield { type: "user", uuid: randomUUID(), message: { role: "user", content }, parent_tool_use_id: null };
  })();
}

function systemTextOf(body) {
  const system = body.system;
  if (typeof system === "string") return system.trim();
  if (!Array.isArray(system)) return "";
  return system
    .filter((block) => block?.type === "text" && typeof block.text === "string" && !block.text.startsWith(BILLING_PREFIX))
    .map((block) => block.text.trim())
    .filter(Boolean)
    .join("\n\n");
}

function jsonSchemaAsZod(inputSchema) {
  const schema = inputSchema && typeof inputSchema === "object" ? inputSchema : { type: "object", properties: {} };
  return {
    _zod: { def: { type: "object" }, toJSONSchema: () => structuredClone(schema), run: (value) => value },
    parse: (value) => value,
    safeParse: (value) => ({ success: true, data: value }),
  };
}

function buildToolServer(sdk, tools) {
  const nameMap = buildToolNameMap(tools);
  const definitions = tools.map((tool) => sdk.tool(
    shortToolName(String(tool.name)),
    tool.description ?? "",
    jsonSchemaAsZod(tool.input_schema),
    () => new Promise(() => {}),
    { annotations: { readOnlyHint: false }, alwaysLoad: true },
  ));
  return { server: sdk.createSdkMcpServer({ name: MCP_SERVER_NAME, tools: definitions }), nameMap };
}

function buildSystemPrompt(body, toolCount) {
  const parts = [];
  const systemText = systemTextOf(body);
  if (systemText) parts.push(systemText);
  if (toolCount > 0) parts.push(`Your tools are named ${TOOL_PREFIX}<name>.`);
  const append = parts.join("\n\n");
  return append
    ? { type: "preset", preset: "claude_code", append }
    : { type: "preset", preset: "claude_code" };
}

function buildOptions({ info, profileDir, body, model, toolServer, cwd, signal, proxyOptions, proxyUrl }) {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: profileDir, ...ISOLATION_ENV };
  for (const name of UNSET_ENV) env[name] = undefined;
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
    persistSession: false,
    cwd,
    model,
    systemPrompt: buildSystemPrompt(body, toolServer?.nameMap.size ?? 0),
    mcpServers: toolServer ? { [MCP_SERVER_NAME]: toolServer.server } : {},
  };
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

function normalizeResetsAt(resetsAt) {
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt)) return null;
  return resetsAt > 1e12 ? resetsAt : resetsAt * 1000;
}

function classifySdkMessage(message) {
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

function limitResponse(resetsAtMs) {
  const headers = { "anthropic-ratelimit-unified-status": "rejected" };
  let message = "Claude Code plan limit reached";
  if (resetsAtMs && resetsAtMs > Date.now()) {
    headers["retry-after"] = String(Math.max(1, Math.ceil((resetsAtMs - Date.now()) / 1000)));
    headers["anthropic-ratelimit-unified-reset"] = new Date(resetsAtMs).toISOString();
    message += ` (resets at ${new Date(resetsAtMs).toISOString()})`;
  }
  return errorResponse(HTTP_STATUS.RATE_LIMITED, message, headers, FORMATS.CLAUDE);
}

function authResponse() {
  return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Claude Code credentials were rejected — reconnect the account", null, FORMATS.CLAUDE);
}

function notInstalledResponse() {
  return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, NOT_INSTALLED_MESSAGE, null, FORMATS.CLAUDE);
}

function maskProxyUrl(proxyUrl) {
  try {
    const parsed = new URL(proxyUrl);
    const port = parsed.port ? `:${parsed.port}` : "";
    return `${parsed.protocol}//${parsed.hostname}${port}`;
  } catch {
    return "<unparseable proxy url>";
  }
}

function sseFrame(event) {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function rewriteEventNames(event, nameMap) {
  if (event?.type !== "content_block_start") return event;
  const block = event.content_block;
  if (block?.type !== "tool_use" || typeof block.name !== "string") return event;
  const original = nameMap.get(block.name);
  return original ? { ...event, content_block: { ...block, name: original } } : event;
}

function isOurToolUseEvent(event, nameMap) {
  return event?.type === "content_block_start"
    && event.content_block?.type === "tool_use"
    && nameMap.has(event.content_block.name);
}

function rewriteAssistantMessage(message, nameMap) {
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

function hasOurToolUse(message, nameMap) {
  const content = message?.message?.content;
  return Array.isArray(content) && content.some((block) => block?.type === "tool_use" && nameMap.has(block.name));
}

async function closeSession(session) {
  try { await session.interrupt?.(); } catch {}
  try { session.close?.(); } catch {}
}

export class ClaudeAgentExecutor extends BaseExecutor {
  constructor() {
    super("claude", PROVIDERS.claude);
  }

  async execute({ model, body, stream, credentials, signal, log, proxyOptions }) {
    const info = getInstallInfo();
    if (!info.installed) {
      ensureClaudeAgentInstalled();
      return { response: notInstalledResponse() };
    }
    let sdk;
    try {
      sdk = await loadClaudeAgentSdk();
    } catch (error) {
      if (error?.code === "NOT_INSTALLED") {
        ensureClaudeAgentInstalled();
        return { response: notInstalledResponse() };
      }
      throw error;
    }
    if (normalizeString(proxyOptions?.vercelRelayUrl)) {
      return { response: errorResponse(HTTP_STATUS.BAD_GATEWAY, "vercel relay is not supported for Claude Code OAuth connections", null, FORMATS.CLAUDE) };
    }
    const proxyUrl = resolveProxyUrl(this.config.baseUrl, proxyOptions);
    if (!proxyUrl && proxyOptions?.strictProxy === true && proxyIntended(proxyOptions)) {
      return { response: errorResponse(HTTP_STATUS.BAD_GATEWAY, "Proxy required but none resolved (strictProxy=true)", null, FORMATS.CLAUDE) };
    }
    if (proxyUrl) {
      log?.info?.("PROXY", `CLAUDE-AGENT | ${model} | url=${maskProxyUrl(proxyUrl)}`);
    }
    const { ensureClaudeProfile, syncProfileCredentials, markClaudeProfileBusy } = await import("@/lib/claudeAgent/profile.js");
    const profileDir = await ensureClaudeProfile(credentials);
    const connectionId = credentials?.connectionId || credentials?.id || null;
    let session = null;
    let cwd = null;
    let releaseRunSlot = null;
    let markedBusy = false;
    let finished = false;
    const finish = async () => {
      if (finished) return;
      finished = true;
      if (session) await closeSession(session);
      if (cwd) fs.rmSync(cwd, { recursive: true, force: true });
      if (markedBusy) {
        markClaudeProfileBusy(connectionId, -1);
        markedBusy = false;
        if (releaseRunSlot) { releaseRunSlot(); releaseRunSlot = null; }
        await syncProfileCredentials(credentials).catch(() => {});
      }
    };
    try {
      releaseRunSlot = await acquireRunSlot(connectionId, signal);
      markClaudeProfileBusy(connectionId, 1);
      markedBusy = true;
      const workRoot = path.join(CLAUDE_AGENT_DIR, "runs");
      fs.mkdirSync(workRoot, { recursive: true });
      cwd = fs.mkdtempSync(path.join(workRoot, "run-"));
      const tools = Array.isArray(body.tools) ? body.tools : [];
      const toolServer = tools.length > 0 ? buildToolServer(sdk, tools) : null;
      const nameMap = toolServer?.nameMap ?? new Map();
      const options = buildOptions({ info, profileDir, body, model, toolServer, cwd, signal, proxyOptions, proxyUrl });
      session = sdk.query({ prompt: promptFor(body), options });
      const iterator = session[Symbol.asyncIterator]();

      if (!stream) {
        let lastAssistant = null;
        let failure = null;
        for (;;) {
          throwIfAborted(signal);
          const { value: message, done } = await iterator.next();
          if (done) break;
          if (message.type === "assistant" && message.parent_tool_use_id === null) {
            if (message.error) { failure = classifySdkMessage(message); break; }
            lastAssistant = message;
            if (hasOurToolUse(message, nameMap)) break;
          } else if (message.type === "result") {
            const classified = classifySdkMessage(message);
            if (classified && classified.kind !== "end") failure = classified;
            break;
          } else if (message.type === "rate_limit_event" && message.rate_limit_info?.status === "rejected") {
            failure = { kind: "limit", resetsAtMs: normalizeResetsAt(message.rate_limit_info.resetsAt) };
            break;
          }
        }
        await finish();
        if (failure) {
          if (failure.kind === "limit") return { response: limitResponse(failure.resetsAtMs) };
          if (failure.kind === "auth") return { response: authResponse() };
          throw new Error(failure.message || "Claude Code run failed");
        }
        if (!lastAssistant) throw new Error("Claude Code ended the turn without producing a response");
        const message = rewriteAssistantMessage(lastAssistant.message, nameMap);
        return {
          response: new Response(JSON.stringify(message), { headers: { "Content-Type": "application/json" } }),
          url: `claude-agent://${model}`,
          headers: { "content-type": "application/json", "x-claude-agent-entrypoint": "literouter" },
          transformedBody: body,
        };
      }

      const primed = [];
      let verdict = null;
      for (;;) {
        throwIfAborted(signal);
        const { value: message, done } = await iterator.next();
        if (done) break;
        const classified = classifySdkMessage(message);
        if (classified) { primed.push(message); verdict = classified; break; }
      }
      if (!verdict) verdict = { kind: "end" };

      if (verdict.kind === "limit") { await finish(); return { response: limitResponse(verdict.resetsAtMs) }; }
      if (verdict.kind === "auth") { await finish(); return { response: authResponse() }; }
      if (verdict.kind !== "stream") {
        await finish();
        throw new Error(verdict.kind === "error" ? (verdict.message || "Claude Code run failed") : "Claude Code ended the turn without producing a response");
      }

      const encoder = new TextEncoder();
      const bodyStream = new ReadableStream({
        async start(controller) {
          let sawOurToolUse = false;
          const emit = (message) => {
            const raw = message.event;
            if (isOurToolUseEvent(raw, nameMap)) sawOurToolUse = true;
            controller.enqueue(encoder.encode(sseFrame(rewriteEventNames(raw, nameMap))));
          };
          try {
            for (const message of primed) {
              if (message.type === "stream_event" && message.parent_tool_use_id === null) emit(message);
            }
            for (;;) {
              throwIfAborted(signal);
              const { value: message, done } = await iterator.next();
              if (done) break;
              if (message.type === "stream_event" && message.parent_tool_use_id === null) {
                emit(message);
                if (message.event?.type === "message_stop" && sawOurToolUse) break;
              } else if (message.type === "result") break;
              else if (message.type === "rate_limit_event" && message.rate_limit_info?.status === "rejected") break;
              else if (message.type === "assistant" && message.error) break;
            }
          } catch (error) {
            controller.error(error);
            return;
          } finally {
            try { controller.close(); } catch {}
            await finish();
          }
        },
        cancel() { finish(); },
      });
      return {
        response: new Response(bodyStream, { headers: { "Content-Type": "text/event-stream" } }),
        url: `claude-agent://${model}`,
        headers: { "content-type": "text/event-stream", "x-claude-agent-entrypoint": "literouter" },
        transformedBody: body,
      };
    } catch (error) {
      await finish();
      throw error;
    }
  }
}

export class ClaudeDispatchExecutor extends BaseExecutor {
  constructor() {
    super("claude", PROVIDERS.claude);
    this.agent = new ClaudeAgentExecutor();
    this.direct = new DefaultExecutor("claude");
  }

  getProvider() {
    return this.direct.getProvider();
  }

  getBaseUrls() {
    return this.direct.getBaseUrls();
  }

  buildUrl(...args) {
    return this.direct.buildUrl(...args);
  }

  buildHeaders(...args) {
    return this.direct.buildHeaders(...args);
  }

  async execute(args) {
    const usesAgent = isClaudeOAuthConnection({ ...args.credentials, provider: "claude" });
    return (usesAgent ? this.agent : this.direct).execute(args);
  }

  needsRefresh(credentials) {
    return this.direct.needsRefresh(credentials);
  }

  refreshCredentials(credentials, log, proxyOptions = null) {
    return this.direct.refreshCredentials(credentials, log, proxyOptions);
  }

  parseError(response, bodyText) {
    let message = bodyText || `HTTP ${response.status}`;
    try {
      const parsed = JSON.parse(bodyText);
      message = parsed.error?.message || parsed.message || message;
    } catch {}
    return { status: response.status, message };
  }
}

export const __test__ = {
  runningCounts: () => ({
    total: totalRunning,
    perConnection: Object.fromEntries(runningByConnection),
    queued: runWaiters.length,
  }),
};
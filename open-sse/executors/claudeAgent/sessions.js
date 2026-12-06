import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { CLAUDE_AGENT_DIR, isClaudeSetupTokenConnection } from "@/lib/claudeAgent/install.js";
import { resolveSessionId } from "../../utils/sessionManager.js";
import { throwIfAborted } from "../../utils/requestTimeouts.js";
import { acquireRunSlot, beginRun, canStartRun, endRun } from "./runSlots.js";
import {
  authResponse,
  attachmentNotice,
  buildOptions,
  buildPromptContent,
  buildToolNameMap,
  buildToolServer,
  classifySdkMessage,
  limitResponse,
  messageFingerprint,
  matchSeenPrefix,
  normalizeResetsAt,
  rewriteAssistantMessage,
  rewriteEventNames,
  sseFrame,
  ATTACHMENT_NOTICE,
} from "./shared.js";

const IDLE_MS = 5 * 60_000;
const DRAIN_TIMEOUT_MS = 5000;

const envToken = (credentials) => (isClaudeSetupTokenConnection(credentials) && credentials.accessToken) || null;

const CONVERSATION_HEADERS = [
  "x-session-id",
  "session-id",
  "session_id",
  "x-amp-thread-id",
  "x-opencode-session",
  "x-claude-code-session-id",
  "x-client-request-id",
];
const CONVERSATION_BODY_KEYS = ["prompt_cache_key", "session_id", "conversation_id"];

const entries = new Map();

function entryFor(key) {
  let entry = entries.get(key);
  if (!entry) {
    entry = { process: undefined, queue: Promise.resolve(), transcripts: [] };
    entry.acquire = () => {
      const previous = entry.queue;
      let release;
      entry.queue = new Promise((resolve) => { release = resolve; });
      return previous.then(() => release);
    };
    entries.set(key, entry);
  }
  return entry;
}

function hasConversationSignal(credentials, body) {
  const headers = credentials?.rawHeaders || {};
  if (body?.metadata?.user_id) return true;
  for (const key of CONVERSATION_HEADERS) {
    const value = headers[key] ?? headers[key.toLowerCase()];
    if (value) return true;
  }
  for (const key of CONVERSATION_BODY_KEYS) if (body?.[key]) return true;
  return false;
}

export function resolveConversationId(credentials, body, connectionId) {
  if (!connectionId || !hasConversationSignal(credentials, body)) return null;
  return resolveSessionId({ headers: credentials?.rawHeaders, body, connectionId, scope: "claude-agent" });
}

function createPendingTools() {
  const calls = new Map();
  const replacements = new Map();
  let hookId = null;
  function call(id) {
    let entry = calls.get(id);
    if (!entry) {
      let resolve;
      const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
      entry = { resolve, promise };
      calls.set(id, entry);
    }
    return entry;
  }
  return {
    get size() { return calls.size; },
    has: (id) => calls.has(id),
    ids: () => [...calls.keys()],
    expect: (id) => call(id),
    hook: (toolUseId) => { hookId = toolUseId; },
    handler: () => {
      const id = hookId;
      hookId = null;
      const entry = call(id);
      entry.promise.then(() => { calls.delete(id); });
      return entry.promise;
    },
    resolve: (id, result) => {
      if (result.replacement) replacements.set(id, result.replacement);
      call(id).resolve(result.mcp);
    },
    after: (id) => {
      const replacement = replacements.get(id);
      replacements.delete(id);
      return replacement;
    },
    clear: () => {
      for (const entry of calls.values()) {
        entry.resolve({ isError: true, content: [{ type: "text", text: "Cancelled by user." }] });
      }
      calls.clear();
      replacements.clear();
      hookId = null;
    },
  };
}

function toolResultFor(block) {
  const raw = typeof block.content === "string"
    ? [{ type: "text", text: block.content }]
    : Array.isArray(block.content) ? block.content : [];
  const content = [];
  const replacement = [];
  let attachment = false;
  for (const item of raw) {
    if (item?.type === "text") {
      content.push(item);
      replacement.push(item);
      continue;
    }
    const notice = attachmentNotice(item);
    if (notice) {
      const noticeBlock = { type: "text", text: notice };
      content.push(noticeBlock);
      replacement.push(noticeBlock);
      continue;
    }
    if (item?.type === "image" && item.source?.type === "base64") {
      content.push({ type: "image", data: item.source.data, mimeType: item.source.media_type });
      replacement.push(item);
      continue;
    }
    attachment = true;
    replacement.push(item);
  }
  if (attachment) {
    content.push({ type: "text", text: ATTACHMENT_NOTICE });
    replacement.push({ type: "text", text: ATTACHMENT_NOTICE });
  }
  return { mcp: { content, isError: block.is_error === true }, replacement: attachment ? replacement : undefined };
}

function pushUser(process, content) {
  const uuid = randomUUID();
  process.inputController.enqueue({
    type: "user",
    uuid,
    message: { role: "user", content },
    parent_tool_use_id: null,
  });
  return uuid;
}

function deltaFeed(process, delta) {
  const userContent = [];
  const resolved = new Set();
  for (const message of delta) {
    if (message?.role === "assistant") return { ok: false };
    const content = typeof message?.content === "string"
      ? [{ type: "text", text: message.content }]
      : Array.isArray(message?.content) ? message.content : [];
    for (const block of content) {
      if (block?.type === "tool_result") {
        if (!process.pending.has(block.tool_use_id)) return { ok: false };
        process.pending.resolve(block.tool_use_id, toolResultFor(block));
        resolved.add(block.tool_use_id);
      } else {
        userContent.push(block);
      }
    }
  }
  for (const id of process.pending.ids()) if (!resolved.has(id)) return { ok: false };
  return { ok: true, userContent };
}

function findIdleVictim() {
  let victim = null;
  for (const entry of entries.values()) {
    const process = entry.process;
    if (!process || process.stopping || process.ended || process.pending.size > 0) continue;
    if (process.turn && !process.turn.finished) continue;
    if (!victim || process.lastUsed < victim.process.lastUsed) victim = { entry, process };
  }
  return victim;
}

async function acquireSlot(entry, ctx) {
  if (!canStartRun(ctx.connectionId)) {
    const victim = findIdleVictim();
    if (victim) {
      await stopProcess(victim.entry, victim.process);
      return acquireSlot(entry, ctx);
    }
  }
  if (canStartRun(ctx.connectionId)) {
    beginRun(ctx.connectionId);
    return () => endRun(ctx.connectionId);
  }
  return acquireRunSlot(ctx.connectionId, ctx.signal);
}

function finishProcess(entry, process) {
  process.ended = true;
  process.turn?.wake?.();
  process.pending.clear();
  if (process.cleaned) return;
  process.cleaned = true;
  if (entry.process === process) entry.process = undefined;
  if (process.markedBusy) {
    process.markedBusy = false;
    process.profile.markClaudeProfileBusy(process.connectionId, -1);
  }
  if (process.releaseSlot) {
    const release = process.releaseSlot;
    process.releaseSlot = null;
    release();
  }
  if (!process.keepTranscripts && entry.transcripts.length > 0) {
    const ids = entry.transcripts.splice(0);
    const env = globalThis.process.env;
    const previous = env.CLAUDE_CONFIG_DIR;
    try {
      env.CLAUDE_CONFIG_DIR = process.profile.profileDir(process.connectionId);
      for (const id of ids) process.sdk.deleteSession(id).catch(() => {});
    } finally {
      if (previous === undefined) delete env.CLAUDE_CONFIG_DIR;
      else env.CLAUDE_CONFIG_DIR = previous;
    }
  }
  fs.rmSync(process.cwd, { recursive: true, force: true });
  process.profile.syncProfileCredentials(process.credentials).catch(() => {});
}

async function stopProcess(entry, process) {
  if (process.idleTimer) {
    clearTimeout(process.idleTimer);
    process.idleTimer = null;
  }
  process.stopping = true;
  try { await process.session.interrupt?.(); } catch {}
  try { process.session.close?.(); } catch {}
  await process.pumpDone;
}

function armIdle(entry, process) {
  if (process.idleTimer) clearTimeout(process.idleTimer);
  process.idleTimer = setTimeout(() => {
    process.idleTimer = null;
    stopProcess(entry, process).catch(() => {});
  }, IDLE_MS);
  process.idleTimer.unref?.();
}

function beginTurn(process) {
  const previous = process.turn;
  process.turn = { messages: previous?.messages ?? [], wake: null, finished: false };
}

async function nextTurnMessage(process) {
  const turn = process.turn;
  for (;;) {
    if (turn.messages.length) return turn.messages.shift();
    if (process.ended) {
      if (process.failure) throw process.failure;
      return undefined;
    }
    await new Promise((resolve) => { turn.wake = resolve; });
  }
}

function drainTurn(process) {
  const turn = process.turn;
  if (!turn || turn.finished || process.ended) return Promise.resolve();
  return new Promise((resolve) => {
    let timer = null;
    const done = () => {
      if (timer) clearTimeout(timer);
      turn.wake = null;
      resolve();
    };
    const check = () => {
      if (process.ended || turn.messages.some((message) => message.type === "result")) { done(); return; }
      turn.wake = () => { check(); };
    };
    timer = setTimeout(done, DRAIN_TIMEOUT_MS);
    timer.unref?.();
    check();
  });
}

async function settleTurn(entry, process) {
  try { await process.session.interrupt?.(); } catch {}
  await drainTurn(process);
  process.pending.clear();
  if (process.turn) {
    process.turn.finished = true;
    process.turn.messages.length = 0;
  }
  process.lastUsed = Date.now();
  await process.profile.syncProfileCredentials(process.credentials).catch(() => {});
  armIdle(entry, process);
}

function finishTurn(entry, process, parked, assistantHashes) {
  if (process.turn) {
    process.turn.finished = true;
    process.turn.messages.length = 0;
  }
  process.seen.push(...assistantHashes);
  process.lastUsed = Date.now();
  process.profile.syncProfileCredentials(process.credentials).catch(() => {});
  if (!parked && !process.ended) armIdle(entry, process);
}

function createState() {
  return { assistantHashes: [], calledTools: false, replyEnded: false };
}

function collectAssistant(process, ctx, state, message) {
  process.contentSeen = true;
  state.assistantHashes.push({ hash: messageFingerprint(rewriteAssistantMessage(message.message, ctx.nameMap)), uuid: message.uuid });
  const content = Array.isArray(message.message?.content) ? message.message.content : [];
  for (const block of content) {
    if (block?.type === "tool_use" && ctx.nameMap.has(block.name)) {
      process.pending.expect(block.id);
      state.calledTools = true;
    }
  }
}

async function primeTurn(process, ctx, state, primed) {
  for (;;) {
    throwIfAborted(ctx.signal);
    const message = await nextTurnMessage(process);
    if (!message) return { kind: "end" };
    primed.push(message);
    if (message.type === "stream_event" && message.parent_tool_use_id === null) {
      if (message.event?.type === "message_stop") state.replyEnded = true;
    } else if (message.type === "assistant" && message.parent_tool_use_id === null) {
      if (message.error) return classifySdkMessage(message);
      collectAssistant(process, ctx, state, message);
    }
    const classified = classifySdkMessage(message);
    if (classified) return classified;
  }
}

async function readTurnMessages(process, ctx, state, onMessage) {
  for (;;) {
    throwIfAborted(ctx.signal);
    const message = await nextTurnMessage(process);
    if (!message) return { ended: true };
    onMessage(message);
    if (message.type === "stream_event" && message.parent_tool_use_id === null) {
      if (message.event?.type === "message_stop") state.replyEnded = true;
    } else if (message.type === "assistant" && message.parent_tool_use_id === null) {
      if (message.error) return { failure: classifySdkMessage(message) };
      collectAssistant(process, ctx, state, message);
      if (ctx.stopAtToolUse && state.calledTools) return { parked: true };
    } else if (message.type === "result") {
      const classified = classifySdkMessage(message);
      return { failure: classified && classified.kind !== "end" ? classified : null };
    } else if (message.type === "rate_limit_event" && message.rate_limit_info?.status === "rejected") {
      return { failure: { kind: "limit", resetsAtMs: normalizeResetsAt(message.rate_limit_info.resetsAt) } };
    }
    if (state.calledTools && state.replyEnded) return { parked: true };
  }
}

async function jsonTurn(entry, process, ctx) {
  const state = createState();
  let lastAssistant = null;
  const outcome = await readTurnMessages(process, ctx, state, (message) => {
    if (message.type === "assistant" && message.parent_tool_use_id === null && !message.error) lastAssistant = message;
  });
  if (outcome.failure) {
    await settleTurn(entry, process);
    if (outcome.failure.kind === "limit") return { response: limitResponse(outcome.failure.resetsAtMs), settled: Promise.resolve() };
    if (outcome.failure.kind === "auth") return { response: authResponse(), settled: Promise.resolve() };
    throw new Error(outcome.failure.message || "Claude Code run failed");
  }
  finishTurn(entry, process, outcome.parked === true, state.assistantHashes);
  if (!lastAssistant) throw new Error("Claude Code ended the turn without producing a response");
  const message = rewriteAssistantMessage(lastAssistant.message, ctx.nameMap);
  return {
    response: new Response(JSON.stringify(message), { headers: { "Content-Type": "application/json" } }),
    settled: Promise.resolve(),
  };
}

function streamTurn(entry, process, ctx) {
  const encoder = new TextEncoder();
  const state = createState();
  const primed = [];
  return primeTurn(process, ctx, state, primed).then((verdict) => {
    if (verdict.kind === "limit" || verdict.kind === "auth") {
      return settleTurn(entry, process).then(() => ({
        response: verdict.kind === "limit" ? limitResponse(verdict.resetsAtMs) : authResponse(),
        settled: Promise.resolve(),
      }));
    }
    if (verdict.kind !== "stream") {
      return settleTurn(entry, process).then(() => {
        throw new Error(verdict.kind === "error" ? (verdict.message || "Claude Code run failed") : "Claude Code ended the turn without producing a response");
      });
    }
    let settle;
    const settled = new Promise((resolve) => { settle = resolve; });
    const bodyStream = new ReadableStream({
      async start(controller) {
        let parked = state.calledTools && state.replyEnded;
        const emit = (message) => {
          if (message.type === "stream_event" && message.parent_tool_use_id === null) {
            controller.enqueue(encoder.encode(sseFrame(rewriteEventNames(message.event, ctx.nameMap))));
          }
        };
        try {
          for (const message of primed) emit(message);
          while (!parked) {
            throwIfAborted(ctx.signal);
            const message = await nextTurnMessage(process);
            if (!message) break;
            if (message.type === "stream_event" && message.parent_tool_use_id === null) {
              emit(message);
              if (message.event?.type === "message_stop") {
                state.replyEnded = true;
                if (state.calledTools) { parked = true; break; }
              }
            } else if (message.type === "assistant" && message.parent_tool_use_id === null) {
              if (message.error) break;
              collectAssistant(process, ctx, state, message);
              if (state.calledTools && state.replyEnded) { parked = true; break; }
            } else if (message.type === "result") break;
            else if (message.type === "rate_limit_event" && message.rate_limit_info?.status === "rejected") break;
          }
        } catch (error) {
          await settleTurn(entry, process).catch(() => {});
          controller.error(error);
          return;
        } finally {
          try { controller.close(); } catch {}
          finishTurn(entry, process, parked, state.assistantHashes);
          settle();
        }
      },
      cancel() {
        settleTurn(entry, process).then(settle, settle);
      },
    });
    return {
      response: new Response(bodyStream, { headers: { "Content-Type": "text/event-stream" } }),
      settled,
    };
  });
}

async function startProcess(entry, ctx, fork = null) {
  const releaseSlot = await acquireSlot(entry, ctx);
  ctx.profile.markClaudeProfileBusy(ctx.connectionId, 1);
  let cwd = null;
  try {
    const workRoot = path.join(CLAUDE_AGENT_DIR, "runs");
    fs.mkdirSync(workRoot, { recursive: true });
    cwd = fs.mkdtempSync(path.join(workRoot, "run-"));
    const pending = createPendingTools();
    const toolServer = ctx.tools.length > 0 ? buildToolServer(ctx.sdk, ctx.tools, pending) : null;
    const options = buildOptions({
      info: ctx.info,
      profileDir: ctx.profileDir,
      body: ctx.body,
      model: ctx.model,
      toolServer,
      pending,
      cwd,
      signal: null,
      proxyOptions: ctx.proxyOptions,
      proxyUrl: ctx.proxyUrl,
      persist: true,
      credentials: ctx.credentials,
      fork,
    });
    let inputController;
    const prompt = new ReadableStream({ start(controller) { inputController = controller; } });
    const session = ctx.sdk.query({ prompt, options });
    const iterator = session[Symbol.asyncIterator]();
    const process = {
      session,
      iterator,
      inputController,
      pending,
      cwd,
      sdk: ctx.sdk,
      sessionId: options.sessionId,
      connectionId: ctx.connectionId,
      credentials: ctx.credentials,
      profile: ctx.profile,
      launch: ctx.launch,
      seen: [],
      forked: fork !== null,
      contentSeen: false,
      keepTranscripts: false,
      markedBusy: true,
      releaseSlot,
      turn: null,
      ended: false,
      failure: null,
      stopping: false,
      cleaned: false,
      idleTimer: null,
      lastUsed: Date.now(),
    };
    entry.transcripts.push(process.sessionId);
    entry.process = process;
    process.pumpDone = (async () => {
      try {
        for (;;) {
          const { value, done } = await iterator.next();
          if (done) break;
          if (value?.type === "user" && value.uuid) captureToolResultUuid(process, value);
          if (process.turn) {
            process.turn.messages.push(value);
            process.turn.wake?.();
          }
        }
      } catch (error) {
        process.failure = error;
      } finally {
        finishProcess(entry, process);
      }
    })();
    return process;
  } catch (error) {
    if (cwd) fs.rmSync(cwd, { recursive: true, force: true });
    ctx.profile.markClaudeProfileBusy(ctx.connectionId, -1);
    releaseSlot();
    throw error;
  }
}

function captureToolResultUuid(process, message) {
  const content = message.message?.content;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
    for (const entry of process.seen) {
      if (entry.uuid == null && entry.toolUseIds?.includes(block.tool_use_id)) entry.uuid = message.uuid;
    }
  }
}

function appendSeen(process, messages, hashes, uuid) {
  for (let index = 0; index < messages.length; index++) {
    const content = messages[index]?.content;
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    const toolUseIds = [];
    for (const block of blocks) {
      if (block?.type === "tool_result" && typeof block.tool_use_id === "string") toolUseIds.push(block.tool_use_id);
    }
    if (uuid != null && index === messages.length - 1) process.seen.push({ hash: hashes[index], uuid });
    else if (toolUseIds.length) process.seen.push({ hash: hashes[index], uuid: null, toolUseIds });
    else process.seen.push({ hash: hashes[index], uuid: null });
  }
}

export async function runConversation(ctx) {
  const tools = Array.isArray(ctx.body.tools) ? ctx.body.tools : [];
  const full = {
    ...ctx,
    tools,
    nameMap: buildToolNameMap(tools),
    stopAtToolUse: ctx.stream !== true,
  };
  const entry = entryFor(ctx.key);
  const release = await entry.acquire();
  try {
    const messages = Array.isArray(ctx.body.messages) ? ctx.body.messages : [];
    const hashes = messages.map(messageFingerprint);
    let process = entry.process;
    if (process) {
      if (process.idleTimer) {
        clearTimeout(process.idleTimer);
        process.idleTimer = null;
      }
      if (process.ended || process.stopping || process.launch !== full.launch || envToken(process.credentials) !== envToken(full.credentials)) {
        await stopProcess(entry, process);
        process = undefined;
      }
    }
    if (process) {
      const matched = matchSeenPrefix(hashes, process.seen.map((seen) => seen.hash));
      if (matched === process.seen.length) {
        const feed = deltaFeed(process, messages.slice(matched));
        if (!feed.ok) {
          await stopProcess(entry, process);
          process = undefined;
        } else {
          appendSeen(process, messages.slice(matched), hashes.slice(matched), feed.userContent.length > 0 ? pushUser(process, feed.userContent) : null);
        }
      } else if (matched > 0 && hashes.length > matched && process.seen[matched - 1].uuid) {
        const fork = { resume: process.sessionId, resumeSessionAt: process.seen[matched - 1].uuid };
        process.keepTranscripts = true;
        await stopProcess(entry, process);
        const forked = await startProcess(entry, full, fork).catch(() => null);
        const feed = forked ? deltaFeed(forked, messages.slice(matched)) : null;
        if (forked && feed.ok) {
          process = forked;
          process.seen = hashes.slice(0, matched).map((hash) => ({ hash, uuid: null }));
          appendSeen(process, messages.slice(matched), hashes.slice(matched), feed.userContent.length > 0 ? pushUser(process, feed.userContent) : null);
        } else {
          if (forked) await stopProcess(entry, forked);
          process = undefined;
        }
      } else {
        await stopProcess(entry, process);
        process = undefined;
      }
    }
    if (!process) {
      process = await startProcess(entry, full);
      const uuid = pushUser(process, buildPromptContent(ctx.body));
      process.seen = hashes.map((hash, index) => ({ hash, uuid: index === hashes.length - 1 ? uuid : null }));
    }
    beginTurn(process);
    let result;
    try {
      result = ctx.stream === true
        ? await streamTurn(entry, process, full)
        : await jsonTurn(entry, process, full);
    } catch (error) {
      if (!process.forked || process.contentSeen) throw error;
      await stopProcess(entry, process);
      process = await startProcess(entry, full);
      const uuid = pushUser(process, buildPromptContent(ctx.body));
      process.seen = hashes.map((hash, index) => ({ hash, uuid: index === hashes.length - 1 ? uuid : null }));
      beginTurn(process);
      result = ctx.stream === true
        ? await streamTurn(entry, process, full)
        : await jsonTurn(entry, process, full);
    }
    result.settled.then(release, release);
    return result;
  } catch (error) {
    const live = entry.process;
    if (live && !live.ended) await settleTurn(entry, live).catch(() => {});
    release();
    throw error;
  }
}

export const __test__ = {
  sessionCount: () => entries.size,
  async stopAll() {
    for (const entry of [...entries.values()]) {
      if (entry.process) await stopProcess(entry, entry.process);
    }
    entries.clear();
  },
};
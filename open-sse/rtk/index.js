import { RAW_CAP, MIN_COMPRESS_SIZE, NORMALIZE_MIN_CHARS } from "./constants.js";
import { autoDetectFilter } from "./autodetect.js";
import { safeApply } from "./applyFilter.js";
import { createHash } from "node:crypto";

const MEMO_MAX_ENTRIES = 2000;
const MEMO_MAX_BYTES = 32 * 1024 * 1024;
const REQUEST_KEY_CACHE_MAX = 256;
const memo = new Map();
let memoBytes = 0;
export const rtkMemoStats = { hits: 0, misses: 0 };

export function clearRtkMemo() { memo.clear(); memoBytes = 0; rtkMemoStats.hits = 0; rtkMemoStats.misses = 0; }

function memoKey(text, toolName, keyCache) {
  const bucket = toolName ? 1 : 0;
  const cache = keyCache?.[bucket];
  if (cache) {
    const cached = cache.get(text);
    if (cached !== undefined) return cached;
  }
  const key = text.length + ":" + bucket + ":" + createHash("sha1").update(text).digest("base64");
  if (cache && cache.size < REQUEST_KEY_CACHE_MAX) cache.set(text, key);
  return key;
}

function memoGet(key) {
  if (!memo.has(key)) return undefined;
  const entry = memo.get(key);
  memo.delete(key); memo.set(key, entry);
  return entry;
}

function memoSize(key, entry) {
  return (entry.out ? entry.out.length : 0) + String(key).length + 64;
}

function memoSet(key, entry) {
  const size = memoSize(key, entry);
  memo.set(key, entry);
  memoBytes += size;
  while (memo.size > MEMO_MAX_ENTRIES || memoBytes > MEMO_MAX_BYTES) {
    const oldest = memo.keys().next().value;
    memoBytes -= memoSize(oldest, memo.get(oldest));
    memo.delete(oldest);
  }
}

const RE_ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const RE_ANSI_OSC = /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g;
const RE_LINE_END_WS = /[^\S\n](?=\n|$)/;

const READ_TOOL_NAMES = new Set(["read", "read_file", "readfile", "read_file_v2", "view", "view_file"]);

function isReadTool(name) {
  return typeof name === "string" && READ_TOOL_NAMES.has(name.toLowerCase());
}

export function normalizeToolResult(text) {
  if (typeof text !== "string" || text.length < NORMALIZE_MIN_CHARS) return text;
  if (!text.includes("\x1b") && !text.includes("\r") && !RE_LINE_END_WS.test(text)) return text;

  let out = text;
  if (out.includes("\x1b")) {
    out = out.replace(RE_ANSI_OSC, "").replace(RE_ANSI_CSI, "");
  }
  out = out.split("\n").map(normalizeLine).join("\n");

  return out.length < text.length ? out : text;
}

function normalizeLine(line) {
  let l = line.endsWith("\r") ? line.slice(0, -1) : line;
  const lastCr = l.lastIndexOf("\r");
  if (lastCr !== -1) l = l.slice(lastCr + 1);
  return l.trimEnd();
}

function buildToolNameMap(items) {
  const map = new Map();
  for (const msg of items) {
    if (!msg) continue;
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block?.type === "tool_use" && block.id && block.name) map.set(block.id, block.name);
      }
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (tc?.id && tc?.function?.name) map.set(tc.id, tc.function.name);
      }
    }
    if (msg.type === "function_call" && msg.call_id && msg.name) map.set(msg.call_id, msg.name);
  }
  return map;
}

export function compressMessages(body, enabled) {
  if (!enabled) return null;
  if (!body) return null;

  if (body.conversationState) {
    return compressKiroFormat(body, enabled);
  }

  const items = Array.isArray(body.messages) ? body.messages
    : Array.isArray(body.input) ? body.input
    : null;
  if (!items) return null;

  const toolNames = buildToolNameMap(items);
  const keyCache = [new Map(), new Map()];
  const stats = { bytesBefore: 0, bytesAfter: 0, hits: [] };
  try {
    for (let i = 0; i < items.length; i++) {
      const msg = items[i];
      if (!msg) continue;

      if (msg.type === "function_call_output") {
        const toolName = toolNames.get(msg.call_id);
        if (typeof msg.output === "string") {
          msg.output = compressText(msg.output, stats, "openai-responses-string", toolName, keyCache);
        } else if (Array.isArray(msg.output)) {
          for (let k = 0; k < msg.output.length; k++) {
            const part = msg.output[k];
            if (part && part.type === "input_text" && typeof part.text === "string") {
              part.text = compressText(part.text, stats, "openai-responses-array", toolName, keyCache);
            }
          }
        }
        continue;
      }

      if (msg.role === "tool" && typeof msg.content === "string") {
        msg.content = compressText(msg.content, stats, "openai-tool", toolNames.get(msg.tool_call_id), keyCache);
        continue;
      }

      if (!Array.isArray(msg.content)) continue;

      if (msg.role === "tool") {
        const toolName = toolNames.get(msg.tool_call_id);
        for (let k = 0; k < msg.content.length; k++) {
          const part = msg.content[k];
          if (part && part.type === "text" && typeof part.text === "string") {
            part.text = compressText(part.text, stats, "openai-tool-array", toolName, keyCache);
          }
        }
        continue;
      }

      for (let j = 0; j < msg.content.length; j++) {
        const block = msg.content[j];
        if (!block || block.type !== "tool_result") continue;
        if (block.is_error === true) continue;

        const toolName = toolNames.get(block.tool_use_id);
        if (typeof block.content === "string") {
          block.content = compressText(block.content, stats, "claude-string", toolName, keyCache);
        } else if (Array.isArray(block.content)) {
          for (let k = 0; k < block.content.length; k++) {
            const part = block.content[k];
            if (part && part.type === "text" && typeof part.text === "string") {
              part.text = compressText(part.text, stats, "claude-array", toolName, keyCache);
            }
          }
        }
      }
    }
  } catch (e) {
    console.warn("[RTK] compressMessages error:", e.message);
    return null;
  }
  return stats;
}

function compressKiroFormat(body, enabled) {
  const keyCache = [new Map(), new Map()];
  const stats = { bytesBefore: 0, bytesAfter: 0, hits: [] };
  try {
    const state = body.conversationState;
    const allMessages = [...(Array.isArray(state?.history) ? state.history : [])];
    if (state?.currentMessage) allMessages.push(state.currentMessage);

    const toolNames = buildKiroToolNameMap(allMessages);
    for (const msg of allMessages) {
      const toolResults = msg?.userInputMessage?.userInputMessageContext?.toolResults;
      if (!Array.isArray(toolResults)) continue;

      for (const tr of toolResults) {
        if (tr.status === "error") continue;
        if (!Array.isArray(tr.content)) continue;

        const toolName = toolNames.get(tr.toolUseId);
        for (const part of tr.content) {
          if (part && typeof part.text === "string") {
            part.text = compressText(part.text, stats, "kiro-tool-result", toolName, keyCache);
          }
        }
      }
    }
  } catch (e) {
    console.warn("[RTK] compressKiroFormat error:", e.message);
    return null;
  }
  return stats;
}

function buildKiroToolNameMap(messages) {
  const map = new Map();
  for (const msg of messages) {
    const uses = msg?.assistantResponseMessage?.toolUses;
    if (!Array.isArray(uses)) continue;
    for (const use of uses) {
      if (use?.toolUseId && use?.name) map.set(use.toolUseId, use.name);
    }
  }
  return map;
}

function compressText(text, stats, shape, toolName, keyCache) {
  const bytesIn = text.length;
  stats.bytesBefore += bytesIn;

  if (bytesIn < MIN_COMPRESS_SIZE || bytesIn > RAW_CAP) {
    stats.bytesAfter += bytesIn;
    return text;
  }

  if (isReadTool(toolName)) {
    stats.bytesAfter += bytesIn;
    return text;
  }

  let key = null;
  let entry;
  try {
    key = memoKey(text, toolName, keyCache);
    entry = memoGet(key);
  } catch {}

  if (entry !== undefined) {
    rtkMemoStats.hits++;
  } else {
    rtkMemoStats.misses++;
    const base = toolName ? normalizeToolResult(text) : text;
    const fn = autoDetectFilter(base);
    let out = fn ? safeApply(fn, base) : base;
    if (!out || out.length === 0 || out.length >= bytesIn) out = base;
    const usable = !!out && out.length > 0 && out.length < bytesIn;
    entry = usable
      ? { out, filter: fn && out !== base ? fn.filterName || fn.name : "normalize" }
      : { out: null, filter: null };
    if (key) { try { memoSet(key, entry); } catch {} }
  }

  if (!entry.out) {
    stats.bytesAfter += bytesIn;
    return text;
  }

  stats.bytesAfter += entry.out.length;
  stats.hits.push({ shape, filter: entry.filter, saved: bytesIn - entry.out.length });
  return entry.out;
}

export function formatRtkLog(stats) {
  if (!stats || !stats.hits || stats.hits.length === 0) return null;
  const saved = stats.bytesBefore - stats.bytesAfter;
  const pct = stats.bytesBefore > 0 ? ((saved / stats.bytesBefore) * 100).toFixed(1) : "0";
  const filters = Array.from(new Set(stats.hits.map(h => h.filter))).join(",");
  return `[RTK] saved ${saved}B / ${stats.bytesBefore}B (${pct}%) via [${filters}] hits=${stats.hits.length}`;
}

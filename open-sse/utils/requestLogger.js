function logEndpoint(value) {
  try {
    const url = new URL(value, "http://localhost");
    return String(value).startsWith("/") ? url.pathname : url.origin + url.pathname;
  } catch { return ""; }
}
import { REDACTED, isKeyFingerprint, redactClientHeaders, redactUpstreamHeaders } from "./keyFingerprint.js";
const isNode = typeof process !== "undefined" && process.versions?.node && typeof window === "undefined";
const REASONING_FIELDS = new Set(["encrypted_content", "reasoning_encrypted_content", "signature", "thoughtSignature"]);
const REASONING_FIELD_RE = /("(?:encrypted_content|reasoning_encrypted_content|signature|thoughtSignature)"\s*:\s*)"(?:[^"\\]|\\.)*"/g;
const SSE_PREFIXES = ["data:", "event:", "id:", "retry:", ":"];
export function isReasoningField(key) {
  return REASONING_FIELDS.has(key);
}
export function redactReasoning(key, value) {
  return REASONING_FIELDS.has(key) ? "[redacted]" : value;
}
export function redactReasoningText(text) {
  return typeof text === "string" ? text.replace(REASONING_FIELD_RE, '$1"[redacted]"') : text;
}
function looksLikeSsePending(text) {
  const trimmed = text.replace(/^[ \t]+/, "");
  if (!trimmed) return true;
  return SSE_PREFIXES.some((prefix) => prefix.startsWith(trimmed) || trimmed.startsWith(prefix));
}
function redactSseLine(line) {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith("data:")) return line;
  const before = line.slice(0, line.length - trimmed.length) + "data:";
  const payload = trimmed.slice(5).trim();
  if (!payload || payload === "[DONE]") return line;
  try {
    return `${before} ${JSON.stringify(JSON.parse(payload), redactReasoning)}`;
  } catch {
    return `${before} [omitted]`;
  }
}
function createReasoningLogFilter() {
  const maxLineChars = 1024 * 1024;
  const decoder = new TextDecoder();
  let pending = "";
  return {
    push(chunk) {
      const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      const lines = (pending + text).split("\n");
      pending = lines.pop() || "";
      let result = "";
      for (const line of lines) result += redactSseLine(line) + "\n";
      if (pending.length > maxLineChars) {
        result += redactReasoningText(pending);
        pending = "";
      } else if (pending && !looksLikeSsePending(pending)) {
        result += redactReasoningText(pending);
        pending = "";
      }
      return result;
    },
    flush() {
      if (!pending) return "";
      const out = redactSseLine(pending);
      pending = "";
      return out;
    },
  };
}
export function createRequestLogStore(ENV) {
const LOGGING_ENABLED = ENV.ENABLE_REQUEST_LOGS === "true";
const PAYLOADS_ENABLED = ENV.REQUEST_LOG_PAYLOADS === "true";
const intEnv = (name, fallback, min) => {
  const n = Number.parseInt(ENV[name] || "", 10);
  return Math.max(min, Number.isFinite(n) ? n : fallback);
};
const LOG_MAX_SESSIONS = intEnv("REQUEST_LOG_MAX_SESSIONS", 1000, 1);
const LOG_MAX_BYTES = intEnv("REQUEST_LOG_MAX_SIZE_MB", 1024, 1) * 1024 * 1024;
const LOG_PRUNE_INTERVAL_MS = intEnv("REQUEST_LOG_PRUNE_INTERVAL_MS", 300000, 0);
const LOG_MAX_FILE_BYTES = intEnv("REQUEST_LOG_MAX_FILE_KB", 2048, 1) * 1024;
const LOG_MAX_SESSION_BYTES = Math.max(LOG_MAX_FILE_BYTES, intEnv("REQUEST_LOG_MAX_SESSION_KB", 8192, 1) * 1024);
const LOG_MAX_QUEUE_BYTES = intEnv("REQUEST_LOG_MAX_QUEUE_KB", 16384, 16) * 1024;
const LOG_MAX_QUEUE_ENTRIES = intEnv("REQUEST_LOG_MAX_QUEUE_ENTRIES", 4096, 1);
const STREAM_IDLE_CLOSE_MS = 2000;
const TRUNCATED_MARKER = "[TRUNCATED]";
const SESSION_MARKER = ".literouter-owner";
const SESSION_OWNER = "literouter-request-log-v1";
const SENSITIVE_FIELD_KEYS = new Set(["authorization", "proxyauthorization", "cookie", "setcookie", "xapikey", "apikey", "password", "passwd", "secret", "clientsecret", "token", "accesstoken", "refreshtoken", "idtoken", "sessiontoken", "bearertoken", "privatekey", "credential", "credentials"]);
let fs = null, path = null, LOGS_DIR = null, lastPruneAt = 0, sessionCount = 0, trackedBytes = 0;
let queuedBytes = 0, queuedEntries = 0, pruneTimer = null, sessionSeq = 0, pruning = null;
const activeSessions = new Set();
const logStats = { droppedEntries: 0, droppedBytes: 0, truncatedEntries: 0, writeErrors: 0, bytesWritten: 0, prunedSessions: 0, pruneErrors: 0 };
function getRequestLogStats() {
  return { ...logStats, loggingEnabled: LOGGING_ENABLED, payloadsEnabled: PAYLOADS_ENABLED, activeSessions: activeSessions.size, queuedBytes, queuedEntries, sessionCount, trackedBytes };
}
async function ensureNodeModules() {
  if (!isNode || !LOGGING_ENABLED || fs) return;
  try {
    fs = await import("fs"); path = await import("path");
    const root = ENV.REQUEST_LOG_DIR ? path.resolve(ENV.REQUEST_LOG_DIR) : path.join(typeof process !== "undefined" && process.cwd ? process.cwd() : ".", "logs");
    LOGS_DIR = path.join(root, "request-logs");
  } catch {}
}
function pruneLogSessions() {
  if (!fs || !LOGS_DIR || pruning) return pruning || Promise.resolve();
  lastPruneAt = Date.now();
  pruning = doPrune().finally(() => { pruning = null; });
  return pruning;
}
function schedulePrune(force = false) {
  if (!fs || !LOGS_DIR || pruning) return;
  const farOver = sessionCount > LOG_MAX_SESSIONS * 2 || trackedBytes > LOG_MAX_BYTES * 2;
  if (force || farOver || Date.now() - lastPruneAt >= LOG_PRUNE_INTERVAL_MS) { void pruneLogSessions(); return; }
  if (pruneTimer) return;
  pruneTimer = setTimeout(() => { pruneTimer = null; void pruneLogSessions(); }, Math.max(1, lastPruneAt + LOG_PRUNE_INTERVAL_MS - Date.now()));
  pruneTimer.unref?.();
}
async function measureTree(dir) {
  let total = 0;
  for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await measureTree(full);
    else try { total += (await fs.promises.stat(full)).size; } catch {}
  }
  return total;
}
async function isOwnedSession(sessionPath) {
  try {
    return (await fs.promises.readFile(path.join(sessionPath, SESSION_MARKER), "utf8")) === SESSION_OWNER;
  } catch { return false; }
}
async function doPrune() {
  try {
    let dirents;
    try { dirents = await fs.promises.readdir(LOGS_DIR, { withFileTypes: true }); }
    catch (err) { if (err.code === "ENOENT") { sessionCount = 0; trackedBytes = 0; return; } throw err; }
    const sessions = [];
    for (const entry of dirents) {
      if (!entry.isDirectory()) continue;
      const sessionPath = path.join(LOGS_DIR, entry.name);
      if (!(await isOwnedSession(sessionPath))) continue;
      try {
        const stat = await fs.promises.stat(sessionPath);
        sessions.push({ sessionPath, mtime: stat.mtimeMs, size: await measureTree(sessionPath) });
      } catch {}
    }
    sessions.sort((a, b) => a.mtime - b.mtime || (a.sessionPath < b.sessionPath ? -1 : a.sessionPath > b.sessionPath ? 1 : 0));
    let total = sessions.reduce((sum, s) => sum + s.size, 0);
    while (sessions.length > LOG_MAX_SESSIONS || total > LOG_MAX_BYTES) {
      const index = sessions.findIndex((s) => !activeSessions.has(s.sessionPath));
      if (index < 0) break;
      const [oldest] = sessions.splice(index, 1);
      await fs.promises.rm(oldest.sessionPath, { recursive: true, force: true });
      total -= oldest.size;
      logStats.prunedSessions += 1;
    }
    sessionCount = sessions.length; trackedBytes = total;
  } catch (err) { logStats.pruneErrors += 1; console.log("[LOG] Failed to rotate request logs:", err.message); }
}
function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}_${String(date.getMilliseconds()).padStart(3, "0")}`;
}
function safeSegment(value, fallback, maxLength) {
  const cleaned = String(value || fallback).replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, maxLength);
  return cleaned || fallback;
}
async function createLogSession(sourceFormat, targetFormat, model) {
  await ensureNodeModules();
  if (!fs || !LOGS_DIR) return null;
  let sessionPath = null;
  try {
    sessionSeq += 1;
    const suffix = `${sessionSeq.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const name = `${safeSegment(sourceFormat, "unknown", 40)}_${safeSegment(targetFormat, "unknown", 40)}_${safeSegment(model, "unknown", 80)}_${formatTimestamp()}_${suffix}`;
    sessionPath = path.join(LOGS_DIR, name);
    await fs.promises.mkdir(sessionPath, { recursive: true });
    await fs.promises.writeFile(path.join(sessionPath, SESSION_MARKER), SESSION_OWNER);
    activeSessions.add(sessionPath); sessionCount += 1;
    schedulePrune(sessionCount > LOG_MAX_SESSIONS * 2 || trackedBytes > LOG_MAX_BYTES * 2);
    return sessionPath;
  } catch (err) {
    if (sessionPath) {
      activeSessions.delete(sessionPath);
      if (await isOwnedSession(sessionPath)) await fs.promises.rm(sessionPath, { recursive: true, force: true }).catch(() => {});
    }
    console.log("[LOG] Failed to create log session:", err.message);
    return null;
  }
}
const isSensitiveField = (name) => SENSITIVE_FIELD_KEYS.has(String(name).toLowerCase().replace(/[^a-z0-9]/g, ""));
function clipBytes(text, max) {
  if (!text || max <= 0) return "";
  if (Buffer.byteLength(text) <= max) return text;
  let out = Buffer.from(text).subarray(0, max).toString();
  while (out && Buffer.byteLength(out) > max) out = out.slice(0, -1);
  return out;
}
function boundValue(value, state, depth, seen) {
  if (state.left <= 0) { state.cut = true; return undefined; }
  if (value === null) { state.left -= 4; return null; }
  const type = typeof value;
  if (type === "string") {
    const safe = redactReasoningText(value);
    const max = Math.max(0, state.left - 2), bytes = Buffer.byteLength(safe);
    if (bytes <= max) { state.left -= bytes + 2; return safe; }
    state.cut = true;
    const marker = Buffer.byteLength(TRUNCATED_MARKER), out = max > marker ? clipBytes(safe, max - marker) + TRUNCATED_MARKER : clipBytes(safe, max);
    state.left = Math.max(0, state.left - Buffer.byteLength(out) - 2);
    return out;
  }
  if (type === "number" || type === "boolean") {
    const len = String(value).length;
    if (len > state.left) { state.cut = true; return undefined; }
    state.left -= len; return value;
  }
  if (type !== "object") return undefined;
  if (depth >= 10) { state.cut = true; state.left -= 14; return TRUNCATED_MARKER; }
  if (seen.has(value)) return "[Circular]";
  if (typeof value.toJSON === "function") { try { return boundValue(value.toJSON(), state, depth + 1, seen); } catch { return undefined; } }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      state.left -= 2; const out = [];
      for (const item of value) {
        if (state.left <= 16) { state.cut = true; out.push(TRUNCATED_MARKER); state.left -= 13; break; }
        const before = state.left, bounded = boundValue(item, state, depth + 1, seen);
        if (bounded === undefined) { state.left = before; state.cut = true; out.push(TRUNCATED_MARKER); state.left -= 13; break; }
        out.push(bounded); state.left -= 1;
      }
      state.left = Math.max(0, state.left); return out;
    }
    state.left -= 2; const out = {};
    for (const name of Object.keys(value)) {
      const cost = Buffer.byteLength(name) + 4;
      if (state.left < cost + 14) { state.cut = true; break; }
      state.left -= cost; const val = value[name];
      if (isSensitiveField(name) && val !== undefined) {
        const keep = typeof val === "string" && isKeyFingerprint(val) && val.length <= state.left;
        const red = keep ? val : REDACTED;
        state.left -= Buffer.byteLength(red) + 2; out[name] = red; continue;
      }
      if (REASONING_FIELDS.has(name) && val !== undefined) {
        const red = "[redacted]";
        state.left -= Buffer.byteLength(red) + 2; out[name] = red; continue;
      }
      const before = state.left, bounded = boundValue(val, state, depth + 1, seen);
      if (bounded === undefined) { state.left = before; continue; }
      out[name] = bounded;
    }
    state.left = Math.max(0, state.left); return out;
  } finally { seen.delete(value); }
}
function serializeBounded(data, maxBytes) {
  const limit = Math.max(64, maxBytes);
  for (const extra of [64, 128, 256]) {
    const state = { left: Math.max(16, limit - extra), cut: false };
    const value = boundValue(data, state, 0, new WeakSet());
    const root = value && typeof value === "object" && !Array.isArray(value) ? { ...value } : { value };
    if (state.cut) root.log_truncated = true;
    let text;
    try { text = JSON.stringify(root); } catch { text = "{\"log_truncated\":true}"; }
    if (text === undefined) text = "{\"log_truncated\":true}";
    if (Buffer.byteLength(text) <= limit) return { text, truncated: state.cut };
  }
  return { text: "{\"log_truncated\":true}", truncated: true };
}
function createSessionWriter(sessionPath) {
  const streams = new Map(), fileBytes = new Map();
  let chain = Promise.resolve(), sessionBytes = 0, closed = false;
  const note = (filename, err) => { logStats.writeErrors += 1; console.log(`[LOG] Failed to write ${filename}:`, err?.message || String(err)); };
  const release = () => { if (sessionPath) activeSessions.delete(sessionPath); };
  const drop = (bytes) => { logStats.droppedEntries += 1; logStats.droppedBytes += bytes; };
  const endEntry = (filename, entry) => {
    streams.delete(filename);
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
    chain = chain.then(() => new Promise((resolve) => {
      const stream = entry.stream;
      if (!stream || stream.destroyed || stream.writableEnded) { resolve(); return; }
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      stream.once("close", finish); stream.once("error", finish);
      try { stream.end(); } catch { finish(); }
    })).catch(() => {});
  };
  const scheduleClose = (filename, entry) => {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (entry.pending === 0 && streams.get(filename) === entry) endEntry(filename, entry);
    }, STREAM_IDLE_CLOSE_MS);
    entry.timer.unref?.();
  };
  const flush = async () => {
    await chain;
    for (const [filename, entry] of [...streams.entries()]) endEntry(filename, entry);
    await chain;
  };
  const close = async () => { if (closed) return flush(); closed = true; await flush(); release(); };
  const enqueue = (filename, task, bytes) => {
    chain = chain.then(task).catch((err) => note(filename, err)).finally(() => {
      queuedBytes = Math.max(0, queuedBytes - bytes); queuedEntries = Math.max(0, queuedEntries - 1);
      if (trackedBytes > LOG_MAX_BYTES) schedulePrune();
    });
  };
  return {
    appendChunk(filename, chunk) {
      if (!fs || !sessionPath || closed || !PAYLOADS_ENABLED || chunk == null) return;
      const rawBytes = typeof chunk === "string" ? Buffer.byteLength(chunk) : (chunk.byteLength ?? chunk.length ?? 0);
      if (!rawBytes) return;
      if (queuedEntries >= LOG_MAX_QUEUE_ENTRIES) return drop(rawBytes);
      const used = fileBytes.get(filename) || 0;
      const limit = Math.min(LOG_MAX_FILE_BYTES - used, LOG_MAX_SESSION_BYTES - sessionBytes);
      if (limit <= 0) return drop(rawBytes);
      let payload = chunk, bytes = rawBytes;
      if (bytes > limit) {
        logStats.truncatedEntries += 1;
        const markerBytes = Buffer.byteLength(TRUNCATED_MARKER), hasMarker = limit > markerBytes, cap = hasMarker ? limit - markerBytes : limit;
        if (typeof chunk === "string") {
          payload = hasMarker ? clipBytes(chunk, cap) + TRUNCATED_MARKER : clipBytes(chunk, cap);
          bytes = Buffer.byteLength(payload);
        } else {
          const body = typeof chunk.subarray === "function" ? chunk.subarray(0, cap) : Buffer.from(chunk).subarray(0, cap);
          payload = hasMarker ? Buffer.concat([body, Buffer.from(TRUNCATED_MARKER)]) : body;
          bytes = payload.byteLength ?? payload.length;
        }
      }
      if (queuedBytes + bytes > LOG_MAX_QUEUE_BYTES) return drop(bytes);
      let entry = streams.get(filename);
      if (!entry) {
        const stream = fs.createWriteStream(path.join(sessionPath, filename), { flags: "a" });
        entry = { stream, timer: null, pending: 0 };
        stream.on("error", (err) => {
          note(filename, err);
          if (streams.get(filename) === entry) streams.delete(filename);
          if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
        });
        streams.set(filename, entry);
      }
      if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
      fileBytes.set(filename, used + bytes);
      sessionBytes += bytes; trackedBytes += bytes; queuedBytes += bytes; queuedEntries += 1;
      activeSessions.add(sessionPath); entry.pending += 1;
      enqueue(filename, () => new Promise((resolve) => {
        const stream = entry.stream;
        if (stream.destroyed || stream.writableEnded) { entry.pending = Math.max(0, entry.pending - 1); resolve(); return; }
        let done = false;
        const finish = (err) => {
          if (done) return;
          done = true; entry.pending = Math.max(0, entry.pending - 1);
          if (err) note(filename, err); else logStats.bytesWritten += bytes;
          if (entry.pending === 0 && streams.get(filename) === entry && !stream.destroyed) scheduleClose(filename, entry);
          resolve();
        };
        try { stream.write(payload, finish); } catch (err) { finish(err); }
      }), bytes);
    },
    writeJson(filename, data) {
      if (!fs || !sessionPath || closed) return;
      if (queuedEntries >= LOG_MAX_QUEUE_ENTRIES) { logStats.droppedEntries += 1; return; }
      const remaining = LOG_MAX_SESSION_BYTES - sessionBytes;
      const fileLimit = Math.min(LOG_MAX_FILE_BYTES, remaining);
      if (fileLimit < 16) { logStats.droppedEntries += 1; return; }
      const { text, truncated } = serializeBounded(data, fileLimit);
      const bytes = Buffer.byteLength(text);
      if (truncated) logStats.truncatedEntries += 1;
      if (bytes > remaining || queuedBytes + bytes > LOG_MAX_QUEUE_BYTES) return drop(bytes);
      sessionBytes += bytes; trackedBytes += bytes; queuedBytes += bytes; queuedEntries += 1;
      activeSessions.add(sessionPath);
      const filePath = path.join(sessionPath, filename);
      enqueue(filename, async () => {
        await fs.promises.writeFile(filePath, text);
        logStats.bytesWritten += bytes;
      }, bytes);
    },
    flush, close
  };
}
const maskSensitiveHeaders = (headers) => redactClientHeaders(headers);
const meta = (extra = {}) => ({ timestamp: new Date().toISOString(), metadata: true, ...extra });
function createNoOpLogger() {
  return {
    sessionPath: null, getStats: () => getRequestLogStats(),
    logClientRawRequest() {}, logRawRequest() {}, logOpenAIRequest() {}, logTargetRequest() {},
    logProviderResponse() {}, appendProviderChunk() {}, appendOpenAIChunk() {},
    logConvertedResponse() {}, appendConvertedChunk() {}, logError() {},
    async flush() {}, async close() {}
  };
}
async function createRequestLogger(sourceFormat, targetFormat, model) {
  if (!LOGGING_ENABLED) return createNoOpLogger();
  const sessionPath = await createLogSession(sourceFormat, targetFormat, model);
  const writer = createSessionWriter(sessionPath);
  const writeJsonFile = (_sessionPath, filename, data) => writer.writeJson(filename, data);
  const chunkFilters = new Map();
  const filterChunk = (filename, chunk) => {
    if (!PAYLOADS_ENABLED || chunk == null) return null;
    let filter = chunkFilters.get(filename);
    if (!filter) {
      filter = createReasoningLogFilter();
      chunkFilters.set(filename, filter);
    }
    return filter.push(chunk);
  };
  const flushChunkFilters = () => {
    for (const [filename, filter] of chunkFilters) {
      const pending = filter.flush();
      if (pending) writer.appendChunk(filename, pending);
    }
  };
  return {
    flush: async () => { flushChunkFilters(); await writer.flush(); },
    close: async () => { flushChunkFilters(); await writer.close(); },
    getStats: () => ({ ...getRequestLogStats(), sessionPath }),
    get sessionPath() { return sessionPath; },
    logClientRawRequest(endpoint, body, headers = {}) {
      writeJsonFile(sessionPath, "1_req_client.json", { ...meta({ endpoint: logEndpoint(endpoint) }), ...(PAYLOADS_ENABLED ? { headers: maskSensitiveHeaders(headers), body } : {}) });
    },
    logRawRequest(body, headers = {}) {
      writeJsonFile(sessionPath, "2_req_source.json", { ...meta(), ...(PAYLOADS_ENABLED ? { headers: maskSensitiveHeaders(headers), body } : {}) });
    },
    logOpenAIRequest(body) {
      writeJsonFile(sessionPath, "3_req_openai.json", { ...meta(), ...(PAYLOADS_ENABLED ? { body } : {}) });
    },
    logTargetRequest(url, headers, body) {
      writeJsonFile(sessionPath, "4_req_target.json", { ...meta({ url: logEndpoint(url) }), ...(PAYLOADS_ENABLED ? { headers: redactUpstreamHeaders(headers), body } : {}) });
    },
    logProviderResponse(status, statusText, headers, body) {
      writeJsonFile(sessionPath, "5_res_provider.json", { ...meta({ status }), ...(PAYLOADS_ENABLED ? { statusText, headers: redactUpstreamHeaders(headers), body } : {}) });
    },
    appendProviderChunk(chunk) {
      const safe = filterChunk("5_res_provider.txt", chunk);
      if (safe) writer.appendChunk("5_res_provider.txt", safe);
    },
    appendOpenAIChunk(chunk) {
      const safe = filterChunk("6_res_openai.txt", chunk);
      if (safe) writer.appendChunk("6_res_openai.txt", safe);
    },
    logConvertedResponse(body) {
      writeJsonFile(sessionPath, "7_res_client.json", { ...meta(), ...(PAYLOADS_ENABLED ? { body } : {}) });
    },
    appendConvertedChunk(chunk) {
      const safe = filterChunk("7_res_client.txt", chunk);
      if (safe) writer.appendChunk("7_res_client.txt", safe);
    },
    logError(error, requestBody = null) {
      writeJsonFile(sessionPath, "6_error.json", { ...meta({ error: true }), ...(PAYLOADS_ENABLED ? { requestBody, message: error?.message } : {}) });
    }
  };
}
return { createRequestLogger, getRequestLogStats };
}

export const { createRequestLogger, getRequestLogStats } = createRequestLogStore(typeof process !== "undefined" ? process.env : {});

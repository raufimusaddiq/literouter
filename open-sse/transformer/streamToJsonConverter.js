import { GatewayTimeoutError, readWithIdleTimeout } from "../utils/requestTimeouts.js";
import { NON_STREAM_TOTAL_TIMEOUT_MS, RESPONSES_JSON_IDLE_TIMEOUT_MS } from "../config/runtimeConfig.js";

const EMPTY_RESPONSE = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_EVENT_BYTES = 1024 * 1024;
const DEFAULT_MAX_EVENTS = 100000;
const DEFAULT_MAX_ITEMS = 10000;

function applyUsage(state, usage) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return;
  state.usage.input_tokens = usage.input_tokens || 0;
  state.usage.output_tokens = usage.output_tokens || 0;
  state.usage.total_tokens = usage.total_tokens || 0;
  for (const key of ["input_tokens_details", "output_tokens_details"]) {
    const details = usage[key];
    if (details && typeof details === "object" && !Array.isArray(details)) state.usage[key] = { ...details };
  }
}

const VALID_STATUSES = new Set(["completed", "incomplete", "failed", "cancelled", "in_progress"]);
const utf8 = new TextEncoder();
const utf8Bytes = (text) => utf8.encode(text).byteLength;

function validateItem(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Invalid Responses output item");
  return item;
}

function applyTerminal(state, eventType, parsed, limits) {
  const response = parsed.response;
  state.responseId ||= response?.id;
  if (response?.created_at) state.created = response.created_at;
  const explicit = response?.status;
  let status;
  if (explicit !== undefined && explicit !== null) {
    if (typeof explicit !== "string" || !VALID_STATUSES.has(explicit)) throw new Error("Invalid Responses status");
    if (eventType === "response.incomplete" && explicit !== "incomplete") throw new Error("Contradictory Responses status");
    if (eventType === "response.failed" && explicit !== "failed") throw new Error("Contradictory Responses status");
    if (eventType === "error" && explicit !== "failed") throw new Error("Contradictory Responses status");
    status = explicit;
  } else if (eventType === "response.incomplete") status = "incomplete";
  else if (eventType === "response.failed" || eventType === "error") status = "failed";
  else status = "completed";
  if (state.terminal && state.status !== status) throw new Error("Contradictory Responses terminal status");
  state.terminal = true;
  state.status = status;
  if (status === "failed" || eventType === "response.failed" || eventType === "error") {
    state.error = response?.error || parsed.error || (eventType === "error" ? parsed : state.error);
  }
  applyUsage(state, response?.usage);
  if (Array.isArray(response?.output)) {
    if (response.output.length > limits.maxItems) throw new Error("Responses output item limit exceeded");
    state.terminalOutput = response.output.map(validateItem);
  }
}

function processSSEEvent(eventType, dataStr, state, limits) {
  if (!dataStr || dataStr === "[DONE]") return;
  let parsed;
  try { parsed = JSON.parse(dataStr); }
  catch { throw new Error("Invalid Responses event JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid Responses event JSON");
  const type = eventType || (typeof parsed.type === "string" ? parsed.type : null);
  if (!type) return;

  if (type === "response.created") {
    state.responseId = parsed.response?.id || state.responseId;
    state.created = parsed.response?.created_at || state.created;
  } else if (type === "response.output_item.done") {
    const index = parsed.output_index ?? 0;
    if (!Number.isInteger(index) || index < 0 || index > limits.maxItems) {
      throw new Error("Invalid Responses output_index");
    }
    if (!state.items.has(index) && state.items.size >= limits.maxItems) {
      throw new Error("Responses output item limit exceeded");
    }
    state.items.set(index, validateItem(parsed.item));
  } else if (
    type === "response.completed" ||
    type === "response.done" ||
    type === "response.incomplete" ||
    type === "response.failed" ||
    type === "error"
  ) {
    applyTerminal(state, type, parsed, limits);
  }
}

export async function convertResponsesStreamToJson(stream, { signal, idleMs, totalMs, maxBytes = DEFAULT_MAX_BYTES, maxEventBytes = DEFAULT_MAX_EVENT_BYTES, maxEvents = DEFAULT_MAX_EVENTS, maxItems = DEFAULT_MAX_ITEMS } = {}) {
  if (!stream || typeof stream.getReader !== "function") {
    return { id: `resp_${Date.now()}`, object: "response", created_at: Math.floor(Date.now() / 1000), status: "failed", output: [], usage: { ...EMPTY_RESPONSE } };
  }

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const limits = { maxBytes, maxEventBytes, maxEvents, maxItems };

  const state = {
    responseId: "",
    created: Math.floor(Date.now() / 1000),
    status: "in_progress",
    terminal: false,
    terminalOutput: null,
    usage: { ...EMPTY_RESPONSE },
    items: new Map()
  };

  let lineBuffer = "";
  let scanFrom = 0;
  let eventType = null;
  let dataLines = [];
  let eventBytes = 0;
  let eventCount = 0;
  let totalBytes = 0;

  const dispatch = () => {
    if (eventType !== null || dataLines.length > 0) {
      eventCount += 1;
      if (eventCount > limits.maxEvents) throw new Error("Responses event limit exceeded");
      processSSEEvent(eventType, dataLines.join("\n").trim(), state, limits);
    }
    eventType = null;
    dataLines = [];
    eventBytes = 0;
  };

  const handleLine = (line) => {
    const lineBytes = utf8Bytes(line);
    if (lineBytes > limits.maxEventBytes) throw new Error("Responses event line limit exceeded");
    eventBytes += lineBytes + 1;
    if (eventBytes > limits.maxEventBytes) throw new Error("Responses event limit exceeded");
    if (line === "") { dispatch(); return; }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") eventType = value.trim();
    else if (field === "data") dataLines.push(value);
  };

  const feed = (text, final = false) => {
    lineBuffer += text;
    while (true) {
      let index = -1;
      for (let i = scanFrom; i < lineBuffer.length; i++) {
        const code = lineBuffer.charCodeAt(i);
        if (code === 10 || code === 13) { index = i; break; }
      }
      if (index === -1) { scanFrom = lineBuffer.length; break; }
      const code = lineBuffer.charCodeAt(index);
      if (code === 13 && index === lineBuffer.length - 1 && !final) { scanFrom = index; break; }
      const line = lineBuffer.slice(0, index);
      const consume = code === 13 && lineBuffer.charCodeAt(index + 1) === 10 ? 2 : 1;
      lineBuffer = lineBuffer.slice(index + consume);
      scanFrom = 0;
      handleLine(line);
    }
    if (utf8Bytes(lineBuffer) > limits.maxEventBytes) throw new Error("Responses event line limit exceeded");
    if (final) {
      if (lineBuffer.length > 0) {
        const line = lineBuffer;
        lineBuffer = "";
        handleLine(line);
      }
      dispatch();
    }
  };

  const deadline = Date.now() + (totalMs ?? NON_STREAM_TOTAL_TIMEOUT_MS);
  try {
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new GatewayTimeoutError("upstream body not finished in time", "total");
      const { done, value } = await readWithIdleTimeout(reader, {
        signal,
        timeoutMs: Math.min(idleMs ?? RESPONSES_JSON_IDLE_TIMEOUT_MS, remaining),
        message: "upstream Responses stream stalled while preparing JSON",
      });
      if (done) {
        feed(decoder.decode(), true);
        break;
      }
      totalBytes += value?.byteLength ?? 0;
      if (totalBytes > limits.maxBytes) throw new Error("Responses stream byte limit exceeded");
      feed(decoder.decode(value, { stream: true }));
    }
    if (!state.terminal) {
      state.status = "failed";
      if (!state.error) state.error = { message: "Upstream Responses stream ended without a terminal event", type: "upstream_error" };
    }
  } catch (error) {
    reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    try { reader.releaseLock(); } catch {}
  }

  if (Array.isArray(state.terminalOutput)) {
    for (const [index, item] of state.terminalOutput.entries()) {
      if (!state.items.has(index)) {
        if (state.items.size >= limits.maxItems) throw new Error("Responses output item limit exceeded");
        state.items.set(index, item);
      }
    }
  }

  const output = [...state.items.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, item]) => item ?? { type: "message", content: [], role: "assistant" });

  const result = {
    id: state.responseId || `resp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    object: "response",
    created_at: state.created,
    status: state.status,
    output,
    usage: state.usage
  };
  if (state.error) result.error = state.error;
  return result;
}

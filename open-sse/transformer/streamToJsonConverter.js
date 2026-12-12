import { GatewayTimeoutError, readWithIdleTimeout } from "../utils/requestTimeouts.js";
import { NON_STREAM_TOTAL_TIMEOUT_MS, STREAM_STALL_TIMEOUT_MS } from "../config/runtimeConfig.js";

function processSSEMessage(msg, state) {
  if (!msg.trim()) return;

  const eventMatch = msg.match(/^event:\s*(.+)$/m);
  const dataMatch = msg.match(/^data:\s*(.+)$/m);
  if (!eventMatch || !dataMatch) return;

  const eventType = eventMatch[1].trim();
  const dataStr = dataMatch[1].trim();
  if (dataStr === "[DONE]") return;

  let parsed;
  try { parsed = JSON.parse(dataStr); }
  catch { return; }

  if (eventType === "response.created") {
    state.responseId = parsed.response?.id || state.responseId;
    state.created = parsed.response?.created_at || state.created;
  } else if (eventType === "response.output_item.done") {
    state.items.set(parsed.output_index ?? 0, parsed.item);
  } else if (eventType === "response.completed" || eventType === "response.done") {
    state.status = "completed";
    if (parsed.response?.usage) {
      state.usage.input_tokens = parsed.response.usage.input_tokens || 0;
      state.usage.output_tokens = parsed.response.usage.output_tokens || 0;
      state.usage.total_tokens = parsed.response.usage.total_tokens || 0;
      for (const key of ["input_tokens_details", "output_tokens_details"]) {
        const details = parsed.response.usage[key];
        if (details && typeof details === "object" && !Array.isArray(details)) state.usage[key] = { ...details };
      }
    }
  } else if (eventType === "response.failed") {
    state.status = "failed";
    state.error = parsed.response?.error || parsed.error || state.error;
  } else if (eventType === "error") {
    state.status = "failed";
    state.error = parsed.error || parsed || state.error;
  }
}

const EMPTY_RESPONSE = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };

export async function convertResponsesStreamToJson(stream, { signal, idleMs, totalMs } = {}) {
  if (!stream || typeof stream.getReader !== "function") {
    return { id: `resp_${Date.now()}`, object: "response", created_at: Math.floor(Date.now() / 1000), status: "failed", output: [], usage: { ...EMPTY_RESPONSE } };
  }

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const state = {
    responseId: "",
    created: Math.floor(Date.now() / 1000),
    status: "in_progress",
    usage: { ...EMPTY_RESPONSE },
    items: new Map()
  };

  const bounded = signal !== undefined || idleMs !== undefined || totalMs !== undefined;
  const deadline = Date.now() + (totalMs ?? NON_STREAM_TOTAL_TIMEOUT_MS);
  try {
    while (true) {
      let chunk;
      if (bounded) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new GatewayTimeoutError("upstream body not finished in time", "total");
        chunk = await readWithIdleTimeout(reader, { signal, timeoutMs: Math.min(idleMs ?? STREAM_STALL_TIMEOUT_MS, remaining) });
      } else {
        chunk = await reader.read();
      }
      const { done, value } = chunk;
      if (done) break;

      const text = decoder.decode(value, { stream: true });
      const straddles = text.charCodeAt(0) === 10 && buffer.charCodeAt(buffer.length - 1) === 10;
      buffer += text;
      if (!straddles && !text.includes("\n\n")) continue;
      const messages = buffer.split("\n\n");
      buffer = messages.pop() || "";

      for (const msg of messages) {
        processSSEMessage(msg, state);
      }
    }

    if (buffer.trim()) {
      processSSEMessage(buffer, state);
    }
  } catch (error) {
    if (bounded) { try { await reader.cancel(error); } catch {} }
    throw error;
  } finally {
    try { reader.releaseLock(); } catch {}
  }

  const output = [];
  const maxIndex = state.items.size > 0 ? Math.max(...state.items.keys()) : -1;
  for (let i = 0; i <= maxIndex; i++) {
    output.push(state.items.get(i) || { type: "message", content: [], role: "assistant" });
  }

  const result = {
    id: state.responseId || `resp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    object: "response",
    created_at: state.created,
    status: state.status || "completed",
    output,
    usage: state.usage
  };
  if (state.error) result.error = state.error;
  return result;
}

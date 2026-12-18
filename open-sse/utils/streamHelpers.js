import { FORMATS } from "../translator/formats.js";
import { fallbackToolCallId } from "../translator/concerns/toolCall.js";
import { buildErrorBody, resolveErrorFormat } from "./error.js";
import { SSE_DONE } from "./sseConstants.js";
import { CLAUDE_EVENT } from "../translator/schema/index.js";

const sharedEncoder = new TextEncoder();

export function parseSSELine(line, format = null) {
  if (!line) return null;

  if (format === FORMATS.OLLAMA) {
    const trimmed = line.trim();
    if (trimmed.startsWith("{")) {
      try {
        return JSON.parse(trimmed);
      } catch (error) {
        return null;
      }
    }
    return null;
  }

  if (line.charCodeAt(0) !== 100) return null;

  const data = line.slice(5).trim();
  if (data === "[DONE]") return { done: true };

  try {
    return JSON.parse(data);
  } catch (error) {
    if (data.length > 0 && data.length < 1000) {
      console.log(`[WARN] Failed to parse SSE line (${data.length} chars): ${data.substring(0, 100)}...`);
    }
    return null;
  }
}

export function hasValuableContent(chunk, format) {
  if (format === FORMATS.OPENAI) {
    if (chunk?.usage && typeof chunk.usage === "object") return true;
    if (!Array.isArray(chunk?.choices)) return true;
    return chunk.choices.some((choice) => {
      if (!choice || typeof choice !== "object") return false;
      if (choice.finish_reason) return true;
      const delta = choice.delta;
      if (!delta || typeof delta !== "object") return false;
      if (delta.content && delta.content !== "") return true;
      if (delta.reasoning_content && delta.reasoning_content !== "") return true;
      if (Array.isArray(delta.tool_calls) ? delta.tool_calls.length > 0 : delta.tool_calls != null) return true;
      if (delta.refusal && delta.refusal !== "") return true;
      if (delta.function_call && typeof delta.function_call === "object" && Object.keys(delta.function_call).length > 0) return true;
      return Boolean(delta.role);
    });
  }

  if (format === FORMATS.CLAUDE) {
    const isContentBlockDelta = chunk.type === CLAUDE_EVENT.CONTENT_BLOCK_DELTA;
    const hasText = chunk.delta?.text && chunk.delta.text !== "";
    const hasThinking = chunk.delta?.thinking && chunk.delta.thinking !== "";
    const hasInputJson = chunk.delta?.partial_json && chunk.delta.partial_json !== "";
    
    if (isContentBlockDelta && !hasText && !hasThinking && !hasInputJson) {
      return false;
    }
    return true;
  }

  return true;
}

export function ensureStreamToolCallIds(chunk, seenIds) {
  if (!chunk?.choices?.length) return false;
  let changed = false;

  for (const choice of chunk.choices) {
    const calls = choice?.delta?.tool_calls;
    if (!Array.isArray(calls)) continue;

    for (const tc of calls) {
      if (!tc || typeof tc !== "object") continue;

      if (typeof tc.id === "string" && tc.id.length > 0) {
        if (tc.index !== undefined) seenIds.set(tc.index, tc.id);
        continue;
      }

      if (tc.index !== undefined && seenIds.has(tc.index)) continue;

      const id = fallbackToolCallId(tc.index);
      tc.id = id;
      if (tc.index !== undefined) seenIds.set(tc.index, id);
      changed = true;
    }
  }

  return changed;
}

export function fixInvalidId(parsed) {
  if (parsed.id && (parsed.id === "chat" || parsed.id === "completion" || parsed.id.length < 8)) {
    const fallbackId = parsed.extend_fields?.requestId || 
                      parsed.extend_fields?.traceId || 
                      Date.now().toString(36);
    parsed.id = `chatcmpl-${fallbackId}`;
    return true;
  }
  return false;
}

function cleanUsagePayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return payload;
  }

  let cleaned = payload;

  if ("usage" in cleaned) {
    if (cleaned.usage === null) {
      const { usage, ...payloadWithoutUsage } = cleaned;
      cleaned = payloadWithoutUsage;
    } else if (typeof cleaned.usage === "object" && cleaned.usage.perf_metrics === null) {
      const { perf_metrics, ...usageWithoutPerf } = cleaned.usage;
      cleaned = { ...cleaned, usage: usageWithoutPerf };
    }
  }

  if (cleaned.response && typeof cleaned.response === "object" && !Array.isArray(cleaned.response)) {
    const cleanedResponse = cleanUsagePayload(cleaned.response);
    if (cleanedResponse !== cleaned.response) {
      cleaned = { ...cleaned, response: cleanedResponse };
    }
  }

  return cleaned;
}

export function formatResponsesPassthroughSSE(eventName, parsed, rawJson) {
  if (typeof rawJson === "string" && rawJson.length > 0 && cleanUsagePayload(parsed) === parsed) {
    return `event: ${eventName}
data: ${rawJson}

`;
  }
  return formatSSE({ event: eventName, data: parsed });
}

export function formatSSE(data, sourceFormat) {
  if (data === null || data === undefined) return "data: null\n\n";
  if (data && data.done) return "data: [DONE]\n\n";

  if (data && data.event && data.data) {
    const cleanedEventData = cleanUsagePayload(data.data);
    return `event: ${data.event}\ndata: ${JSON.stringify(cleanedEventData)}\n\n`;
  }

  data = cleanUsagePayload(data);

  if (sourceFormat === FORMATS.CLAUDE && data && data.type) {
    return `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  return `data: ${JSON.stringify(data)}\n\n`;
}

export function buildStreamErrorBytes(statusCode, message, clientFormat) {
  const format = resolveErrorFormat(null, clientFormat);
  const body = buildErrorBody(statusCode, message, format);

  let sse;
  if (format === FORMATS.CLAUDE) sse = formatSSE(body, FORMATS.CLAUDE);
  else if (format === FORMATS.GEMINI) sse = formatSSE(body, clientFormat);
  else sse = formatSSE(body, clientFormat) + SSE_DONE;

  return sharedEncoder.encode(sse);
}

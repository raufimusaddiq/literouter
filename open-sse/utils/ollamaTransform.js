import { dbg } from "./debugLog.js";

export function transformToOllama(response, model) {
  if (!response.ok) return response;
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("text/event-stream")) return response;
  let buffer = "";
  let pendingToolCalls = {};
  let doneEmitted = false;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  const emitDone = (controller, toolCalls) => {
    if (doneEmitted) return;
    doneEmitted = true;
    const message = toolCalls && toolCalls.length > 0
      ? { role: "assistant", content: "", tool_calls: toolCalls }
      : { role: "assistant", content: "" };
    controller.enqueue(encoder.encode(JSON.stringify({ model, message, done: true }) + "\n"));
  };
  
  const transform = new TransformStream({
    transform(chunk, controller) {
      const text = decoder.decode(chunk, { stream: true });
      buffer += text;
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        if (doneEmitted) break;
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        
        if (data === "[DONE]") {
          emitDone(controller);
          break;
        }

        try {
          const parsed = JSON.parse(data);
          if (parsed?.type === "error" || (parsed?.error !== undefined && parsed?.error !== null)) {
            const err = parsed.error ?? parsed;
            const message = typeof err === "string" ? err : (err?.message || JSON.stringify(err));
            controller.enqueue(encoder.encode(JSON.stringify({ error: message }) + "\n"));
            doneEmitted = true;
            break;
          }
          const delta = parsed.choices?.[0]?.delta || {};
          const content = delta.content || "";
          const toolCalls = delta.tool_calls;

          if (toolCalls) {
            for (const tc of toolCalls) {
              const idx = tc.index;
              if (!pendingToolCalls[idx]) {
                pendingToolCalls[idx] = { id: tc.id, function: { name: "", arguments: "" } };
              }
              if (tc.function?.name) pendingToolCalls[idx].function.name += tc.function.name;
              if (tc.function?.arguments) pendingToolCalls[idx].function.arguments += tc.function.arguments;
            }
          }

          if (content) {
            const ollama = JSON.stringify({ model, message: { role: "assistant", content }, done: false }) + "\n";
            controller.enqueue(encoder.encode(ollama));
          }

          const finishReason = parsed.choices?.[0]?.finish_reason;
          if (finishReason === "tool_calls" || finishReason === "stop") {
            const formattedCalls = Object.values(pendingToolCalls).map(tc => ({
              function: {
                name: tc.function.name,
                arguments: (() => { try { return JSON.parse(tc.function.arguments || "{}"); } catch (e) { if (!(e instanceof SyntaxError)) throw e; return {}; } })()
              }
            }));
            pendingToolCalls = {};
            emitDone(controller, formattedCalls);
          }
        } catch (e) {
          dbg("OLLAMA", `chunk transform failed: ${e?.message}`);
        }
      }
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer.trim()) this.transform(encoder.encode("\n"), controller);
      emitDone(controller);
    }
  });

  if (!response.body) {
    return new Response("", { status: response.status, headers: { "Content-Type": "application/x-ndjson" } });
  }
  return new Response(response.body.pipeThrough(transform), {
    headers: { "Content-Type": "application/x-ndjson", "Access-Control-Allow-Origin": "*" }
  });
}


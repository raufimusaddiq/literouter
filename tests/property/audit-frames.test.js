import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { hasValuableContent } from "../../open-sse/utils/streamHelpers.js";
import { createSSEStream } from "../../open-sse/utils/stream.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";

const IDX = gen.int({ min: 0, max: 4 });
const FIELD = gen.constantFrom("content", "reasoning_content", "refusal", "function_call");

async function passthrough(frames, format = FORMATS.OPENAI) {
  const logged = [];
  const stream = createSSEStream({
    mode: "passthrough",
    targetFormat: format,
    sourceFormat: format,
    provider: "openai",
    reqLogger: { appendConvertedChunk: (chunk) => logged.push(chunk) },
  });
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const decoder = new TextDecoder();
  const payload = frames.map((frame) => typeof frame === "string" ? `${frame}\n\n` : `data: ${JSON.stringify(frame)}\n\n`).join("");
  const reading = (async () => {
    let text = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  })();
  await writer.write(new TextEncoder().encode(payload));
  await writer.close();
  const text = await reading;
  return { text, logged };
}

describe("stream frame field preservation", () => {
  propTest(
    "accepts meaningful delta fields on any choice",
    property(IDX, FIELD, (idx, field) => {
      const delta = field === "content" ? { content: "x" }
        : field === "reasoning_content" ? { reasoning_content: "x" }
        : field === "refusal" ? { refusal: "no" }
        : { function_call: { name: "f", arguments: "{}" } };
      const choices = Array.from({ length: idx + 1 }, (_, i) => i === idx ? { index: i, delta } : { index: i, delta: {} });
      expect(hasValuableContent({ choices }, FORMATS.OPENAI)).toBe(true);
    }),
  );

  it("preserves multi-choice, refusal, function_call and usage-only frames", async () => {
    const frames = [
      { id: "chatcmpl-12345678", object: "chat.completion.chunk", choices: [{ index: 0, delta: {} }, { index: 1, delta: { content: "second" } }] },
      { id: "chatcmpl-12345678", object: "chat.completion.chunk", choices: [{ index: 0, delta: { refusal: "no" } }] },
      { id: "chatcmpl-12345678", object: "chat.completion.chunk", choices: [{ index: 0, delta: { function_call: { name: "f", arguments: "{\"a\":" } } }] },
      { id: "chatcmpl-12345678", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
    ];
    const { text, logged } = await passthrough(frames);
    expect(text).toContain('"second"');
    expect(text).toContain('"refusal":"no"');
    expect(text).toContain('"function_call":{"name":"f"');
    expect(text).toContain('"total_tokens":5');
    expect(logged.join("")).toContain('"total_tokens":5');
    expect(text).toContain("data: [DONE]");
  });

  it("preserves same-format Claude, Gemini, Responses and error frames", async () => {
    const claude = await passthrough([
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "claude-text" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } },
      { type: "error", error: { type: "overloaded_error", message: "busy" } },
    ], FORMATS.CLAUDE);
    expect(claude.text).toContain('"type":"content_block_delta"');
    expect(claude.text).toContain('"claude-text"');
    expect(claude.text).toContain('"output_tokens":7');
    expect(claude.text).toContain('"overloaded_error"');

    const gemini = await passthrough([
      { candidates: [{ content: { parts: [{ text: "gemini-text" }] } }] },
      { promptFeedback: { blockReason: "SAFETY" } },
    ], FORMATS.GEMINI);
    expect(gemini.text).toContain('"gemini-text"');
    expect(gemini.text).toContain('"SAFETY"');

    const responses = await passthrough([
      "event: response.output_text.delta",
      { type: "response.output_text.delta", delta: "responses-text" },
      "event: response.failed",
      { type: "response.failed", response: { error: { message: "failed" } } },
    ], FORMATS.OPENAI_RESPONSES);
    expect(responses.text).toContain("event: response.output_text.delta");
    expect(responses.text).toContain('"responses-text"');
    expect(responses.text).toContain("event: response.failed");
    expect(responses.text).toContain('"failed"');

    const error = await passthrough([{ error: { message: "upstream error", type: "server_error" } }]);
    expect(error.text).toContain('"upstream error"');
  });

  it("drops empty chat choice deltas while keeping terminal and role frames", async () => {
    const frames = [
      { id: "chatcmpl-12345678", object: "chat.completion.chunk", choices: [{ index: 0, delta: {} }] },
      { id: "chatcmpl-12345678", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant" } }] },
      { id: "chatcmpl-12345678", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ];
    const { text } = await passthrough(frames);
    expect(text.match(/chat\.completion\.chunk/g)).toHaveLength(2);
    expect(text).toContain('"role":"assistant"');
    expect(text).toContain('"finish_reason":"stop"');
    expect(text).toContain("data: [DONE]");
  });

  it("json schema fallback leaves retry input immutable and retries identical", () => {
    const executor = new DefaultExecutor("openai");
    executor.provider = "openai-compatible-test";
    const body = {
      model: "test",
      messages: [
        { role: "system", content: [{ type: "text", text: "base" }] },
        { role: "user", content: "hi" },
      ],
      response_format: { type: "json_schema", json_schema: { schema: { type: "object" } } },
    };
    const snapshot = structuredClone(body);
    const first = executor.transformRequest("test", body, true, {});
    const firstBody = JSON.stringify(first);
    const second = executor.transformRequest("test", body, true, {});
    expect(body).toEqual(snapshot);
    expect(body.messages[0].content).toEqual([{ type: "text", text: "base" }]);
    expect(first.messages[0].content).toHaveLength(2);
    expect(JSON.stringify(second)).toBe(firstBody);
    expect(JSON.stringify(first)).toBe(firstBody);
  });
});

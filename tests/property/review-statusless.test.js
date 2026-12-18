import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { handleForcedSSEToJson } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const encoder = new TextEncoder();
const RAW_TEXT = gen.string({ minLength: 0, maxLength: 120 });
const OUTPUT_KIND = gen.constantFrom("message", "function_call", "custom_tool_call");

function makeCtx(overrides = {}) {
  return {
    sourceFormat: FORMATS.OPENAI_RESPONSES,
    targetFormat: FORMATS.OPENAI_RESPONSES,
    provider: "unknown",
    model: "m",
    body: {},
    stream: false,
    requestStartTime: Date.now(),
    connectionId: "c",
    trackDone: () => {},
    ...overrides,
  };
}

function jsonResponse(payload, contentType = "application/json") {
  return new Response(JSON.stringify(payload), { headers: { "content-type": contentType } });
}

function streamResponse(text, contentType = "text/event-stream") {
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  }), { headers: { "content-type": contentType } });
}

const usableMessage = (text) => ({
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text }],
});

describe("statusless Responses JSON compatibility", () => {
  propTest(
    "accepts missing status only with valid nonempty usable output",
    property(RAW_TEXT, OUTPUT_KIND, async (raw, kind) => {
      const text = `out-${raw}`;
      const name = `fn_${raw.replace(/\s/g, "")}`;
      const item = kind === "message"
        ? usableMessage(text)
        : kind === "function_call"
          ? { type: "function_call", call_id: "call_1", name, arguments: "{}" }
          : { type: "custom_tool_call", call_id: "call_2", name, input: text };
      const payload = { id: "resp_statusless", object: "response", output: [item] };

      const result = await handleForcedSSEToJson({
        ...makeCtx(),
        providerResponse: jsonResponse(payload),
      });

      expect(result.success).toBe(true);
      const body = await result.response.json();
      expect(body.output).toEqual(payload.output);
    }),
  );

  propTest(
    "preserves completed, done and incomplete behavior",
    property(gen.constantFrom("completed", "done", "incomplete"), gen.constantFrom(true, false), async (status, withOutput) => {
      const output = withOutput ? [usableMessage("terminal")] : [];
      const result = await handleForcedSSEToJson({
        ...makeCtx(),
        providerResponse: jsonResponse({ status, output }),
      });

      expect(result.success).toBe(true);
      const body = await result.response.json();
      expect(body.status).toBe(status);
    }),
  );

  propTest(
    "rejects failed, cancelled and in_progress even with usable output",
    property(gen.constantFrom("failed", "cancelled", "in_progress"), RAW_TEXT, async (status, raw) => {
      const result = await handleForcedSSEToJson({
        ...makeCtx(),
        providerResponse: jsonResponse({ status, output: [usableMessage(`partial-${raw}`)] }),
      });

      expect(result.success).toBe(false);
      expect(result.status).toBe(502);
    }),
  );

  propTest(
    "rejects explicit errors for statusless and terminal responses",
    property(
      gen.oneOf(
        gen.string({ minLength: 1, maxLength: 60 }),
        gen.record({
          message: gen.string({ minLength: 1, maxLength: 60 }),
          type: gen.constantFrom("upstream_error", "server_error"),
        }),
      ),
      gen.constantFrom("statusless", "completed", "done", "incomplete"),
      async (error, mode) => {
        const payload = { output: [usableMessage("ok")], error };
        if (mode !== "statusless") payload.status = mode;
        const result = await handleForcedSSEToJson({
          ...makeCtx(),
          providerResponse: jsonResponse(payload),
        });

        expect(result.success).toBe(false);
        expect(result.status).toBe(502);
      },
    ),
  );

  const MALFORMED_OUTPUTS = [
    () => ({ id: "r" }),
    () => ({ output: null }),
    () => ({ output: "text" }),
    () => ({ output: [] }),
    () => ({ output: [null] }),
    () => ({ output: [{}] }),
    () => ({ output: [{ type: "" }] }),
    () => ({ output: [{ type: "message" }] }),
    () => ({ output: [{ type: "message", content: "bad" }] }),
    () => ({ output: [{ type: "message", content: [] }] }),
    () => ({ output: [{ type: "message", content: [{ type: "output_text", text: "" }] }] }),
    () => ({ output: [{ type: "message", content: [{ type: "output_text", text: " \t\n" }] }] }),
    () => ({ output: [{ type: "message", content: [{ type: "output_text", text: 42 }] }] }),
    () => ({ output: [{ type: "message", content: [null] }] }),
    () => ({ output: [{ ...usableMessage("input"), role: "user" }] }),
    () => ({ output: [{ ...usableMessage("partial"), status: "in_progress" }] }),
    () => ({ output: [{ type: "message", content: [{ type: "input_text", text: "input" }] }] }),
    () => ({ output: [{ type: "reasoning", summary: [] }] }),
    () => ({ output: [{ type: "function_call", name: "", arguments: "{}" }] }),
    () => ({ output: [{ type: "function_call", name: "fn", arguments: {} }] }),
    () => ({ output: [{ type: "custom_tool_call", name: "", input: "" }] }),
    () => ({ output: [{ type: "custom_tool_call", name: "fn", input: null }] }),
    () => ({ output: [usableMessage("ok"), null] }),
  ];

  propTest(
    "rejects malformed or empty statusless output",
    property(gen.int({ min: 0, max: MALFORMED_OUTPUTS.length - 1 }), async (index) => {
      const result = await handleForcedSSEToJson({
        ...makeCtx(),
        providerResponse: jsonResponse(MALFORMED_OUTPUTS[index]()),
      });

      expect(result.success, `case ${index}`).toBe(false);
      expect(result.status, `case ${index}`).toBe(502);
    }),
  );

  const PREFIX = 'event: response.created\ndata: {"response":{"id":"resp_cut"}}\n\nevent: response.output_item.done\ndata: {"output_index":0,"item":{"type":"message","content":[{"type":"output_text","text":"part"}]}}\n\n';
  const TERMINAL_JSON = JSON.stringify({
    response: {
      status: "completed",
      output: [usableMessage("part")],
    },
  });
  const TERMINAL_DATA_START = `${PREFIX}event: response.completed\ndata: `;

  propTest(
    "rejects SSE streams that end before any terminal event",
    property(gen.int({ min: 0, max: PREFIX.length }), async (cut) => {
      const result = await handleForcedSSEToJson({
        ...makeCtx(),
        providerResponse: streamResponse(PREFIX.slice(0, cut)),
      });

      expect(result.success).toBe(false);
      expect(result.status).toBe(502);
    }),
  );

  propTest(
    "rejects truncated terminal SSE JSON",
    property(gen.int({ min: 0, max: TERMINAL_JSON.length - 1 }), async (cut) => {
      const result = await handleForcedSSEToJson({
        ...makeCtx(),
        providerResponse: streamResponse(`${TERMINAL_DATA_START}${TERMINAL_JSON.slice(0, cut)}`),
      });

      expect(result.success).toBe(false);
      expect(result.status).toBe(502);
    }),
  );
});

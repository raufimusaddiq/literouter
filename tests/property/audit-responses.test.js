import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { convertResponsesStreamToJson } from "../../open-sse/transformer/streamToJsonConverter.js";
import { handleForcedSSEToJson } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const encoder = new TextEncoder();

function chunksBody(chunks, onCancel) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
    cancel(reason) {
      return onCancel?.(reason);
    },
  });
}

const body = (text, onCancel) => chunksBody([text], onCancel);

describe("audit Responses conversion bounds and terminal semantics", () => {
  propTest(
    "CRLF and multiline events survive arbitrary chunk boundaries",
    property(gen.int({ min: 0, max: 240 }), async (cut) => {
      const created = 'event: response.created\r\ndata: {"response":\r\ndata: {"id":"resp_crlf","created_at":2}}\r\n\r\n';
      const completed = 'event: response.completed\r\ndata: {"response":{"status":"completed",\r\ndata: "usage":{"input_tokens":4,"output_tokens":2,"total_tokens":6}}}\r\n\r\n';
      const text = created + completed;
      const chunks = cut <= 0 || cut >= text.length ? [text] : [text.slice(0, cut), text.slice(cut)];
      const json = await convertResponsesStreamToJson(chunksBody(chunks));

      expect(json.id, "id").toBe("resp_crlf");
      expect(json.status, "status").toBe("completed");
      expect(json.usage, "usage").toEqual({ input_tokens: 4, output_tokens: 2, total_tokens: 6 });
    }),
  );

  it("bounds sparse item indexes without allocating holes", async () => {
    const itemEvent = (index) => `event: response.output_item.done\ndata: ${JSON.stringify({ output_index: index, item: { type: "message", content: [{ type: "output_text", text: String(index) }] } })}\n\nevent: response.completed\ndata: {"response":{"status":"completed"}}\n\n`;

    const json = await convertResponsesStreamToJson(body(itemEvent(9000)));
    expect(json.output).toHaveLength(1);
    expect(json.output[0].content[0].text).toBe("9000");

    for (const bad of [-1, 1.5, 10001]) {
      await expect(convertResponsesStreamToJson(body(itemEvent(bad)))).rejects.toThrow(/output_index/);
    }
  });

  it("enforces byte, event and item caps and cancels the reader", async () => {
    let cancelled = false;
    const oversized = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode("x".repeat(200)));
      },
      cancel() {
        cancelled = true;
      },
    });

    await expect(convertResponsesStreamToJson(oversized, { maxBytes: 100 })).rejects.toThrow(/byte limit/);
    expect(cancelled).toBe(true);
    await expect(convertResponsesStreamToJson(body(`data: ${"x".repeat(50)}\n\n`), { maxEventBytes: 20 })).rejects.toThrow(/line limit|event limit/);
    await expect(convertResponsesStreamToJson(body('event: response.completed\ndata: {}\n\nevent: response.completed\ndata: {}\n\n'), { maxEvents: 1 })).rejects.toThrow(/event limit/);
  });

  it("marks premature EOF after partial items as failed", async () => {
    const text = 'event: response.created\ndata: {"response":{"id":"resp_partial"}}\n\nevent: response.output_item.done\ndata: {"output_index":0,"item":{"type":"message","content":[]}}\n\n';
    const json = await convertResponsesStreamToJson(body(text));

    expect(json.status).toBe("failed");
    expect(json.error?.message).toMatch(/terminal/);
    expect(json.output).toHaveLength(1);
  });

  it("preserves legitimate incomplete responses and usage", async () => {
    const text = `event: response.incomplete\ndata: ${JSON.stringify({ response: { status: "incomplete", usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } } })}\n\n`;
    const json = await convertResponsesStreamToJson(body(text));

    expect(json.status).toBe("incomplete");
    expect(json.usage).toEqual({ input_tokens: 5, output_tokens: 1, total_tokens: 6 });
  });

  it("handler rejects in-progress JSON even with output and partial SSE", async () => {
    const ctx = {
      sourceFormat: FORMATS.OPENAI_RESPONSES,
      targetFormat: FORMATS.OPENAI_RESPONSES,
      provider: "unknown",
      model: "m",
      body: {},
      stream: false,
      requestStartTime: Date.now(),
      connectionId: "c",
      trackDone: () => {},
    };
    const activeJson = new Response(JSON.stringify({
      status: "in_progress",
      output: [{ type: "message", content: [{ type: "output_text", text: "partial" }] }],
    }), { headers: { "content-type": "application/json" } });
    const activeResult = await handleForcedSSEToJson({ ...ctx, providerResponse: activeJson });
    expect(activeResult.success).toBe(false);
    expect(activeResult.status).toBe(502);

    const partialSse = 'event: response.created\ndata: {"response":{"id":"resp_partial"}}\n\nevent: response.output_item.done\ndata: {"output_index":0,"item":{"type":"message","content":[{"type":"output_text","text":"partial"}]}}\n\n';
    const sseResponse = new Response(body(partialSse), { headers: { "content-type": "text/event-stream" } });
    const sseResult = await handleForcedSSEToJson({ ...ctx, providerResponse: sseResponse });
    expect(sseResult.success).toBe(false);
    expect(sseResult.status).toBe(502);
  });

  it("preserves explicit non-completed statuses and rejects overwrite", async () => {
    const done = (status) => `event: response.done\ndata: ${JSON.stringify({ response: { status } })}\n\n`;
    for (const status of ["in_progress", "cancelled", "incomplete", "failed"]) {
      const json = await convertResponsesStreamToJson(body(done(status)));
      expect(json.status).toBe(status);
    }
    const failedThenCompleted = `${done("failed")}event: response.completed\ndata: {"response":{"status":"completed"}}\n\n`;
    await expect(convertResponsesStreamToJson(body(failedThenCompleted))).rejects.toThrow(/status/i);
    await expect(convertResponsesStreamToJson(body(done("unknown")))).rejects.toThrow(/status/i);
  });

  it("rejects malformed event and item JSON and keeps terminal output", async () => {
    await expect(convertResponsesStreamToJson(body("event: response.output_item.done\ndata: {bad\n\n"))).rejects.toThrow(/JSON/i);
    const invalidItem = `event: response.output_item.done\ndata: ${JSON.stringify({ output_index: 0, item: null })}\n\n`;
    await expect(convertResponsesStreamToJson(body(invalidItem))).rejects.toThrow(/item/i);
    const terminalOnly = `event: response.completed\ndata: ${JSON.stringify({ response: { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "final" }] }] } })}\n\n`;
    const json = await convertResponsesStreamToJson(body(terminalOnly));
    expect(json.output).toHaveLength(1);
    expect(json.output[0].content[0].text).toBe("final");
  });

  it("handles data-only typed events including errors", async () => {
    const completed = `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_typed", status: "completed", usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } } })}\n\n`;
    const completedJson = await convertResponsesStreamToJson(body(completed));
    expect(completedJson.id).toBe("resp_typed");
    expect(completedJson.status).toBe("completed");
    expect(completedJson.usage.total_tokens).toBe(3);

    const created = `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_err" } })}\n\n`;
    const failed = `data: ${JSON.stringify({ type: "error", error: { message: "typed boom", type: "upstream_error" } })}\n\n`;
    const errorJson = await convertResponsesStreamToJson(body(created + failed));
    expect(errorJson.status).toBe("failed");
    expect(errorJson.error.message).toBe("typed boom");

    const mixed = `event: response.created\ndata: ${JSON.stringify({ response: { id: "resp_event" } })}\n\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed" } })}\n\n`;
    const mixedJson = await convertResponsesStreamToJson(body(mixed));
    expect(mixedJson.id).toBe("resp_event");
    expect(mixedJson.status).toBe("completed");
  });

  it("validates JSON on data-only frames without a type", async () => {
    await expect(convertResponsesStreamToJson(body("data: {bad\n\n"))).rejects.toThrow(/JSON/i);
    const json = await convertResponsesStreamToJson(body(`${JSON.stringify({})}\n\ndata: {"ok":true}\n\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed" } })}\n\n`));
    expect(json.status).toBe("completed");
  });

  it("counts event bytes as UTF-8", async () => {
    const event = `data: ${JSON.stringify("é".repeat(20))}\n\n`;
    await expect(convertResponsesStreamToJson(body(event), { maxEventBytes: 30 })).rejects.toThrow(/limit/);
  });

  it("caps JSON response reads before parsing", async () => {
    const ctx = {
      sourceFormat: FORMATS.OPENAI_RESPONSES,
      targetFormat: FORMATS.OPENAI_RESPONSES,
      provider: "unknown",
      model: "m",
      body: {},
      stream: false,
      requestStartTime: Date.now(),
      connectionId: "c",
      trackDone: () => {},
    };
    const huge = new Response("{}", { headers: { "content-type": "application/json", "content-length": String(32 * 1024 * 1024 + 1) } });
    const result = await handleForcedSSEToJson({ ...ctx, providerResponse: huge });
    expect(result.success).toBe(false);
    expect(result.status).toBe(502);
  });
});

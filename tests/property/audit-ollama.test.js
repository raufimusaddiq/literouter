import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { transformToOllama } from "../../open-sse/utils/ollamaTransform.js";
import { handleOllamaChat } from "../../src/app/api/v1/api/chat/route.js";

const encoder = new TextEncoder();

let routeResponse = null;
const POST = (request) => handleOllamaChat(request, async () => routeResponse);

function sseResponse(chunks) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function eventLine(payload) {
  return `data: ${JSON.stringify(payload)}\n`;
}

async function framesOf(chunks, model = "llama3.2") {
  const text = await transformToOllama(sseResponse(chunks.map((chunk) => encoder.encode(chunk))), model).text();
  expect(text.endsWith("\n")).toBe(true);
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function doneFrames(frames) {
  return frames.filter((frame) => frame.done === true);
}

describe("transformToOllama: single terminal NDJSON frame", () => {
  it("emits exactly one done frame when stop is followed by [DONE]", async () => {
    const frames = await framesOf([
      eventLine({ choices: [{ delta: { content: "hi" } }] }),
      eventLine({ choices: [{ delta: {}, finish_reason: "stop" }] }),
      "data: [DONE]\n",
    ]);
    expect(doneFrames(frames)).toHaveLength(1);
    expect(frames.slice(0, -1).map((frame) => frame.message.content).join("")).toBe("hi");
    expect(frames.at(-1).done).toBe(true);
    expect(frames.at(-1).message).toEqual({ role: "assistant", content: "" });
  });

  it("emits exactly one done frame when stop arrives in the same chunk as [DONE]", async () => {
    const frames = await framesOf([
      eventLine({ choices: [{ delta: { content: "x" }, finish_reason: "stop" }] }) + "data: [DONE]\n",
    ]);
    expect(doneFrames(frames)).toHaveLength(1);
    expect(frames.at(-1).done).toBe(true);
  });

  it("emits exactly one done frame when only [DONE] arrives", async () => {
    const frames = await framesOf(["data: [DONE]\n"]);
    expect(frames).toHaveLength(1);
    expect(frames[0].done).toBe(true);
  });

  it("emits exactly one done frame on an unfinished stream flush", async () => {
    const frames = await framesOf([eventLine({ choices: [{ delta: { content: "tail" } }] })]);
    expect(doneFrames(frames)).toHaveLength(1);
    expect(frames.at(-1).done).toBe(true);
    expect(frames[0].message.content).toBe("tail");
  });

  it("emits exactly one tool_calls done frame with parsed arguments despite [DONE]", async () => {
    const frames = await framesOf([
      eventLine({ choices: [{ delta: { content: "checking" } }] }),
      eventLine({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "get_", arguments: "{\"city\":" } }] } }] }),
      eventLine({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "weather", arguments: "\"Paris\"}" } }] } }] }),
      eventLine({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      "data: [DONE]\n",
    ]);
    const done = doneFrames(frames);
    expect(done).toHaveLength(1);
    expect(done[0].message.tool_calls).toEqual([
      { function: { name: "get_weather", arguments: { city: "Paris" } } },
    ]);
    expect(frames.at(-1)).toBe(done[0]);
  });

  it("surfaces SSE error objects without a terminal done frame", async () => {
    for (const errorEvent of [
      { error: { message: "upstream failure", type: "upstream_error" } },
      { type: "error", message: "typed failure" },
      { type: "error", error: "string failure" },
    ]) {
      const frames = await framesOf([
        eventLine({ choices: [{ delta: { content: "partial" } }] }),
        eventLine(errorEvent),
        "data: [DONE]\n",
      ]);
      expect(doneFrames(frames)).toHaveLength(0);
      expect(frames.at(-1).error).toBe(errorEvent.message || errorEvent.error?.message || errorEvent.error);
      expect(frames.some((frame) => frame.done === true)).toBe(false);
    }
  });

  it("keeps NDJSON valid when JSON lines are malformed", async () => {
    const frames = await framesOf([
      "data: {not-json\n",
      eventLine({ choices: [{ delta: { content: "ok" } }] }),
      "data: [DONE]\n",
    ]);
    expect(frames.map((frame) => frame.message.content).join("")).toBe("ok");
    expect(doneFrames(frames)).toHaveLength(1);
  });

  it("keeps terminal frame last across arbitrary [DONE] repetition", async () => {
    const frames = await framesOf([
      eventLine({ choices: [{ delta: { content: "a" } }] }),
      eventLine({ choices: [{ delta: {}, finish_reason: "stop" }] }),
      "data: [DONE]\n",
      eventLine({ choices: [{ delta: { content: "after" } }] }),
      "data: [DONE]\n",
    ]);
    expect(doneFrames(frames)).toHaveLength(1);
    expect(frames.at(-1).done).toBe(true);
    expect(frames.some((frame) => frame.message.content === "after")).toBe(false);
  });

  propTest(
    "always emits one terminal frame for generated content and repeated done markers",
    property(
      gen.string({ minLength: 0, maxLength: 40 }),
      gen.int({ min: 0, max: 3 }),
      gen.constantFrom("stop", "tool_calls", "length", null),
      async (content, trailers, finishReason) => {
        const chunks = [];
        if (content) chunks.push(eventLine({ choices: [{ delta: { content } }] }));
        if (finishReason) chunks.push(eventLine({ choices: [{ delta: {}, finish_reason: finishReason }] }));
        for (let i = 0; i < trailers; i += 1) chunks.push("data: [DONE]\n");
        const frames = await framesOf(chunks);
        expect(doneFrames(frames)).toHaveLength(1);
        expect(frames.at(-1).done).toBe(true);
        expect(frames.filter((frame) => frame.done === false).map((frame) => frame.message.content).join("")).toBe(content);
      },
    ),
  );
});

describe("Ollama route: non-OK and non-SSE responses", () => {
  const chatRequest = () => new Request("http://localhost/v1/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "llama3.2", messages: [{ role: "user", content: "hi" }] }),
  });

  for (const status of [400, 401, 403, 429, 500]) {
    it(`returns ${status} error status, retry headers and body intact`, async () => {
      const body = JSON.stringify({ error: { message: `failure ${status}` } });
      routeResponse = new Response(body, {
        status,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": "17",
          "X-RateLimit-Reset": "99",
        },
      });
      const response = await POST(chatRequest());
      expect(response.status).toBe(status);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("retry-after")).toBe("17");
      expect(response.headers.get("x-ratelimit-reset")).toBe("99");
      expect(await response.text()).toBe(body);
    });
  }

  it("returns non-SSE success intact instead of fabricating a done frame", async () => {
    const body = JSON.stringify({ model: "llama3.2", message: { role: "assistant", content: "ok" }, done: true });
    routeResponse = new Response(body, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
    const response = await POST(chatRequest());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.text()).toBe(body);
  });

  it("returns SSE error objects as an NDJSON error without done", async () => {
    routeResponse = sseResponse([
      encoder.encode(eventLine({ error: { message: "provider failed" } }) + "data: [DONE]\n"),
    ]);
    const response = await POST(chatRequest());
    expect(response.status).toBe(200);
    const frames = (await response.text()).split("\n").filter(Boolean).map((line) => JSON.parse(line));
    expect(frames).toEqual([{ error: "provider failed" }]);
  });

  it("transforms SSE success into NDJSON with one terminal frame", async () => {
    routeResponse = sseResponse([
      encoder.encode(eventLine({ choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] }) + "data: [DONE]\n"),
    ]);
    const response = await POST(chatRequest());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-ndjson");
    const frames = (await response.text()).split("\n").filter(Boolean).map((line) => JSON.parse(line));
    expect(doneFrames(frames)).toHaveLength(1);
    expect(frames[0].message.content).toBe("hi");
  });
});

import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { parseSSEToOpenAIResponse } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";
import { handleNonStreamingResponse } from "../../open-sse/handlers/chatCore/nonStreamingHandler.js";

const contentChunk = (content, finish = null) => ({
  id: "chatcmpl-test",
  created: 1,
  model: "m",
  choices: [{ delta: content === null ? {} : { content }, finish_reason: finish }],
});

const sseEvent = (lines, sep, space = "") => lines.map((line) => `data:${space}${line}`).join(sep);

describe("parseSSEToOpenAIResponse event framing", () => {
  it("maps malformed event data to an upstream error for non-streaming callers", async () => {
    const result = await handleNonStreamingResponse({
      providerResponse: new Response("data: {broken\n\n", { headers: { "content-type": "text/event-stream" } }),
      trackDone() {},
    });
    expect(result.status).toBe(502);
  });

  it("parses CRLF, CR, LF, comments, optional spaces, multiline data and a final unterminated event", () => {
    const raw = [
      ": keepalive",
      `data:${JSON.stringify(contentChunk("a"))}`,
      "",
      ": another comment",
      `data: ${JSON.stringify(contentChunk("b", "stop"))}`,
      "",
      'data: {"choices":[{"delta":',
      'data: {"content":"c"},"finish_reason":"stop"}]}',
      "",
      `data: ${JSON.stringify(contentChunk("d"))}`,
    ].join("\r\n");
    const lf = raw.replace(/\r\n/g, "\n");
    const cr = raw.replace(/\r\n/g, "\r");
    for (const text of [raw, lf, cr]) {
      const parsed = parseSSEToOpenAIResponse(text, "fallback");
      expect(parsed).not.toBeNull();
      expect(parsed.choices[0].message.content).toBe("abcd");
      expect(parsed.model).toBe("m");
      expect(parsed.choices[0].finish_reason).toBe("stop");
    }
    const spaced = `  data:${JSON.stringify(contentChunk("a", "stop"))}  `;
    expect(parseSSEToOpenAIResponse(spaced, "fallback").choices[0].message.content).toBe("a");
  });

  it("keeps legacy adjacent complete JSON data lines", () => {
    const raw = [
      `data: ${JSON.stringify(contentChunk("one"))}`,
      `data: ${JSON.stringify(contentChunk("two", "stop"))}`,
    ].join("\r\n");
    const parsed = parseSSEToOpenAIResponse(raw, "fallback");
    expect(parsed.choices[0].message.content).toBe("onetwo");
    expect(parsed.choices[0].finish_reason).toBe("stop");
    expect(parseSSEToOpenAIResponse("data: {}\ndata: ping", "fallback")).toBeNull();
  });

  it("ignores [DONE], comments and plain keepalive noise when there is no usable data", () => {
    const raw = ": ping\r\n\r\nevent: ping\r\ndata: keepalive\r\n\r\ndata: [DONE]\r\n\r\ndata: {}\r\n\r\ndata: {\"id\":\"x\"}";
    expect(parseSSEToOpenAIResponse(raw, "fallback")).toBeNull();
    for (const chunk of [{ choices: [] }, { choices: [{ delta: {} }] }, { usage: { total_tokens: 2 } }]) {
      expect(parseSSEToOpenAIResponse(`data: ${JSON.stringify(chunk)}`, "fallback")).toBeNull();
    }
    const withChunk = `data: ${JSON.stringify(contentChunk("ok", "stop"))}\n\ndata: [DONE]\n\n: bye`;
    expect(parseSSEToOpenAIResponse(withChunk, "fallback").choices[0].message.content).toBe("ok");
  });

  it("rejects malformed JSON-looking records without partial success", () => {
    const valid = `data: ${JSON.stringify(contentChunk("partial"))}\n\n`;
    for (const bad of ["{broken", "[1,2", '"open', '{"choices":[', "null-ish", "12x"]) {
      expect(() => parseSSEToOpenAIResponse(`${valid}data: ${bad}\n`, "fallback")).toThrow("Invalid SSE data JSON");
      expect(() => parseSSEToOpenAIResponse(`data: ${JSON.stringify(contentChunk("ok"))}\ndata: ${bad}`, "fallback")).toThrow("Invalid SSE data JSON");
    }
  });

  it("preserves explicit upstream errors", () => {
    const error = { message: "rate limited", status: 429, type: "rate_limit_error" };
    const raw = `data: ${JSON.stringify(contentChunk("ignored"))}\n\ndata: ${JSON.stringify({ error })}\n\n`;
    expect(parseSSEToOpenAIResponse(raw, "fallback")).toEqual({ error });
  });
});

const FRAGMENTS = gen.constantFrom("alpha", "beta", "\n", "{x}", "", ' quote"');
const SEP = gen.constantFrom("\n", "\r\n", "\r");
const SPACE = gen.constantFrom("", " ");

describe("parseSSEToOpenAIResponse properties", () => {
  propTest(
    "line endings, optional space and event spacing do not change assembled content",
    property(gen.array(FRAGMENTS, { minLength: 1, maxLength: 8 }), SEP, SPACE, (fragments, sep, space) => {
      const chunks = fragments.map((fragment) => contentChunk(fragment));
      chunks.push(contentChunk(null, "stop"));
      const raw = chunks.map((chunk) => sseEvent([JSON.stringify(chunk)], sep, space)).join(sep + sep);
      const parsed = parseSSEToOpenAIResponse(raw, "fallback");
      expect(parsed?.choices?.[0]?.message?.content).toBe(fragments.join(""));
      expect(parsed?.choices?.[0]?.finish_reason).toBe("stop");
      const legacy = chunks.map((chunk) => sseEvent([JSON.stringify(chunk)], sep, space)).join(sep);
      expect(parseSSEToOpenAIResponse(legacy, "fallback")?.choices?.[0]?.message?.content).toBe(fragments.join(""));
      const multiline = chunks.map((chunk) => sseEvent(JSON.stringify(chunk, null, 2).split("\n"), sep, space)).join(sep + sep);
      expect(parseSSEToOpenAIResponse(multiline, "fallback")?.choices?.[0]?.message?.content).toBe(fragments.join(""));
    }),
  );

  propTest(
    "malformed JSON-looking data always throws",
    property(gen.constantFrom("{broken", "[1,", '"open', '{"choices":['), SEP, (bad, sep) => {
      expect(() => parseSSEToOpenAIResponse(`data: ${bad}`, "fallback")).toThrow("Invalid SSE data JSON");
      const valid = JSON.stringify(contentChunk("ok"));
      expect(() => parseSSEToOpenAIResponse(`data: ${valid}${sep}${sep}data: ${bad}`, "fallback")).toThrow("Invalid SSE data JSON");
    }),
  );
});

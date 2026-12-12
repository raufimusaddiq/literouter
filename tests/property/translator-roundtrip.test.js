import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { translateRequest } from "../../open-sse/translator/index.js";

const MODEL = "claude-sonnet-4-5-20250929";

function toClaude(messages, tools = []) {
  return translateRequest("openai", "claude", MODEL, structuredClone({ model: MODEL, messages, tools }));
}

function toOpenAI(messages) {
  return translateRequest("claude", "openai", MODEL, structuredClone({ model: MODEL, messages }));
}

function blocks(messages, type) {
  return messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .filter((block) => block.type === type);
}

const SEGMENT = gen.tuple(gen.constantFrom("user", "image", "assistant"), gen.int({ min: 0, max: 1 }));

function build(segments) {
  const messages = [{ role: "system", content: "sys" }];
  const ids = [];
  const results = new Map();
  let serial = 0;
  for (let i = 0; i < segments.length; i++) {
    const [kind, extra] = segments[i];
    if (kind === "user") messages.push({ role: "user", content: `u${i}` });
    if (kind === "image") {
      messages.push({ role: "user", content: [
        { type: "text", text: `look${i}` },
        { type: "image_url", image_url: { url: `data:image/png;base64,AAAA${i}` } },
      ] });
    }
    if (kind === "assistant") {
      const calls = [];
      for (let k = 0; k <= extra; k++) {
        const id = `call_${++serial}`;
        calls.push({ id, type: "function", function: { name: "read_file", arguments: `{"path":"p${serial}"}` } });
        ids.push(id);
      }
      messages.push({ role: "assistant", content: `a${i}`, tool_calls: calls });
      if (segments[i + 1]?.[0] !== "assistant") {
        for (const call of calls) {
          const text = `out ${call.id}`;
          results.set(call.id, text);
          messages.push({ role: "tool", tool_call_id: call.id, content: text });
        }
      }
    }
  }
  return { messages, ids, results };
}

describe("translator round trip keeps the tool protocol", () => {
  propTest(
    "every tool call survives OpenAI to Claude to OpenAI",
    property(gen.array(SEGMENT, { minLength: 1, maxLength: 5 }), (segments, cx) => {
      const { messages, ids, results } = build(segments);
      cx.collect(ids.length === 0 ? "no-tools" : "tools");
      if (ids.length === 0) return;

      const claude = toClaude(messages);
      const uses = blocks(claude.messages, "tool_use").map((block) => block.id);
      const answered = blocks(claude.messages, "tool_result").map((block) => block.tool_use_id);
      expect(uses.slice().sort(), "claude-uses").toEqual(ids.slice().sort());
      expect(answered.slice().sort(), "claude-answers").toEqual(ids.slice().sort());

      const back = toOpenAI(claude.messages);
      const calls = back.messages.flatMap((message) => message.tool_calls || []).map((call) => call.id);
      const replied = back.messages.filter((message) => message.role === "tool").map((message) => message.tool_call_id);
      expect(calls.slice().sort(), "openai-calls").toEqual(ids.slice().sort());
      expect(replied.slice().sort(), "openai-replies").toEqual(ids.slice().sort());
      for (const message of back.messages.filter((m) => m.role === "tool")) {
        const expected = results.get(message.tool_call_id);
        if (expected !== undefined) expect(message.content, `text:${message.tool_call_id}`).toBe(expected);
      }
    }),
  );

  propTest(
    "an image part keeps its data url through the round trip",
    property(gen.array(SEGMENT, { minLength: 1, maxLength: 4 }), (segments) => {
      const { messages } = build(segments);
      const before = messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []))
        .filter((part) => part.type === "image_url").map((part) => part.image_url.url);
      if (before.length === 0) return;
      const claude = toClaude(messages);
      const back = toOpenAI(claude.messages);
      const after = back.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []))
        .filter((part) => part.type === "image_url").map((part) => part.image_url.url);
      expect(after, "images").toEqual(before);
    }),
  );

  propTest(
    "a partially answered parallel turn is repaired rather than left dangling",
    property(gen.constantFrom("first", "second", "both"), (answered) => {
      const calls = [
        { id: "call_1", type: "function", function: { name: "read_file", arguments: "{}" } },
        { id: "call_2", type: "function", function: { name: "read_file", arguments: "{}" } },
      ];
      const replies = [];
      if (answered !== "second") replies.push({ role: "tool", tool_call_id: "call_1", content: "one" });
      if (answered !== "first") replies.push({ role: "tool", tool_call_id: "call_2", content: "two" });
      const messages = [
        { role: "user", content: "go" },
        { role: "assistant", content: null, tool_calls: calls },
        ...replies,
        { role: "user", content: "next" },
      ];

      const claude = toClaude(messages);
      const uses = blocks(claude.messages, "tool_use").map((block) => block.id);
      const answers = blocks(claude.messages, "tool_result");
      expect(uses.slice().sort(), "uses").toEqual(["call_1", "call_2"]);
      expect(answers.map((block) => block.tool_use_id).sort(), "answers").toEqual(["call_1", "call_2"]);

      const text = Object.fromEntries(answers.map((block) => [block.tool_use_id, block.content]));
      if (answered !== "second") expect(text.call_1, "kept:call_1").toBe("one");
      if (answered !== "first") expect(text.call_2, "kept:call_2").toBe("two");
    }),
  );

  propTest(
    "tool result text survives verbatim",
    property(gen.string({ minLength: 0, maxLength: 40 }), (text) => {
      const messages = [
        { role: "user", content: "read it" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_x", type: "function", function: { name: "read_file", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_x", content: text },
      ];
      const back = toOpenAI(toClaude(messages).messages);
      const reply = back.messages.find((message) => message.role === "tool");
      expect(reply.content, "verbatim").toBe(text);
    }),
  );
});

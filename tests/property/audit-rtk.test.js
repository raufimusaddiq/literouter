import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { NORMALIZE_MIN_CHARS } from "../../open-sse/rtk/constants.js";
import {
  clearRtkMemo,
  compressMessages,
  normalizeToolResult,
  rtkMemoStats,
} from "../../open-sse/rtk/index.js";

const RE_ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const RE_ANSI_OSC = /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g;

function refLine(line) {
  let l = line.endsWith("\r") ? line.slice(0, -1) : line;
  const lastCr = l.lastIndexOf("\r");
  if (lastCr !== -1) l = l.slice(lastCr + 1);
  return l.trimEnd();
}

function refNormalize(text) {
  if (typeof text !== "string" || text.length < NORMALIZE_MIN_CHARS) return text;
  let out = text;
  if (out.includes("\x1b")) {
    out = out.replace(RE_ANSI_OSC, "").replace(RE_ANSI_CSI, "");
  }
  out = out.split("\n").map(refLine).join("\n");
  return out.length < text.length ? out : text;
}

const FRAGMENT = gen.oneOf(
  gen.constantFrom("abc", "  ", "\t", "\r", "\r\n", "\x1b[31m", "\x1b[0m", "\x1b]0;t\x07", "\u2028", "\u00a0", "\n", "é", ""),
  gen.string({ maxLength: 20 }),
);

function jsonResult(index) {
  return JSON.stringify({
    id: index,
    rows: Array.from({ length: 40 }, (_, k) => ({ k, v: "x".repeat(12) })),
  }, null, 2);
}

function singleToolBody(text, callId = "c1", withCall = true) {
  const messages = [{ role: "user", content: "start" }];
  if (withCall) {
    messages.push({ role: "assistant", tool_calls: [{ id: callId, function: { name: "bash", arguments: "{}" } }] });
  }
  messages.push({ role: "tool", tool_call_id: callId, content: text });
  return { messages };
}

describe("rtk historical normalization and memoization", () => {
  propTest(
    "normalizeToolResult matches the reference over mixed control text",
    property(
      gen.array(FRAGMENT, { minLength: 0, maxLength: 40 }),
      gen.string({ minLength: 0, maxLength: 160 }),
      (fragments, tail) => {
        const text = "line\n".repeat(90) + fragments.join("") + tail;
        expect(normalizeToolResult(text)).toBe(refNormalize(text));
      },
    ),
  );

  propTest(
    "short tool results pass through untouched",
    property(gen.string({ maxLength: NORMALIZE_MIN_CHARS - 1 }), (text) => {
      expect(normalizeToolResult(text)).toBe(text);
    }),
  );

  it("cold and warm compression produce identical history output", () => {
    clearRtkMemo();
    const texts = [jsonResult(1), jsonResult(2)];
    const coldA = { messages: texts.map((text, i) => ({ role: "tool", tool_call_id: `c${i}`, content: text })) };
    const coldB = { messages: texts.map((text, i) => ({ role: "tool", tool_call_id: `c${i}`, content: text })) };
    const first = compressMessages(coldA, true);
    const second = compressMessages(coldB, true);
    expect(coldA.messages).toEqual(coldB.messages);
    expect(first).toEqual(second);
  });

  it("compresses an identical historical prefix the same with a newer turn appended", () => {
    clearRtkMemo();
    const prefix = [jsonResult(1)];
    const shortBody = { messages: prefix.map((text, i) => ({ role: "tool", tool_call_id: `c${i}`, content: text })) };
    compressMessages(shortBody, true);
    clearRtkMemo();
    const longBody = {
      messages: [
        ...prefix.map((text, i) => ({ role: "tool", tool_call_id: `c${i}`, content: text })),
        { role: "user", content: "next" },
        { role: "tool", tool_call_id: "c9", content: jsonResult(9) },
      ],
    };
    compressMessages(longBody, true);
    expect(longBody.messages.slice(0, shortBody.messages.length)).toEqual(shortBody.messages);
  });

  it("reuses memo hits for duplicate texts without changing output or stats", () => {
    clearRtkMemo();
    const text = jsonResult(3);
    const body = {
      messages: [
        { role: "tool", tool_call_id: "a", content: text },
        { role: "tool", tool_call_id: "b", content: text },
      ],
    };
    const stats = compressMessages(body, true);
    expect(body.messages[0].content).toBe(body.messages[1].content);
    expect(body.messages[0].content.length).toBeLessThan(text.length);
    expect(stats.hits.length).toBe(2);
    expect(rtkMemoStats).toEqual({ hits: 1, misses: 1 });
    clearRtkMemo();
  });

  it("keeps named and unnamed tool keys isolated within one request", () => {
    clearRtkMemo();
    const text = "row 1  \r\n".repeat(80);
    const namedAlone = singleToolBody(text, "c1", true);
    const unnamedAlone = singleToolBody(text, "missing", false);
    compressMessages(namedAlone, true);
    clearRtkMemo();
    compressMessages(unnamedAlone, true);
    clearRtkMemo();
    const combined = {
      messages: [
        { role: "assistant", tool_calls: [{ id: "c1", function: { name: "bash", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: text },
        { role: "tool", tool_call_id: "missing", content: text },
      ],
    };
    compressMessages(combined, true);
    expect(combined.messages[1].content).toBe(namedAlone.messages.at(-1).content);
    expect(combined.messages[2].content).toBe(unnamedAlone.messages.at(-1).content);
    const namedWarm = singleToolBody(text, "c1", true);
    const unnamedWarm = singleToolBody(text, "missing", false);
    compressMessages(namedWarm, true);
    compressMessages(unnamedWarm, true);
    expect(namedWarm.messages.at(-1).content).toBe(namedAlone.messages.at(-1).content);
    expect(unnamedWarm.messages.at(-1).content).toBe(unnamedAlone.messages.at(-1).content);
    clearRtkMemo();
  });
});

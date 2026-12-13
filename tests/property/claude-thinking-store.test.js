import { describe, expect, it, beforeEach } from "bun:test";
import { isValidClaudeSignature } from "../../open-sse/utils/claudeSignature.js";
import {
  storeClaudeThinking,
  restoreClaudeThinking,
  rememberClaudeSignatures,
  isKnownClaudeSignature,
  clearClaudeThinkingStore,
  getClaudeThinkingStoreSize,
} from "../../open-sse/services/claudeThinkingStore.js";
import { prepareClaudeRequest } from "../../open-sse/translator/formats/claude.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { captureSignedThinking } from "../../open-sse/executors/claude.js";

function varint(n) {
  const out = [];
  let v = BigInt(n);
  while (v > 0x7fn) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

function field(num, wire, payload) {
  const tag = varint((num << 3) | wire);
  return wire === 2 ? [...tag, ...varint(payload.length), ...payload] : [...tag, ...varint(payload)];
}

function bytes(text) {
  return [...Buffer.from(text, "utf8")];
}

function caisSignature(blockKind = "thinking") {
  const channelBlock = [
    ...field(1, 0, 7),
    ...field(5, 2, bytes("inner-signature")),
    ...field(8, 2, bytes(blockKind)),
  ];
  const container = [
    ...field(1, 2, channelBlock),
    ...field(5, 2, bytes("container-signature")),
  ];
  const envelope = [...field(1, 0, 4), ...field(2, 2, container)];
  return Buffer.from(envelope).toString("base64");
}

describe("claude CAIS signature", () => {
  it("accepts a well-formed CAQS envelope", () => {
    expect(isValidClaudeSignature(caisSignature())).toBe(true);
  });

  it("rejects a tampered or unknown envelope", () => {
    expect(isValidClaudeSignature(caisSignature("tool_use"))).toBe(false);
    expect(isValidClaudeSignature(Buffer.from([0x08, 0x04, 0x12, 0x02, 0x00, 0x00]).toString("base64"))).toBe(false);
  });

  it("still validates the E form", () => {
    expect(isValidClaudeSignature("EgEA")).toBe(true);
    expect(isValidClaudeSignature("EwEA")).toBe(false);
  });
});

describe("claude thinking store", () => {
  const content = [
    { type: "thinking", thinking: "hmm", signature: "sig-1" },
    { type: "tool_use", id: "toolu_1", name: "read", input: {} },
  ];

  beforeEach(() => clearClaudeThinkingStore());

  it("round-trips within the same connection and never across connections", () => {
    expect(storeClaudeThinking({ content, provider: "claude", model: "claude-sonnet-4-5", connectionId: "conn-a" })).toBe(true);
    const own = restoreClaudeThinking({ toolUseIds: ["toolu_1"], provider: "claude", model: "claude-sonnet-4-5", connectionId: "conn-a" });
    expect(own).toEqual([{ toolUseId: "toolu_1", blocks: [{ type: "thinking", thinking: "hmm", signature: "sig-1" }] }]);
    expect(restoreClaudeThinking({ toolUseIds: ["toolu_1"], provider: "claude", model: "claude-sonnet-4-5", connectionId: "conn-b" })).toBeNull();
  });

  it("remembers issued signatures per provider, model and exact connection", () => {
    rememberClaudeSignatures({ content, provider: "claude", model: "claude-opus-5", connectionId: "conn-a" });
    expect(isKnownClaudeSignature({ signature: "sig-1", provider: "claude", model: "claude-opus-5", connectionId: "conn-a" })).toBe(true);
    expect(isKnownClaudeSignature({ signature: "sig-1", provider: "claude", model: "claude-opus-5", connectionId: "conn-b" })).toBe(false);
    expect(isKnownClaudeSignature({ signature: "sig-1", provider: "claude", model: "claude-opus-4-5", connectionId: "conn-a" })).toBe(false);
    expect(isKnownClaudeSignature({ signature: "sig-1", provider: "anthropic", model: "claude-opus-5", connectionId: "conn-a" })).toBe(false);
  });
});

function encodeEvents(events) {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

function streamed(text, chunkSize) {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.subarray(offset, offset + chunkSize));
      offset += chunkSize;
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

function thinkingEvents(model, signature) {
  return [
    { type: "message_start", message: { model } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "plan" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: signature.slice(0, 3) } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: signature.slice(3) } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "read" } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":"a"}' } },
    { type: "content_block_stop", index: 1 },
    { type: "message_stop" },
  ];
}

describe("claude signed thinking capture", () => {
  const binding = { provider: "claude", model: "claude-sonnet-4-5", connectionId: "conn-a" };

  beforeEach(() => clearClaudeThinkingStore());

  it("captures split SSE deltas without changing the client stream", async () => {
    const text = encodeEvents(thinkingEvents(binding.model, "sig-part"));
    const response = captureSignedThinking(streamed(text, 7), binding, true);
    expect(await response.text()).toBe(text);
    expect(restoreClaudeThinking({ toolUseIds: ["toolu_1"], ...binding })).toEqual([
      { toolUseId: "toolu_1", blocks: [{ type: "thinking", thinking: "plan", signature: "sig-part" }] },
    ]);
    expect(isKnownClaudeSignature({ signature: "sig-part", ...binding })).toBe(true);
    expect(isKnownClaudeSignature({ signature: "sig-part", provider: "claude", model: binding.model, connectionId: "conn-b" })).toBe(false);
  });

  it("remembers but does not store signed thinking for native Claude clients", async () => {
    const text = encodeEvents(thinkingEvents(binding.model, "native-sig"));
    const response = captureSignedThinking(streamed(text, 64), binding, false);
    await response.arrayBuffer();
    expect(restoreClaudeThinking({ toolUseIds: ["toolu_1"], ...binding })).toBeNull();
    expect(isKnownClaudeSignature({ signature: "native-sig", ...binding })).toBe(true);
  });

  it("captures a non-stream JSON response", async () => {
    const message = {
      model: binding.model,
      content: [
        { type: "thinking", thinking: "json-plan", signature: "json-sig" },
        { type: "tool_use", id: "toolu_json", name: "read", input: {} },
      ],
    };
    const text = JSON.stringify(message);
    const response = captureSignedThinking(new Response(text, { headers: { "content-type": "application/json" } }), binding, true);
    expect(await response.text()).toBe(text);
    expect(restoreClaudeThinking({ toolUseIds: ["toolu_json"], ...binding })).toEqual([
      { toolUseId: "toolu_json", blocks: [{ type: "thinking", thinking: "json-plan", signature: "json-sig" }] },
    ]);
  });

  it("drops an oversized capture while still forwarding every byte", async () => {
    const events = thinkingEvents(binding.model, "huge-sig");
    const chunk = "x".repeat(600 * 1024);
    for (let i = 0; i < 5; i++) {
      events.splice(2 + i, 0, { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: chunk } });
    }
    const text = encodeEvents(events);
    const response = captureSignedThinking(streamed(text, 65536), binding, true);
    expect((await response.text()).length).toBe(text.length);
    expect(getClaudeThinkingStoreSize()).toBe(0);
  });

  it("cancels the upstream stream when the client cancels", async () => {
    let cancelled = false;
    const source = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(encodeEvents(thinkingEvents(binding.model, "cancel-sig"))));
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = captureSignedThinking(new Response(source, { headers: { "content-type": "text/event-stream" } }), binding, true);
    const reader = response.body.getReader();
    await reader.read();
    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cancelled).toBe(true);
    expect(getClaudeThinkingStoreSize()).toBe(0);
  });
});

describe("claude request restore", () => {
  beforeEach(() => clearClaudeThinkingStore());

  it("splices stored thinking back before the tool_use it preceded", () => {
    storeClaudeThinking({
      content: [{ type: "thinking", thinking: "plan", signature: "sig-9" }, { type: "tool_use", id: "toolu_9", name: "read", input: {} }],
      provider: "claude",
      model: "claude-sonnet-4-5",
      connectionId: "conn-a",
    });
    const body = prepareClaudeRequest({
      model: "claude-sonnet-4-5",
      max_tokens: 2048,
      thinking: { type: "enabled", budget_tokens: 1024 },
      messages: [{ role: "assistant", content: [{ type: "tool_use", id: "toolu_9", name: "read", input: {} }] }],
    }, "claude", "conn-a");
    const sent = body.messages.at(-1).content;
    expect(sent[0]).toEqual({ type: "thinking", thinking: "plan", signature: "sig-9" });
    expect(sent[1].id).toBe("toolu_9");
  });

  it("passes the exact connection through request translation", () => {
    storeClaudeThinking({
      content: [{ type: "thinking", thinking: "translated", signature: "sig-t" }, { type: "tool_use", id: "toolu_t", name: "read", input: {} }],
      provider: "claude",
      model: "claude-sonnet-4-5",
      connectionId: "conn-a",
    });
    const body = translateRequest("claude", "claude", "claude-sonnet-4-5", {
      model: "claude-sonnet-4-5",
      max_tokens: 2048,
      thinking: { type: "enabled", budget_tokens: 1024 },
      messages: [
        { role: "user", content: "Read the file" },
        { role: "assistant", content: [{ type: "tool_use", id: "toolu_t", name: "read", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_t", content: "done" }] },
      ],
    }, false, null, "claude", null, [], "conn-a", "openai");
    const assistant = body.messages.find((msg) => msg.role === "assistant");
    expect(assistant.content[0].signature).toBe("sig-t");
  });
});

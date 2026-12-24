import { beforeEach, describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  clearClaudeThinkingStore,
  isKnownClaudeSignature,
  restoreClaudeThinking,
} from "../../open-sse/services/claudeThinkingStore.js";
import { captureSignedThinking } from "../../open-sse/executors/claude.js";

const binding = { provider: "claude", model: "claude-sonnet-4-5", connectionId: "conn-a" };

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
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "read" } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":"a"}' } },
    { type: "content_block_stop", index: 1 },
    { type: "message_stop" },
  ];
}

describe("claude signed thinking capture completion", () => {
  beforeEach(() => clearClaudeThinkingStore());

  it("stores nothing when the stream ends without message_stop", async () => {
    const text = encodeEvents(thinkingEvents(binding.model, "sig-truncated").slice(0, -1));
    const response = captureSignedThinking(streamed(text, 7), binding, true);
    expect(await response.text()).toBe(text);
    expect(restoreClaudeThinking({ toolUseIds: ["toolu_1"], ...binding })).toBeNull();
    expect(isKnownClaudeSignature({ signature: "sig-truncated", ...binding })).toBe(false);
  });

  it("stores nothing when the stream carries an error event", async () => {
    const events = [
      ...thinkingEvents(binding.model, "sig-error").slice(0, -1),
      { type: "error", error: { type: "overloaded_error" } },
      { type: "message_stop" },
    ];
    const text = encodeEvents(events);
    const response = captureSignedThinking(streamed(text, 64), binding, true);
    expect(await response.text()).toBe(text);
    expect(restoreClaudeThinking({ toolUseIds: ["toolu_1"], ...binding })).toBeNull();
    expect(isKnownClaudeSignature({ signature: "sig-error", ...binding })).toBe(false);
  });

  propTest(
    "truncated streams never store thinking regardless of chunk boundaries",
    property(gen.int({ min: 1, max: 128 }), async (chunkSize) => {
      clearClaudeThinkingStore();
      const text = encodeEvents(thinkingEvents(binding.model, "sig-prop").slice(0, -1));
      const response = captureSignedThinking(streamed(text, chunkSize), binding, true);
      expect(await response.text()).toBe(text);
      expect(restoreClaudeThinking({ toolUseIds: ["toolu_1"], ...binding })).toBeNull();
      expect(isKnownClaudeSignature({ signature: "sig-prop", ...binding })).toBe(false);
    }),
  );
});

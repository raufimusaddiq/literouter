import { describe, it, expect, beforeEach } from "bun:test";
import { applyCacheAnchor, clearCacheAnchorStore } from "../../open-sse/utils/cacheAnchor.js";
import { anchorClaudeCache } from "../../open-sse/translator/formats/claude.js";
import { openaiToClaudeRequest } from "../../open-sse/translator/request/openai-to-claude.js";

const sys = () => [{ type: "text", text: "system" }];
const text = (value) => ({ type: "text", text: value });
const image = (data) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });
beforeEach(() => clearCacheAnchorStore());

describe("applyCacheAnchor", () => {
  it("keeps the translator breakpoint on a cold session", () => {
    const body = {
      system: sys(),
      messages: [{ role: "user", content: [{ ...text("hello"), cache_control: { type: "ephemeral" } }] }],
    };
    applyCacheAnchor(body, { sessionId: "cold", now: 1000 });
    expect(body.messages[0].content[0].cache_control).toBeDefined();
  });

  it("sets no message breakpoint when the first block diverges", () => {
    const first = { system: sys(), messages: [{ role: "user", content: [text("a")] }] };
    applyCacheAnchor(first, { sessionId: "divergent", now: 1000 });
    const second = { system: sys(), messages: [{ role: "user", content: [text("b")] }] };
    applyCacheAnchor(second, { sessionId: "divergent", now: 2000 });
    expect(second.messages[0].content[0].cache_control).toBeUndefined();
  });

  it("anchors messages even when the system prompt changed", () => {
    const first = { system: sys(), messages: [{ role: "user", content: [text("hello")] }] };
    applyCacheAnchor(first, { sessionId: "system-change", now: 1000 });
    const second = {
      system: [{ type: "text", text: "new system" }],
      messages: [
        { role: "user", content: [text("hello")] },
        { role: "assistant", content: [text("hi")] },
      ],
    };
    applyCacheAnchor(second, { sessionId: "system-change", now: 2000 });
    expect(second.messages[1].content[0].cache_control).toBeDefined();
  });

  it("anchors on the last block shared with the previous request", () => {
    const first = { system: sys(), messages: [{ role: "user", content: [text("hello")] }] };
    applyCacheAnchor(first, { sessionId: "append", now: 1000 });

    const second = {
      system: sys(),
      messages: [
        { role: "user", content: [text("hello")] },
        { role: "assistant", content: [text("hi")] },
        { role: "user", content: [text("next")] },
      ],
    };
    applyCacheAnchor(second, { sessionId: "append", now: 2000 });

    expect(first.messages[0].content[0].cache_control).toBeUndefined();
    expect(second.messages[0].content[0].cache_control).toBeUndefined();
    expect(second.messages[2].content[0].cache_control).toBeDefined();
  });

  it("falls back to the stable prefix when early media changes", () => {
    const first = {
      system: sys(),
      messages: [{ role: "user", content: [text("preamble"), image("AAA")] }],
    };
    applyCacheAnchor(first, { sessionId: "media", now: 1000 });

    const second = {
      system: sys(),
      messages: [{ role: "user", content: [text("preamble"), image("BBB")] }],
    };
    applyCacheAnchor(second, { sessionId: "media", now: 2000 });

    expect(second.messages[0].content[0].cache_control).toBeDefined();
    expect(second.messages[0].content[1].cache_control).toBeUndefined();
  });

  it("uses the 1h ttl when the session was idle past five minutes", () => {
    const first = { system: sys(), messages: [{ role: "user", content: [text("hello")] }] };
    applyCacheAnchor(first, { sessionId: "ttl", now: 1000 });
    const second = {
      system: sys(),
      messages: [
        { role: "user", content: [text("hello")] },
        { role: "assistant", content: [text("hi")] },
      ],
    };
    applyCacheAnchor(second, { sessionId: "ttl", now: 1000 + 6 * 60 * 1000 });
    expect(second.messages[1].content[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  it("relocates changed media to the tail when enabled", () => {
    const first = {
      system: sys(),
      messages: [{ role: "user", content: [text("preamble"), image("AAA")] }],
    };
    applyCacheAnchor(first, { sessionId: "relocate", now: 1000 });

    const second = {
      system: sys(),
      messages: [
        { role: "user", content: [text("preamble"), image("BBB")] },
        { role: "assistant", content: [text("answer")] },
        { role: "user", content: [text("next")] },
      ],
    };
    applyCacheAnchor(second, { sessionId: "relocate", relocateMedia: true, now: 2000 });

    expect(second.messages[0].content).toHaveLength(1);
    expect(second.messages[2].content.at(-1).source.data).toBe("BBB");
  });
});

describe("openaiToClaudeRequest", () => {
  it("marks the first and last system blocks", () => {
    const out = openaiToClaudeRequest(
      "claude-opus-5-5",
      {
        messages: [
          { role: "system", content: "agent" },
          { role: "user", content: "hi" },
        ],
      },
      false,
      null,
      "claude",
    );
    expect(out.system.length).toBeGreaterThan(1);
    expect(out.system[0].cache_control).toBeDefined();
    expect(out.system.at(-1).cache_control).toBeDefined();
  });
});

describe("anchorClaudeCache", () => {
  it("preserves client message breakpoints", () => {
    const body = {
      system: sys(),
      messages: [
        { role: "user", content: [{ ...text("a"), cache_control: { type: "ephemeral" } }] },
        { role: "assistant", content: [text("b")] },
      ],
    };
    anchorClaudeCache(body);
    expect(body.messages[0].content[0].cache_control).toBeDefined();
  });
});

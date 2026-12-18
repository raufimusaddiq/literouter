import { describe, expect, it } from "bun:test";
import { parseUpstreamError } from "../../open-sse/utils/error.js";
import { BodyTooLargeError, GatewayTimeoutError, readBodyBounded } from "../../open-sse/utils/requestTimeouts.js";

const encoder = new TextEncoder();

function streamBody(chunks, { onCancel, keepOpen = false } = {}) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (!keepOpen) controller.close();
    },
    cancel(reason) {
      return onCancel?.(reason);
    },
  });
}

async function settledWithin(promise, ms = 250) {
  let timer;
  try {
    return await Promise.race([
      promise.then(() => null, (error) => error),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(new Error("hung")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe("readBodyBounded body boundaries", () => {
  it("preserves rejection status without reflecting oversized upstream error text", async () => {
    const result = await parseUpstreamError(new Response("x".repeat(65537), { status: 400 }));
    expect(result.statusCode).toBe(400);
    expect(result.message.length).toBeLessThan(65536);
  });
  it("returns empty text for genuinely empty bodies", async () => {
    expect(await readBodyBounded(new Response(streamBody([])))).toBe("");
    expect(await readBodyBounded(new Response(null))).toBe("");
    expect(await readBodyBounded(new Response(streamBody([""])))).toBe("");
  });

  it("throws a typed error for an oversized body and cancels upstream", async () => {
    let cancelled = null;
    const response = new Response(streamBody(["0123456789"], {
      keepOpen: true,
      onCancel: (reason) => {
        cancelled = reason;
      },
    }));

    const error = await readBodyBounded(response, { maxBytes: 4 }).then(() => null, (reason) => reason);

    expect(error).toBeInstanceOf(BodyTooLargeError);
    expect(error.code).toBe("BODY_TOO_LARGE");
    expect(error.status).toBe(502);
    expect(error.maxBytes).toBe(4);
    expect(error.message).toMatch(/limit exceeded/);
    expect(cancelled).toBe(error);
  });

  it("does not wait on a stuck tee cancellation and keeps the original rejection readable", async () => {
    const rejection = JSON.stringify({ error: { message: "tool_choice type any is not supported for this model" } });
    const underlying = streamBody([rejection], {
      onCancel: () => new Promise(() => {}),
    });
    const response = new Response(underlying, { status: 400 });
    const clone = response.clone();

    const error = await settledWithin(readBodyBounded(clone, { maxBytes: 8 }));

    expect(error).toBeInstanceOf(BodyTooLargeError);
    expect(await response.text()).toBe(rejection);
  });

  it("keeps abort and idle timeout errors classified", async () => {
    const controller = new AbortController();
    controller.abort();
    const aborted = await readBodyBounded(new Response(streamBody(["x"], { keepOpen: true })), {
      signal: controller.signal,
      idleMs: 50,
    }).then(() => null, (reason) => reason);
    expect(aborted?.name).toBe("AbortError");

    const stalled = await readBodyBounded(new Response(streamBody(["x"], {
      keepOpen: true,
      onCancel: () => new Promise(() => {}),
    })), { idleMs: 0, totalMs: 50 }).then(() => null, (reason) => reason);
    expect(stalled).toBeInstanceOf(GatewayTimeoutError);
    expect(stalled.phase).toBe("idle");
  });
});

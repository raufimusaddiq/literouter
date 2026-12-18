import { afterAll, beforeAll, describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";

import "../../open-sse/utils/proxyFetch.js";

let proxyAwareFetch;

const TARGET = "https://api.anthropic.com/v1/messages";
const PROXY_URL = "http://127.0.0.1:8888";
const PROXY = { enabled: true, url: PROXY_URL };

const calls = [];
let replies = [];

function queue(...next) {
  calls.length = 0;
  replies = next;
}

function staleError(tagged) {
  const cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
  if (tagged) return Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read"), { code: "ECONNRESET" }) });
  return Object.assign(new TypeError("fetch failed"), { cause });
}

function fatalError() {
  return Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("dns"), { code: "ENOTFOUND" }) });
}

function body(kind) {
  if (kind === "string") return "{}";
  if (kind === "query") return new URLSearchParams({ q: "1" });
  if (kind === "bytes") return new TextEncoder().encode("{}");
  if (kind === "stream") return new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("{}")); c.close(); } });
  return undefined;
}

const REPLAY_SAFE_BODIES = gen.constantFrom(
  { kind: "empty" },
  { kind: "string" },
  { kind: "query" },
);

const BODIES = gen.constantFrom(
  { kind: "empty" },
  { kind: "string" },
  { kind: "query" },
  { kind: "bytes" },
  { kind: "stream" },
);

const STALE = gen.constantFrom({ tagged: false }, { tagged: true });

const PREVIOUS_REPLAY_FLAG = process.env.FETCH_FRESH_RETRY;

beforeAll(async () => {
  process.env.FETCH_FRESH_RETRY = "on";
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const next = replies.shift();
    if (next instanceof Error) throw next;
    return new Response("{}", { status: next?.status ?? 200 });
  };
  try {
    ({ proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js?stale-socket"));
  } finally {
    globalThis.fetch = previous;
  }
});

afterAll(() => {
  if (PREVIOUS_REPLAY_FLAG === undefined) delete process.env.FETCH_FRESH_RETRY;
  else process.env.FETCH_FRESH_RETRY = PREVIOUS_REPLAY_FLAG;
  calls.length = 0;
  replies = [];
});

describe("proxy stale-socket replay stays guarded", () => {
  propTest(
    "a replay-safe proxied request that dies on a stale socket retries once through the same proxy without keep-alive",
    property(REPLAY_SAFE_BODIES, STALE, async (shape, failure) => {
      queue(staleError(failure.tagged), { status: 200 });

      const response = await proxyAwareFetch(TARGET, { method: "POST", body: body(shape.kind), headers: { "Idempotency-Key": "replay-key" } }, PROXY);

      expect(response.status, "status").toBe(200);
      expect(calls.length, "attempts").toBe(2);
      expect(calls[0].init.proxy, "first-through-proxy").toBe(PROXY_URL);
      expect(calls[1].init.proxy, "retry-through-proxy").toBe(PROXY_URL);
      expect(calls[0].init.keepalive, "first-keeps-alive").toBeUndefined();
      expect(calls[1].init.keepalive, "retry-fresh").toBe(false);
    }),
  );

  propTest(
    "streams, bytes, aborted callers and forced-fresh retries never replay",
    property(BODIES, STALE, gen.constantFrom("forceFreshSocket", "aborted"), async (shape, failure, guard) => {
      queue(staleError(failure.tagged), { status: 200 });
      const controller = new AbortController();
      if (guard === "aborted") controller.abort();
      const options = { method: "POST", body: body(shape.kind), headers: { "Idempotency-Key": "replay-key" }, signal: controller.signal };
      const policy = { ...PROXY, strictProxy: true, forceFreshSocket: guard === "forceFreshSocket" };

      const error = await proxyAwareFetch(TARGET, options, policy).then(() => null, (reason) => reason);

      expect(error, "strict-error").toBeInstanceOf(Error);
      expect(error.message, "strict-message").toContain("strictProxy=true");
      expect(calls.length, "single-attempt").toBe(1);
      expect(calls[0].init.proxy, "through-proxy").toBe(PROXY_URL);
      expect(calls[0].init.keepalive, "fresh-when-forced").toBe(guard === "forceFreshSocket" ? false : undefined);
    }),
  );

  propTest(
    "a bare non-idempotent POST never replays or falls back direct on a stale proxy failure",
    property(BODIES, STALE, async (shape, failure) => {
      queue(staleError(failure.tagged), { status: 200 });

      const error = await proxyAwareFetch(TARGET, { method: "POST", body: body(shape.kind) }, PROXY)
        .then(() => null, (reason) => reason);

      expect(error, "error").toBeInstanceOf(Error);
      expect(calls.length, "single-attempt").toBe(1);
      expect(calls[0].init.proxy, "through-proxy").toBe(PROXY_URL);
    }),
  );

  propTest(
    "a non-stale proxy failure keeps the existing direct fallback and never replays",
    property(gen.constant("fatal"), async () => {
      queue(fatalError(), { status: 200 });

      const response = await proxyAwareFetch(TARGET, { method: "POST", body: "{}" }, PROXY);

      expect(response.status, "fallback-status").toBe(200);
      expect(calls.length, "attempts").toBe(2);
      expect(calls[0].init.proxy, "first-through-proxy").toBe(PROXY_URL);
      expect(calls[1].init.proxy, "fallback-direct").toBeUndefined();
    }),
  );
});

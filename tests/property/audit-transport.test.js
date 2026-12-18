import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  GatewayTimeoutError,
  abortableSleep,
  createRequestBudget,
  createRequestSignal,
} from "../../open-sse/utils/requestTimeouts.js";

let proxyAwareFetch;
const TARGET = "https://api.anthropic.com/v1/messages";
const PROXY_URL = "http://127.0.0.1:8888";
const PROXY = { enabled: true, url: PROXY_URL };
const calls = [];
let replies = [];
const PREVIOUS_REPLAY_FLAG = process.env.FETCH_FRESH_RETRY;

function queue(...next) {
  calls.length = 0;
  replies = next;
}

function staleError() {
  const cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
  return Object.assign(new TypeError("fetch failed"), { cause });
}

beforeAll(async () => {
  process.env.FETCH_FRESH_RETRY = "on";
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const next = replies.shift();
    if (typeof next === "function") return next(url, init);
    if (next instanceof Error) throw next;
    return new Response("{}", { status: next?.status ?? 200 });
  };
  try {
    ({ proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js?audit-transport"));
  } finally {
    globalThis.fetch = previous;
  }
});

afterAll(() => {
  if (PREVIOUS_REPLAY_FLAG === undefined) delete process.env.FETCH_FRESH_RETRY;
  else process.env.FETCH_FRESH_RETRY = PREVIOUS_REPLAY_FLAG;
  queue();
});

describe("outbound request budget and deadlines", () => {
  propTest(
    "send budget never grants more sends than configured",
    property(
      gen.int({ min: 0, max: 8 }),
      gen.int({ min: 0, max: 12 }),
      (maxSends, requested) => {
        const budget = createRequestBudget({ maxSends });
        let granted = 0;
        for (let i = 0; i < requested; i++) if (budget.claim()) granted++;
        expect(granted).toBe(Math.min(maxSends, requested));
        expect(budget.sends).toBe(granted);
        expect(budget.canSend()).toBe(granted < maxSends);
      },
    ),
  );

  propTest(
    "stale replay charges the shared send budget",
    property(gen.constantFrom(1, 2), async (maxSends) => {
      queue(staleError(), { status: 200 });
      const budget = createRequestBudget({ maxSends });
      const outcome = await proxyAwareFetch(TARGET, { method: "POST", body: "{}", headers: { "Idempotency-Key": "budget-replay" } }, PROXY, budget)
        .then((response) => response, (error) => error);
      expect(calls.length, "sends").toBe(maxSends);
      expect(budget.sends, "budget-count").toBe(maxSends);
      if (maxSends === 1) expect(outcome, "budget-stops-replay").toBeInstanceOf(Error);
      else expect(outcome.status, "replayed").toBe(200);
    }),
  );

  it("a shared deadline expires and disposal removes listeners", async () => {
    const deadline = Date.now() + 25;
    const first = createRequestSignal(null, { stream: false, totalTimeoutMs: 1000, deadline });
    first.dispose();
    const second = createRequestSignal(null, { stream: false, totalTimeoutMs: 1000, deadline });
    let error = second.signal.aborted ? second.signal.reason : null;
    if (!error) {
      error = await new Promise((resolve) => {
        second.signal.addEventListener("abort", () => resolve(second.signal.reason), { once: true });
      });
    }
    expect(error, "timeout-error").toBeInstanceOf(GatewayTimeoutError);
    expect(error.phase, "phase").toBe("total");
    expect(second.timeoutError(), "timeout-report").toBe(error);
    second.dispose();
  });

  it("abort rejects an in-flight sleep", async () => {
    const controller = new AbortController();
    const pending = abortableSleep(1000, controller.signal);
    controller.abort();
    const error = await pending.then(() => null, (reason) => reason);
    expect(error?.name, "abort-error").toBe("AbortError");
  });

  it("abort prevents stale replay and non-strict direct fallback", async () => {
    queue(staleError(), { status: 200 });
    const controller = new AbortController();
    controller.abort();
    const error = await proxyAwareFetch(
      TARGET,
      { method: "POST", body: "{}", signal: controller.signal },
      { ...PROXY, strictProxy: false },
    ).then(() => null, (reason) => reason);
    expect(error, "error").toBeInstanceOf(Error);
    expect(calls.length, "single-attempt").toBe(1);
  });

  it("relay and explicit proxy paths honor abort", async () => {
    for (const [label, proxyOptions, init] of [
      ["relay", { vercelRelayUrl: "https://relay.example/fetch" }, { method: "POST", body: "{}" }],
      ["explicit-proxy", null, { method: "POST", body: "{}", proxy: PROXY_URL }],
    ]) {
      let seenSignal = null;
      queue((_url, options) => new Promise((_, reject) => {
        seenSignal = options.signal;
        const fail = () => reject(options.signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }));
        if (options.signal?.aborted) fail();
        else options.signal?.addEventListener("abort", fail, { once: true });
      }));
      const controller = new AbortController();
      const pending = proxyAwareFetch(TARGET, { ...init, signal: controller.signal }, proxyOptions)
        .then(() => null, (error) => error);
      controller.abort();
      const error = await pending;
      expect(error, `${label}-error`).toBeInstanceOf(Error);
      expect(seenSignal?.aborted, `${label}-signal`).toBe(true);
      expect(calls.length, `${label}-sends`).toBe(1);
    }
  });
});

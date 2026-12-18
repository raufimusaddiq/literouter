import { describe, expect, it } from "bun:test";
import { LOCALE_BODY_LIMIT, LOGIN_BODY_LIMIT, readJsonBody } from "../../src/server/boundedJson.js";
import { POST as setLocale } from "../../src/app/api/locale/route.js";
import { POST as login } from "../../src/app/api/auth/login/route.js";
import { setRequestContext } from "../../src/server/context.js";
import { beginAttempt } from "../../src/lib/auth/loginLimiter.js";

function fakeSignal() {
  const listeners = new Set();
  return {
    aborted: false,
    addEventListener(type, fn) {
      if (type === "abort") listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === "abort") listeners.delete(fn);
    },
    abort() {
      this.aborted = true;
      for (const fn of [...listeners]) fn();
    },
    get listenerCount() {
      return listeners.size;
    },
  };
}

function hangingStream(onCancel) {
  return new ReadableStream({
    pull() {
      return new Promise(() => {});
    },
    cancel() {
      onCancel?.();
      return new Promise(() => {});
    },
  });
}

function guard(promise, ms = 500) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("reader did not return")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

describe("bounded JSON deadline and abort", () => {
  it("returns 408 at the deadline and cancels without awaiting cancellation", async () => {
    let cancelled = false;
    const signal = fakeSignal();
    const request = { headers: new Headers(), body: hangingStream(() => { cancelled = true; }), signal };
    const result = await guard(readJsonBody(request, LOCALE_BODY_LIMIT, { deadlineMs: 5 }));
    expect(result).toEqual({ ok: false, status: 408 });
    expect(cancelled).toBe(true);
    expect(signal.listenerCount).toBe(0);
  });

  it("returns 408 on request abort and removes its listener", async () => {
    let cancelled = false;
    const signal = fakeSignal();
    const request = { headers: new Headers(), body: hangingStream(() => { cancelled = true; }), signal };
    const pending = readJsonBody(request, LOCALE_BODY_LIMIT, { deadlineMs: 10000 });
    expect(signal.listenerCount).toBe(1);
    signal.abort();
    const result = await guard(pending);
    expect(result).toEqual({ ok: false, status: 408 });
    expect(cancelled).toBe(true);
    expect(signal.listenerCount).toBe(0);
  });

  it("returns 408 for a pre-aborted request and cancels its body", async () => {
    let cancelled = false;
    const signal = fakeSignal();
    signal.abort();
    const request = { headers: new Headers(), body: hangingStream(() => { cancelled = true; }), signal };
    const result = await guard(readJsonBody(request, LOCALE_BODY_LIMIT));
    expect(result).toEqual({ ok: false, status: 408 });
    expect(cancelled).toBe(true);
    expect(signal.listenerCount).toBe(0);
  });

  it("releases the reader and listener after a successful read", async () => {
    const request = {
      headers: new Headers(),
      body: new Response(JSON.stringify({ locale: "en" })).body,
      signal: fakeSignal(),
    };
    const result = await readJsonBody(request, LOCALE_BODY_LIMIT);
    expect(result.ok).toBe(true);
    expect(request.body.locked).toBe(false);
    expect(request.signal.listenerCount).toBe(0);
  });

  it("maps a read rejection racing request abort to 408", async () => {
    const signal = fakeSignal();
    let controller;
    const body = new ReadableStream({ start(c) { controller = c; } });
    const pending = readJsonBody({ headers: new Headers(), body, signal }, LOCALE_BODY_LIMIT);
    controller.error(new Error("disconnected"));
    signal.abort();
    expect(await guard(pending)).toEqual({ ok: false, status: 408 });
    expect(body.locked).toBe(false);
    expect(signal.listenerCount).toBe(0);
  });
});

function abortedRequest(path, body, ip) {
  const controller = new AbortController();
  const request = new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    signal: controller.signal,
  });
  setRequestContext(request, { peerIp: ip, clientIp: ip, isLocal: false });
  controller.abort();
  return request;
}

describe("routes map aborted reads to 408", () => {
  it("returns 408 from the locale route without setting a cookie", async () => {
    const request = abortedRequest("/api/locale", JSON.stringify({ locale: "en" }));
    const response = await setLocale(request);
    expect(response.status).toBe(408);
    expect(await response.json()).toEqual({ error: "Request timeout" });
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("returns 408 from the login route with no-store", async () => {
    const ip = crypto.randomUUID();
    const request = abortedRequest("/api/auth/login", JSON.stringify({ password: "x" }), ip);
    const response = await login(request);
    expect(response.status).toBe(408);
    expect(await response.json()).toEqual({ error: "Request timeout" });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("keeps the login limiter before body reading", async () => {
    const ip = crypto.randomUUID();
    for (let i = 0; i < 5; i++) beginAttempt(ip);
    const request = abortedRequest("/api/auth/login", JSON.stringify({ password: "x".repeat(LOGIN_BODY_LIMIT + 1) }), ip);
    const response = await login(request);
    expect(response.status).toBe(429);
  });
});

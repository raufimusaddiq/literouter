import { describe, it, expect, beforeEach } from "bun:test";
import { vi } from "#test/vi";

let limiter;
let setRequestContext;
let buildRequestContext;

function request(headers = {}, peerIp = null) {
  const req = { headers: new Headers(headers) };
  if (peerIp !== null) setRequestContext(req, buildRequestContext(peerIp, req.headers));
  return req;
}

beforeEach(async () => {
  vi.resetModules();
  limiter = await import("../../src/lib/auth/loginLimiter.js");
  ({ setRequestContext } = await import("../../src/server/context.js"));
  ({ buildRequestContext } = await import("../../src/server/trust.js"));
});

describe("login limiter reservations", () => {
  it("locks a burst of in-flight attempts that would each have passed checkLock", () => {
    const ip = "192.0.2.7";
    const outcomes = [];
    for (let i = 0; i < 10; i++) outcomes.push(limiter.beginAttempt(ip));

    expect(limiter.checkLock(ip).locked).toBe(true);
    expect(outcomes.filter((o) => o.locked).length).toBeGreaterThan(0);
    expect(outcomes.findIndex((o) => o.locked)).toBe(5);
  });

  it("resets the window on success and reports remaining attempts on failure", () => {
    const ip = "192.0.2.8";
    expect(limiter.beginAttempt(ip).remainingBeforeLock).toBe(4);
    limiter.recordSuccess(ip);
    expect(limiter.checkLock(ip).locked).toBe(false);
    expect(limiter.beginAttempt(ip).remainingBeforeLock).toBe(4);
  });
});

describe("login limiter client IP", () => {
  it("keys on the client IP the server derived from the socket", () => {
    const ip = limiter.getClientIp(request({}, "203.0.113.6"));
    expect(ip).toBe("203.0.113.6");
  });

  it("buckets unstamped spoofed peer IPs together", () => {
    const first = limiter.getClientIp(request({ "x-9r-real-ip": "1.1.1.1" }));
    const second = limiter.getClientIp(request({ "x-9r-real-ip": "2.2.2.2" }));
    expect(first).toBe("unknown");
    expect(second).toBe("unknown");
  });
});

describe("proxy header client ip", () => {
  it("ignores X-Real-IP and X-Forwarded-For when no socket context exists", () => {
    expect(limiter.getClientIp(request({ "x-forwarded-for": "6.6.6.6, 203.0.113.9" }))).toBe("unknown");
    expect(limiter.getClientIp(request({ "x-real-ip": "198.51.100.4" }))).toBe("unknown");
  });
});

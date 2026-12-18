import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { createFixedPortProxy } from "../../src/lib/oauth/utils/server.js";

const STATE = gen.string({ minLength: 1, maxLength: 24 });

function makeProxy(expiryMs) {
  return createFixedPortProxy({
    provider: "xai",
    port: 0,
    timeoutMs: 5,
    expiryMs,
    exchange: async () => ({ accessToken: "token" }),
  });
}

describe("OAuth proxy session lifecycle", () => {
  propTest(
    "concurrent states stay isolated and clearing one leaves the other",
    property(STATE, STATE, (left, right) => {
      const proxy = makeProxy(10000);
      const first = `a-${left}`;
      const second = `b-${right}`;
      expect(proxy.registerSession({ state: first, codeVerifier: "v1", redirectUri: "http://127.0.0.1/callback" })).toBe(true);
      expect(proxy.registerSession({ state: second, codeVerifier: "v2", redirectUri: "http://127.0.0.1/callback" })).toBe(true);
      expect(proxy.getSession(first)?.codeVerifier).toBe("v1");
      expect(proxy.getSession(second)?.codeVerifier).toBe("v2");
      proxy.clearSession(first);
      expect(proxy.getSession(first)).toBeNull();
      expect(proxy.getSession(second)?.codeVerifier).toBe("v2");
      proxy.clearSession(second);
    }),
  );

  it("expires abandoned xAI sessions", async () => {
    const proxy = makeProxy(25);
    proxy.registerSession({ state: "abandoned", codeVerifier: "v", redirectUri: "http://127.0.0.1/callback" });
    expect(proxy.getSession("abandoned")).not.toBeNull();
    await Bun.sleep(80);
    expect(proxy.getSession("abandoned")).toBeNull();
  });

  it("re-registering a state cancels its old expiry without touching other flows", async () => {
    const proxy = makeProxy(120);
    proxy.registerSession({ state: "flow-a", codeVerifier: "v1", redirectUri: "http://127.0.0.1/callback" });
    proxy.registerSession({ state: "flow-b", codeVerifier: "v2", redirectUri: "http://127.0.0.1/callback" });
    await Bun.sleep(70);
    proxy.registerSession({ state: "flow-a", codeVerifier: "v3", redirectUri: "http://127.0.0.1/callback" });
    await Bun.sleep(80);
    expect(proxy.getSession("flow-b")).toBeNull();
    expect(proxy.getSession("flow-a")?.codeVerifier).toBe("v3");
    await Bun.sleep(160);
    expect(proxy.getSession("flow-a")).toBeNull();
  });
});

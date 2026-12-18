import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  cleanupNow,
  getProjectIdForConnection,
  invalidateProjectId,
  removeConnection,
} from "../../open-sse/services/projectId.js";
import antigravity from "../../src/lib/oauth/providers/antigravity.js";

const LOAD_URL = "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
const ONBOARD_URL = "https://cloudcode-pa.googleapis.com/v1internal:onboardUser";

function restoreEnv(saved) {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

describe("antigravity project onboarding", () => {
  it("onboards through proxy when loadCodeAssist is refused", async () => {
    const calls = [];
    const proxyOptions = {
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:9",
    };
    const fetchImpl = async (url, init, proxy) => {
      calls.push({ url, init, proxy });
      if (url === LOAD_URL) return new Response("forbidden", { status: 403 });
      return Response.json({
        done: true,
        response: { cloudaicompanionProject: { id: "  project-a  " } },
      });
    };

    const projectId = await getProjectIdForConnection(randomUUID(), "token-a", "antigravity", null, {
      fetchImpl,
      proxyOptions,
    });

    expect(projectId).toBe("project-a");
    expect(calls.map(({ url }) => url)).toEqual([LOAD_URL, ONBOARD_URL]);
    expect(calls.every(({ proxy }) => proxy === proxyOptions)).toBe(true);
    expect(calls[1].init.headers.Authorization).toBe("Bearer token-a");
    expect(JSON.parse(calls[1].init.body)).toMatchObject({
      tier_id: "legacy-tier",
      metadata: { ideType: 9, pluginType: 2 },
    });
  });

  it("uses the default allowed tier and bounded polling, then backs off", async () => {
    const saved = {
      ONBOARD_MAX_ATTEMPTS: process.env.ONBOARD_MAX_ATTEMPTS,
      ONBOARD_RETRY_DELAY_MS: process.env.ONBOARD_RETRY_DELAY_MS,
      ONBOARD_TIMEOUT_MS: process.env.ONBOARD_TIMEOUT_MS,
    };
    process.env.ONBOARD_MAX_ATTEMPTS = "2";
    process.env.ONBOARD_RETRY_DELAY_MS = "1";
    process.env.ONBOARD_TIMEOUT_MS = "100";
    try {
      const successCalls = [];
      const projectId = await getProjectIdForConnection(randomUUID(), "token-b", "antigravity", null, {
        fetchImpl: async (url, init) => {
          successCalls.push({ url, init });
          if (url === LOAD_URL) {
            return Response.json({ allowedTiers: [{ id: "free-tier", isDefault: true }] });
          }
          if (successCalls.filter(({ url: u }) => u === ONBOARD_URL).length === 1) {
            return Response.json({ done: false });
          }
          return Response.json({
            done: true,
            response: { cloudaicompanionProject: "project-b" },
          });
        },
      });

      expect(projectId).toBe("project-b");
      expect(successCalls.map(({ url }) => url)).toEqual([LOAD_URL, ONBOARD_URL, ONBOARD_URL]);
      expect(JSON.parse(successCalls[1].init.body).tier_id).toBe("free-tier");

      const id = randomUUID();
      let loadCalls = 0;
      let onboardCalls = 0;
      const failingFetch = async (url) => {
        if (url === LOAD_URL) {
          loadCalls += 1;
          return Response.json({});
        }
        onboardCalls += 1;
        return Response.json({ done: false });
      };

      expect(await getProjectIdForConnection(id, "token-c", "antigravity", null, { fetchImpl: failingFetch })).toBeNull();
      expect(loadCalls).toBe(1);
      expect(onboardCalls).toBe(2);

      expect(await getProjectIdForConnection(id, "token-c", "antigravity", null, { fetchImpl: failingFetch })).toBeNull();
      expect(loadCalls).toBe(1);
      expect(onboardCalls).toBe(2);

      invalidateProjectId(id);
      await getProjectIdForConnection(id, "token-c", "antigravity", null, { fetchImpl: failingFetch });
      expect(loadCalls).toBe(2);
      expect(onboardCalls).toBe(4);

      const realNow = Date.now;
      Date.now = () => realNow() + 6 * 60 * 1000;
      try {
        cleanupNow();
        await getProjectIdForConnection(id, "token-c", "antigravity", null, { fetchImpl: failingFetch });
      } finally {
        Date.now = realNow;
      }
      expect(loadCalls).toBe(3);
      expect(onboardCalls).toBe(6);
    } finally {
      restoreEnv(saved);
    }
  });

  it("deduplicates concurrent discovery and cancels without poisoning backoff", async () => {
    const id = randomUUID();
    let calls = 0;
    let markStarted;
    const started = new Promise((resolve) => {
      markStarted = resolve;
    });
    const fetchImpl = (url, init) =>
      new Promise((_, reject) => {
        calls += 1;
        markStarted();
        init.signal.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        }, { once: true });
      });

    const first = getProjectIdForConnection(id, "token-d", "antigravity", null, { fetchImpl });
    const second = getProjectIdForConnection(id, "token-d", "antigravity", null, { fetchImpl });
    await started;
    removeConnection(id);
    expect(await Promise.all([first, second])).toEqual([null, null]);
    expect(calls).toBe(1);

    let retryCalls = 0;
    const projectId = await getProjectIdForConnection(id, "token-d", "antigravity", null, {
      fetchImpl: async (url) => {
        retryCalls += 1;
        if (url === LOAD_URL) return Response.json({ cloudaicompanionProject: "project-d" });
        return Response.json({});
      },
    });
    expect(projectId).toBe("project-d");
    expect(retryCalls).toBe(1);
  });

  it("preserves gemini discovery, failure handling and onboarding shape", async () => {
    const calls = [];
    const projectId = await getProjectIdForConnection(randomUUID(), "token-e", "gemini-cli", null, {
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return Response.json({ cloudaicompanionProject: { id: "gemini-project" } });
      },
    });
    expect(projectId).toBe("gemini-project");
    expect(calls).toHaveLength(1);
    expect(calls[0].init.headers["X-Goog-Api-Client"]).toBeDefined();

    let onboardCalls = 0;
    const failed = await getProjectIdForConnection(randomUUID(), "token-e", "gemini-cli", null, {
      fetchImpl: async (url) => {
        if (url === LOAD_URL) return new Response("refused", { status: 403 });
        onboardCalls += 1;
        return Response.json({ done: true, response: { cloudaicompanionProject: "unexpected" } });
      },
    });
    expect(failed).toBeNull();
    expect(onboardCalls).toBe(0);

    const fallbackCalls = [];
    const fallback = await getProjectIdForConnection(randomUUID(), "token-e", "gemini-cli", null, {
      fetchImpl: async (url, init) => {
        fallbackCalls.push({ url, init });
        if (url === LOAD_URL) {
          return Response.json({ allowedTiers: [{ id: "gemini-tier", isDefault: true }] });
        }
        return Response.json({
          done: true,
          response: { cloudaicompanionProject: { id: "gemini-onboarded" } },
        });
      },
    });
    expect(fallback).toBe("gemini-onboarded");
    expect(JSON.parse(fallbackCalls[1].init.body)).toMatchObject({ tierId: "gemini-tier" });
  });

  it("antigravity oauth postExchange onboards when loadCodeAssist has no project", async () => {
    const previous = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => {
      const target = String(url);
      calls.push({ url: target, body: init?.body ? JSON.parse(init.body) : null });
      if (target.includes("userinfo")) return Response.json({ email: "user@example.test" });
      if (target.includes("loadCodeAssist")) return new Response("forbidden", { status: 403 });
      if (target.includes("onboardUser")) {
        return Response.json({
          done: true,
          response: { cloudaicompanionProject: { id: " oauth-project " } },
        });
      }
      throw new Error("unexpected request");
    };
    try {
      const extra = await antigravity.postExchange({ access_token: "oauth-token" });
      expect(extra.projectId).toBe("oauth-project");
      expect(extra.userInfo.email).toBe("user@example.test");
      const onboard = calls.find(({ url }) => url.includes("onboardUser"));
      expect(onboard.body).toMatchObject({ tier_id: "legacy-tier" });
    } finally {
      globalThis.fetch = previous;
    }
  });

  it("antigravity oauth onboarding stops on terminal refusals", async () => {
    const previous = globalThis.fetch;
    let onboardCalls = 0;
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes("userinfo")) return Response.json({});
      if (target.includes("loadCodeAssist")) return Response.json({});
      if (target.includes("onboardUser")) {
        onboardCalls += 1;
        return new Response("forbidden", { status: 403 });
      }
      throw new Error("unexpected request");
    };
    try {
      const extra = await antigravity.postExchange({ access_token: "oauth-token" });
      expect(extra.projectId).toBe("");
      expect(onboardCalls).toBe(1);
    } finally {
      globalThis.fetch = previous;
    }
  });
});

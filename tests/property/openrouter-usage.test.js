import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import REGISTRY from "../../open-sse/providers/registry/index.js";
import { getUsageForProvider } from "../../open-sse/services/usage.js";
import { USAGE_APIKEY_PROVIDERS } from "../../src/shared/constants/providers.js";
import { parseQuotaData } from "../../src/web/pages/dashboard/usage/components/ProviderLimits/utils.js";

async function withRelay(handler, run) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  const proxyOptions = { vercelRelayUrl: `http://127.0.0.1:${server.port}/relay` };
  try {
    return await run(proxyOptions);
  } finally {
    server.stop(true);
  }
}

describe("OpenRouter usage", () => {
  it("registers usage and API-key eligibility", () => {
    const entry = REGISTRY.find((item) => item.id === "openrouter");
    expect(entry.features).toEqual({ usage: true, usageApikey: true });
    expect(USAGE_APIKEY_PROVIDERS).toContain("openrouter");
  });

  it("requires an API key", async () => {
    const result = await getUsageForProvider({ provider: "openrouter" });
    expect(result.message).toContain("OpenRouter API key not available");
  });

  it("maps free-tier daily requests without fetching credits", async () => {
    const paths = [];
    let auth = null;
    await withRelay(
      (request) => {
        paths.push(request.headers.get("x-relay-path"));
        auth = request.headers.get("authorization");
        return Response.json({
          data: { is_free_tier: true, free_model_daily_requests: { used: 3, limit: 50 } },
        });
      },
      async (proxyOptions) => {
        const result = await getUsageForProvider({ provider: "openrouter", apiKey: "sk-or-free" }, proxyOptions);
        expect(paths).toEqual(["/api/v1/key"]);
        expect(auth).toBe("Bearer sk-or-free");
        expect(result.plan).toBe("OpenRouter");
        expect(Object.keys(result.quotas)).toEqual(["free_requests"]);
        expect(result.quotas.free_requests).toMatchObject({
          name: "Free requests",
          unit: "requests",
          used: 3,
          total: 50,
        });
        expect(result.quotas.free_requests.resetAt).toMatch(/T00:00:00\.000Z$/);
      },
    );
  });

  it("maps paid credits, budget and free requests", async () => {
    const paths = [];
    await withRelay(
      (request) => {
        const path = request.headers.get("x-relay-path");
        paths.push(path);
        if (path === "/api/v1/key") {
          return Response.json({
            data: {
              is_free_tier: false,
              effective_budget: {
                limit_usd: 10,
                spend_usd: "2.5",
                resets_at: "2027-01-01T00:00:00Z",
              },
              free_model_daily_requests: { used: "1", limit: "10" },
            },
          });
        }
        if (path === "/api/v1/credits") {
          return Response.json({ data: { total_credits: "20", total_usage: "5.25" } });
        }
        return new Response("missing", { status: 404 });
      },
      async (proxyOptions) => {
        const result = await getUsageForProvider({ provider: "openrouter", apiKey: "sk-or-paid" }, proxyOptions);
        expect(paths).toEqual(["/api/v1/key", "/api/v1/credits"]);
        expect(result.plan).toBe("OpenRouter");
        expect(result.quotas.credits).toEqual({
          name: "Credits",
          unit: "USD",
          used: 5.25,
          total: 20,
          resetAt: null,
        });
        expect(result.quotas.budget).toEqual({
          name: "Budget",
          unit: "USD",
          used: 2.5,
          total: 10,
          resetAt: new Date("2027-01-01T00:00:00Z").toISOString(),
        });
        expect(result.quotas.free_requests).toMatchObject({
          name: "Free requests",
          unit: "requests",
          used: 1,
          total: 10,
        });
      },
    );
  });

  it("keeps other quotas when the credits request fails", async () => {
    await withRelay(
      (request) => {
        if (request.headers.get("x-relay-path") === "/api/v1/key") {
          return Response.json({
            data: {
              is_free_tier: false,
              effective_budget: { limit_usd: 5, spend_usd: 1 },
            },
          });
        }
        return new Response("broken", { status: 500 });
      },
      async (proxyOptions) => {
        const result = await getUsageForProvider({ provider: "openrouter", apiKey: "sk-or-paid" }, proxyOptions);
        expect(result.quotas.credits).toBeUndefined();
        expect(result.quotas.budget).toMatchObject({ used: 1, total: 5 });
      },
    );
  });

  it("reports authentication and upstream errors", async () => {
    for (const status of [401, 403]) {
      await withRelay(
        () => new Response("denied", { status }),
        async (proxyOptions) => {
          const result = await getUsageForProvider({ provider: "openrouter", apiKey: "sk-or-bad" }, proxyOptions);
          expect(result).toEqual({
            plan: "OpenRouter",
            message: "OpenRouter authentication failed. Check the API key.",
          });
        },
      );
    }
    await withRelay(
      () => new Response("x".repeat(200), { status: 500 }),
      async (proxyOptions) => {
        const result = await getUsageForProvider({ provider: "openrouter", apiKey: "sk-or-bad" }, proxyOptions);
        expect(result.message).toBe(`OpenRouter usage API error (500): ${"x".repeat(120)}`);
      },
    );
    await withRelay(
      () => new Response("not json", { status: 200 }),
      async (proxyOptions) => {
        const result = await getUsageForProvider({ provider: "openrouter", apiKey: "sk-or-bad" }, proxyOptions);
        expect(result.message).toBe("OpenRouter usage response was not JSON.");
      },
    );
  });

  it("refuses redirects instead of following them with the key", async () => {
    await withRelay(
      () => new Response(null, { status: 302, headers: { location: "/elsewhere" } }),
      async (proxyOptions) => {
        const result = await getUsageForProvider({ provider: "openrouter", apiKey: "sk-or-key" }, proxyOptions);
        expect(result.plan).toBe("OpenRouter");
        expect(result.message).toContain("Unable to fetch OpenRouter usage right now.");
        expect(result.quotas).toEqual({});
      },
    );
  });

  it("aborts in-flight requests with the caller signal", async () => {
    let markSeen;
    const seen = new Promise((resolve) => { markSeen = resolve; });
    await withRelay(
      (request) => {
        markSeen();
        return new Promise((resolve) => {
          const done = () => resolve(new Response("{}"));
          if (request.signal.aborted) done();
          else request.signal.addEventListener("abort", done, { once: true });
        });
      },
      async (proxyOptions) => {
        const controller = new AbortController();
        const pending = getUsageForProvider(
          { provider: "openrouter", apiKey: "sk-or-abort" },
          proxyOptions,
          { signal: controller.signal },
        );
        await seen;
        controller.abort();
        await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      },
    );
  });
});

let numericServer;
let numericProxyOptions;

beforeAll(() => {
  numericServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      let spec = {};
      try { spec = JSON.parse(decodeURIComponent(token)); } catch {}
      if (request.headers.get("x-relay-path") === "/api/v1/key") {
        return Response.json({
          data: {
            is_free_tier: false,
            effective_budget: { limit_usd: spec.limitUsd, spend_usd: spec.spendUsd },
            free_model_daily_requests: { used: spec.freeUsed, limit: spec.freeLimit },
          },
        });
      }
      return Response.json({
        data: { total_credits: spec.totalCredits, total_usage: spec.totalUsage },
      });
    },
  });
  numericProxyOptions = { vercelRelayUrl: `http://127.0.0.1:${numericServer.port}/relay` };
});

afterAll(() => {
  numericServer?.stop(true);
});

const NUMERIC = gen.oneOf(
  gen.constantFrom(null, undefined, "", "abc", "NaN", "Infinity", "-Infinity", "-3", " 7 ", "12.5"),
  gen.int({ min: -100000, max: 100000 }),
);

const NAME = gen.string({ minLength: 1, maxLength: 20 });
const UNIT = gen.constantFrom("USD", "requests", "tokens", null, "");

describe("OpenRouter quota parsing", () => {
  propTest(
    "quota numbers stay finite for arbitrary upstream values",
    property(NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, async (totalCredits, totalUsage, limitUsd, spendUsd, freeUsed, freeLimit) => {
      const spec = { totalCredits, totalUsage, limitUsd, spendUsd, freeUsed, freeLimit };
      const apiKey = encodeURIComponent(JSON.stringify(spec));
      const result = await getUsageForProvider({ provider: "openrouter", apiKey }, numericProxyOptions);
      expect(Object.keys(result.quotas).sort()).toEqual(["budget", "credits", "free_requests"]);
      for (const quota of Object.values(result.quotas)) {
        expect(Number.isFinite(quota.used)).toBe(true);
        expect(Number.isFinite(quota.total)).toBe(true);
      }
    }),
  );

  propTest(
    "parseQuotaData keeps quota names and units",
    property(NAME, UNIT, gen.int({ min: 0, max: 1000 }), (name, unit, used) => {
      const parsed = parseQuotaData("openrouter", {
        quotas: { credits: { name, used, total: 100, unit } },
      });
      expect(parsed).toHaveLength(1);
      expect(parsed[0].name).toBe(name);
      expect(parsed[0].unit).toBe(unit || null);
      expect(parsed[0].used).toBe(used);
      expect(parsed[0].total).toBe(100);
    }),
  );
});

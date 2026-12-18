import { describe, expect, it } from "bun:test";
import { getModelsByProviderId } from "../../open-sse/config/providerModels.js";
import { PROVIDERS } from "../../open-sse/providers/index.js";
import { getUsageForProvider } from "../../open-sse/services/usage.js";
import { GOOGLE_AI_PLAN_USER_AGENT } from "../../open-sse/providers/registry/google-ai-plan.js";

const MODELS = getModelsByProviderId("google-ai-plan");

async function withServer(fetch, run) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  const usage = PROVIDERS["google-ai-plan"].usage;
  const original = usage.quotaBaseUrl;
  usage.quotaBaseUrl = `http://127.0.0.1:${server.port}/v1alpha/models`;
  try {
    return await run(`http://127.0.0.1:${server.port}`);
  } finally {
    usage.quotaBaseUrl = original;
    server.stop(true);
  }
}

describe("Google AI Ultra plan usage", () => {
  it("requires an access token", async () => {
    const result = await getUsageForProvider({ provider: "google-ai-plan" });
    expect(result.message).toContain("access token not available");
  });

  it("dispatches through the proxy and keeps shared allowances per model", async () => {
    const seen = [];
    const skipped = MODELS[2].id;
    await withServer(
      (request) => {
        const path = request.headers.get("x-relay-path");
        seen.push({ path, auth: request.headers.get("authorization"), ua: request.headers.get("user-agent") });
        const model = decodeURIComponent(path.split("/").pop().split(":")[0]);
        if (model === skipped) return new Response("unsupported", { status: 400 });
        return Response.json({
          quotaItems: [{ type: "tokens", remainingPercentage: 60, resetTime: "2027-01-01T00:00:00Z" }],
        });
      },
      async (base) => {
        const result = await getUsageForProvider(
          { provider: "google-ai-plan", accessToken: "token-1" },
          { vercelRelayUrl: `${base}/relay` },
        );
        const expected = MODELS.filter((model) => model.id !== skipped).map((model) => model.id).sort();
        expect(result.plan, "plan").toBe("Google AI Ultra");
        expect(Object.keys(result.quotas).sort(), "keys").toEqual(expected);
        expect(seen, "requests").toHaveLength(MODELS.length);
        for (const request of seen) {
          expect(request.path, "path").toMatch(/^\/v1alpha\/models\/[^/]+:getUsagePerUserQuota$/);
          expect(request.auth, "auth").toBe("Bearer token-1");
          expect(request.ua, "ua").toBe(GOOGLE_AI_PLAN_USER_AGENT);
        }
        for (const row of Object.values(result.quotas)) {
          expect(row.used, "used").toBe(40);
          expect(row.total, "total").toBe(100);
          expect(row.remaining, "remaining").toBe(60);
          expect(row.remainingPercentage, "remainingPercentage").toBe(60);
          expect(row.unlimited, "unlimited").toBe(false);
          expect(row.resetAt, "resetAt").toBe("2027-01-01T00:00:00.000Z");
        }
      },
    );
  });

  it("treats a missing percentage as spent and keys named buckets by type", async () => {
    const target = MODELS[0];
    await withServer(
      (request) => {
        const path = new URL(request.url).pathname;
        if (!path.includes(`/${encodeURIComponent(target.id)}:`)) return Response.json({ quotaItems: [] });
        return Response.json({
          quotaItems: [
            { type: "tokens" },
            { type: "Requests", remainingPercentage: 25, resetTime: 1800000000 },
          ],
        });
      },
      async () => {
        const result = await getUsageForProvider({ provider: "google-ai-plan", accessToken: "token-2" });
        expect(Object.keys(result.quotas).sort(), "keys").toEqual([target.id, `${target.id}:requests`].sort());
        expect(result.quotas[target.id], "tokens").toMatchObject({
          name: target.name,
          used: 100,
          total: 100,
          remaining: 0,
          remainingPercentage: 0,
        });
        expect(result.quotas[`${target.id}:requests`], "requests").toMatchObject({
          name: `${target.name} (requests)`,
          used: 75,
          total: 100,
          remaining: 25,
          remainingPercentage: 25,
          resetAt: new Date(1800000000 * 1000).toISOString(),
        });
      },
    );
  });

  it("maps authentication, eligibility and upstream failures", async () => {
    let status = 401;
    await withServer(
      () => new Response("upstream detail", { status }),
      async () => {
        const auth = await getUsageForProvider({ provider: "google-ai-plan", accessToken: "token-3" });
        expect(auth, "401").toEqual({ plan: "Google AI Ultra", message: "Google AI Ultra authentication failed. Reconnect the account." });
        status = 403;
        const eligible = await getUsageForProvider({ provider: "google-ai-plan", accessToken: "token-3" });
        expect(eligible, "403").toEqual({ plan: "Google AI Ultra", message: "This Google account doesn't have an eligible Google AI Ultra plan." });
        status = 500;
        const failed = await getUsageForProvider({ provider: "google-ai-plan", accessToken: "token-3" });
        expect(failed, "500").toEqual({ plan: "Google AI Ultra", message: "Google AI Ultra quota error (500)." });
      },
    );
  });
});

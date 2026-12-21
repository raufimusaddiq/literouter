import { describe, expect, it } from "bun:test";
import { getModelsByProviderId } from "../../open-sse/config/providerModels.js";
import { PROVIDERS } from "../../open-sse/providers/index.js";
import { getUsageForProvider } from "../../open-sse/services/usage.js";
import {
  getGoogleAiPlanUsage,
  GOOGLE_AI_PLAN_QUOTA_CONCURRENCY,
  GOOGLE_AI_PLAN_QUOTA_TIMEOUT_MS,
} from "../../open-sse/services/usage/google-ai-plan.js";

const MODELS = getModelsByProviderId("google-ai-plan");
const encoder = new TextEncoder();

async function withServer(fetchHandler, run) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: fetchHandler });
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

function guard(promise, ms = 1000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("operation hung")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function failureWithin(promise, ms = 1000) {
  return guard(promise.then(() => null, (error) => error), ms);
}

function stalledBodyResponse(chunk = '{"quotaItems":[') {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(chunk));
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function modelFromRequest(request) {
  return decodeURIComponent(new URL(request.url).pathname.split("/").pop().split(":")[0]);
}

describe("Google AI Ultra quota reliability", () => {
  it("uses a 10s end-to-end timeout including a stalled body", async () => {
    expect(GOOGLE_AI_PLAN_QUOTA_TIMEOUT_MS, "default-timeout").toBe(10000);
    let requests = 0;
    await withServer(
      () => {
        requests += 1;
        return stalledBodyResponse();
      },
      async () => {
        const started = performance.now();
        const result = await guard(
          getGoogleAiPlanUsage("token-timeout", null, null, { timeoutMs: 80 }),
          800,
        );
        const elapsed = performance.now() - started;
        expect(result, "timeout-result").toEqual({
          plan: "Google AI Ultra",
          message: "Google AI Ultra quota request failed.",
        });
        expect(elapsed, "timeout-covers-body").toBeLessThan(500);
        expect(requests, "bounded-requests").toBeLessThanOrEqual(GOOGLE_AI_PLAN_QUOTA_CONCURRENCY);
      },
    );
  });

  it("rejects external cancellation while the body is stalled", async () => {
    await withServer(
      () => stalledBodyResponse(),
      async () => {
        const controller = new AbortController();
        const pending = getUsageForProvider(
          { provider: "google-ai-plan", accessToken: "token-cancel" },
          null,
          { signal: controller.signal },
        );
        await Bun.sleep(30);
        controller.abort();
        const error = await failureWithin(pending, 500);
        expect(error?.name, "abort-name").toBe("AbortError");
      },
    );
  });

  it("bounds concurrent model requests", async () => {
    let active = 0;
    let peak = 0;
    await withServer(
      async () => {
        active += 1;
        peak = Math.max(peak, active);
        await Bun.sleep(30);
        active -= 1;
        return Response.json({
          quotaItems: [{ type: "tokens", remainingPercentage: 50 }],
        });
      },
      async () => {
        const result = await guard(
          getUsageForProvider({ provider: "google-ai-plan", accessToken: "token-bound" }),
          2000,
        );
        expect(Object.keys(result.quotas || {}), "all-models").toHaveLength(MODELS.length);
        expect(peak, "peak-concurrency").toBeLessThanOrEqual(GOOGLE_AI_PLAN_QUOTA_CONCURRENCY);
      },
    );
  });

  it("keeps successful model quotas when another model body stalls", async () => {
    const stalled = MODELS[0].id;
    await withServer(
      (request) => {
        if (modelFromRequest(request) === stalled) return stalledBodyResponse();
        return Response.json({
          quotaItems: [{ type: "tokens", remainingPercentage: 75 }],
        });
      },
      async () => {
        const result = await guard(
          getGoogleAiPlanUsage("token-partial", null, null, { timeoutMs: 80 }),
          800,
        );
        expect(result.plan, "plan").toBe("Google AI Ultra");
        expect(Object.keys(result.quotas || {}).sort(), "partial-keys").toEqual(
          MODELS.slice(1).map((model) => model.id).sort(),
        );
        for (const row of Object.values(result.quotas)) {
          expect(row.remainingPercentage, "partial-value").toBe(75);
        }
      },
    );
  });
});

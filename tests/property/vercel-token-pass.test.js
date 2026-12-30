import { describe, expect, it } from "bun:test";
import DefaultExecutor from "../../open-sse/executors/default.js";
import { PROVIDER_MODELS } from "../../open-sse/providers/index.js";
import { parseModel } from "../../open-sse/services/model.js";
import { getTokenPassUsage } from "../../open-sse/services/usage/misc.js";
import { getRemainingPercentage, parseQuotaData } from "../../src/web/pages/dashboard/usage/components/ProviderLimits/utils.js";

describe("Vercel Token Pass", () => {
  it("preserves nested model IDs and pins only dedicated requests", () => {
    const models = PROVIDER_MODELS["token-pass"];
    expect(models).toHaveLength(9);
    for (const { id } of models) {
      expect(parseModel(`token-pass/${id}`)).toMatchObject({ provider: "vercel-token-pass", model: id });
    }
    const model = "zai/glm-5.4";
    const body = { model, messages: [], providerOptions: { gateway: { order: ["zai"] } } };
    const pinned = new DefaultExecutor("vercel-token-pass").transformRequest(model, body, true, {});
    expect(pinned.providerOptions.gateway).toEqual({ only: ["token-pass"] });
    const regular = new DefaultExecutor("vercel-ai-gateway").transformRequest(model, body, false, {});
    expect(regular.providerOptions.gateway).toEqual({ order: ["zai"] });
  });

  it("reports percentages separately from dollar balances and retains both resets", () => {
    const monthly = "2027-01-01T00:00:00Z";
    const hourly = "2026-12-31T12:00:00Z";
    const usage = getTokenPassUsage({
      remaining: "7.5", resets_at: monthly,
      window: { limit: "2", used: "1.5", resets_at: hourly },
    });
    for (const provider of ["vercel-token-pass", "vercel-ai-gateway"]) {
      const rows = parseQuotaData(provider, usage);
      expect(rows.map(getRemainingPercentage)).toEqual([75, 25]);
      expect(rows.map(row => row.resetAt)).toEqual([monthly, hourly]);
    }
  });

  it("distinguishes exhausted, unavailable, and absent passes without inventing a Plus limit", () => {
    const usage = getTokenPassUsage({ remaining: "0", window: null });
    expect(parseQuotaData("vercel-token-pass", usage)).toMatchObject([{ isCreditBalance: true, total: 0 }]);
    expect(getTokenPassUsage({ remaining: null }).quotas).toEqual({});
    expect(getTokenPassUsage(null).message).toContain("No active");
    const idle = getTokenPassUsage({ remaining: null, window: { limit: "2", used: "0", resets_at: null } });
    expect(idle.quotas["Token Pass (5h)"]).toMatchObject({ used: 0, resetAt: null });
  });
});

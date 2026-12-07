import { describe, expect, it } from "bun:test";
import { vi } from "#test/vi";

import openkodo from "../../open-sse/providers/registry/openkodo.js";
import { PROVIDERS, PROVIDER_MODELS } from "../../open-sse/providers/index.js";
import { getDefaultModel } from "../../open-sse/config/providerModels.js";
import { resolveTransport } from "../../open-sse/services/provider.js";
import { parseModel, resolveProviderAlias } from "../../open-sse/services/model.js";
import { getUsageForProvider } from "../../open-sse/services/usage.js";
import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: vi.fn(),
}));

describe("openkodo registry entry", () => {
  it("maps the three OpenKodo wires onto the transport lanes", () => {
    expect(PROVIDERS.openkodo.transports.map((t) => t.format))
      .toEqual(["openai", "claude", "openai-responses"]);
    expect(resolveTransport("openkodo", "openai").baseUrl).toBe("https://api.openkodo.dev/v1/chat/completions");
    expect(resolveTransport("openkodo", "claude").baseUrl).toBe("https://api.openkodo.dev/v1/messages");
    expect(resolveTransport("openkodo", "openai-responses").baseUrl).toBe("https://api.openkodo.dev/v1/responses");
    expect(resolveTransport("openkodo", "claude").auth.header).toBe("x-api-key");
  });

  it("validates keys and fetches models from the live catalog", () => {
    expect(openkodo.transport.validateUrl).toBe("https://api.openkodo.dev/v1/models");
    expect(openkodo.modelsFetcher).toEqual({ url: "https://api.openkodo.dev/v1/models", type: "openai" });
  });

  it("routes the ok alias", () => {
    expect(resolveProviderAlias("ok")).toBe("openkodo");
    expect(parseModel("ok/glm-5.3")).toEqual({
      provider: "openkodo",
      model: "glm-5.3",
      isAlias: false,
      providerAlias: "ok",
    });
  });

  it("seeds the chat catalogue and passes the rest through", () => {
    const ids = openkodo.models.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(PROVIDER_MODELS.openkodo.length).toBe(ids.length);
    expect(getDefaultModel("openkodo")).toBe("deepseek-v4.1-flash-1017");
    expect(ids).toContain("MiniMax-M4");
    expect(openkodo.passthroughModels).toBe(true);
  });

  it("maps plugin usage onto plan, 5-hour and 7-day quota rows", async () => {
    proxyAwareFetch.mockResolvedValue({
      status: 200,
      ok: true,
      json: async () => ({
        plan: "Go",
        credits_included_micros: 1000,
        credits_remaining_micros: 400,
        cost_5h_micros: 100,
        credits_per_5h_micros: 500,
        cost_7d_micros: 300,
        credits_per_week_micros: 1000,
        resets_5h_at: "2026-12-07T10:00:00Z",
        resets_7d_at: "2026-12-10T10:00:00Z",
        period_end: "2026-12-30T10:00:00Z",
      }),
    });
    const usage = await getUsageForProvider({ provider: "openkodo", apiKey: "ok_live_x" });
    expect(usage.plan).toBe("Go");
    expect(Object.keys(usage.quotas)).toEqual(["Plan credits", "5-hour window", "7-day window"]);
    expect(usage.quotas["Plan credits"].used).toBe(600);
    expect(usage.quotas["5-hour window"].remainingPercentage).toBe(80);
    expect(usage.quotas["5-hour window"].resetAt).toBe("2026-12-07T10:00:00.000Z");
    expect(proxyAwareFetch).toHaveBeenCalledWith(
      "https://api.openkodo.dev/api/plugin/usage",
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer ok_live_x" }) }),
      null,
    );
  });
});
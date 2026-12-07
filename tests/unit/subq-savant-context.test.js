import { afterEach, describe, expect, it } from "bun:test";
import { vi } from "#test/vi";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

const PROVIDER_ID = "openai-compatible-subq";
const SAVANT = "subq-savant-1.4";

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(async () => []),
  getCombos: vi.fn(async () => []),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));

const disabled = vi.hoisted(() => ({
  getDisabledModels: vi.fn(async () => ({})),
}));

vi.mock("@/lib/localDb", async () => ({ ...(await import("@/lib/localDb.js?actual")), ...db }));
vi.mock("@/lib/disabledModelsDb", () => disabled);

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function stubSubqCatalog() {
  db.getProviderConnections.mockResolvedValue([{
    id: "subq-connection",
    provider: PROVIDER_ID,
    isActive: true,
    apiKey: "test", providerSpecificData: { prefix: "sq", baseUrl: "https://api.subq.ai/v1" },
  }]);
  db.getCombos.mockResolvedValue([]);
  globalThis.fetch = vi.fn(async () => Response.json({
    data: [{ id: SAVANT }, { id: "subq-snap-1.3" }],
  }));
}

describe("SubQ context windows", () => {
  it.each(["sq", "vercel", "kilo", "opencode"])(
    "reports the 4M Savant 1.4 window through %s",
    (provider) => {
      expect(getCapabilitiesForModel(provider, provider === "opencode" ? "subq-savant-1.4-free" : SAVANT)).toMatchObject({
        contextWindow: 4194304,
        maxOutput: 4194304,
        vision: true,
        pdf: true,
        reasoning: true,
      });
    },
  );
});

describe("/v1/models compatible-provider listings", () => {
  it("lists the chat model but not the SubQ Snap decision model", async () => {
    stubSubqCatalog();
    disabled.getDisabledModels.mockResolvedValue({});
    const ids = (await buildModelsList(["llm"])).map((model) => model.id);
    expect(ids).toContain(`sq/${SAVANT}`);
    expect(ids).not.toContain("sq/subq-snap-1.3");
  });

  it("keeps a removed model hidden even though the upstream still returns it", async () => {
    stubSubqCatalog();
    disabled.getDisabledModels.mockResolvedValue({ [PROVIDER_ID]: [SAVANT] });
    const ids = (await buildModelsList(["llm"])).map((model) => model.id);
    expect(ids).not.toContain(`sq/${SAVANT}`);
  });
});

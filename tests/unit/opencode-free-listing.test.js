import { afterEach, describe, expect, it } from "bun:test";
import { vi } from "#test/vi";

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

describe("/v1/models OpenCode Free catalog", () => {
  it("lists only the registry models, not the live free catalog", async () => {
    db.getProviderConnections.mockResolvedValue([{
      id: "openai-connection",
      provider: "openai",
      isActive: true,
      providerSpecificData: { enabledModels: ["gpt-4o"] },
    }]);
    globalThis.fetch = vi.fn(async () => Response.json({
      models: [{ id: "mimo-v2.6-flash-free" }],
    }));

    const ids = (await buildModelsList(["llm"])).map((model) => model.id);

    expect(ids).toContain("oc/union-alpha");
    expect(ids).not.toContain("oc/mimo-v2.6-flash-free");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

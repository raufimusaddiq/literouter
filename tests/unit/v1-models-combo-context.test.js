import { describe, expect, it } from "bun:test";
import { vi } from "#test/vi";
import { setCatalogSource } from "../../open-sse/providers/capabilities.js";

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getCombos: vi.fn(),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));

const disabled = vi.hoisted(() => ({
  getDisabledModels: vi.fn(async () => ({})),
}));

vi.mock("@/lib/localDb", async () => ({ ...(await import("@/lib/localDb.js?actual")), ...db }));
vi.mock("@/lib/disabledModelsDb", () => disabled);

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

const syncedLimits = { contextWindow: 180000, maxOutput: 16000 };

async function modelsWithCombo(providerId, modelId, combos) {
  db.getProviderConnections.mockResolvedValue([{
    id: 1,
    provider: providerId,
    isActive: true,
    providerSpecificData: { enabledModels: [modelId] },
  }]);
  db.getCombos.mockResolvedValue(combos);
  setCatalogSource({
    getModalities: () => null,
    getLimits: (provider, model) =>
      provider === providerId && model === modelId ? syncedLimits : null,
  });
  try {
    return await buildModelsList(["llm"]);
  } finally {
    setCatalogSource(null);
  }
}

describe("/v1/models combo limits", () => {
  it("includes enabled IDs outside the provider's static service kinds", async () => {
    db.getProviderConnections.mockResolvedValue([{
      id: 1,
      provider: "openai",
      isActive: true,
      providerSpecificData: { enabledModels: ["text-embedding-3-small"] },
    }]);
    db.getCombos.mockResolvedValue([]);
    const models = await buildModelsList(["embedding"]);
    expect(models.map((model) => model.id)).toContain("openai/text-embedding-3-small");
  });

  it("uses the catalog gateway prefix for custom connection models", async () => {
    const modelId = "glm-5-3-flash";
    db.getProviderConnections.mockResolvedValue([{
      id: 1,
      provider: "openai-compatible-custom-node",
      isActive: true,
      providerSpecificData: { prefix: "kenari", enabledModels: [modelId] },
    }]);
    db.getCombos.mockResolvedValue([]);
    setCatalogSource({
      getModalities: () => null,
      getLimits: (provider, model) => provider === "kenari" && model === modelId ? syncedLimits : null,
    });
    try {
      const models = await buildModelsList(["llm"]);
      expect(models.find((model) => model.id === `kenari/${modelId}`)).toMatchObject({
        context_length: 180000, max_completion_tokens: 16000,
      });
    } finally {
      setCatalogSource(null);
    }
  });

  it.each([
    ["ocg", "opencode-go", "mimo-v2.5"],
    ["xmtp", "xiaomi-tokenplan", "mimo-v2.5"],
    ["ps", "poolside", "custom-model"],
    ["ds", "deepseek", "deepseek-chat"],
  ])("uses the real provider for a %p UI-alias seat", async (uiAlias, providerId, modelId) => {
    const combo = { name: "ui-alias-combo", models: [`${uiAlias}/${modelId}`] };
    const models = await modelsWithCombo(providerId, modelId, [combo]);
    const published = models.find((model) => model.id === combo.name);

    expect(published).toMatchObject({
      context_length: 180000,
      max_completion_tokens: 16000,
      limit: { context: 180000, output: 16000 },
      capabilities: { contextWindow: 180000, maxOutput: 16000 },
    });
  });

  it("publishes limit.{context,output} on a direct provider model", async () => {
    const models = await modelsWithCombo("opencode-go", "mimo-v2.5", []);
    const direct = models.find((model) => model.id === "ocg/mimo-v2.5");

    expect(direct).toMatchObject({ limit: { context: 180000, output: 16000 } });
  });

  it("ignores a trailing thinking-level override on a combo seat", async () => {
    const combo = { name: "level-combo", models: ["ocg/mimo-v2.5(max)"] };
    const models = await modelsWithCombo("opencode-go", "mimo-v2.5", [combo]);
    expect(models.find((model) => model.id === combo.name)).toMatchObject({
      context_length: 180000,
      capabilities: { contextWindow: 180000, maxOutput: 16000 },
    });
  });

  it("carries provider-scoped limits through a nested combo", async () => {
    const models = await modelsWithCombo("opencode-go", "mimo-v2.5", [
      { name: "inner-combo", models: ["ocg/mimo-v2.5"] },
      { name: "outer-combo", models: ["inner-combo"] },
    ]);
    const outer = models.find((model) => model.id === "outer-combo");

    expect(outer).toMatchObject({
      context_length: 180000,
      max_completion_tokens: 16000,
      limit: { context: 180000, output: 16000 },
      capabilities: { contextWindow: 180000, maxOutput: 16000 },
    });
  });

  it("publishes Devin CLI's 200k limit for a dv combo seat", async () => {
    const models = await modelsWithCombo("devin-cli", "gpt-5.5-high", [
      { name: "devin-combo", models: ["dv/gpt-5.5-high"] },
    ]);
    const combo = models.find((model) => model.id === "devin-combo");

    expect(combo).toMatchObject({
      context_length: 200000,
      capabilities: { contextWindow: 200000 },
    });
  });

  it("aggregates across seats: seat 2 keeps vision and the smaller context wins", async () => {
    const combo = { name: "two-seat-combo", models: ["ocg/mimo-v2.5", "anthropic/claude-sonnet-5-5"] };
    const models = await modelsWithCombo("opencode-go", "mimo-v2.5", [combo]);

    expect(models.find((model) => model.id === combo.name)).toMatchObject({
      context_length: 180000,
      max_completion_tokens: 16000,
      capabilities: { vision: true, contextWindow: 180000 },
    });
  });

  it("fans a bare seat out to the provider serving it", async () => {
    const combo = { name: "bare-combo", models: ["mimo-v2.5"] };
    const models = await modelsWithCombo("opencode-go", "mimo-v2.5", [combo]);

    expect(models.find((model) => model.id === combo.name)).toMatchObject({
      context_length: 180000,
      max_completion_tokens: 16000,
    });
  });
});

describe("/v1/models no-auth providers", () => {
  it("publishes OpenCode Free without an account", async () => {
    db.getProviderConnections.mockResolvedValue([]);
    db.getCombos.mockResolvedValue([]);
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    expect(models.map(model => model.id)).toContain("oc/union-alpha");
  });

  it.each(["oc", "opencode"])("honors disabled models under %p", async (provider) => {
    db.getProviderConnections.mockResolvedValue([]);
    db.getCombos.mockResolvedValue([]);
    disabled.getDisabledModels.mockResolvedValue({ [provider]: ["union-alpha"] });
    try {
      const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
      expect(models.map(model => model.id)).not.toContain("oc/union-alpha");
    } finally {
      disabled.getDisabledModels.mockResolvedValue({});
    }
  });
});

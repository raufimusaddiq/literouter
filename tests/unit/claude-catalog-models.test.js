import { describe, expect, it } from "bun:test";
import { vi } from "#test/vi";

const claudeConnection = (id, models) => ({
  id,
  provider: "claude",
  authType: "oauth",
  isActive: true,
  accessToken: "sk-ant-oat01-x",
  providerSpecificData: {
    claudeCatalog: { models, fetchedAt: new Date().toISOString() },
  },
});

const apiKeyConnection = {
  id: "key-conn",
  provider: "claude",
  authType: "apikey",
  isActive: true,
  apiKey: "sk-ant-api-1",
};

let activeConnections = [
  claudeConnection("conn-a", [
    { id: "claude-opus-5", name: "Claude Opus 5" },
    { id: "opus", name: "Opus", resolvedModel: "claude-opus-5" },
    { id: "claude-sonnet-5", name: "Claude Sonnet 5", contextWindow: 200000 },
  ]),
  claudeConnection("conn-b", [
    { id: "claude-opus-5", name: "Claude Opus 5" },
    { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
    { id: "claude-fable-5", name: "Claude Fable 5", hidden: true },
  ]),
];

vi.mock("@/lib/localDb", async () => ({
  ...(await import("@/lib/localDb.js?actual")),
  getProviderConnections: async (filter = {}) => {
    const list = filter.provider
      ? activeConnections.filter((c) => c.provider === filter.provider)
      : activeConnections;
    return filter.isActive === undefined ? list : list.filter((c) => c.isActive === filter.isActive);
  },
  getCombos: async () => [],
  getCustomModels: async () => [],
  getModelAliases: async () => ({}),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

const findModel = (models, id) => models.find((model) => model.id === id);

describe("claude catalog in /v1/models", () => {
  it("shows the union of the accounts' models under the claude alias", async () => {
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    expect(findModel(models, "cc/claude-opus-5")).toBeDefined();
    expect(findModel(models, "cc/claude-sonnet-5")).toBeDefined();
    expect(findModel(models, "cc/claude-haiku-5-5")).toBeDefined();
  });

  it("maps an alias row onto the canonical entry instead of listing both", async () => {
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    expect(findModel(models, "cc/opus")).toBeUndefined();
    expect(findModel(models, "cc/claude-opus-5")).toMatchObject({ owned_by: "cc" });
  });

  it("reports the context size an account reported", async () => {
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    expect(findModel(models, "cc/claude-sonnet-5").context_length).toBe(200000);
  });

  it("marks models no account lists as deprecated but keeps them usable", async () => {
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    expect(findModel(models, "cc/claude-fable-5").deprecated).toBe(true);
    expect(findModel(models, "cc/claude-haiku-4-5-20251001").deprecated).toBe(true);
    expect(findModel(models, "cc/claude-opus-5").deprecated).toBeUndefined();
  });

  it("unions the OAuth catalogs even when an API-key connection leads the provider", async () => {
    activeConnections = [apiKeyConnection, ...activeConnections];
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    expect(findModel(models, "cc/claude-opus-5")).toMatchObject({ owned_by: "cc" });
    expect(findModel(models, "cc/claude-opus-5").deprecated).toBeUndefined();
    expect(findModel(models, "cc/claude-haiku-5-5")).toBeDefined();
    activeConnections = activeConnections.slice(1);
  });
});
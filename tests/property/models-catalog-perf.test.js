import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { CATALOG_FILE, getCatalogPricing, invalidateCatalog } from "../../open-sse/providers/catalogOverride.js";
import { PROVIDER_MODELS } from "../../src/shared/constants/models.js";
import { buildModelsList } from "../../src/app/api/v1/models/route.js";
import { resolveMiniMaxModels } from "../../open-sse/services/minimaxModels.js";
import { createProviderConnection, deleteProviderConnection } from "../../src/lib/db/repos/connectionsRepo.js";

describe("catalog stat throttle", () => {
  afterEach(() => invalidateCatalog());

  it("caches catalog reads within the stat window and reloads after invalidation", () => {
    fs.mkdirSync(path.dirname(CATALOG_FILE), { recursive: true });
    fs.writeFileSync(CATALOG_FILE, JSON.stringify({
      prices: { "throttle-model:a": { input: 1, output: 2 } },
    }));
    invalidateCatalog();
    expect(getCatalogPricing("throttle-model", "a")?.input, "first-read").toBe(1);
    fs.writeFileSync(CATALOG_FILE, JSON.stringify({
      prices: { "throttle-model:a": { input: 3, output: 4 } },
    }));
    expect(getCatalogPricing("throttle-model", "a")?.input, "within-window").toBe(1);
    invalidateCatalog();
    expect(getCatalogPricing("throttle-model", "a")?.input, "after-invalidate").toBe(3);
  });
});

describe("/v1/models static kind fallback", () => {
  it("keeps a static non-LLM kind when a live model omits its type", async () => {
    const suffix = crypto.randomUUID();
    const systemId = `sys-${suffix}`;
    const chatId = `chat-${suffix}`;
    const minimaxModels = PROVIDER_MODELS.minimax || (PROVIDER_MODELS.minimax = []);
    minimaxModels.push({ id: systemId, name: systemId, kind: "systemone" });
    const connection = await createProviderConnection({
      provider: "minimax",
      authType: "apikey",
      name: `models-kind-${suffix}`,
      apiKey: `key-${suffix}`,
      providerSpecificData: {},
    });
    try {
      const live = await resolveMiniMaxModels(connection, {
        fetchImpl: async () => Response.json({ data: [{ id: systemId }, { id: chatId }] }),
      });
      expect(live.models.map((model) => model.id), "live-listed").toContain(chatId);
      const ids = (await buildModelsList(["llm"])).map((model) => model.id);
      expect(ids.some((id) => id.endsWith(`/${systemId}`)), "non-llm-hidden").toBe(false);
      expect(ids.some((id) => id.endsWith(`/${chatId}`)), "llm-listed").toBe(true);
    } finally {
      minimaxModels.pop();
      await deleteProviderConnection(connection.id);
    }
  });
});

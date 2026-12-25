import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { installCatalogSource } from "../../open-sse/providers/catalogOverride.js";
import { getCapabilitiesForModel, setCatalogSource } from "../../open-sse/providers/capabilities.js";
import { getProviderLive, invalidateLiveCatalog, listLiveCatalogModels, liveCatalogFile } from "../../open-sse/providers/liveCatalog.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { normalizeOpenKodoModels, syncLiveCatalog } from "../../src/lib/modelCatalog/liveSync.js";

const FLASH = "deepseek-v4.1-flash-1214";
const chat = (id, context, output, input = ["text"]) => ({
  id,
  name: id.toUpperCase(),
  context_length: context,
  max_output_tokens: output,
  max_completion_tokens: output,
  architecture: { input_modalities: input, output_modalities: ["text"] },
  reasoning: { supported: true, efforts: ["low", "high"] },
});

const realFetch = globalThis.fetch;
const respond = (body, status = 200) => {
  globalThis.fetch = async () => new Response(JSON.stringify(body), { status });
};
const clear = () => {
  for (const provider of ["kenari", "openkodo"]) {
    fs.rmSync(liveCatalogFile(provider), { force: true });
    invalidateLiveCatalog(provider);
  }
};

describe("OpenKodo live limits", () => {
  let previous;

  beforeEach(async () => {
    previous = globalThis.__9rCatalogSource;
    clear();
    await installCatalogSource();
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    clear();
    setCatalogSource(previous);
  });

  it("overrides the built-in limits by id and alias and leaves thinking levels alone", async () => {
    const levels = getThinkingLevels("openkodo", FLASH);
    respond({ data: [chat(FLASH, 900000, 200000, ["text", "image"]), chat("vendor/new-model", 700000, 70000)] });
    expect(await syncLiveCatalog("openkodo")).toMatchObject({ status: "updated", models: 2 });
    for (const provider of ["openkodo", "ok"]) {
      expect(getCapabilitiesForModel(provider, FLASH)).toMatchObject({ contextWindow: 900000, maxOutput: 200000, vision: true });
      expect(getCapabilitiesForModel(provider, "vendor/new-model")).toMatchObject({ contextWindow: 700000, maxOutput: 70000 });
    }
    expect(getThinkingLevels("openkodo", FLASH)).toEqual(levels);
  });

  it("does not leak limits into other providers", async () => {
    const before = getCapabilitiesForModel("opencode-go", FLASH);
    respond({ data: [chat(FLASH, 900000, 200000)] });
    await syncLiveCatalog("openkodo");
    expect(getCapabilitiesForModel("opencode-go", FLASH)).toEqual(before);
    expect(getProviderLive("kenari", FLASH)).toBeNull();
  });

  it("keeps the last good list when a refresh fails and the built-in limits without one", async () => {
    const builtIn = getCapabilitiesForModel("openkodo", FLASH);
    respond({ error: "down" }, 503);
    expect(await syncLiveCatalog("openkodo")).toBeNull();
    expect(getCapabilitiesForModel("openkodo", FLASH)).toEqual(builtIn);

    respond({ data: [chat(FLASH, 900000, 200000)] });
    await syncLiveCatalog("openkodo");
    for (const [body, status] of [[{ data: [] }, 200], [{ error: "down" }, 503]]) {
      respond(body, status);
      expect(await syncLiveCatalog("openkodo")).toBeNull();
      expect(getCapabilitiesForModel("openkodo", FLASH).maxOutput).toBe(200000);
    }
  });

  it("skips image and video models and malformed rows", () => {
    const models = normalizeOpenKodoModels({
      data: [chat("a", 1000, 100), { id: "kling-3.0", context_length: 1000000 }, null, { id: "" }, chat("b", 1000, -1), chat("c", 0, 5)],
    });
    expect(Object.keys(models)).toEqual(["a", "c"]);
    expect(models.c.contextWindow).toBeUndefined();
    expect(normalizeOpenKodoModels({ data: "x" })).toEqual({});
  });

  it("still applies Kenari limits, levels and effort suffixes", async () => {
    respond({ data: [{
      id: "kn-model", endpoints: ["chat"], context_length: 500000, max_output_tokens: 50000,
      reasoning: true, reasoning_toggle: true, supported_reasoning_levels: ["low", "high"],
    }] });
    await syncLiveCatalog("kenari");
    expect(getCapabilitiesForModel("kn", "kn-model:high")).toMatchObject({ contextWindow: 500000, maxOutput: 50000 });
    expect(getThinkingLevels("kenari", "kn-model")).toEqual(["none", "low", "high"]);
    expect(listLiveCatalogModels("openkodo")).toBeNull();
  });
});

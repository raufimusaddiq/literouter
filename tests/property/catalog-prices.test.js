import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "bun:test";
import { build } from "../../src/lib/modelCatalog/sync.js";
import { getCatalogPricing, invalidateCatalog, CATALOG_FILE } from "../../open-sse/providers/catalogOverride.js";
import { getPricingForModel, setRuntimePricing, clearRuntimePricing } from "../../open-sse/providers/pricing.js";

const entries = [{
  provider: "kenari",
  model: "muse-ember-1-1",
  contextLength: 0,
  current: { contextWindow: 200000, maxOutput: 64000 },
}];

const paid = { cost: { input: 0.0417, output: 0.1528, cache_read: 0.0014 } };
const free = { cost: { input: 0, output: 0 } };

function buildWith(models) {
  return build({ kenari: { models } }, entries).prices;
}

describe("catalog pricing keys", () => {
  it("keeps the paid rate when :free is listed first", () => {
    const prices = buildWith({ "muse-ember-1-1:free": free, "muse-ember-1-1": paid });
    expect(prices["kenari:muse-ember-1-1"].input).toBe(0.0417);
    expect(prices["kenari:muse-ember-1-1:free"].input).toBe(0);
  });

  it("keeps both when the paid rate is listed first", () => {
    const prices = buildWith({ "muse-ember-1-1": paid, "muse-ember-1-1:free": free });
    expect(prices["kenari:muse-ember-1-1"].input).toBe(0.0417);
    expect(prices["kenari:muse-ember-1-1:free"].input).toBe(0);
  });

  it("resolves the exact :free price before the base price", () => {
    fs.mkdirSync(path.dirname(CATALOG_FILE), { recursive: true });
    fs.writeFileSync(CATALOG_FILE, JSON.stringify({
      prices: {
        "kenari:muse-ember-1-1": { input: 0.0417, output: 0.1528 },
        "kenari:muse-ember-1-1:free": { input: 0, output: 0 },
      },
    }));
    invalidateCatalog();
    expect(getCatalogPricing("kenari", "muse-ember-1-1:free").input).toBe(0);
    expect(getCatalogPricing("kenari", "muse-ember-1-1").input).toBe(0.0417);
  });

  it("never bills a :free model at the base rate", () => {
    fs.mkdirSync(path.dirname(CATALOG_FILE), { recursive: true });
    fs.writeFileSync(CATALOG_FILE, JSON.stringify({
      prices: { "kenari:muse-ember-1-1": { input: 0.0417, output: 0.1528 } },
    }));
    invalidateCatalog();
    expect(getCatalogPricing("kenari", "muse-ember-1-1:free")).toBe(null);
    expect(getPricingForModel("kenari", "muse-ember-1-1:free")).toEqual({
      input: 0, output: 0, cached: 0, reasoning: 0,
    });
  });

  it("treats :max as a reasoning level, not a separate priced model", () => {
    expect(getPricingForModel("kenari", "claude-opus-4-7:max").input).toBe(5);
  });

  it("does not seed a paid base key from a free-only catalog entry", () => {
    const prices = buildWith({ "muse-ember-1-1:free": free });
    expect(prices["kenari:muse-ember-1-1:free"].input).toBe(0);
    expect(prices["kenari:muse-ember-1-1"]).toBeUndefined();
  });

  it("resolves catalog prices through provider aliases and id variants", () => {
    fs.mkdirSync(path.dirname(CATALOG_FILE), { recursive: true });
    fs.writeFileSync(CATALOG_FILE, JSON.stringify({
      prices: {
        "meta:muse-ember-1.1": { input: 0.07, output: 0.35 },
        "kenari:muse-ember-1-1": { input: 0.0833, output: 0.3056 },
      },
    }));
    invalidateCatalog();
    expect(getCatalogPricing("muse", "muse-ember-1-1").input).toBe(0.07);
    expect(getCatalogPricing("kenari", "muse-ember-1.1(high)").input).toBe(0.0833);
    expect(getCatalogPricing("kn", "muse-ember-1-1").input).toBe(0.0833);
  });
});

describe("pricing precedence in storage-backed lookups", () => {
  it("lets a positive catalog price replace a zero static placeholder", async () => {
    fs.mkdirSync(path.dirname(CATALOG_FILE), { recursive: true });
    fs.writeFileSync(CATALOG_FILE, JSON.stringify({
      prices: {
        "kenari:muse-spark-1.2": { input: 1.11, output: 4.44 },
        "kenari:muse-ember-1-1": { input: 0.0833, output: 0.3056 },
      },
    }));
    invalidateCatalog();
    const { getPricing, getPricingForModel: getStoredPricing, resetAllPricing } = await import("../../src/lib/db/repos/pricingRepo.js");
    await resetAllPricing();
    try {
      expect(await getStoredPricing("kn", "muse-ember-1.1(high)")).toMatchObject({
        input: 0.0833,
        output: 0.3056,
      });
      expect(await getStoredPricing("kenari", "muse-spark-1-2")).toMatchObject({
        input: 1.11,
        output: 4.44,
      });
      const all = await getPricing();
      expect(all.kenari["muse-spark-1-2"]).toMatchObject({ input: 1.11, output: 4.44 });
      expect(all.kenari["muse-spark-1.2"]).toBeUndefined();
      expect(all.kenari["muse-ember-1-1"]).toMatchObject({ input: 0.0833, output: 0.3056 });
    } finally {
      await resetAllPricing();
    }
  });

  it("normalizes curated and runtime rows before falling through to catalog", async () => {
    fs.mkdirSync(path.dirname(CATALOG_FILE), { recursive: true });
    fs.writeFileSync(CATALOG_FILE, JSON.stringify({
      prices: {
        "subq:subq-savant-1-4": { input: 9.99, output: 9.99 },
        "subq:subq-savant-1.4": { input: 9.99, output: 9.99 },
      },
    }));
    invalidateCatalog();
    const { getPricing, getPricingForModel: getStoredPricing, resetAllPricing } = await import("../../src/lib/db/repos/pricingRepo.js");
    await resetAllPricing();
    try {
      expect(await getStoredPricing("subq", "subq-savant-1-4")).toMatchObject({
        input: 0.10,
        output: 0.50,
      });
      setRuntimePricing("subq", { "subq-savant-1.4": { input: 0.5, output: 0.5 } });
      expect(await getStoredPricing("subq", "subq-savant-1.4(high)")).toEqual({
        input: 0.5,
        output: 0.5,
      });
      const all = await getPricing();
      expect(all.subq["subq-savant-1.4"]).toMatchObject({ input: 0.5, output: 0.5 });
    } finally {
      clearRuntimePricing("subq");
      await resetAllPricing();
    }
  });

  it("keeps runtime overlays visible in the pricing API", async () => {
    const { getPricing, resetAllPricing } = await import("../../src/lib/db/repos/pricingRepo.js");
    await resetAllPricing();
    setRuntimePricing("commandcode", {
      "stepfun/step-3.5-flash": { input: 0.5, output: 0.6 },
      "new-runtime-model": { input: 0.1, output: 0.2 },
    });
    try {
      const all = await getPricing();
      expect(all.commandcode["stepfun/Step-3.5-Flash"]).toEqual({ input: 0.5, output: 0.6 });
      expect(all.commandcode["new-runtime-model"]).toEqual({ input: 0.1, output: 0.2 });
    } finally {
      clearRuntimePricing("commandcode");
      await resetAllPricing();
    }
  });
});

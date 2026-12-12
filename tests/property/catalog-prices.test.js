import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "bun:test";
import { build } from "../../src/lib/modelCatalog/sync.js";
import { getCatalogPricing, invalidateCatalog, CATALOG_FILE } from "../../open-sse/providers/catalogOverride.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";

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
});

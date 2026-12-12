import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  MODEL_PRICING,
  PROVIDER_PRICING,
  calculateCostFromTokens,
  clearRuntimePricing,
  getPricingForModel,
  setRuntimePricing,
} from "../../open-sse/providers/pricing.js";

const M = 1_000_000;
const TOKENS = gen.int({ min: 0, max: 200_000 });
const MODEL_ENTRIES = Object.entries(MODEL_PRICING).map(([model, entry]) => ({ model, entry }));
const PROVIDER_ENTRIES = Object.entries(PROVIDER_PRICING).flatMap(([provider, table]) =>
  Object.entries(table).map(([model, entry]) => ({ provider, model, entry })));

function tokens(prompt, completion, cached, creation) {
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    cached_tokens: cached,
    cache_creation_input_tokens: creation,
  };
}

describe("pricing arithmetic", () => {
  propTest(
    "cost is finite and never negative, whatever the token mix",
    property(
      gen.constantFrom(...MODEL_ENTRIES),
      TOKENS,
      TOKENS,
      TOKENS,
      TOKENS,
      ({ model, entry }, prompt, completion, cached, creation, cx) => {
        cx.collect(completion > 0 ? "output" : "input-only");
        const cost = calculateCostFromTokens(tokens(prompt, completion, cached, creation), entry);
        expect(Number.isFinite(cost), `finite:${model}`).toBe(true);
        expect(cost >= 0, `non-negative:${model}`).toBe(true);
      },
    ),
  );

  propTest(
    "more output tokens never cost less",
    property(gen.constantFrom(...MODEL_ENTRIES), TOKENS, TOKENS, ({ model, entry }, prompt, completion) => {
      const base = calculateCostFromTokens(tokens(prompt, completion, 0, 0), entry);
      const more = calculateCostFromTokens(tokens(prompt, completion + 1, 0, 0), entry);
      expect(more >= base, `monotonic:${model}`).toBe(true);
    }),
  );

  propTest(
    "a cached read is never billed above a fresh input token",
    property(gen.constantFrom(...MODEL_ENTRIES), TOKENS, ({ model, entry }, amount) => {
      const fresh = calculateCostFromTokens(tokens(amount, 0, 0, 0), entry);
      const cached = calculateCostFromTokens(tokens(amount, 0, amount, 0), entry);
      expect(cached <= fresh + 1e-12, `cached-cheaper:${model}`).toBe(true);
    }),
  );

  propTest(
    "the long-context tier starts strictly above its threshold",
    property(gen.constantFrom("claude-haiku-5-5"), (model) => {
      const entry = getPricingForModel("anthropic", model);
      const atThreshold = calculateCostFromTokens(tokens(entry.long_context.threshold, 0, 0, 0), entry);
      const above = calculateCostFromTokens(tokens(entry.long_context.threshold + 1, 0, 0, 0), entry);
      expect(atThreshold, `at:${model}`).toBeCloseTo(entry.long_context.threshold * entry.input / M, 10);
      expect(above, `above:${model}`).toBeGreaterThan(atThreshold);
      expect(above, `tier-rate:${model}`).toBeCloseTo(entry.long_context.threshold * entry.long_context.input / M + entry.long_context.input / M, 10);
    }),
  );
});

describe("pricing lookup", () => {
  propTest(
    "every static model entry is served verbatim",
    property(gen.constantFrom(...MODEL_ENTRIES), ({ model, entry }) => {
      expect(getPricingForModel("anthropic", model), `static:${model}`).toBe(entry);
    }),
  );

  propTest(
    "every provider entry wins over the static tables",
    property(gen.constantFrom(...PROVIDER_ENTRIES), ({ provider, model, entry }) => {
      expect(getPricingForModel(provider, model), `provider:${provider}/${model}`).toBe(entry);
    }),
  );

  propTest(
    "a runtime overlay replaces the static entry and is sanitised",
    property(gen.int({ min: 0, max: 500 }), gen.int({ min: 0, max: 500 }), (input, output) => {
      setRuntimePricing("typesafe", { "jev-latest": { input, output, cached: Number.NaN, reasoning: -1 } });
      try {
        expect(getPricingForModel("typesafe", "jev-latest"), "overlay").toEqual({ input, output });
      } finally {
        clearRuntimePricing("typesafe");
      }
    }),
  );
});

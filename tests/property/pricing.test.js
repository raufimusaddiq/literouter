import { describe, expect, it } from "bun:test";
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

describe("published SubQ and Muse Ember rates", () => {
  it("prices every SubQ Savant variant at the list rate", () => {
    for (const model of ["subq-savant-1.4", "subq-savant-1.5", "subq-savant-latest"]) {
      expect(getPricingForModel("subq", model), model).toMatchObject({
        input: 0.10,
        output: 0.50,
        cached: 0.01,
        reasoning: 0.50,
      });
    }
  });

  it("keeps OpenCode's free SubQ and Muse Ember variants zero-priced", () => {
    for (const provider of ["opencode", "opencode-go"]) {
      expect(getPricingForModel(provider, "subq-savant-1.4-free"), provider).toEqual({
        input: 0,
        output: 0,
        cached: 0,
        reasoning: 0,
      });
    }
    for (const provider of ["opencode", "opencode-go"]) {
      expect(getPricingForModel(provider, "muse-ember-1.1-free"), provider).toEqual({
        input: 0,
        output: 0,
        cached: 0,
        reasoning: 0,
      });
    }
  });

  it("prices Muse Ember 1.1 and both provider id styles", () => {
    for (const [provider, model] of [["meta", "muse-ember-1.1"], ["kenari", "muse-ember-1-1"]]) {
      expect(getPricingForModel(provider, model), model).toMatchObject({
        input: 0.07,
        output: 0.35,
        cached: 0.002,
        reasoning: 0.35,
      });
    }
  });

  it("applies Meta's 200K long-context tier to Muse Ember 1.0", () => {
    for (const model of ["muse-ember-1.0", "muse-ember-1-0"]) {
      expect(getPricingForModel("meta", model).long_context, model).toMatchObject({
        threshold: 200000,
        input: 0.30,
        output: 1.50,
        cached: 0.012,
        reasoning: 1.50,
      });
    }
  });

  it("treats -free and :free variants as zero before any pattern fallback", () => {
    for (const model of ["claude-sonnet-5-5-free", "claude-sonnet-5-5-free(high)", "claude-sonnet-5-5:free"]) {
      expect(getPricingForModel("unlisted", model), model).toEqual({
        input: 0,
        output: 0,
        cached: 0,
        reasoning: 0,
      });
    }
  });

  it("strips reasoning suffixes and normalizes digit separators in lookups", () => {
    expect(getPricingForModel("meta", "muse-ember-1-1(high)")).toMatchObject({
      input: 0.07,
      output: 0.35,
    });
    expect(getPricingForModel("subq", "subq-savant-1.4(high)")).toMatchObject({
      input: 0.10,
      output: 0.50,
    });
  });
});

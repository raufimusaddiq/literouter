import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import * as shared from "../../open-sse/providers/shared.js";
import * as tokenRefresh from "../../open-sse/services/tokenRefresh.js";
import * as pricing from "../../open-sse/providers/pricing.js";
import { mergeAnthropicBeta } from "../../open-sse/providers/shared.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";

const MODULES = { shared, tokenRefresh, pricing };
const REMOVED = [
  { module: "shared", name: "selectAnthropicBeta" },
  { module: "shared", name: "wantsThinkingSummaries" },
  { module: "tokenRefresh", name: "formatProviderCredentials" },
  { module: "pricing", name: "PRICING_STAND_INS" },
];
const LIVE = [
  { module: "shared", name: "mergeAnthropicBeta" },
  { module: "shared", name: "OPENAI_COMPAT_BASE" },
  { module: "tokenRefresh", name: "getAccessToken" },
  { module: "tokenRefresh", name: "refreshTokenByProvider" },
  { module: "tokenRefresh", name: "refreshWithRetry" },
  { module: "pricing", name: "PATTERN_PRICING" },
  { module: "pricing", name: "getPricingForModel" },
  { module: "pricing", name: "calculateCostFromTokens" },
];
const FLAG = gen.constantFrom(
  "claude-code-20250219",
  "oauth-2025-04-20",
  "interleaved-thinking-2025-05-14",
  "fast-mode-2026-02-01",
);
const STAND_IN = gen.constantFrom(
  { provider: "alitp-intl", model: "auto", family: "qwen4-max" },
  { provider: "alitp-intl", model: "qwen4-max-preview", family: "qwen4-max" },
  { provider: "alitp-intl", model: "qwen3.8-max-preview", family: "qwen3.8-max" },
  { provider: "alitp-intl", model: "deepseek-v4-pro-0813", family: "deepseek-v4-pro" },
  { provider: "alitp-intl", model: "deepseek-v4.1-flash-1017", family: "deepseek-v4.1-flash" },
  { provider: "kimi", model: "k3.1-pro-highspeed", family: "k3.1-pro" },
);

describe("audit dead code removal", () => {
  propTest(
    "removed internal exports stay absent",
    property(gen.constantFrom(...REMOVED), ({ module, name }) => {
      expect(Object.hasOwn(MODULES[module], name), `${module}.${name}`).toBe(false);
    }),
  );

  propTest(
    "live exports remain available",
    property(gen.constantFrom(...LIVE), ({ module, name }) => {
      expect(MODULES[module][name], `${module}.${name}`).toBeDefined();
    }),
  );

  propTest(
    "beta header merging keeps unique flags in order",
    property(gen.array(FLAG, { maxLength: 8 }), (flags) => {
      const value = flags.join(",");
      expect(mergeAnthropicBeta(value, value)).toBe([...new Set(flags)].join(","));
    }),
  );

  propTest(
    "stand-in ids still resolve to their family rates",
    property(STAND_IN, ({ provider, model, family }) => {
      expect(getPricingForModel(provider, model), `${provider}/${model}`).toEqual(
        getPricingForModel(provider, family),
      );
    }),
  );
});

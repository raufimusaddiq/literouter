import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { canonicalizeUsage } from "../../open-sse/utils/usageTracking.js";
import { responsesUsageCounts } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";

const N = gen.int({ min: 0, max: 50_000 });

describe("cached tokens from Responses usage", () => {
  propTest(
    "Responses input_tokens_details.cached_tokens is recorded and input is not double counted",
    property(N, N, N, (input, cachedRaw, output) => {
      const cached = Math.min(input, cachedRaw);
      const usage = { input_tokens: input, input_tokens_details: { cached_tokens: cached }, output_tokens: output };
      const canonical = canonicalizeUsage(usage);
      expect(canonical.prompt_tokens).toBe(input);
      expect(canonical.cached_tokens).toBe(cached);
      expect(responsesUsageCounts(usage)).toEqual({ cacheRead: cached, cacheCreate: 0, inTokens: input, outTokens: output });
    }),
  );

  propTest(
    "Anthropic-style usage keeps adding cache reads and writes to the uncached input",
    property(N, N, N, N, (input, read, write, output) => {
      const usage = { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: output };
      expect(responsesUsageCounts(usage)).toEqual({ cacheRead: read, cacheCreate: write, inTokens: input + read + write, outTokens: output });
      const canonical = canonicalizeUsage(usage);
      expect(canonical.prompt_tokens).toBe(input + read + write);
      expect(canonical.cached_tokens).toBe(read);
    }),
  );
});

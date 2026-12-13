import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { inputCacheShare } from "../../src/lib/db/repos/usageHelpers.js";

const N = gen.int({ min: 0, max: 5_000_000 });

describe("GPT Cache share", () => {
  propTest(
    "share is cached over input, clamped to 0..1, and null without input",
    property(N, N, (cached, input) => {
      const share = inputCacheShare(cached, input);
      if (input === 0) {
        expect(share).toBeNull();
        return;
      }
      expect(share).toBeGreaterThanOrEqual(0);
      expect(share).toBeLessThanOrEqual(1);
      expect(share).toBeCloseTo(Math.min(1, cached / input), 12);
    }),
  );
});

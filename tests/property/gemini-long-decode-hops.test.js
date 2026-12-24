import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { getGeminiLongDecodeHops, wantsGeminiLongDecode } from "../../open-sse/utils/geminiLongDecode.js";

describe("Gemini long decode hop sizing", () => {
  it("allows enough buffered hops for a full Carbon reply", () => {
    expect(getGeminiLongDecodeHops("gemini", "gemini-4-carbon", { maxOutputTokens: 40000 })).toBe(32);
    expect(getGeminiLongDecodeHops("gemini", "gemini-4-carbon", { maxOutputTokens: 40000 }, true)).toBe(0);
    expect(getGeminiLongDecodeHops("gemini", "gemini-4-neon", { maxOutputTokens: 70000 })).toBe(20);
  });

  propTest(
    "never continues models without long decode",
    property(gen.constantFrom("gemini-helium", "gemini-helium-high"), gen.constantFrom(true, false), gen.constantFrom(1, 65536, 65537, 1048576), (model, stream, maxOutputTokens) => {
      expect(wantsGeminiLongDecode("antigravity", model, { maxOutputTokens }, stream)).toBe(false);
    }),
  );
});

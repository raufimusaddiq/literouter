import { describe, it, expect, beforeAll } from "bun:test";
import { useTempDataDir } from "#test/tempDataDir";
import { canonicalizeUsage } from "../../open-sse/utils/usageTracking.js";

useTempDataDir("9router-cached-e2e-", { scope: "all" });
let db;

beforeAll(async () => {
  db = await import("@/lib/db/index.js");
  await db.initDb();
});

describe("cached-token end-to-end (persist + aggregate + cost)", () => {
  it("Claude cache usage: canonical prompt is inclusive, cached persisted, cost correct", async () => {
    const canonical = canonicalizeUsage({
      prompt_tokens: 100,
      completion_tokens: 50,
      cache_read_input_tokens: 200,
      cache_creation_input_tokens: 30,
    });
    expect(canonical.prompt_tokens).toBe(330);

    await db.saveRequestUsage({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      connectionId: "c-cache",
      tokens: canonical,
      endpoint: "/v1/messages",
      status: "ok",
    });

    const stats = await db.getUsageStats("24h");
    expect(stats.totalCachedTokens).toBe(200);
    expect(stats.totalPromptTokens).toBe(330);
    expect(stats.byProvider.anthropic.cachedTokens).toBe(200);

    const expected = (100 * 3 + 200 * 0.3 + 30 * 3.75 + 50 * 15) / 1_000_000;
    const hist = (await (await import("@/lib/db/driver.js")).getAdapter()).all(`SELECT cost, tokens FROM usageHistory WHERE provider = ?`, ["anthropic"]).map((r) => ({ cost: r.cost, tokens: JSON.parse(r.tokens) }));
    expect(hist.length).toBe(1);
    expect(hist[0].cost).toBeCloseTo(expected, 12);
    expect(hist[0].tokens.cached_tokens).toBe(200);
    expect(hist[0].tokens.cache_creation_input_tokens).toBe(30);
  });

  it("OpenAI cache usage: inclusive prompt passes through, cached counted once", async () => {
    const canonical = canonicalizeUsage({
      prompt_tokens: 1000,
      completion_tokens: 200,
      cached_tokens: 600,
    });
    expect(canonical.prompt_tokens).toBe(1000);
    expect(canonical.cached_tokens).toBe(600);

    await db.saveRequestUsage({
      provider: "openai",
      model: "gpt-4o",
      connectionId: "c-oai",
      tokens: canonical,
      endpoint: "/v1/chat/completions",
      status: "ok",
    });

    const hist = (await (await import("@/lib/db/driver.js")).getAdapter()).all(`SELECT cost, tokens FROM usageHistory WHERE provider = ?`, ["openai"]).map((r) => ({ cost: r.cost, tokens: JSON.parse(r.tokens) }));
    expect(hist[0].tokens.prompt_tokens).toBe(1000);
    expect(hist[0].tokens.cached_tokens).toBe(600);
  });

  it("reports Claude-only cache efficiency next to the all-provider figure", async () => {
    const canonical = canonicalizeUsage({
      prompt_tokens: 100,
      completion_tokens: 10,
      cache_read_input_tokens: 300,
      cache_creation_input_tokens: 100,
    });
    await db.saveRequestUsage({
      provider: "claude",
      model: "claude-opus-5-5",
      connectionId: "c-claude",
      tokens: canonical,
      endpoint: "/v1/messages",
      status: "ok",
    });

    const stats = await db.getUsageStats("today");
    expect(stats.claudeCacheReadTokens).toBe(300);
    expect(stats.claudeCacheCreationTokens).toBe(100);
    expect(stats.claudeCacheEfficiency).toBeCloseTo(0.75, 10);
    expect(stats.cacheEfficiency).not.toBe(stats.claudeCacheEfficiency);
  });
});

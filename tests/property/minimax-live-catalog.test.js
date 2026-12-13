import { describe, expect, it } from "bun:test";
import { resolveMiniMaxModels } from "../../open-sse/services/minimaxModels.js";
import { build } from "../../src/lib/modelCatalog/sync.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import minimax from "../../open-sse/providers/registry/minimax.js";
import minimaxCn from "../../open-sse/providers/registry/minimax-cn.js";

const GLOBAL = {
  openai: "https://api.minimax.io/v1/models",
  anthropic: "https://api.minimax.io/anthropic/v1/models",
};
const CN = {
  openai: "https://api.minimaxi.com/v1/models",
  anthropic: "https://api.minimaxi.com/anthropic/v1/models",
};

describe("MiniMax live catalog", () => {
  it("merges both authenticated catalogs, keeps static models and isolates the cache by region and connection", async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      if (url === GLOBAL.openai) {
        return Response.json({
          object: "list",
          data: [
            { id: "MiniMax-M3.1-Flash", object: "model", created: 1789556118, owned_by: "minimax" },
            { id: "MiniMax-OpenAI-Only", object: "model", created: 1795848530, owned_by: "minimax" },
            { id: "  MiniMax-Spaced  ", object: "model", created: 1795848530, owned_by: "minimax" },
            { id: null, object: "model" },
          ],
        });
      }
      return Response.json({
        data: [
          { id: "MiniMax-M3.1-Flash", created_at: "2026-09-16T10:55:18Z", display_name: "M3.1 Flash", type: "model" },
          { id: "MiniMax-Messages-Only", display_name: "MiniMax Messages Only", type: "model" },
          { id: "MiniMax-M4", created_at: "2026-11-28T06:48:50Z", display_name: "MiniMax-M4", type: "model" },
        ],
        first_id: "MiniMax-M3.1-Flash",
        has_more: false,
        last_id: "MiniMax-M4",
      });
    };
    const connection = { provider: "minimax", apiKey: "merge-key" };
    const result = await resolveMiniMaxModels(connection, { fetchImpl });

    expect(calls.map(({ url }) => url).sort()).toEqual([GLOBAL.openai, GLOBAL.anthropic].sort());
    for (const { init } of calls) {
      expect(init.redirect).toBe("error");
      expect(init.cache).toBe("no-store");
      expect(init.signal).toBeTruthy();
    }
    expect(calls.find(({ url }) => url === GLOBAL.openai).init.headers)
      .toEqual({ Authorization: "Bearer merge-key" });
    expect(calls.find(({ url }) => url === GLOBAL.anthropic).init.headers)
      .toEqual({ "x-api-key": "merge-key", "anthropic-version": "2023-06-01" });
    expect(result.models.find(({ id }) => id === "MiniMax-M3.1-Flash"))
      .toEqual({ id: "MiniMax-M3.1-Flash", name: "M3.1 Flash" });
    expect(result.models.find(({ id }) => id === "MiniMax-M4"))
      .toEqual({ id: "MiniMax-M4", name: "MiniMax M4", targetFormat: "claude" });
    expect(result.models.find(({ id }) => id === "MiniMax-Messages-Only"))
      .toEqual({ id: "MiniMax-Messages-Only", name: "MiniMax Messages Only" });
    expect(result.models.map(({ id }) => id))
      .toEqual(expect.arrayContaining([
        "MiniMax-OpenAI-Only", "MiniMax-Messages-Only", "MiniMax-M4", "MiniMax-Spaced",
      ]));
    expect(result.models.map(({ id }) => id)).not.toContain("  MiniMax-Spaced  ");
    expect(result.models.find(({ id }) => id === "MiniMax-M4").targetFormat).toBe("claude");
    expect(JSON.stringify(result)).not.toContain("merge-key");

    await resolveMiniMaxModels(connection, { fetchImpl: async () => { throw new Error("cache miss"); } });
    expect(calls).toHaveLength(2);

    const beforeCn = calls.length;
    const cn = await resolveMiniMaxModels(
      { provider: "minimax-cn", apiKey: "merge-key" },
      { fetchImpl },
    );
    const cnCalls = calls.slice(beforeCn);
    expect(cnCalls.map(({ url }) => url).sort()).toEqual([CN.openai, CN.anthropic].sort());
    expect(cn.models.map(({ id }) => id)).toContain("MiniMax-M4");
    expect(cn.models.map(({ id }) => id)).not.toContain("MiniMax-OpenAI-Only");
  });

  it("reuses a stored connection revision but refreshes after credentials change", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return Response.json({ data: [{ id: "MiniMax-M4" }] });
    };
    const connection = { provider: "minimax", id: "revision-test", updatedAt: "2026-12-01", apiKey: "first" };
    await resolveMiniMaxModels(connection, { fetchImpl });
    await resolveMiniMaxModels({ ...connection }, { fetchImpl });
    expect(calls).toBe(2);
    await resolveMiniMaxModels({ ...connection, updatedAt: "2026-12-02", apiKey: "second" }, { fetchImpl });
    expect(calls).toBe(4);
  });

  it("only sends credentials to the fixed regional hosts", async () => {
    const urls = [];
    await resolveMiniMaxModels({
      provider: "minimax",
      apiKey: "safe-key",
      providerSpecificData: { baseUrl: "https://attacker.example/v1", modelsUrl: "https://attacker.example/models" },
    }, {
      fetchImpl: async (url) => {
        urls.push(url);
        return Response.json({ data: [{ id: "MiniMax-Safe" }] });
      },
    });
    expect(urls.sort()).toEqual([GLOBAL.openai, GLOBAL.anthropic].sort());
  });

  it("forwards the resolved connection proxy to both regional fetches", async () => {
    const proxyOptions = {
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:9",
      connectionNoProxy: "",
      strictProxy: true,
    };
    const seen = [];
    await resolveMiniMaxModels({ provider: "minimax-cn", apiKey: "proxy-key" }, {
      proxyOptions,
      fetchImpl: async (url, init, proxied) => {
        seen.push({ url, proxied });
        return Response.json({ data: [{ id: "MiniMax-Proxy" }] });
      },
    });
    expect(seen.map(({ url }) => url).sort()).toEqual([CN.openai, CN.anthropic].sort());
    for (const { proxied } of seen) expect(proxied).toBe(proxyOptions);
  });

  it("keeps the previous protocol list when only that endpoint fails on refresh", async () => {
    const realNow = Date.now;
    let clock = 1000;
    Date.now = () => clock;
    try {
      const connection = { provider: "minimax", apiKey: "stale-key" };
      await resolveMiniMaxModels(connection, {
        fetchImpl: async (url) => Response.json({
          data: [{ id: url === GLOBAL.openai ? "MiniMax-A" : "MiniMax-B" }],
        }),
      });
      clock = 701000;
      const result = await resolveMiniMaxModels(connection, {
        fetchImpl: async (url) => url === GLOBAL.openai
          ? new Response(null, { status: 503 })
          : Response.json({ data: [{ id: "MiniMax-C" }] }),
      });
      const ids = result.models.map(({ id }) => id);
      expect(ids).toEqual(expect.arrayContaining(["MiniMax-A", "MiniMax-C"]));
      expect(ids).not.toContain("MiniMax-B");
    } finally {
      Date.now = realNow;
    }
  });

  it("returns null when both endpoints fail so the caller can use the static fallback", async () => {
    expect(await resolveMiniMaxModels(
      { provider: "minimax", apiKey: "offline-key" },
      { fetchImpl: async () => new Response(null, { status: 503 }) },
    )).toBeNull();
  });
});

describe("MiniMax local catalog limits", () => {
  it("uses only MiniMax limits for live IDs and leaves registered M4 limits alone", () => {
    const entries = ["minimax", "minimax-cn"].map((provider) => ({
      provider,
      model: "MiniMax-M4",
      current: getCapabilitiesForModel(provider, "MiniMax-M4"),
    }));
    const { providers } = build({
      minimax: {
        models: {
          "MiniMax-M4": { limit: { context: 123, output: 456 } },
          "MiniMax-New": { limit: { context: 1000000, output: 524288 } },
        },
      },
      other: { models: { "MiniMax-New": { limit: { context: 200000, output: 32000 } } } },
    }, entries);

    expect(providers.minimax["minimax-new"]).toEqual({ contextWindow: 1000000, maxOutput: 524288 });
    expect(providers["minimax-cn"]["minimax-new"]).toEqual({ contextWindow: 1000000, maxOutput: 524288 });
    expect(providers.minimax["minimax-m4"]).toBeUndefined();
    expect(providers.minimax["MiniMax-M4"]).toBeUndefined();
    expect(providers["minimax-cn"]["MiniMax-M4"]).toBeUndefined();
    expect(JSON.stringify(providers)).not.toContain("456");
    expect(JSON.stringify(providers.minimax)).not.toContain("32000");
  });

  it("keeps M4 limits and accepts live model IDs on both direct registries", () => {
    for (const provider of [minimax, minimaxCn]) {
      expect(provider.passthroughModels).toBe(true);
      expect(provider.models.map(({ id }) => id)).toContain("MiniMax-M3.1-Flash");
    }
    for (const id of ["minimax", "minimax-cn"]) {
      expect(getCapabilitiesForModel(id, "MiniMax-M4")).toMatchObject({
        contextWindow: 1000000,
        maxOutput: 262144,
      });
    }
  });
});

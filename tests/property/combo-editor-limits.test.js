import { expect, it } from "bun:test";
import { setCatalogSource } from "../../open-sse/providers/capabilities.js";
import { createCombo, deleteCombo } from "../../src/lib/db/repos/combosRepo.js";
import { GET } from "../../src/app/api/combos/route.js";

it("shows the advertised limits of nested combos even for model-like names", async () => {
  const previous = globalThis.__9rCatalogSource;
  const ids = [];
  const seat = "qwen4-35b-a3b-uncensored:xhigh";
  setCatalogSource({
    getModalities: () => null,
    getLimits: () => null,
    getProviderLive: (provider, model) => provider === "kenari" && model === seat
      ? { contextWindow: 1048576, maxOutput: 131072, vision: true, reasoning: true }
      : null,
  });
  try {
    for (const [name, models] of [
      ["qwen4", ["kn/" + seat]],
      ["deepseek-v4.1-flash", ["ocg/deepseek-v4.1-flash", "ok/deepseek-v4.1-flash-1214"]],
      ["server-watcher", ["deepseek-v4.1-flash", "qwen4"]],
    ]) {
      ids.push((await createCombo({ name, models })).id);
    }
    const response = await GET(new Request("http://localhost/api/combos?caps=1"));
    const { combos } = await response.json();
    const caps = new Map(combos.map(c => [c.name, c.caps]));
    expect(caps.get("qwen4")).toMatchObject({ contextWindow: 1048576, maxOutput: 131072, vision: true, reasoning: true });
    for (const [name, maxOutput] of [["deepseek-v4.1-flash", 384000], ["server-watcher", 131072]]) {
      expect(caps.get(name)).toMatchObject({ contextWindow: 1000000, maxOutput });
    }
    const plain = await (await GET(new Request("http://localhost/api/combos"))).json();
    expect(plain.combos.find(c => c.name === "qwen4")).not.toHaveProperty("caps");
  } finally {
    setCatalogSource(previous);
    for (const id of ids.reverse()) await deleteCombo(id);
  }
});

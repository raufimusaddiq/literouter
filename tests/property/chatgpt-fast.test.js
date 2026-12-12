import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { ChatgptExecutor, parseChatgptCatalog, splitFastModel } from "../../open-sse/executors/chatgpt.js";

const SLUG = gen.constantFrom("gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna", "gpt-5.6-luna", "o-mini");
const ENTRY = gen.record({
  slug: SLUG,
  display_name: gen.constantFrom("GPT-6.3 Astra", "Sol", null),
  visibility: gen.constantFrom("list", "hide"),
  fast: gen.constantFrom(true, false),
});

describe("ChatGPT Fast models", () => {
  propTest(
    "a -fast model is the base model on the priority tier; anything else is untouched",
    property(SLUG, gen.constantFrom(true, false), (slug, fast) => {
      const requested = fast ? `${slug}-fast` : slug;
      expect(splitFastModel(requested)).toEqual({ model: slug, fast });
      const body = new ChatgptExecutor().transformRequest(requested, { model: requested, input: "hi" });
      expect(body.model).toBe(slug);
      expect(body.service_tier === "priority").toBe(fast);
    }),
  );

  propTest(
    "the catalog adds a Fast entry exactly for listed models that offer the priority tier",
    property(gen.array(ENTRY, { maxLength: 6 }), (entries) => {
      const data = {
        models: entries.map((e) => ({
          slug: e.slug,
          display_name: e.display_name,
          visibility: e.visibility,
          service_tiers: e.fast ? [{ id: "priority", name: "Fast" }] : [],
        })),
      };
      const ids = parseChatgptCatalog(data).map((m) => m.id);
      const listed = entries.filter((e) => e.visibility === "list");
      const expected = listed.flatMap((e) => (e.fast ? [e.slug, `${e.slug}-fast`] : [e.slug]));
      expect(ids).toEqual(expected);
      for (const id of ids) expect(id.endsWith("-fast-fast")).toBe(false);
    }),
  );
});

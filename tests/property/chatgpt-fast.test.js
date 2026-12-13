import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { ChatgptExecutor, parseChatgptCatalog, sessionAffinityValue, splitFastModel } from "../../open-sse/executors/chatgpt.js";
import { MODEL_PRICING, getPricingForModel } from "../../open-sse/providers/pricing.js";

const SLUG = gen.constantFrom("gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna", "gpt-5.6-luna", "o-mini");
const ENTRY = gen.record({
  slug: gen.constantFrom("gpt-6.3-astra", "gpt-6.2-sol", "o-mini", "turbo-fast"),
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
      const expected = listed.flatMap((e) => (e.fast && !e.slug.endsWith("-fast") ? [e.slug, `${e.slug}-fast`] : [e.slug]));
      expect(ids).toEqual(expected);
      for (const id of ids) expect(id.endsWith("-fast-fast")).toBe(false);
    }),
  );

  propTest(
    "a client prompt_cache_key is kept; without one the session anchors the cache",
    property(gen.constantFrom("sess-a", "sess-b", "sess-c"), gen.constantFrom("conn-1", "conn-2"), gen.constantFrom(null, "client-key"), (session, connectionId, clientKey) => {
      const executor = new ChatgptExecutor();
      const credentials = { connectionId, rawHeaders: { "x-session-id": session } };
      const body = { model: "gpt-6.3-astra", input: "hi", ...(clientKey ? { prompt_cache_key: clientKey } : {}) };
      const first = executor.transformRequest("gpt-6.3-astra", body, true, credentials);
      const again = executor.transformRequest("gpt-6.3-astra", { ...body, input: "next turn" }, true, credentials);
      if (clientKey) {
        expect(first.prompt_cache_key).toBe(clientKey);
      } else {
        expect(first.prompt_cache_key).toBe(session);
        expect(again.prompt_cache_key).toBe(first.prompt_cache_key);
      }
      expect(body.prompt_cache_key).toBe(clientKey ?? undefined);
    }),
  );

  propTest(
    "without any session signal the anchor is stable per connection",
    property(gen.constantFrom("conn-1", "conn-2", "conn-3"), (connectionId) => {
      const executor = new ChatgptExecutor();
      const a = executor.transformRequest("gpt-6.3-astra", { input: "hi" }, true, { connectionId, rawHeaders: {} });
      const b = executor.transformRequest("gpt-6.3-astra", { input: "other" }, true, { connectionId, rawHeaders: {} });
      expect(typeof a.prompt_cache_key).toBe("string");
      expect(a.prompt_cache_key.length).toBeGreaterThan(0);
      expect(b.prompt_cache_key).toBe(a.prompt_cache_key);
    }),
  );

  propTest(
    "a Fast model is priced at twice its base model, long-context threshold unchanged",
    property(gen.constantFrom(...Object.keys(MODEL_PRICING).filter((id) => id.startsWith("gpt-6"))), (base) => {
      const baseRates = getPricingForModel("chatgpt", base);
      const fastRates = getPricingForModel("chatgpt", `${base}-fast`);
      expect(fastRates).not.toBeNull();
      for (const key of ["input", "output", "cached"]) {
        if (typeof baseRates[key] === "number") expect(fastRates[key]).toBe(baseRates[key] * 2);
      }
      if (baseRates.long_context) {
        expect(fastRates.long_context.threshold).toBe(baseRates.long_context.threshold);
        expect(fastRates.long_context.input).toBe(baseRates.long_context.input * 2);
      }
    }),
  );

  propTest(
    "an unknown model has no Fast price invented for it",
    property(gen.constantFrom("not-a-model", "zz-unknown"), (id) => {
      expect(getPricingForModel("chatgpt", `${id}-fast`)).toBeNull();
    }),
  );

  propTest(
    "every request carries the session headers, matching its prompt_cache_key",
    property(gen.constantFrom("sess-a", "ses_d9561552effe", "c3d5-uuid"), gen.constantFrom(null, "client-key"), (session, clientKey) => {
      const executor = new ChatgptExecutor();
      const credentials = { connectionId: "conn-1", rawHeaders: { "x-session-id": session }, accessToken: "t" };
      const body = executor.transformRequest("gpt-6.3-astra", { input: "hi", ...(clientKey ? { prompt_cache_key: clientKey } : {}) }, true, credentials);
      const headers = executor.buildHeaders(credentials, true, null, "gpt-6.3-astra", body);
      for (const name of ["session-id", "thread-id", "x-client-request-id"]) expect(headers[name]).toBe(body.prompt_cache_key);
      expect(headers.Authorization).toBe("Bearer t");
    }),
  );

  propTest(
    "an affinity value is printable ASCII without whitespace, bounded, or absent",
    property(gen.string({ maxLength: 260 }), (raw) => {
      const value = sessionAffinityValue(raw);
      if (value === null) return;
      expect(/^[\x21-\x7e]+$/.test(value)).toBe(true);
      expect(value.length).toBeLessThanOrEqual(200);
    }),
  );
});

const TEXT = gen.constantFrom("You are Korpo.", "# Worker\nBe terse.", "", "   ");

describe("ChatGPT Plan instructions", () => {
  propTest(
    "instructions go out as the leading developer message so a growing conversation keeps its cached prefix",
    property(TEXT, gen.constantFrom(true, false), gen.constantFrom(true, false), (instructions, withTools, withInput) => {
      const input = [{ role: "user", content: [{ type: "input_text", text: "hi" }] }];
      const body = {
        model: "gpt-6.3-astra",
        instructions,
        ...(withInput ? { input } : {}),
        ...(withTools ? { tools: [{ type: "function", name: "terminal", parameters: { type: "object" } }] } : {}),
      };
      const out = new ChatgptExecutor().transformRequest("gpt-6.3-astra", body, true, { connectionId: "c", rawHeaders: {} });
      const sent = withInput ? input : [];
      expect("instructions" in out, "instructions field dropped").toBe(false);
      if (!instructions.trim() && !withInput) {
        expect(out.input, "nothing invented without input or instructions").toBeUndefined();
        return;
      }
      const toolsLead = withTools && Array.isArray(out.input) && out.input[0]?.type === "additional_tools";
      if (withTools) expect(toolsLead, "tools fold into the leading additional_tools item").toBe(true);
      const rest = toolsLead ? out.input.slice(1) : out.input;
      if (instructions.trim()) {
        expect(rest[0], "instructions lead as a developer message").toEqual({ role: "developer", content: [{ type: "input_text", text: instructions }] });
        expect(rest.slice(1), "client input follows unchanged").toEqual(sent);
      } else {
        expect(rest, "blank instructions add nothing").toEqual(sent);
      }
    }),
  );

  propTest(
    "non-string instructions are forwarded untouched",
    property(gen.constantFrom(null, 42, ["x"]), (instructions) => {
      const out = new ChatgptExecutor().transformRequest("gpt-6.3-astra", { instructions, input: "hi" }, true, { connectionId: "c", rawHeaders: {} });
      expect(out.instructions, "non-string instructions kept").toEqual(instructions);
      expect(out.input.length, "no developer message added").toBe(1);
    }),
  );
});

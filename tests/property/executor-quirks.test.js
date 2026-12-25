import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { GithubExecutor } from "../../open-sse/executors/github.js";

const NEMOTRON = "nvidia/nemotron-3.5-lightning-30b-a3b";
const LLAMA = "meta/llama-3.3-70b-instruct";
const KWARGS = gen.constantFrom(null, {}, { a: 1 }, { force_nonempty_content: false, x: "y" });

describe("NVIDIA NIM request quirks", () => {
  propTest(
    "forces non-empty content only on allowlisted models and preserves client kwargs",
    property(gen.constantFrom(NEMOTRON, LLAMA), KWARGS, (model, clientKwargs) => {
      const executor = new DefaultExecutor("nvidia");
      const request = { model, messages: [{ role: "user", content: "hi" }] };
      if (clientKwargs !== null) request.chat_template_kwargs = clientKwargs;
      const snapshot = structuredClone(request);
      const out = executor.transformRequest(model, request, true, {});
      expect(request, `immutable:${model}`).toEqual(snapshot);
      if (model === NEMOTRON) {
        expect(out.chat_template_kwargs.force_nonempty_content).toBe(true);
        for (const [key, value] of Object.entries(clientKwargs || {})) {
          if (key !== "force_nonempty_content") expect(out.chat_template_kwargs[key]).toEqual(value);
        }
      } else {
        expect(out.chat_template_kwargs).toEqual(clientKwargs === null ? undefined : clientKwargs);
      }
    }),
  );

  it("drops client_metadata without mutating the retry input", () => {
    const executor = new DefaultExecutor("nvidia");
    const request = {
      model: LLAMA,
      client_metadata: { session: "abc" },
      messages: [{ role: "user", content: "hi" }],
    };
    const snapshot = structuredClone(request);
    const out = executor.transformRequest(LLAMA, request, true, {});
    expect(out.client_metadata).toBeUndefined();
    expect(request).toEqual(snapshot);
  });
});

describe("GitHub GPT-6 completion token field", () => {
  propTest(
    "renames max_tokens to max_completion_tokens on GPT-5 and GPT-6",
    property(gen.constantFrom("gpt-5.4", "gpt-6-astra", "gpt-6.1-terra", "gpt-6.3-astra"), (model) => {
      const executor = new GithubExecutor();
      const request = { model, max_tokens: 1024, messages: [] };
      const out = executor.transformRequest(model, request, true, {});
      expect(out.max_completion_tokens).toBe(1024);
      expect(out.max_tokens).toBeUndefined();
    }),
  );

  it("keeps max_tokens on non-GPT-5/6 models", () => {
    const executor = new GithubExecutor();
    const out = executor.transformRequest("gemini-2.5-pro", { model: "gemini-2.5-pro", max_tokens: 1024, messages: [] }, true, {});
    expect(out.max_tokens).toBe(1024);
    expect(out.max_completion_tokens).toBeUndefined();
  });
});

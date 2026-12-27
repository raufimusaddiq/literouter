import { describe, expect, it } from "bun:test";
import { PROVIDERS, resolveProviderId } from "../../open-sse/providers/index.js";
import REGISTRY from "../../open-sse/providers/registry/index.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { clearRuntimePricing, getPricingForModel, setRuntimePricing } from "../../open-sse/providers/pricing.js";
import { buildModelsList } from "../../src/app/api/v1/models/route.js";
import { POST as chatPOST } from "../../src/app/api/v1/chat/completions/route.js";
import {
  handleSystemOne,
  normalizeSystemOneRequest,
  pickForwardedHeaders,
  unwrapSystemOneEnvelope,
} from "../../src/sse/handlers/systemOne.js";
import { addCustomModel, createApiKey, deleteApiKey, deleteCustomModel } from "../../src/lib/db/index.js";
import { createProviderConnection, deleteProviderConnection } from "../../src/lib/db/repos/connectionsRepo.js";
import { getPricingForModel as getRepoPricing } from "../../src/lib/db/repos/pricingRepo.js";

const baseBody = (overrides = {}) => ({
  state: { value: 1 },
  questions: { q: { type: "noul", instructions: "answer" } },
  ...overrides,
});

function registryEntry(id) {
  return REGISTRY.find((entry) => entry.id === id);
}

function registryModel(providerId, modelId) {
  return registryEntry(providerId)?.models?.find((model) => model.id === modelId);
}

async function errorMessage(response) {
  return (await response.json()).error.message;
}

async function withSystemOneEnv(fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("unexpected network call");
  };
  let key = null;
  try {
    key = await createApiKey(`systemone-${crypto.randomUUID()}`, "systemone-test");
    return await fn(key);
  } finally {
    if (key) await deleteApiKey(key.id);
    globalThis.fetch = originalFetch;
  }
}

async function callSystemOne(body, { url = "http://localhost/v1/systemone", headers = {} } = {}) {
  return withSystemOneEnv((key) => handleSystemOne(new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key.key}`,
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  })));
}

describe("normalizeSystemOneRequest", () => {
  it("defaults an omitted model to typesafe jev-latest", async () => {
    const result = await normalizeSystemOneRequest(baseBody());
    expect(result.error).toBeUndefined();
    expect(result.provider).toBe("typesafe");
    expect(result.model).toBe("jev-latest");
    expect(result.body.model).toBe("jev-latest");
  });

  it("reads the model from the query string", async () => {
    const result = await normalizeSystemOneRequest(baseBody(), "?model=typesafe/jev-preview");
    expect(result.error).toBeUndefined();
    expect(result.provider).toBe("typesafe");
    expect(result.model).toBe("jev-preview");
    const viaParams = await normalizeSystemOneRequest(baseBody(), new URLSearchParams("model=ocg/jev-1.16"));
    expect(viaParams.provider).toBe("opencode-go");
    expect(viaParams.model).toBe("jev-1.16");
  });

  it("rejects a non-string model", async () => {
    for (const model of [123, ["jev-latest"], { id: "jev-latest" }]) {
      const result = await normalizeSystemOneRequest(baseBody({ model }));
      expect(result.error).toBe("Invalid model");
    }
  });

  it("rejects an explicit empty model", async () => {
    for (const model of ["", "   "]) {
      const result = await normalizeSystemOneRequest(baseBody({ model }));
      expect(result.error).toBe("Missing model");
    }
  });

  it("rejects mismatched body and query models", async () => {
    const result = await normalizeSystemOneRequest(baseBody({ model: "typesafe/jev-latest" }), "?model=typesafe/jev-preview");
    expect(result.error).toBe("Model in body and query must match");
  });

  it("resolves cf, ocg and subq prefixes", async () => {
    const cf = await normalizeSystemOneRequest(baseBody({ model: "cf/@cf/cloudflare/clef" }));
    expect(cf.provider).toBe("cloudflare-ai");
    expect(cf.model).toBe("@cf/cloudflare/clef");
    expect(cf.body.model).toBe("clef");

    const ocg = await normalizeSystemOneRequest(baseBody({ model: "ocg/jev-1.16" }));
    expect(ocg.provider).toBe("opencode-go");
    expect(ocg.model).toBe("jev-1.16");
    expect(ocg.body.model).toBe("jev-1.16");

    const subq = await normalizeSystemOneRequest(baseBody({ model: "subq/subq-snap-1.3" }));
    expect(subq.provider).toBe("subq");
    expect(subq.model).toBe("subq-snap-1.3");
    expect(subq.body.model).toBe("subq-snap-1.3");
  });

  it("rejects format-openai providers", async () => {
    for (const model of ["openai/gpt-6.3-astra", "deepseek/deepseek-chat"]) {
      const result = await normalizeSystemOneRequest(baseBody({ model }));
      expect(result.error).toContain("Unsupported System One provider or model");
    }
  });

  it("allows versioned and unlisted typesafe jev models", async () => {
    for (const model of ["jev-1.16.0", "jev-preview", "jev-9.9.9"]) {
      const result = await normalizeSystemOneRequest(baseBody({ model: `typesafe/${model}` }));
      expect(result.error).toBeUndefined();
      expect(result.provider).toBe("typesafe");
      expect(result.model).toBe(model);
    }
  });

  it("rejects unknown non-jev typesafe models", async () => {
    const result = await normalizeSystemOneRequest(baseBody({ model: "typesafe/gpt-4o" }));
    expect(result.error).toBe("Unsupported model for typesafe: gpt-4o");
  });

  it("allows subq passthrough snap ids", async () => {
    for (const model of ["subq-snap-1.3", "subq-snap-unlisted"]) {
      const result = await normalizeSystemOneRequest(baseBody({ model: `subq/${model}` }));
      expect(result.error).toBeUndefined();
      expect(result.provider).toBe("subq");
      expect(result.model).toBe(model);
    }
  });

  it("rejects missing state", async () => {
    const result = await normalizeSystemOneRequest({
      model: "typesafe/jev-latest",
      questions: { q: { type: "noul", instructions: "answer" } },
    });
    expect(result.error).toBe("Missing state");
  });

  it("requires non-empty questions or fields", async () => {
    const emptyQuestions = await normalizeSystemOneRequest(baseBody({ questions: {} }));
    expect(emptyQuestions.error).toBe("questions must be a non-empty object");
    const emptyArray = await normalizeSystemOneRequest(baseBody({ questions: [] }));
    expect(emptyArray.error).toBe("questions must be a non-empty object");
    const withFields = await normalizeSystemOneRequest({
      model: "typesafe/jev-9.9.9",
      state: {},
      fields: { f: { type: "string" } },
    });
    expect(withFields.error).toBeUndefined();
  });

  it("rejects static llm entries on system one", async () => {
    for (const [model, provider, name] of [
      ["subq/subq-savant-1.4", "subq", "subq-savant-1.4"],
      ["opencode/union-alpha", "opencode", "union-alpha"],
    ]) {
      const result = await normalizeSystemOneRequest(baseBody({ model }));
      expect(result.error, model).toBe(`Unsupported model for ${provider}: ${name}`);
    }
    expect((await normalizeSystemOneRequest(baseBody({ model: "subq/subq-snap-unlisted" }))).error).toBeUndefined();
    expect((await normalizeSystemOneRequest(baseBody({ model: "typesafe/jev-9.9.9" }))).error).toBeUndefined();
  });

  it("requires fields for cloudflare clairic payloadShape models", async () => {
    for (const model of ["@cf/cloudflare/clairic", "@cf/cloudflare/clairic-flash"]) {
      const rejected = await normalizeSystemOneRequest(baseBody({ model: `cloudflare-ai/${model}` }));
      expect(rejected.error).toBe("fields must be a non-empty object");
      const accepted = await normalizeSystemOneRequest({
        model: `cloudflare-ai/${model}`,
        state: {},
        fields: { f: { type: "string" } },
      });
      expect(accepted.error).toBeUndefined();
      expect(accepted.body.model).toBe(model.split("/").pop());
    }
  });

  it("rewrites cloudflare upstreamModelId in body.model", async () => {
    const result = await normalizeSystemOneRequest(baseBody({ model: "cloudflare-ai/@cf/cloudflare/clef-2" }));
    expect(result.error).toBeUndefined();
    expect(result.provider).toBe("cloudflare-ai");
    expect(result.model).toBe("@cf/cloudflare/clef-2");
    expect(result.body.model).toBe("clef-2");
    const suffixed = await normalizeSystemOneRequest(baseBody({ model: "cloudflare-ai/@cf/cloudflare/clef-2(high)" }));
    expect(suffixed.error).toBeUndefined();
    expect(suffixed.model).toBe("@cf/cloudflare/clef-2");
    expect(suffixed.body.model).toBe("clef-2");
  });
});

describe("pickForwardedHeaders", () => {
  it("forwards Idempotency-Key and both TypeSafe danger zone headers", () => {
    const request = new Request("http://localhost/v1/systemone", {
      headers: {
        "Idempotency-Key": "idem-1",
        "TypeSafe-Danger-Zone-Images": "true",
        "TypeSafe-Danger-Zone-Long-Context": "true",
        "X-Ignored": "nope",
      },
    });
    expect(pickForwardedHeaders(request)).toEqual({
      "Idempotency-Key": "idem-1",
      "TypeSafe-Danger-Zone-Images": "true",
      "TypeSafe-Danger-Zone-Long-Context": "true",
    });
    expect(pickForwardedHeaders(new Request("http://localhost/v1/systemone"))).toEqual({});
  });
});

describe("unwrapSystemOneEnvelope", () => {
  it("unwraps a wrapper that carries answers", () => {
    const inner = { answers: { q: "a" } };
    expect(unwrapSystemOneEnvelope({ result: inner, ok: true }, "result")).toEqual(inner);
  });

  it("keeps top-level payloads and payloads without an inner answer object", () => {
    const top = { answers: { q: "a" }, result: { answers: { q: "b" } } };
    expect(unwrapSystemOneEnvelope(top, "result")).toBe(top);
    const plain = { result: { value: 1 } };
    expect(unwrapSystemOneEnvelope(plain, "result")).toBe(plain);
    expect(unwrapSystemOneEnvelope(null, "result")).toBe(null);
  });
});

describe("System One registry and transports", () => {
  it("registers systemone models on typesafe, cloudflare-ai, opencode-go and opencode", () => {
    for (const id of ["jev-latest", "jev-preview", "jev-1.16.0", "jev-1.14.0", "jev-1.13.0"]) {
      expect(registryModel("typesafe", id)?.kind, id).toBe("systemone");
    }
    for (const id of ["@cf/cloudflare/clef-2", "@cf/cloudflare/clairic-flash"]) {
      expect(registryModel("cloudflare-ai", id)?.kind, id).toBe("systemone");
    }
    for (const id of ["jev-1.14", "jev-1.16"]) {
      expect(registryModel("opencode-go", id)?.kind, id).toBe("systemone");
    }
    expect(registryEntry("opencode-go")?.systemoneConfig).toBeTruthy();
    expect(registryModel("opencode", "jev-1.13-free")?.kind).toBe("systemone");
  });

  it("exposes transports and resolves aliases", () => {
    expect(PROVIDERS["cloudflare-ai"].systemOneTransport).toBeTruthy();
    expect(PROVIDERS["opencode-go"].systemoneConfig.baseUrl.endsWith("/v1/systemone")).toBe(true);
    expect(resolveProviderId("cf")).toBe("cloudflare-ai");
    expect(resolveProviderId("subquadratic")).toBe("subq");
    expect(resolveProviderId("ocg")).toBe("opencode-go");
  });
});

describe("System One capabilities", () => {
  it("reports context and modality limits for systemone models", () => {
    const jev = getCapabilitiesForModel("typesafe", "jev-1.16.0");
    expect(jev.contextWindow).toBe(64000);
    expect(jev.maxOutput).toBe(32000);
    expect(jev.vision).toBe(true);
    expect(getCapabilitiesForModel("opencode-go", "jev-1.14").vision).toBe(true);
    expect(getCapabilitiesForModel("subq", "subq-snap-1.3").vision).toBe(true);
    for (const model of ["@cf/cloudflare/clef-2", "@cf/cloudflare/clairic-flash"]) {
      const caps = getCapabilitiesForModel("cloudflare-ai", model);
      expect(caps.contextWindow, model).toBe(65536);
      expect(caps.vision, model).toBe(true);
    }
    expect(getCapabilitiesForModel("subq", "subq-snap-1.3").contextWindow).toBe(393216);
  });
});

describe("System One pricing", () => {
  it("prices typesafe jev models", () => {
    expect(getPricingForModel("typesafe", "jev-latest")).toEqual({ input: 0.042, output: 0 });
    const expected = Date.now() < Date.parse("2027-01-01T00:00:00Z") ? 0.021 : 0.042;
    expect(getPricingForModel("typesafe", "jev-preview")).toEqual({ input: expected, output: 0 });
    expect(getPricingForModel("typesafe", "jev-1.14.0")).toEqual({ input: 0.042, output: 0 });
    expect(getPricingForModel("typesafe", "jev-1.13.0")).toEqual({ input: 0.042, output: 0 });
    expect(getPricingForModel("typesafe", "jev-1.16.0")).toEqual({ input: expected, output: 0 });
    expect(getPricingForModel("typesafe", "jev-9.9.9")).toEqual({ input: 0.042, output: 0 });
  });

  it("prices opencode-go jev models", () => {
    const expected = Date.now() < Date.parse("2027-01-01T00:00:00Z") ? 0.021 : 0.042;
    expect(getPricingForModel("opencode-go", "jev-1.14")).toEqual({ input: 0.042, output: 0 });
    expect(getPricingForModel("opencode-go", "jev-1.16")).toEqual({ input: expected, output: 0 });
  });

  it("prices cloudflare systemone models", () => {
    expect(getPricingForModel("cloudflare-ai", "@cf/cloudflare/clef-2")).toEqual({ input: 0.24, output: 0 });
    expect(getPricingForModel("cloudflare-ai", "@cf/cloudflare/clairic-flash")).toEqual({ input: 0.10, output: 0 });
  });

  it("lets a runtime overlay win for jev-1.16.0", () => {
    setRuntimePricing("typesafe", { "jev-1.16.0": { input: 1.25, output: 2.5 } });
    try {
      expect(getPricingForModel("typesafe", "jev-1.16.0")).toEqual({ input: 1.25, output: 2.5 });
    } finally {
      clearRuntimePricing("typesafe");
    }
    const expected = Date.now() < Date.parse("2027-01-01T00:00:00Z") ? 0.021 : 0.042;
    expect(getPricingForModel("typesafe", "jev-1.16.0")).toEqual({ input: expected, output: 0 });
  });

  it("prices systemone models through the pricing repo", async () => {
    const expected = Date.now() < Date.parse("2027-01-01T00:00:00Z") ? 0.021 : 0.042;
    expect((await getRepoPricing("typesafe", "jev-1.16.0")).input).toBe(expected);
    expect((await getRepoPricing("typesafe", "jev-latest")).input).toBe(0.042);
  });
});

describe("buildModelsList System One filtering", () => {
  it("lists systemone models for kind=systemone and excludes chat models", async () => {
    const ids = (await buildModelsList(["systemone"])).map((model) => model.id);
    expect(ids).toContain("typesafe/jev-latest");
    expect(ids).toContain("cloudflare-ai/@cf/cloudflare/clef-2");
    expect(ids).toContain("subq/subq-snap-1.3");
    expect(ids).not.toContain("openai/gpt-6.3-astra");
  });

  it("advertises systemone limits on an active connection", async () => {
    const connection = await createProviderConnection({
      provider: "typesafe",
      authType: "apikey",
      name: `systemone-${crypto.randomUUID()}`,
      apiKey: "test-key",
      providerSpecificData: {},
    });
    try {
      const models = await buildModelsList(["systemone"]);
      const jev = models.find((model) => model.id === "typesafe/jev-latest");
      expect(jev.context_length).toBe(64000);
      expect(jev.max_completion_tokens).toBe(32000);
      expect(jev.limit.output).toBe(32000);
      expect(jev.capabilities.vision).toBe(true);
    } finally {
      await deleteProviderConnection(connection.id);
    }
  });

  it("hides systemone models from the default llm list", async () => {
    const ids = (await buildModelsList(["llm"])).map((model) => model.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(ids).not.toContain("typesafe/jev-latest");
    expect(ids).not.toContain("cloudflare-ai/@cf/cloudflare/clef");
    expect(ids).not.toContain("subq/subq-snap-1.3");
  });
});

describe("handleSystemOne validation", () => {
  it("returns 400 when state is missing", async () => {
    const res = await callSystemOne({
      model: "typesafe/jev-latest",
      questions: { q: { type: "noul", instructions: "answer" } },
    });
    expect(res.status).toBe(400);
    expect(await errorMessage(res)).toBe("Missing state");
  });

  it("returns 400 on body and query model mismatch", async () => {
    const res = await callSystemOne(
      baseBody({ model: "typesafe/jev-latest" }),
      { url: "http://localhost/v1/systemone?model=typesafe%2Fjev-preview" },
    );
    expect(res.status).toBe(400);
    expect(await errorMessage(res)).toBe("Model in body and query must match");
  });

  it("returns 400 for unsupported openai provider", async () => {
    const res = await callSystemOne(baseBody({ model: "openai/gpt-6.3-astra" }));
    expect(res.status).toBe(400);
    expect(await errorMessage(res)).toContain("Unsupported System One provider or model");
  });

  it("returns 415 for compressed requests", async () => {
    const res = await callSystemOne("{}", { headers: { "Content-Encoding": "gzip" } });
    expect(res.status).toBe(415);
    expect(await errorMessage(res)).toBe("Unsupported Content-Encoding");
  });

  it("returns 400 for multipart without a request part", async () => {
    await withSystemOneEnv(async (key) => {
      const form = new FormData();
      form.append("other", "value");
      const res = await handleSystemOne(new Request("http://localhost/v1/systemone", {
        method: "POST",
        headers: { Authorization: `Bearer ${key.key}` },
        body: form,
      }));
      expect(res.status).toBe(400);
      expect(await errorMessage(res)).toBe("Missing request part");
    });
  });
});

describe("chat guard for System One models", () => {
  for (const model of ["typesafe/jev-latest", "cloudflare-ai/@cf/cloudflare/clef", "cloudflare-ai/@cf/cloudflare/clef(high)", "opencode-go/jev-9.9.9"]) {
    it(`rejects ${model} with a pointer to /v1/systemone`, async () => {
      await withSystemOneEnv(async (key) => {
        const res = await chatPOST(new Request("http://localhost/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${key.key}`,
          },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: "hi" }],
          }),
        }));
        expect(res.status).toBe(400);
        expect(await errorMessage(res)).toContain("use POST /v1/systemone");
      });
    });
  }

  it("does not reject llm models on dual-kind providers", async () => {
    await withSystemOneEnv(async (key) => {
      for (const model of ["subq/subq-savant-1.4", "cloudflare-ai/@cf/meta/llama-3.1-8b-instruct-awq"]) {
        const res = await chatPOST(new Request("http://localhost/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${key.key}`,
          },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: "hi" }],
          }),
        }));
        expect(await errorMessage(res), model).not.toContain("System One");
      }
    });
  });

  it("blocks custom systemone models and accepts them on /v1/systemone", async () => {
    const id = `custom-snap-${crypto.randomUUID()}`;
    await addCustomModel({ providerAlias: "cloudflare-ai", id, type: "systemone" });
    try {
      const normalized = await normalizeSystemOneRequest(baseBody({ model: `cloudflare-ai/${id}` }));
      expect(normalized.error).toBeUndefined();
      expect(normalized.provider).toBe("cloudflare-ai");
      await withSystemOneEnv(async (key) => {
        for (const requestModel of [`cloudflare-ai/${id}`, `cloudflare-ai/${id}(high)`]) {
          const res = await chatPOST(new Request("http://localhost/v1/chat/completions", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${key.key}`,
            },
            body: JSON.stringify({ model: requestModel, messages: [{ role: "user", content: "hi" }] }),
          }));
          expect(res.status).toBe(400);
          expect(await errorMessage(res)).toContain("use POST /v1/systemone");
        }
      });
    } finally {
      await deleteCustomModel({ providerAlias: "cloudflare-ai", id, type: "systemone" });
    }
  });
});

import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { PROVIDERS } from "../../open-sse/providers/index.js";
import { DEFAULT_ERROR_MESSAGES, SCOPE, TRANSIENT_COOLDOWN_MS } from "../../open-sse/config/errorConfig.js";
import { checkFallbackError } from "../../open-sse/services/accountFallback.js";
import { resolveKiroModels } from "../../open-sse/services/kiroModels.js";
import { stripUnsupportedParams } from "../../open-sse/translator/concerns/paramSupport.js";

const GROQ_TPM_413 = `[413]: {"error":{"message":"Request too large for model \`openai/gpt-oss-120b\` in organization \`org_xyz\` service tier \`on_demand\` on tokens per minute (TPM): Limit 8000, Requested 21039, please reduce your message size and try again.","type":"tokens","code":"rate_limit_exceeded"}}`;
const GEMINI_QUOTA_503 = `[gemini/gemini-3.1-pro-preview] [429]: { "error": { "code": 429, "message": "You exceeded your current quota, please check your plan and billing details. (reset after 3m 42s)"}`;

describe("opendesign-go chat-lane reasoning alias", () => {
  it("opts into reasoningAliasFields", () => {
    expect(PROVIDERS["opendesign-go"].quirks?.reasoningAliasFields).toBe(true);
  });
});

describe("opencode-go stop filtering", () => {
  const VARIANT = gen.constantFrom("", "(high)", "(low)", "(minimal)", "(none)", "(HIGH)");

  propTest(
    "drops stop for Muse Ember 1.1 Free and its reasoning variants",
    property(VARIANT, (variant) => {
      const model = `muse-ember-1.1-free${variant}`;
      const body = stripUnsupportedParams("opencode-go", model, { model, stop: ["</s>"], messages: [] });
      expect(body.stop, `dropped:${model}`).toBeUndefined();
    }),
  );

  propTest(
    "keeps stop for other opencode-go models and other providers",
    property(VARIANT, (variant) => {
      const model = `muse-ember-1.1-free${variant}`;
      const stop = ["</s>", "<|user|>"];
      expect(stripUnsupportedParams("opencode-go", "glm-5.2", { stop }).stop).toEqual(stop);
      expect(stripUnsupportedParams("openai", model, { stop }).stop).toEqual(stop);
    }),
  );
});

describe("quota wording backoff", () => {
  it("distinguishes permission failures from explicit quota errors", () => {
    expect(checkFallbackError(403, DEFAULT_ERROR_MESSAGES[403]).cooldownMs).toBe(120000);
    expect(checkFallbackError(403, "You exceeded your current quota").newBackoffLevel).toBe(1);
  });

  it("backs off on the groq 413 TPM payload", () => {
    expect(checkFallbackError(413, GROQ_TPM_413)).toEqual({
      shouldFallback: true,
      cooldownMs: 2000,
      scope: SCOPE.account,
      newBackoffLevel: 1,
    });
    expect(checkFallbackError(413, GROQ_TPM_413, 1).newBackoffLevel).toBe(2);
    expect(checkFallbackError(413, GROQ_TPM_413, 1).cooldownMs).toBe(4000);
  });

  it("backs off on the gemini quota wording inside the 503 envelope", () => {
    expect(checkFallbackError(503, GEMINI_QUOTA_503).newBackoffLevel).toBe(1);
  });

  propTest(
    "backs off on each quota phrase at non-429 statuses",
    property(
      gen.constantFrom(
        "rate_limit_exceeded",
        "tokens per minute (TPM): Limit 8000",
        "requests per minute (RPM) limit",
        "You exceeded your current quota",
      ),
      gen.constantFrom(413, 429, 503),
      (text, status) => {
        const result = checkFallbackError(status, `{"error":{"message":"${text}"}}`);
        expect(result.shouldFallback, `hit:${text}`).toBe(true);
        expect(result.scope, `scope:${text}`).toBe(SCOPE.account);
        expect(result.newBackoffLevel, `level:${text}`).toBe(1);
      },
    ),
  );

  it("keeps unclassified errors out of the quota path", () => {
    expect(checkFallbackError(413, "Payload too large for the endpoint")).toEqual({
      shouldFallback: false,
      cooldownMs: 0,
      scope: SCOPE.request,
    });
    expect(checkFallbackError(503, "upstream exploded")).toEqual({
      shouldFallback: true,
      cooldownMs: TRANSIENT_COOLDOWN_MS,
      scope: SCOPE.account,
    });
  });
});

describe("kiro catalog TokenType", () => {
  const AUTH_METHOD = gen.constantFrom("api_key", "external_idp", "builder-id", "idc");
  const PROFILE_ARN = gen.constantFrom(
    "",
    "arn:aws:codewhisperer:eu-west-1:123456789012:profile/ABCDEF",
  );

  propTest(
    "binds API_KEY and EXTERNAL_IDP credentials without sending a stale profileArn for api_key",
    property(AUTH_METHOD, PROFILE_ARN, async (authMethod, profileArn) => {
      const realFetch = globalThis.fetch;
      let captured = null;
      globalThis.fetch = async (url, init) => {
        captured = { url: String(url), headers: init?.headers || {} };
        return { ok: true, json: async () => ({ models: [] }) };
      };
      try {
        await resolveKiroModels(
          { accessToken: "token", providerSpecificData: { authMethod, profileArn } },
          { forceRefresh: true },
        );
      } finally {
        globalThis.fetch = realFetch;
      }

      const parsed = new URL(captured.url);
      const expectedTokenType =
        authMethod === "api_key" ? "API_KEY" : authMethod === "external_idp" ? "EXTERNAL_IDP" : undefined;
      expect(captured.headers.TokenType, `tokentype:${authMethod}`).toBe(expectedTokenType);
      expect(captured.headers.Authorization).toBe("Bearer token");
      expect(parsed.searchParams.get("origin")).toBe("AI_EDITOR");
      if (authMethod === "api_key") {
        expect(parsed.searchParams.has("profileArn"), "api-key-omits-profile").toBe(false);
      } else {
        expect(parsed.searchParams.get("profileArn") || "").toBe(profileArn);
      }
      expect(parsed.host).toBe(profileArn ? "q.eu-west-1.amazonaws.com" : "q.us-east-1.amazonaws.com");
    }),
  );
});

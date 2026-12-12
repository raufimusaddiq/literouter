import { describe, it, expect } from "bun:test";
import { PROVIDER_MODELS, isValidModel } from "@/shared/constants/models.js";
import { PROVIDERS, PROVIDER_OAUTH } from "open-sse/config/providers.js";
import { ChatgptExecutor } from "open-sse/executors/chatgpt.js";
import {
  CHATGPT_DYNAMIC_CLIENT_ID,
  CHATGPT_PLAN_SCOPE,
  assertChatgptIdClaims,
  buildChatgptAuthorizeUrl,
  chatgptGrantedScopes,
  chatgptTokenRequestBody,
} from "../../src/lib/oauth/providers/chatgpt.js";
import { getProvider } from "../../src/lib/oauth/providers/index.js";
import { assertChatgptAgentHostId } from "../../src/lib/oauth/utils/chatgptAgentHost.js";
import { refreshChatgptToken } from "open-sse/services/tokenRefresh/providers.js";
import { isLegacyAccessTokenProvider, createLegacyAccessTokenConnection } from "../../src/lib/oauth/accessTokenConnection.js";

const HTTP_ONLY = "HTTP_ONLY";

function validClaims(overrides = {}) {
  return {
    iss: "https://auth.openai.com",
    aud: "oaiapp_test",
    exp: Math.floor(Date.now() / 1000) + 3600,
    nonce: "state-123",
    sub: "subject-123",
    email: "user@example.com",
    ...overrides,
  };
}

describe("ChatGPT plan (Sign in with ChatGPT) registry", () => {
  it("registers GPT 6.3 Astra and its Fast variant under the cg alias", () => {
    const models = PROVIDER_MODELS.cg || [];
    expect(models.map((m) => m.id)).toEqual(["gpt-6.3-astra", "gpt-6.3-astra-fast"]);
    expect(isValidModel("cg", "gpt-6.3-astra")).toBe(true);
    expect(isValidModel("cg", "gpt-6.3-astra-fast")).toBe(true);
  });

  it("calls the public Responses endpoint", () => {
    expect(PROVIDERS.chatgpt.baseUrl).toBe("https://api.openai.com/v1/responses");
    expect(PROVIDERS.chatgpt.baseUrl).not.toContain("backend-api");
  });

  it("registers as the documented dynamic agent client instead of a fixed app client", () => {
    expect(PROVIDER_OAUTH.chatgpt.clientId).toBe(CHATGPT_DYNAMIC_CLIENT_ID);
    expect(PROVIDER_OAUTH.chatgpt.clientId.startsWith("app_")).toBe(false);
    expect(PROVIDER_OAUTH.chatgpt.resource).toBe("https://api.openai.com/v1");
    expect(PROVIDER_OAUTH.chatgpt.scope).toContain(CHATGPT_PLAN_SCOPE);
  });

  it("is wired into the OAuth provider registry", () => {
    expect(getProvider("chatgpt")?.flowType).toBe("authorization_code_pkce");
  });
});

describe("ChatGPT authorization request", () => {
  const config = {
    ...PROVIDER_OAUTH.chatgpt,
    clientId: CHATGPT_DYNAMIC_CLIENT_ID,
    nonce: "nonce-1",
    hostId: "urn:uuid:123e4567-e89b-42d3-a456-426614174000",
  };

  it("sends plan scopes, resource, host and agent hint on first registration", () => {
    const url = new URL(buildChatgptAuthorizeUrl(config, "http://127.0.0.1:1455/auth/callback", "state-1", "challenge-1"));
    expect(url.origin + url.pathname).toBe("https://auth.openai.com/api/accounts/authorize");
    expect(url.searchParams.get("client_id")).toBe(CHATGPT_DYNAMIC_CLIENT_ID);
    expect(url.searchParams.get("agent_name_hint")).toBe("LiteRouter");
    expect(url.searchParams.get("ext_agent_host_id")).toBe(config.hostId);
    expect(url.searchParams.get("resource")).toBe("https://api.openai.com/v1");
    expect(url.searchParams.get("scope")).toContain(CHATGPT_PLAN_SCOPE);
    expect(url.searchParams.get("nonce")).toBe("nonce-1");
    expect(url.searchParams.get("nonce")).not.toBe(url.searchParams.get("state"));
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("reuses an issued client ID and omits the registration hint", () => {
    const url = new URL(buildChatgptAuthorizeUrl(
      { ...config, clientId: "oaiapp_issued" },
      "http://127.0.0.1:1455/auth/callback",
      "state-1",
      "challenge-1",
    ));
    expect(url.searchParams.get("client_id")).toBe("oaiapp_issued");
    expect(url.searchParams.get("agent_name_hint")).toBeNull();
  });

  it("refuses to build an authorization URL without a host ID", () => {
    expect(() => buildChatgptAuthorizeUrl({ ...config, hostId: undefined }, "http://127.0.0.1:1455/auth/callback", "s", "c"))
      .toThrow(/host ID/);
  });
});

describe("ChatGPT agent host ID", () => {
  it.each([
    "urn:uuid:123e4567-e89b-42d3-a456-426614174000",
    "urn:ietf:params:oauth:jwk-thumbprint:sha-256:abcDEF_123",
    "did:key:z6MkexampleKey",
  ])("accepts %p", (value) => {
    expect(assertChatgptAgentHostId(value)).toBe(value);
  });

  it.each([
    "",
    "laptop",
    "urn:uuid:not-a-uuid",
    "user@example.com",
    "urn:uuid:123e4567-e89b-12d3-a456-426614174000",
  ])("rejects %p", (value) => {
    expect(() => assertChatgptAgentHostId(value)).toThrow();
  });
});

describe("ChatGPT token exchange", () => {
  it("fails closed without the issued client ID from the callback", () => {
    expect(() => chatgptTokenRequestBody({
      clientId: "",
      code: "code",
      redirectUri: "http://127.0.0.1:1455/auth/callback",
      codeVerifier: "verifier",
      resource: "https://api.openai.com/v1",
    })).toThrow(/issued client_id/);
    expect(() => chatgptTokenRequestBody({
      clientId: CHATGPT_DYNAMIC_CLIENT_ID,
      code: "code",
      redirectUri: "http://127.0.0.1:1455/auth/callback",
      codeVerifier: "verifier",
      resource: "https://api.openai.com/v1",
    })).toThrow(/issued client_id/);
  });

  it("sends the authorization-code grant without a client secret", () => {
    const body = chatgptTokenRequestBody({
      clientId: "oaiapp_issued",
      code: "code-1",
      redirectUri: "http://127.0.0.1:1455/auth/callback",
      codeVerifier: "verifier-1",
      resource: "https://api.openai.com/v1",
    });
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("client_id")).toBe("oaiapp_issued");
    expect(body.get("resource")).toBe("https://api.openai.com/v1");
    expect(body.get("client_secret")).toBeNull();
  });

  it("reads granted scopes and refuses an account without plan usage", () => {
    expect(chatgptGrantedScopes("openid email  chatgpt.tokens.use.direct")).toEqual([
      "openid", "email", "chatgpt.tokens.use.direct",
    ]);
    expect(chatgptGrantedScopes("openid email")).not.toContain(CHATGPT_PLAN_SCOPE);
    expect(chatgptGrantedScopes(undefined)).toEqual([]);
    expect(chatgptGrantedScopes([CHATGPT_PLAN_SCOPE])).toEqual([]);
  });
});

describe("ChatGPT ID token claims", () => {
  const expected = { clientId: "oaiapp_test", nonce: "state-123", issuer: "https://auth.openai.com" };

  it("accepts a matching token", () => {
    expect(assertChatgptIdClaims(validClaims(), expected).sub).toBe("subject-123");
  });

  it.each([
    ["issuer", validClaims({ iss: "https://evil.example" }), /issuer/],
    ["audience", validClaims({ aud: "oaiapp_other" }), /audience/],
    ["expiry", validClaims({ exp: Math.floor(Date.now() / 1000) - 60 }), /expired/],
    ["nonce", validClaims({ nonce: "other" }), /nonce/],
    ["subject", validClaims({ sub: "" }), /subject/],
  ])("rejects a wrong %s", (_label, claims, message) => {
    expect(() => assertChatgptIdClaims(claims, expected)).toThrow(message);
  });
});

describe("ChatGPT executor", () => {
  const executor = new ChatgptExecutor();

  it("maps Fast to GPT 6.3 Astra on the priority tier", () => {
    const body = executor.transformRequest("gpt-6.3-astra-fast", {
      model: "gpt-6.3-astra-fast",
      input: "hi",
      temperature: 0.2,
      max_output_tokens: 32,
      metadata: { a: 1 },
      previous_response_id: "resp_1",
      store: true,
      stream: false,
    }, true, {});
    expect(body.model).toBe("gpt-6.3-astra");
    expect(body.service_tier).toBe("priority");
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
    expect(body.temperature).toBeUndefined();
    expect(body.max_output_tokens).toBeUndefined();
    expect(body.metadata).toBeUndefined();
    expect(body.previous_response_id).toBeUndefined();
  });

  it("keeps standard GPT 6.3 Astra on the default tier unless the client asks for Fast", () => {
    const standard = executor.transformRequest("gpt-6.3-astra", { model: "gpt-6.3-astra", input: [] }, true, {});
    expect(standard.model).toBe("gpt-6.3-astra");
    expect(standard.service_tier).toBeUndefined();

    const asked = executor.transformRequest("gpt-6.3-astra", { model: "gpt-6.3-astra", input: [], service_tier: "fast" }, true, {});
    expect(asked.service_tier).toBe("priority");
  });

  it("sends array input and developer roles", () => {
    const wrapped = executor.transformRequest("gpt-6.3-astra", { model: "gpt-6.3-astra", input: "hello" }, true, {});
    expect(wrapped.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "hello" }] }]);

    const folded = executor.transformRequest("gpt-6.3-astra", {
      model: "gpt-6.3-astra",
      input: [{ type: "message", role: "system", content: "be terse" }],
    }, true, {});
    expect(folded.input[0].role).toBe("developer");
  });

  it("posts to the documented public Responses endpoint", () => {
    expect(executor.buildUrl("gpt-6.3-astra", true)).toBe("https://api.openai.com/v1/responses");
  });

  it("declares local tools as developer input while retaining web search", () => {
    const fn = { type: "function", name: "weather", parameters: { type: "object" } };
    const web = { type: "web_search" };
    const request = { input: "forecast", tools: [fn, web] };
    const result = executor.transformRequest("gpt-6.3-astra", request);
    expect(result.input[0]).toEqual({ type: "additional_tools", role: "developer", tools: [fn] });
    expect(result.input[1].role).toBe("user");
    expect(result.tools).toEqual([web]);
    expect(request.tools).toEqual([fn, web]);
  });

  it.each(["required", { type: "function", name: "weather" }, { type: "custom", name: "format" }])(
    "removes a forced choice when moving local tools: %p", (choice) => {
      const body = executor.transformRequest("gpt-6.3-astra", {
        input: "forecast",
        tools: [{ type: "function", name: "weather" }, { type: "custom", name: "format" }],
        tool_choice: choice,
      });
      expect(body.tool_choice).toBeUndefined();
    }
  );
});

describe("legacy bare access tokens", () => {
  it("keeps the OpenAI provider and refuses the ChatGPT plan flow", async () => {
    expect(isLegacyAccessTokenProvider("openai")).toBe(true);
    expect(isLegacyAccessTokenProvider("chatgpt")).toBe(false);
    await expect(createLegacyAccessTokenConnection("chatgpt", "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0."))
      .rejects.toThrow(/legacy OpenAI provider/);
  });
});

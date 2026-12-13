import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDER_OAUTH, PROVIDERS } from "../../open-sse/providers/index.js";
import { OPENCODE_CONSOLE_OAUTH } from "../../open-sse/providers/shared.js";
import { refreshOpencodeToken } from "../../open-sse/services/tokenRefresh/providers.js";
import { getAccessToken } from "../../open-sse/services/tokenRefresh.js";
import { resolveOpenCodeGoCredential } from "../../open-sse/services/usage.js";
import opencodeConsole from "../../src/lib/oauth/providers/opencode-console.js";
import { getProvider } from "../../src/lib/oauth/providers/index.js";
import { OAUTH_TEST_CONFIG } from "../../src/app/api/providers/[id]/test/testUtils.js";
import { findExistingOAuth } from "../../src/lib/db/repos/connectionsRepo.js";

const go = REGISTRY.find((entry) => entry.id === "opencode-go");

describe("opencode-go console registration", () => {
  it("offers both auth modes and shares the console oauth config", () => {
    expect(go.authModes).toEqual(["oauth", "apikey"]);
    expect(go.hasOAuth).toBe(true);
    expect(go.category).toBe("apikey");
    expect(go.oauth).toBe(OPENCODE_CONSOLE_OAUTH);
    expect(PROVIDER_OAUTH["opencode-go"]).toBe(OPENCODE_CONSOLE_OAUTH);
    expect(opencodeConsole.config).toBe(OPENCODE_CONSOLE_OAUTH);
    expect(opencodeConsole.flowType).toBe("device_code");
  });

  it("carries no client secret", () => {
    expect(OPENCODE_CONSOLE_OAUTH.clientId).toBe("opencode-cli");
    expect(OPENCODE_CONSOLE_OAUTH).not.toHaveProperty("clientSecret");
    expect(JSON.stringify(OPENCODE_CONSOLE_OAUTH)).not.toMatch(/secret/i);
  });

  it("refreshes through the json device grant and keeps the go transport", () => {
    expect(OPENCODE_CONSOLE_OAUTH.refresh).toEqual({ encoding: "json" });
    expect(OPENCODE_CONSOLE_OAUTH.refreshUrl).toBe(OPENCODE_CONSOLE_OAUTH.tokenUrl);
    expect(OPENCODE_CONSOLE_OAUTH.refreshLeadMs).toBe(300000);
    expect(PROVIDERS["opencode-go"].baseUrl).toBe("https://opencode.ai/inference/go/openai/v1/chat/completions");
    expect(PROVIDERS["opencode-go"].transports.every((transport) => transport.auth.combined)).toBe(true);
  });

  it("resolves through getProvider", () => {
    expect(getProvider("opencode-go")).toBe(opencodeConsole);
    expect(() => getProvider("not-a-provider")).toThrow("Unknown provider: not-a-provider");
  });

  propTest(
    "keeps the console flow isolated to opencode-go",
    property(
      gen.constantFrom("opencode-go", "opencode", "openai", "kimi", "claude"),
      (id) => {
        const sharing = REGISTRY.filter((entry) => entry.oauth === OPENCODE_CONSOLE_OAUTH).map((entry) => entry.id);
        expect(sharing, id).toEqual(["opencode-go"]);
        expect(PROVIDER_OAUTH["opencode"], id).toBeUndefined();
        expect(PROVIDER_OAUTH["openai"], id).toBeUndefined();
      },
    ),
  );

  propTest(
    "maps any console token pair onto an oauth connection",
    property(
      gen.record({
        access: gen.string({ minLength: 1, maxLength: 32 }),
        refresh: gen.oneOf(gen.constantFrom(null, ""), gen.string({ minLength: 1, maxLength: 32 })),
        email: gen.oneOf(gen.constantFrom(null), gen.string({ minLength: 1, maxLength: 32 })),
        orgId: gen.oneOf(gen.constantFrom(null), gen.string({ minLength: 1, maxLength: 16 })),
      }),
      ({ access, refresh, email, orgId }) => {
        const mapped = opencodeConsole.mapTokens({
          access_token: access,
          refresh_token: refresh,
          expires_in: 3600,
          _server: "https://opencode.ai/console",
          _userEmail: email,
          _accountId: "usr_1",
          _orgId: orgId,
          _orgName: "Team",
        });
        expect(mapped.accessToken).toBe(access);
        expect(mapped.refreshToken).toBe(refresh || null);
        expect(mapped.email).toBe(email || null);
        expect(mapped.providerSpecificData.authMethod).toBe("oauth");
        expect(mapped.providerSpecificData.server).toBe("https://opencode.ai/console");
        expect(mapped.providerSpecificData.accountId).toBe("usr_1");
        expect("orgId" in mapped.providerSpecificData).toBe(!!orgId);
      },
    ),
  );

  it("resolves relative device verification urls against the console server", async () => {
    const previous = globalThis.fetch;
    globalThis.fetch = async () =>
      Response.json({
        device_code: "dc",
        user_code: "UC",
        verification_uri: "/console/device",
        verification_uri_complete: "/console/device?user_code=UC",
      });
    try {
      const data = await opencodeConsole.requestDeviceCode(OPENCODE_CONSOLE_OAUTH);
      expect(data.verification_uri).toBe("https://opencode.ai/console/device");
      expect(data.verification_uri_complete).toBe("https://opencode.ai/console/device?user_code=UC");
      expect(data.expires_in).toBe(600);
      expect(data.interval).toBe(5);
    } finally {
      globalThis.fetch = previous;
    }
  });

  it("rejects a device response without a device code", async () => {
    const previous = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ error: "invalid_client" });
    try {
      await expect(opencodeConsole.requestDeviceCode(OPENCODE_CONSOLE_OAUTH)).rejects.toThrow("device_code");
    } finally {
      globalThis.fetch = previous;
    }
  });

  it("rejects a verification url outside the trusted console origin", async () => {
    const previous = globalThis.fetch;
    globalThis.fetch = async () =>
      Response.json({
        device_code: "dc",
        user_code: "UC",
        verification_uri: "https://evil.example/console/device",
      });
    try {
      await expect(opencodeConsole.requestDeviceCode(OPENCODE_CONSOLE_OAUTH)).rejects.toThrow("untrusted");
    } finally {
      globalThis.fetch = previous;
    }
  });

  it("rejects a non-https verification url", async () => {
    const previous = globalThis.fetch;
    globalThis.fetch = async () =>
      Response.json({
        device_code: "dc",
        user_code: "UC",
        verification_uri: "http://opencode.ai/console/device",
      });
    try {
      await expect(opencodeConsole.requestDeviceCode(OPENCODE_CONSOLE_OAUTH)).rejects.toThrow("untrusted");
    } finally {
      globalThis.fetch = previous;
    }
  });

  it("keeps the signed-in org when org enrichment fails", async () => {
    const previous = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.endsWith("/auth/device/token")) {
        return Response.json({ access_token: "a1", refresh_token: "r1", expires_in: 60, org_id: "org_9" });
      }
      if (target.endsWith("/api/user")) return Response.json({ email: "user@example.com", id: "usr_1" });
      if (target.endsWith("/api/orgs")) return new Response("{}", { status: 500 });
      throw new Error(`unexpected ${target}`);
    };
    try {
      const result = await opencodeConsole.pollToken(OPENCODE_CONSOLE_OAUTH, "dc");
      expect(result.ok).toBe(true);
      expect(result.data._orgId).toBe("org_9");
      expect(result.data._userEmail).toBe("user@example.com");
      expect(opencodeConsole.mapTokens(result.data).providerSpecificData.orgId).toBe("org_9");
    } finally {
      globalThis.fetch = previous;
    }
  });
});

describe("opencode console token refresh", () => {
  let previous;
  let calls;
  let reply;

  beforeAll(() => {
    previous = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body || "{}")), headers: init?.headers });
      if (reply.throws) throw new Error("offline");
      return new Response(JSON.stringify(reply.body), { status: reply.status });
    };
  });

  afterAll(() => {
    globalThis.fetch = previous;
  });

  function reset(body, status = 200, throws = false) {
    calls = [];
    reply = { body, status, throws };
  }

  it("posts the device refresh grant and keeps the old refresh token", async () => {
    const token = randomUUID();
    reset({ access_token: "new-access", expires_in: 900 });
    const result = await refreshOpencodeToken(token, null);
    expect(calls[0].url).toBe("https://opencode.ai/console/auth/device/token");
    expect(calls[0].headers["Content-Type"]).toBe("application/json");
    expect(calls[0].body).toEqual({
      grant_type: "refresh_token",
      refresh_token: token,
      client_id: "opencode-cli",
    });
    expect(result).toEqual({ accessToken: "new-access", refreshToken: token, expiresIn: 900 });
  });

  it("keeps a rotated refresh token and org id", async () => {
    reset({ access_token: "a2", refresh_token: "r2", expires_in: 60, org_id: "org_9" });
    const result = await refreshOpencodeToken(randomUUID(), null);
    expect(result).toEqual({
      accessToken: "a2",
      refreshToken: "r2",
      expiresIn: 60,
      providerSpecificData: { orgId: "org_9" },
    });
  });

  it("reports a rejected grant as invalid_grant", async () => {
    reset({ error: "invalid_grant" }, 400);
    expect(await refreshOpencodeToken(randomUUID(), null)).toEqual({ error: "invalid_grant" });
  });

  it("returns null for upstream errors, missing tokens and transport failures", async () => {
    reset({ error: "server_error" }, 500);
    expect(await refreshOpencodeToken(randomUUID(), null)).toBeNull();
    reset({ refresh_token: "only" });
    expect(await refreshOpencodeToken(randomUUID(), null)).toBeNull();
    reset(null, 200, true);
    expect(await refreshOpencodeToken(randomUUID(), null)).toBeNull();
  });

  it("does nothing without a refresh token", async () => {
    reset({ access_token: "new-access" });
    expect(await refreshOpencodeToken("", null)).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("dispatches the opencode-go refresh handler", async () => {
    reset({ access_token: "dispatched", expires_in: 120 });
    const result = await getAccessToken("opencode-go", { refreshToken: randomUUID() }, null);
    expect(result.accessToken).toBe("dispatched");
    expect(calls[0].url).toBe("https://opencode.ai/console/auth/device/token");
  });
});

describe("opencode-go provider test dispatch", () => {
  it("probes the console member endpoint and delegates refresh", () => {
    const config = OAUTH_TEST_CONFIG["opencode-go"];
    expect(config.url).toBe("https://opencode.ai/console/api/user");
    expect(config.method).toBe("GET");
    expect(config.authHeader).toBe("Authorization");
    expect(config.authPrefix).toBe("Bearer ");
    expect(config.extraHeaders["User-Agent"]).toBe(OPENCODE_CONSOLE_OAUTH.userAgent);
    expect(config.refreshable).toBe(true);
  });
});

describe("console connection dedupe by organization", () => {
  const incoming = (orgId) => ({
    provider: "opencode-go",
    authType: "oauth",
    email: "user@example.com",
    providerSpecificData: { orgId },
  });

  it("keeps a different organization on the same email separate", () => {
    const existing = [{ ...incoming("org_a"), id: "a" }];
    expect(findExistingOAuth(existing, incoming("org_b"))).toBeUndefined();
  });

  it("dedupes the same email and organization", () => {
    const existing = [{ ...incoming("org_a"), id: "a" }];
    expect(findExistingOAuth(existing, incoming("org_a"))?.id).toBe("a");
  });

  it("does not merge when only one side knows the organization", () => {
    expect(findExistingOAuth([{ ...incoming("org_a"), id: "a" }], incoming(undefined))).toBeUndefined();
    expect(findExistingOAuth([{ ...incoming(undefined), id: "a" }], incoming("org_a"))).toBeUndefined();
  });

  it("still dedupes providers without an organization", () => {
    const existing = [{ provider: "openai", authType: "oauth", email: "user@example.com", id: "a" }];
    const data = { provider: "openai", authType: "oauth", email: "user@example.com", providerSpecificData: {} };
    expect(findExistingOAuth(existing, data)?.id).toBe("a");
  });
});

describe("opencode-go usage credential selection", () => {
  it("prefers a stored api key over the oauth access token", () => {
    expect(resolveOpenCodeGoCredential({ apiKey: "key-1", accessToken: "token-1" })).toBe("key-1");
  });

  it("falls back to the oauth access token", () => {
    expect(resolveOpenCodeGoCredential({ accessToken: "token-1" })).toBe("token-1");
    expect(resolveOpenCodeGoCredential({})).toBeNull();
  });
});

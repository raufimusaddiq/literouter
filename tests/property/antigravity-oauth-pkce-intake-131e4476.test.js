import { afterEach, describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import antigravity from "../../src/lib/oauth/providers/antigravity.js";
import { generateCodeChallenge } from "../../src/lib/oauth/utils/pkce.js";
import {
  createProviderConnection,
  deleteProviderConnection,
  getProviderConnectionById,
  updateProviderConnection,
} from "../../src/lib/db/repos/connectionsRepo.js";

const config = {
  clientId: "client-id",
  clientSecret: "client-secret",
  authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  userInfoUrl: "https://www.googleapis.com/oauth2/v1/userinfo",
  loadCodeAssistEndpoint: "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
  onboardUserEndpoint: "https://cloudcode-pa.googleapis.com/v1internal:onboardUser",
  loadCodeAssistUserAgent: "test-agent",
  scopes: ["openid", "email"],
};

const REDIRECT = "https://app.test/callback";
const VERIFIER = "v".repeat(43);

function authUrl(state, challenge = generateCodeChallenge(VERIFIER)) {
  return new URL(antigravity.buildAuthUrl(config, REDIRECT, state, challenge));
}

describe("Antigravity OAuth uses a server-side single-use PKCE login", () => {
  it("builds S256 authorization URLs and requires state and challenge", () => {
    expect(antigravity.flowType).toBe("authorization_code_pkce");
    expect(() => antigravity.buildAuthUrl(config, REDIRECT, "", "challenge")).toThrow("Missing Antigravity sign-in challenge.");
    expect(() => antigravity.buildAuthUrl(config, REDIRECT, "state", "")).toThrow("Missing Antigravity sign-in challenge.");
    const state = `state-${crypto.randomUUID()}`;
    const challenge = generateCodeChallenge(VERIFIER);
    const url = authUrl(state, challenge);
    expect(url.searchParams.get("state")).toBe(state);
    expect(url.searchParams.get("code_challenge")).toBe(challenge);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("access_type")).toBe("offline");
  });

  propTest(
    "encodes any generated challenge with S256",
    property(gen.constantFrom("state-a", "state-b"), gen.string({ minLength: 1, maxLength: 64 }), (state, challenge) => {
      const url = authUrl(state, challenge);
      expect(url.searchParams.get("state")).toBe(state);
      expect(url.searchParams.get("code_challenge")).toBe(challenge);
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    }),
  );

  it("rejects missing, expired, mismatched and reused logins", async () => {
    const challenge = generateCodeChallenge(VERIFIER);
    const state = `state-${crypto.randomUUID()}`;
    authUrl(state, challenge);
    await expect(antigravity.exchangeToken(config, "code", "https://evil.test/callback", VERIFIER, state)).rejects.toThrow("Invalid or expired");
    await expect(antigravity.exchangeToken(config, "code", REDIRECT, "w".repeat(43), state)).rejects.toThrow("Invalid or expired");
    await expect(antigravity.exchangeToken(config, "code", REDIRECT, VERIFIER, `${state}-missing`)).rejects.toThrow("Invalid or expired");

    const previous = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });
    };
    try {
      const tokens = await antigravity.exchangeToken(config, "code", REDIRECT, VERIFIER, state);
      expect(tokens.access_token).toBe("access");
      expect(calls[0].init.redirect).toBe("error");
      expect(calls[0].init.signal).toBeDefined();
      expect(new URLSearchParams(calls[0].init.body).get("code_verifier")).toBe(VERIFIER);
    } finally {
      globalThis.fetch = previous;
    }
    await expect(antigravity.exchangeToken(config, "code", REDIRECT, VERIFIER, state)).rejects.toThrow("Invalid or expired");
  });

  it("expires logins after ten minutes and bounds pending logins", async () => {
    const realNow = Date.now;
    const base = realNow();
    const challenge = generateCodeChallenge(VERIFIER);
    Date.now = () => base + 11 * 60 * 1000;
    try {
      await antigravity.exchangeToken(config, "", REDIRECT, "", "prune-before-cap").catch(() => {});
      for (let i = 0; i < 256; i++) {
        authUrl(`cap-${base}-${i}`, challenge);
      }
      expect(() => authUrl(`cap-${base}-overflow`, challenge)).toThrow("Too many pending Antigravity sign-ins");
      Date.now = () => base + 22 * 60 * 1000;
      await antigravity.exchangeToken(config, "", REDIRECT, "", "prune-after-cap").catch(() => {});
      expect(() => authUrl(`cap-${base}-after-expiry`, challenge)).not.toThrow();
    } finally {
      Date.now = realNow;
    }
  });

  it("validates token responses and never forwards Google bodies", async () => {
    const previous = globalThis.fetch;
    const calls = [];
    try {
      globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response("upstream-secret", { status: 400 });
      };
      const failedState = `state-${crypto.randomUUID()}`;
      authUrl(failedState);
      let failure;
      try {
        await antigravity.exchangeToken(config, "code", REDIRECT, VERIFIER, failedState);
      } catch (error) {
        failure = error;
      }
      expect(failure.message).toBe("Antigravity token exchange failed (HTTP 400).");
      expect(failure.message).not.toContain("upstream-secret");
      expect(calls[0].init.redirect).toBe("error");
      expect(calls[0].init.signal).toBeDefined();

      const invalidResponses = [
        { access_token: "access", expires_in: 3600 },
        { access_token: "access", refresh_token: "refresh", expires_in: 0 },
        { access_token: "access", refresh_token: "refresh", expires_in: 86401 },
        { access_token: "", refresh_token: "refresh", expires_in: 3600 },
      ];
      for (const payload of invalidResponses) {
        globalThis.fetch = async () => Response.json(payload);
        const state = `state-${crypto.randomUUID()}`;
        authUrl(state);
        await expect(antigravity.exchangeToken(config, "code", REDIRECT, VERIFIER, state)).rejects.toThrow("valid offline access");
      }
    } finally {
      globalThis.fetch = previous;
    }
  });

  it("fails closed without leaking Google bodies from userinfo", async () => {
    const previous = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response("sensitive-google-body", { status: 500 });
    };
    try {
      let failure;
      try {
        await antigravity.postExchange({ access_token: "token" });
      } catch (error) {
        failure = error;
      }
      expect(failure.message).toBe("Antigravity identity check failed (HTTP 500).");
      expect(failure.message).not.toContain("sensitive-google-body");
      expect(calls[0].init.redirect).toBe("error");
      expect(calls[0].init.signal).toBeDefined();
    } finally {
      globalThis.fetch = previous;
    }
  });
});

describe("Antigravity reconnect keeps the original Google account", () => {
  const created = [];

  afterEach(async () => {
    while (created.length) await deleteProviderConnection(created.pop());
  });

  it("refuses a different account and leaves the connection unchanged", async () => {
    const connection = await createProviderConnection({
      provider: "antigravity",
      authType: "oauth",
      email: "First@Example.com",
      accessToken: "old-access",
      providerSpecificData: { keep: "yes" },
    });
    created.push(connection.id);
    await expect(updateProviderConnection(connection.id, {
      authType: "oauth",
      email: "other@example.com",
      accessToken: "new-access",
      providerSpecificData: { added: "no" },
    })).rejects.toThrow("original Google account");
    const stored = await getProviderConnectionById(connection.id);
    expect(stored.accessToken).toBe("old-access");
    expect(stored.providerSpecificData).toEqual({ keep: "yes" });
  });

  it("reconnects the same account case-insensitively and merges provider data", async () => {
    const connection = await createProviderConnection({
      provider: "antigravity",
      authType: "oauth",
      email: "First@Example.com",
      accessToken: "old-access",
      providerSpecificData: { keep: "yes" },
    });
    created.push(connection.id);
    const updated = await updateProviderConnection(connection.id, {
      authType: "oauth",
      email: "first@example.COM",
      accessToken: "new-access",
      providerSpecificData: { added: "yes" },
    });
    expect(updated.accessToken).toBe("new-access");
    expect(updated.providerSpecificData).toEqual({ keep: "yes", added: "yes" });
  });

  it("reconnects a legacy row without an email", async () => {
    const connection = await createProviderConnection({
      provider: "antigravity",
      authType: "oauth",
      name: "Legacy Antigravity",
      accessToken: "old-access",
      providerSpecificData: { keep: "yes" },
    });
    created.push(connection.id);
    const updated = await updateProviderConnection(connection.id, {
      authType: "oauth",
      email: "new@example.com",
      accessToken: "new-access",
      providerSpecificData: { added: "yes" },
    });
    expect(updated.email).toBe("new@example.com");
    expect(updated.providerSpecificData).toEqual({ keep: "yes", added: "yes" });
  });

  it("merges provider data when a duplicate sign-in updates the existing row", async () => {
    const connection = await createProviderConnection({
      provider: "antigravity",
      authType: "oauth",
      email: "dupe@example.com",
      accessToken: "old-access",
      providerSpecificData: { keep: "yes" },
    });
    created.push(connection.id);
    const merged = await createProviderConnection({
      provider: "antigravity",
      authType: "oauth",
      email: "dupe@example.com",
      accessToken: "new-access",
      providerSpecificData: { added: "yes" },
    });
    expect(merged.id).toBe(connection.id);
    expect(merged.accessToken).toBe("new-access");
    expect(merged.providerSpecificData).toEqual({ keep: "yes", added: "yes" });
  });
});

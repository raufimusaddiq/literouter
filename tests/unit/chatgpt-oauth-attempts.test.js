import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  createAuthorizationAttempt,
  consumeAuthorizationAttempt,
  getAuthorizationAttempt,
  resetAuthorizationAttemptsForTests,
} from "../../src/lib/oauth/authorizationAttempts.js";
import { generateAuthData, exchangeTokens } from "../../src/lib/oauth/providers/index.js";
import {
  assertChatgptReconnectSubject,
  assertChatgptRedirectUri,
  formatChatgptExchangeError,
  selectChatgptClientId,
} from "../../src/lib/oauth/providers/chatgpt.js";
import {
  assertChatgptAgentHostId,
  CHATGPT_AGENT_HOST_ID_FILE,
  resolveChatgptAgentHostId,
} from "../../src/lib/oauth/utils/chatgptAgentHost.js";

const REDIRECT = "http://127.0.0.1:1455/auth/callback";
const HOST_ID = "urn:uuid:123e4567-e89b-42d3-a456-426614174000";
const tempDirs = [];
let originalHostId;

beforeAll(() => {
  originalHostId = process.env.LITEROUTER_CHATGPT_AGENT_HOST_ID;
  process.env.LITEROUTER_CHATGPT_AGENT_HOST_ID = HOST_ID;
  resetAuthorizationAttemptsForTests();
});

afterAll(() => {
  if (originalHostId === undefined) delete process.env.LITEROUTER_CHATGPT_AGENT_HOST_ID;
  else process.env.LITEROUTER_CHATGPT_AGENT_HOST_ID = originalHostId;
  resetAuthorizationAttemptsForTests();
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lr-chatgpt-attempt-"));
  tempDirs.push(dir);
  return dir;
}

const attemptInput = (overrides = {}) => ({
  provider: "chatgpt",
  state: "state-1",
  redirectUri: REDIRECT,
  codeVerifier: "verifier-1",
  codeChallenge: "challenge-1",
  nonce: "nonce-1",
  ...overrides,
});

describe("ChatGPT authorization attempts", () => {
  it("keeps an attempt server-side and consumes it once for the same provider", () => {
    const created = createAuthorizationAttempt(attemptInput());
    expect(created).toMatchObject({ provider: "chatgpt", state: "state-1", redirectUri: REDIRECT });
    expect(getAuthorizationAttempt("codex", "state-1")).toBeNull();
    expect(getAuthorizationAttempt("chatgpt", "state-1")?.codeVerifier).toBe("verifier-1");
    expect(consumeAuthorizationAttempt("chatgpt", "state-1")?.nonce).toBe("nonce-1");
    expect(consumeAuthorizationAttempt("chatgpt", "state-1")).toBeNull();
  });

  it("expires an attempt after its TTL", () => {
    createAuthorizationAttempt(attemptInput({ state: "state-exp", nowMs: 1000, ttlMs: 50 }));
    expect(getAuthorizationAttempt("chatgpt", "state-exp", 1020)).not.toBeNull();
    expect(getAuthorizationAttempt("chatgpt", "state-exp", 1100)).toBeNull();
  });

  it("does not return the PKCE verifier in authorization data", async () => {
    const data = await generateAuthData("chatgpt", REDIRECT, {});
    expect(data.codeVerifier).toBeUndefined();
    expect(data.codeChallenge).toBeUndefined();
    expect(data.state).toBeTruthy();

    const attempt = getAuthorizationAttempt("chatgpt", data.state);
    expect(attempt).toMatchObject({ redirectUri: REDIRECT, provider: "chatgpt" });
    expect(attempt.codeVerifier.length).toBeGreaterThanOrEqual(32);
    expect(attempt.codeVerifier).not.toBe(data.state);
    expect(attempt.nonce).not.toBe(data.state);
    expect(attempt.nonce).not.toBe(attempt.codeVerifier);
  });

  it("sends the independent nonce and never a verifier in the authorization URL", async () => {
    const data = await generateAuthData("chatgpt", REDIRECT, {});
    const attempt = getAuthorizationAttempt("chatgpt", data.state);
    const url = new URL(data.authUrl);
    expect(url.searchParams.get("state")).toBe(data.state);
    expect(url.searchParams.get("nonce")).toBe(attempt.nonce);
    expect(url.searchParams.get("nonce")).not.toBe(data.state);
    expect(url.searchParams.get("code_challenge")).toBe(attempt.codeChallenge);
    expect(url.search).not.toContain("code_verifier");
    expect(url.search).not.toContain(attempt.codeVerifier);
  });

  it("requires the exact loopback callback shape", async () => {
    expect(assertChatgptRedirectUri(REDIRECT)).toBe(REDIRECT);
    await expect(generateAuthData("chatgpt", "http://localhost:1455/auth/callback", {})).rejects.toThrow(/127\.0\.0\.1/);
    await expect(generateAuthData("chatgpt", "http://127.0.0.1:1455/callback", {})).rejects.toThrow(/auth\/callback/);
    await expect(generateAuthData("chatgpt", "https://example.com/auth/callback", {})).rejects.toThrow(/127\.0\.0\.1/);
  });

  it("rejects a missing, unknown, mismatched or reused attempt at exchange", async () => {
    await expect(exchangeTokens("chatgpt", "code", REDIRECT, undefined, "", {})).rejects.toThrow(/missing state/);
    await expect(exchangeTokens("chatgpt", "code", REDIRECT, undefined, "unknown", {})).rejects.toThrow(/missing, expired or already used/);

    createAuthorizationAttempt(attemptInput({ state: "state-redirect" }));
    await expect(exchangeTokens("chatgpt", "code", "http://127.0.0.1:9999/auth/callback", undefined, "state-redirect", {}))
      .rejects.toThrow(/redirect URI does not match/);

    createAuthorizationAttempt(attemptInput({ state: "state-verifier" }));
    await expect(exchangeTokens("chatgpt", "code", REDIRECT, "other-verifier", "state-verifier", {}))
      .rejects.toThrow(/code verifier does not match/);

    createAuthorizationAttempt(attemptInput({ state: "state-reconnect", reconnectConnectionId: "conn-1" }));
    await expect(exchangeTokens("chatgpt", "code", REDIRECT, undefined, "state-reconnect", { reconnectConnectionId: "conn-2" }))
      .rejects.toThrow(/reconnect target does not match/);

    createAuthorizationAttempt(attemptInput({ state: "state-once" }));
    expect(consumeAuthorizationAttempt("chatgpt", "state-once")).not.toBeNull();
    expect(consumeAuthorizationAttempt("chatgpt", "state-once")).toBeNull();
  });
});

describe("ChatGPT returning sign-in", () => {
  it("reuses the selected connection's issued client ID and rejects a conflicting callback", () => {
    const reconnect = { reconnectConnectionId: "conn-1", issuedClientId: "oaiapp_saved" };
    expect(selectChatgptClientId(reconnect, undefined)).toBe("oaiapp_saved");
    expect(selectChatgptClientId(reconnect, "oaiapp_saved")).toBe("oaiapp_saved");
    expect(() => selectChatgptClientId(reconnect, "oaiapp_other")).toThrow(/does not match the selected connection/);
    expect(() => selectChatgptClientId({ reconnectConnectionId: "conn-1" }, undefined)).toThrow(/no issued client ID/);
  });

  it("requires a callback-issued client ID for a new account and rejects the registration sentinel", () => {
    expect(selectChatgptClientId({ issuedClientId: null }, "oaiapp_new")).toBe("oaiapp_new");
    expect(() => selectChatgptClientId({ issuedClientId: null }, undefined)).toThrow(/issued client_id/);
    expect(() => selectChatgptClientId({ issuedClientId: null }, "dynamic_agent_client")).toThrow(/issued client_id/);
  });

  it("compares the verified subject with the selected connection before writing", () => {
    const attempt = { reconnectConnectionId: "conn-1", expectedSubject: "subject-1" };
    expect(assertChatgptReconnectSubject(attempt, { sub: "subject-1" })).toEqual({ sub: "subject-1" });
    expect(() => assertChatgptReconnectSubject(attempt, { sub: "subject-2" })).toThrow(/does not match the selected connection/);
    expect(() => assertChatgptReconnectSubject({ reconnectConnectionId: "conn-1" }, { sub: "subject-1" }))
      .toThrow(/no verified subject/);
    expect(assertChatgptReconnectSubject(null, { sub: "subject-1" })).toEqual({ sub: "subject-1" });
  });
});

describe("ChatGPT token exchange errors", () => {
  it("returns a machine code and never the raw response body", () => {
    const message = formatChatgptExchangeError(400, JSON.stringify({
      error: { code: "invalid_grant", message: "secret-refresh-token-material" },
    }));
    expect(message).toBe("ChatGPT token exchange failed (HTTP 400): invalid_grant");
    expect(message).not.toContain("secret-refresh-token-material");

    const html = formatChatgptExchangeError(503, "<html>secret upstream body</html>");
    expect(html).toBe("ChatGPT token exchange failed (HTTP 503)");
    expect(html).not.toContain("secret upstream body");
  });
});

describe("ChatGPT agent host ID storage", () => {
  it("refuses to overwrite a malformed stored host ID", async () => {
    const dir = tempDir();
    const file = path.join(dir, CHATGPT_AGENT_HOST_ID_FILE);
    fs.writeFileSync(file, "not-a-host-id");
    await expect(resolveChatgptAgentHostId({}, dir)).rejects.toThrow(/malformed/);
    expect(fs.readFileSync(file, "utf8")).toBe("not-a-host-id");
  });

  it("creates one host ID under a creation race", async () => {
    const dir = tempDir();
    const ids = await Promise.all(Array.from({ length: 16 }, () => resolveChatgptAgentHostId({}, dir)));
    const stored = fs.readFileSync(path.join(dir, CHATGPT_AGENT_HOST_ID_FILE), "utf8");
    expect(stored).toMatch(/^urn:uuid:/);
    expect(new Set(ids)).toEqual(new Set([stored]));
    expect(fs.readdirSync(dir)).toEqual([CHATGPT_AGENT_HOST_ID_FILE]);
    expect(fs.statSync(path.join(dir, CHATGPT_AGENT_HOST_ID_FILE)).mode & 0o777).toBe(0o600);
  });

  it("fails closed on an invalid operator override", () => {
    expect(assertChatgptAgentHostId(HOST_ID)).toBe(HOST_ID);
    expect(() => assertChatgptAgentHostId("laptop")).toThrow(/must be/);
  });
});

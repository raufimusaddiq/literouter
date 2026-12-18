import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "crypto";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import googleAiPlan from "../../src/lib/oauth/providers/google-ai-plan.js";
import { generateCodeChallenge } from "../../src/lib/oauth/utils/pkce.js";

const config = {
  clientId: "client-id",
  clientSecret: "client-secret",
  authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  scopes: ["openid", "email"],
};

describe("Google AI plan OAuth uses a random nonce bound to the attempt", () => {
  let originalFetch;
  let originalId;
  let originalSecret;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalId = process.env.GOOGLE_AI_PLAN_CLIENT_ID;
    originalSecret = process.env.GOOGLE_AI_PLAN_CLIENT_SECRET;
    process.env.GOOGLE_AI_PLAN_CLIENT_ID = config.clientId;
    process.env.GOOGLE_AI_PLAN_CLIENT_SECRET = config.clientSecret;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalId === undefined) delete process.env.GOOGLE_AI_PLAN_CLIENT_ID;
    else process.env.GOOGLE_AI_PLAN_CLIENT_ID = originalId;
    if (originalSecret === undefined) delete process.env.GOOGLE_AI_PLAN_CLIENT_SECRET;
    else process.env.GOOGLE_AI_PLAN_CLIENT_SECRET = originalSecret;
  });

  it("generates a random nonce, not one derived from the public code challenge", () => {
    const verifier = "v".repeat(43);
    const challenge = generateCodeChallenge(verifier);
    const first = new URL(googleAiPlan.buildAuthUrl(config, "https://app.test/callback", "state-nonce-1", challenge));
    const second = new URL(googleAiPlan.buildAuthUrl(config, "https://app.test/callback", "state-nonce-2", challenge));
    const nonce1 = first.searchParams.get("nonce");
    const nonce2 = second.searchParams.get("nonce");
    const derived = createHash("sha256").update(`nonce:${challenge}`).digest("base64url");

    expect(nonce1).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(nonce1).not.toBe(derived);
    expect(nonce1).not.toBe(nonce2);
    expect(nonce2).not.toBe(derived);
  });

  it("verifies the ID token against the nonce stored for its state and rejects the challenge-derived nonce", async () => {
    const keyPair = await generateKeyPair("RS256");
    const jwk = await exportJWK(keyPair.publicKey);
    const kid = "nonce-key";
    const quotaScope = "https://www.googleapis.com/auth/generative-language.peruserquota";
    let tokenRequests = 0;

    const signIdToken = (nonce) => new SignJWT({
      nonce,
      email: "user@example.test",
      email_verified: true,
    })
      .setProtectedHeader({ alg: "RS256", kid })
      .setIssuer("https://accounts.google.com")
      .setAudience(config.clientId)
      .setSubject("subject-nonce")
      .setExpirationTime("5m")
      .sign(keyPair.privateKey);

    globalThis.fetch = async (input, init = {}) => {
      const url = String(input);
      if (url.includes("googleapis.com/oauth2")) {
        return Response.json({ keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }] });
      }
      tokenRequests += 1;
      const form = new URLSearchParams(init.body);
      if (form.get("grant_type") === "authorization_code") {
        const id_token = await signIdToken(form.get("code") === "wrong-nonce-code"
          ? createHash("sha256").update(`nonce:${challenge}`).digest("base64url")
          : currentNonce);
        return Response.json({
          access_token: "access",
          refresh_token: `refresh-${form.get("code")}`,
          expires_in: 3600,
          scope: `openid email ${quotaScope}`,
          id_token,
        });
      }
      return Response.json({ access_token: "refreshed-access", expires_in: 3600 });
    };

    const verifier = "v".repeat(43);
    const redirectUri = "https://app.test/callback";
    const challenge = generateCodeChallenge(verifier);

    googleAiPlan.buildAuthUrl(config, redirectUri, "state-wrong-nonce", challenge);
    await expect(
      googleAiPlan.exchangeToken(config, "wrong-nonce-code", redirectUri, verifier, "state-wrong-nonce"),
    ).rejects.toThrow("unexpected identity");

    let currentNonce = new URL(googleAiPlan.buildAuthUrl(config, redirectUri, "state-right-nonce", challenge))
      .searchParams.get("nonce");
    const tokens = await googleAiPlan.exchangeToken(config, "right-nonce-code", redirectUri, verifier, "state-right-nonce");
    expect(tokens.email).toBe("user@example.test");
    expect(tokens.sub).toBe("subject-nonce");
    expect(tokenRequests).toBe(3);

    await expect(
      googleAiPlan.exchangeToken(config, "right-nonce-code", redirectUri, verifier, "state-right-nonce"),
    ).rejects.toThrow("missing, expired or already used");
  });
});

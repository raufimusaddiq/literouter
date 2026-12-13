import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { GoogleAiPlanExecutor } from "../../open-sse/executors/google-ai-plan.js";
import { generateDpopKey, isDpopPrivateJwk, signDpopProof } from "../../open-sse/utils/dpop.js";
import { exchangeGoogleAiPlanCode, refreshGoogleAiPlanToken } from "../../open-sse/services/googleAiPlanAuth.js";
import googleAiPlan, { verifyGoogleIdToken } from "../../src/lib/oauth/providers/google-ai-plan.js";
import { generateCodeChallenge } from "../../src/lib/oauth/utils/pkce.js";
import { PROVIDERS } from "../../open-sse/providers/index.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { resolveProviderAlias } from "../../open-sse/services/model.js";
import { toProviderConnectionResponse } from "../../src/lib/providerConnectionResponse.js";

const JWK = gen.record({
  kty: gen.constantFrom("EC"),
  crv: gen.constantFrom("P-256"),
  x: gen.string({ minLength: 1, maxLength: 20 }),
  y: gen.string({ minLength: 1, maxLength: 20 }),
  d: gen.string({ minLength: 1, maxLength: 20 }),
});

describe("Google AI plan credentials stay private and billing-fenced", () => {
  propTest(
    "connection responses never return the DPoP key",
    property(JWK, (dpopJwk) => {
      const safe = toProviderConnectionResponse({
        id: "conn",
        provider: "google-ai-plan",
        accessToken: "access",
        refreshToken: "refresh",
        providerSpecificData: { dpopJwk, baseUrl: "https://example.test" },
      });
      expect(safe.accessToken, "access").toBeUndefined();
      expect(safe.refreshToken, "refresh").toBeUndefined();
      expect(safe.providerSpecificData.dpopJwk, "dpop").toBeUndefined();
      expect(safe.providerSpecificData.baseUrl, "baseUrl").toBe("https://example.test");
    }),
  );

  it("signs DPoP proofs with a public-only header and the token endpoint target", async () => {
    const key = await generateDpopKey();
    expect(isDpopPrivateJwk(key), "private-jwk").toBe(true);
    const proof = await signDpopProof({
      key,
      url: "https://oauth2.googleapis.com/token?ignored=1",
      jti: "proof-id",
      iat: 1700000000,
      nonce: "server-nonce",
    });
    const [header, claims, signature] = proof.split(".");
    const decodedHeader = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
    const decodedClaims = JSON.parse(Buffer.from(claims, "base64url").toString("utf8"));
    expect(decodedHeader.alg, "alg").toBe("ES256");
    expect(decodedHeader.jwk, "public-jwk").toEqual({ kty: key.kty, crv: key.crv, x: key.x, y: key.y });
    expect(decodedClaims.htu, "htu").toBe("https://oauth2.googleapis.com/token");
    expect(decodedClaims.htm, "htm").toBe("POST");
    expect(decodedClaims.nonce, "nonce").toBe("server-nonce");
    expect(signature.length, "signature").toBeGreaterThan(0);
  });

  it("ends a grant that has no DPoP key before any network call", async () => {
    const result = await refreshGoogleAiPlanToken({ refreshToken: "refresh", providerSpecificData: {} });
    expect(result, "guarded").toEqual({ error: "unrecoverable_refresh_error" });
  });

  propTest(
    "requests send the plan bearer only, never an API key",
    property(gen.string({ minLength: 1, maxLength: 24 }), gen.string({ minLength: 1, maxLength: 24 }), (accessToken, apiKey) => {
      const executor = new GoogleAiPlanExecutor();
      const headers = executor.buildHeaders({ accessToken, apiKey });
      expect(headers.Authorization, "bearer").toBe(`Bearer ${accessToken}`);
      expect(headers["x-goog-api-key"], "api-key").toBeUndefined();
      expect(headers["x-goog-user-project"], "quota-project").toBeUndefined();
      expect(headers.DPoP, "dpop-header").toBeUndefined();
    }),
  );

  propTest(
    "translated bodies are stateless Interactions requests",
    property(gen.string({ minLength: 1, maxLength: 30 }), (text) => {
      const body = new GoogleAiPlanExecutor().transformRequest("gemini-4-hydrogen", {
        contents: [{ role: "user", parts: [{ text: `t${text}` }] }],
        generationConfig: { temperature: 0.5 },
      });
      expect(body.model, "model").toBe("gemini-4-hydrogen");
      expect(body.store, "store").toBe(false);
      expect(body.stream, "stream").toBe(true);
      expect(body.input, "input").toHaveLength(1);
    }),
  );
});

describe("Google AI plan sign-in is verified and single-use", () => {
  const config = {
    clientId: "client-id",
    clientSecret: "client-secret",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    scopes: ["openid", "email"],
  };

  async function keySetFor(keyPair, kid) {
    const jwk = await exportJWK(keyPair.publicKey);
    return createLocalJWKSet({ keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }] });
  }

  async function idToken(keyPair, kid, { nonce, audience = config.clientId, subject = "subject-1" }) {
    return new SignJWT({ nonce, email: "user@example.test", email_verified: true })
      .setProtectedHeader({ alg: "RS256", kid })
      .setIssuer("https://accounts.google.com")
      .setAudience(audience)
      .setSubject(subject)
      .setExpirationTime("5m")
      .sign(keyPair.privateKey);
  }

  it("only accepts an ID token signed by the trusted Google keys for this nonce", async () => {
    const trusted = await generateKeyPair("RS256");
    const attacker = await generateKeyPair("RS256");
    const trustedJwks = await keySetFor(trusted, "trusted");
    const nonce = "nonce-1";

    const signed = await idToken(trusted, "trusted", { nonce });
    expect(await verifyGoogleIdToken(signed, { clientId: config.clientId, nonce, jwks: trustedJwks }))
      .toEqual({ sub: "subject-1", email: "user@example.test" });

    const forged = await idToken(attacker, "trusted", { nonce });
    await expect(verifyGoogleIdToken(forged, { clientId: config.clientId, nonce, jwks: trustedJwks }))
      .rejects.toThrow("unexpected identity");

    const wrongNonce = await idToken(trusted, "trusted", { nonce: "other" });
    await expect(verifyGoogleIdToken(wrongNonce, { clientId: config.clientId, nonce, jwks: trustedJwks }))
      .rejects.toThrow("unexpected identity");

    const wrongAudience = await idToken(trusted, "trusted", { nonce, audience: "other-client" });
    await expect(verifyGoogleIdToken(wrongAudience, { clientId: config.clientId, nonce, jwks: trustedJwks }))
      .rejects.toThrow("unexpected identity");
  });

  it("binds the callback to its state, redirect URI and PKCE verifier and burns it once", async () => {
    const verifier = "v".repeat(43);
    const challenge = generateCodeChallenge(verifier);
    googleAiPlan.buildAuthUrl(config, "https://app.test/callback", "state-once", challenge);

    await expect(
      googleAiPlan.exchangeToken(config, "code", "https://evil.test/callback", verifier, "state-once"),
    ).rejects.toThrow("callback URL");
    await expect(
      googleAiPlan.exchangeToken(config, "code", "https://app.test/callback", verifier, "state-once"),
    ).rejects.toThrow("missing, expired or already used");
  });

  it("does not return the token endpoint error_description to the client", async () => {
    const key = await generateDpopKey();
    const originalFetch = globalThis.fetch;
    const originalId = process.env.GOOGLE_AI_PLAN_CLIENT_ID;
    const originalSecret = process.env.GOOGLE_AI_PLAN_CLIENT_SECRET;
    process.env.GOOGLE_AI_PLAN_CLIENT_ID = "client-id";
    process.env.GOOGLE_AI_PLAN_CLIENT_SECRET = "client-secret";
    globalThis.fetch = async () => new Response(
      JSON.stringify({ error: "invalid_grant", error_description: "upstream secret detail" }),
      { status: 400, headers: { "content-type": "application/json" } },
    );
    try {
      await expect(
        exchangeGoogleAiPlanCode({ code: "code", codeVerifier: "verifier", redirectUri: "https://app.test/callback", key }),
      ).rejects.toThrow("Google sign-in failed (400). Sign in again.");
    } finally {
      globalThis.fetch = originalFetch;
      if (originalId === undefined) delete process.env.GOOGLE_AI_PLAN_CLIENT_ID;
      else process.env.GOOGLE_AI_PLAN_CLIENT_ID = originalId;
      if (originalSecret === undefined) delete process.env.GOOGLE_AI_PLAN_CLIENT_SECRET;
      else process.env.GOOGLE_AI_PLAN_CLIENT_SECRET = originalSecret;
    }
  });
});

describe("Google AI plan registry and error matrix", () => {
  it("binds the provider, alias and Flash-Lite capabilities", () => {
    expect(PROVIDERS["google-ai-plan"]?.format, "format").toBe("gemini");
    expect(resolveProviderAlias("gaip"), "alias").toBe("google-ai-plan");
    const caps = getCapabilitiesForModel("google-ai-plan", "gemini-flash-lite-latest");
    expect(caps.audioInput && caps.videoInput && caps.vision, "media").toBe(true);
    expect(caps.contextWindow, "context").toBe(1048576);
  });

  it("classifies quota, eligibility and plan errors without leaking upstream text", () => {
    const executor = new GoogleAiPlanExecutor();
    const response = (status) => new Response("", { status });

    const allowance = executor.parseError(
      response(429),
      JSON.stringify({ error: { code: 429, message: "You reached your monthly allowance", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "600s" }] } }),
    );
    expect(allowance.status, "allowance-status").toBe(429);
    expect(allowance.message, "allowance-message").toContain("monthly");
    expect(allowance.resetsAtMs, "reset").toBeGreaterThan(Date.now());

    const unavailable = executor.parseError(
      response(429),
      JSON.stringify({ error: { message: "Rate limit exceeded (limit: 0 requests per day)" } }),
    );
    expect(unavailable.status, "unavailable-status").toBe(400);

    const scope = executor.parseError(response(403), JSON.stringify({ error: { message: "Request had insufficient authentication scopes." } }));
    expect(scope.message, "scope").toContain("approve access");

    const eligible = executor.parseError(response(403), JSON.stringify({ error: { message: "PERMISSION_DENIED" } }));
    expect(eligible.message, "eligible").toContain("ai.dev/ultra");
  });
});

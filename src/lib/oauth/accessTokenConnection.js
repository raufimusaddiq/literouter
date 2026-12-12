import { createProviderConnection } from "@/models";
import { decodeJwtPayload, extractCodexAccountInfo } from "./providerHelpers.js";

export const LEGACY_ACCESS_TOKEN_PROVIDERS = new Set(["codex", "openai"]);

export function isLegacyAccessTokenProvider(provider) {
  return LEGACY_ACCESS_TOKEN_PROVIDERS.has(provider);
}

export async function createLegacyAccessTokenConnection(provider, accessToken) {
  if (!isLegacyAccessTokenProvider(provider)) {
    throw new Error("Bare access tokens are only supported for the legacy Codex provider");
  }

  const payload = decodeJwtPayload(accessToken) || {};
  const info = extractCodexAccountInfo(accessToken);
  const auth = payload["https://api.openai.com/auth"] || {};
  const profile = payload["https://api.openai.com/profile"] || {};

  const accountId = info.chatgptAccountId || auth.chatgpt_account_id || payload.account_id;
  const planType = info.chatgptPlanType || auth.chatgpt_plan_type || payload.plan_type;
  const email = profile.email || payload.email || payload.preferred_username || info.email || null;

  const providerSpecificData = { authMethod: "access_token" };
  if (accountId) providerSpecificData.chatgptAccountId = accountId;
  if (planType) providerSpecificData.chatgptPlanType = planType;
  if (payload.exp) providerSpecificData.jwtExp = payload.exp;

  return createProviderConnection({
    provider,
    authType: "access_token",
    accessToken,
    email,
    name: email || "ChatGPT Access Token",
    providerSpecificData,
    testStatus: "active",
  });
}

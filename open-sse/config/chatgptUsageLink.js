export const CHATGPT_USAGE_LINK_OAUTH = Object.freeze({
  clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
  authorizeUrl: "https://auth.openai.com/oauth/authorize",
  tokenUrl: "https://auth.openai.com/oauth/token",
  scope: "openid profile email offline_access",
  codeChallengeMethod: "S256",
  fixedPort: 1455,
  callbackPath: "/auth/callback",
  extraParams: Object.freeze({
    id_token_add_organizations: "true",
    codex_cli_simplified_flow: "true",
    originator: "codex_cli_rs",
  }),
  usageUrl: "https://chatgpt.com/backend-api/wham/usage",
  resetCreditsUrl: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
  resetCreditsConsumeUrl: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume",
  refreshLeadMs: 600000,
});

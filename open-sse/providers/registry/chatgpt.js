const CHATGPT_ISSUER = "https://auth.openai.com";
const CHATGPT_RESOURCE = "https://api.openai.com/v1";
const CHATGPT_SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

export default {
  id: "chatgpt",
  priority: 25,
  alias: "cg",
  uiAlias: "cg",
  display: {
    name: "ChatGPT Plan",
    icon: "openai",
    color: "#10A37F",
    website: "https://developers.openai.com/siwc/token-sharing-open-source",
    notice: {
      signupUrl: "https://chatgpt.com/",
    },
    kindNotice: {
      image: "Uses your ChatGPT plan through Sign in with ChatGPT. Plan usage covers the Responses API only; OpenAI bills plan usage outside this gateway.",
    },
  },
  category: "oauth",
  thinkingConfig: {
    options: ["auto", "low", "medium", "high", "xhigh", "max"],
    defaultMode: "auto",
  },
  transport: {
    baseUrl: `${CHATGPT_RESOURCE}/responses`,
    format: "openai-responses",
    forceStream: true,
  },
  models: [
    { id: "gpt-6.3-astra", name: "GPT 6.3 Astra" },
    { id: "gpt-6.3-astra-fast", name: "GPT 6.3 Astra Fast" },
  ],
  serviceKinds: ["llm"],
  oauth: {
    clientId: "dynamic_agent_client",
    dynamicClient: true,
    agentName: "LiteRouter",
    issuer: CHATGPT_ISSUER,
    authorizeUrl: `${CHATGPT_ISSUER}/api/accounts/authorize`,
    tokenUrl: `${CHATGPT_ISSUER}/api/accounts/oauth/token`,
    jwksUrl: `${CHATGPT_ISSUER}/.well-known/jwks.json`,
    resource: CHATGPT_RESOURCE,
    scope: CHATGPT_SCOPES,
    codeChallengeMethod: "S256",
    fixedPort: 1455,
    callbackPath: "/auth/callback",
    refresh: {
      encoding: "form",
      scope: CHATGPT_SCOPES,
    },
    maxRefreshAgeMs: 2592000000,
    trackRefreshAt: true,
  },
  features: {
    usage: false,
  },
};

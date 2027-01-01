export default {
  id: "adaption",
  priority: 127,
  alias: "adaption",
  aliases: [
    "adp",
  ],
  uiAlias: "adaption",
  display: {
    name: "Adaption",
    icon: "hub",
    color: "#1A1718",
    textIcon: "AD",
    website: "https://adaptionlabs.ai",
    notice: {
      text: "Adaption hosted models (pt_live_* keys): OpenAI Chat Completions, Anthropic Messages and Responses endpoints. Inference stacks (stack/<slug>) and harnesses are served by the Responses API only.",
      apiKeyUrl: "https://adaptionlabs.ai/app/settings?tab=api_keys",
    },
  },
  category: "apikey",
  authType: "apikey",
  authModes: ["apikey"],
  transport: {
    baseUrl: "https://api.prod.adaptionlabs.ai/api/v1/chat/completions",
    validateUrl: "https://api.prod.adaptionlabs.ai/api/v1/models",
    reasoningInject: { scope: "all" },
    auth: { combined: true, header: "Authorization", scheme: "bearer" },
  },
  transports: [
    {
      format: "openai",
      baseUrl: "https://api.prod.adaptionlabs.ai/api/v1/chat/completions",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    },
    {
      format: "claude",
      baseUrl: "https://api.prod.adaptionlabs.ai/api/v1/messages",
      auth: { combined: true, header: "Authorization", scheme: "bearer", anthropicVersion: true },
    },
    {
      format: "openai-responses",
      baseUrl: "https://api.prod.adaptionlabs.ai/api/v1/responses",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    },
  ],
  models: [
    { id: "gemma-4-31b-it", name: "Gemma 4 31B IT" },
    { id: "glm-5.2", name: "GLM 5.2" },
    { id: "qwen3.5-397b", name: "Qwen 3.5 397B" },
    { id: "gemma-4-26b-a4b-it", name: "Gemma 4 26B A4B IT" },
    { id: "qwen4-35b-a3b", name: "Qwen 4 35B A3B" },
    { id: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017" },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash" },
    { id: "nemotron-SEA-LION-v4.8-120b-a12b", name: "Nemotron SEA-LION v4.8 120B A12B" },
    { id: "qwen-SEA-LION-v5-397b-a17b-plus", name: "Qwen SEA-LION v5 397B A17B Plus" },
  ],
  passthroughModels: true,
};

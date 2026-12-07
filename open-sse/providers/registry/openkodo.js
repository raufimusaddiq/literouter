export default {
  id: "openkodo",
  priority: 126,
  alias: "openkodo",
  aliases: [
    "ok",
  ],
  uiAlias: "ok",
  display: {
    name: "OpenKodo",
    icon: "code",
    color: "#FF6A3D",
    textIcon: "OK",
    website: "https://openkodo.dev",
    notice: {
      text: "OpenKodo gateway (ok_live_* keys, api.openkodo.dev): one subscription for DeepSeek, GLM, Hunyuan, Claude Haiku and MiniMax over the OpenAI, Anthropic and Responses wires. GET /v1/models lists the live catalog.",
      apiKeyUrl: "https://openkodo.dev",
    },
  },
  category: "apikey",
  authType: "apikey",
  authModes: ["apikey"],
  transport: {
    baseUrl: "https://api.openkodo.dev/v1/chat/completions",
    validateUrl: "https://api.openkodo.dev/v1/models",
    usage: {
      url: "https://api.openkodo.dev/api/plugin/usage",
    },
    auth: { combined: true, header: "Authorization", scheme: "bearer" },
  },
  transports: [
    {
      format: "openai",
      baseUrl: "https://api.openkodo.dev/v1/chat/completions",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    },
    {
      format: "claude",
      baseUrl: "https://api.openkodo.dev/v1/messages",
      auth: { combined: true, header: "x-api-key", scheme: "raw", anthropicVersion: true },
    },
    {
      format: "openai-responses",
      baseUrl: "https://api.openkodo.dev/v1/responses",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    },
  ],
  models: [
    { id: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017" },
    { id: "deepseek-v4.1-flash-economy", name: "DeepSeek V4.1 Flash Eco" },
    { id: "deepseek-v4-pro-0813", name: "DeepSeek V4 Pro 0813" },
    { id: "glm-5.3", name: "GLM 5.3" },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash" },
    { id: "glm-5.3-flashx", name: "GLM 5.3 FlashX" },
    { id: "MiniMax-M4", name: "MiniMax M4" },
    { id: "hy4", name: "Hunyuan 4" },
    { id: "hy4-flash", name: "Hunyuan 4 Flash" },
    { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
  ],
  passthroughModels: true,
  features: {
    usage: true,
    usageApikey: true,
  },
  modelsFetcher: { url: "https://api.openkodo.dev/v1/models", type: "openai" },
};
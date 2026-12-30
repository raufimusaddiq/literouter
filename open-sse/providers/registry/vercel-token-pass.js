import gateway from "./vercel-ai-gateway.js";

export default {
  id: "vercel-token-pass",
  priority: 161,
  alias: "token-pass",
  uiAlias: "token-pass",
  display: {
    ...gateway.display,
    name: "Vercel Token Pass",
    textIcon: "TP",
    website: "https://vercel.com/docs/ai-gateway/token-pass",
    notice: {
      ...gateway.display.notice,
      text: "Use an AI Gateway key from a team with Token Pass or Token Pass Plus. Enable Restrict to Token Pass only when creating the key to prevent paid fallback.",
    },
  },
  category: "apikey",
  transport: {
    baseUrl: gateway.transport.baseUrl,
    validateUrl: gateway.transport.usage.url,
    usage: gateway.transport.usage,
    thinkingFormat: "openai",
  },
  serviceKinds: ["llm"],
  features: { usage: true, usageApikey: true },
  models: [
    { id: "zai/glm-5.4", name: "GLM 5.4" },
    { id: "zai/glm-5.3", name: "GLM 5.3" },
    { id: "zai/glm-5.3-flash", name: "GLM 5.3 Flash" },
    { id: "moonshotai/kimi-k3", name: "Kimi K3" },
    { id: "moonshotai/kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
    { id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
    { id: "deepseek/deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017" },
    { id: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214" },
    { id: "amazon/ergo-1.0", name: "Amazon Ergo 1.0" },
  ],
};

import { getGitHubUsage } from "./usage/github.js";
import { getGeminiUsage, getAntigravityUsage } from "./usage/google.js";
import { getClaudeUsage } from "./usage/claude.js";
import { getKiroUsage } from "./usage/kiro.js";
import { getMiniMaxUsage } from "./usage/minimax.js";
import { getCodeBuddyCnUsage, getCodeBuddyIntlUsage } from "./usage/codebuddy-cn.js";
import { getGrokCliUsage } from "./usage/grok-cli.js";
import { getKimiUsage } from "./usage/kimi.js";
import { getDeepseekUsage } from "./usage/deepseek.js";
import { getOpenRouterUsage } from "./usage/openrouter.js";
import { getOpenCodeGoUsage } from "./usage/opencode-go.js";
import { getGroqUsage } from "./usage/groq.js";
import { getZedUsage } from "./usage/zed.js";
import { getChatgptUsage } from "./usage/chatgpt.js";
import { getXiaomiMimoUsage } from "./usage/xiaomi-mimo.js";
import { getKenariUsage } from "./usage/kenari.js";
import { resolveQoderCredentials } from "./qoderModels.js";
import { getGlmUsage } from "./usage/glm.js";
import { getCommandCodeUsage } from "./usage/commandcode.js";
import { getClinepassUsage } from "./usage/clinepass.js";
import { getSyntheticUsage } from "./usage/synthetic.js";
import { getDeepRelayUsage } from "./usage/deeprelay.js";
import { getOpenKodoUsage } from "./usage/openkodo.js";
import { getGoogleAiPlanUsage } from "./usage/google-ai-plan.js";
import { getOpenDesignUsage } from "./usage/opendesign.js";
import { throwIfAborted } from "./usage/shared.js";
import {
  getIflowUsage,
  getOllamaUsage,
  getVercelAiGatewayUsage,
  getQoderUsage,
} from "./usage/misc.js";

export function resolveOpenCodeGoCredential(connection = {}) {
  return connection.apiKey || connection.accessToken || null;
}

const USAGE_HANDLERS = {
  github: (c) => getGitHubUsage(c.accessToken, c.providerSpecificData, c.proxyOptions, c.signal),
  "gemini-cli": (c) => getGeminiUsage(c.accessToken, c.providerDataWithProjectId, c.proxyOptions, c.signal),
  "google-ai-plan": (c) => getGoogleAiPlanUsage(c.accessToken, c.proxyOptions, c.signal),
  antigravity: (c) => getAntigravityUsage(c.accessToken, c.providerSpecificData, c.proxyOptions, c.signal),
  claude: (c) => getClaudeUsage(c.accessToken, c.proxyOptions, { force: c.force, connectionId: c.includeLive === false ? null : c.connectionId, signal: c.signal }),
  kiro: (c) => getKiroUsage(c.accessToken, c.providerSpecificData, c.proxyOptions, c.signal),
  qoder: async (c) => {
    let resolved = null;
    try {
      resolved = await resolveQoderCredentials(c, c.proxyOptions, c.signal);
    } catch (error) {
      if (c.signal?.aborted) throw error;
    }
    return getQoderUsage(resolved?.accessToken || c.accessToken, c.proxyOptions, c.signal);
  },
  iflow: (c) => getIflowUsage(c.accessToken),
  ollama: (c) => getOllamaUsage(c.apiKey, c.providerSpecificData, c.proxyOptions, c.signal),
  glm: (c) => getGlmUsage(c.apiKey, c.provider, c.proxyOptions, c.signal),
  "glm-cn": (c) => getGlmUsage(c.apiKey, c.provider, c.proxyOptions, c.signal),
  minimax: (c) => getMiniMaxUsage(c.apiKey, c.provider, c.proxyOptions, c.signal),
  "minimax-cn": (c) => getMiniMaxUsage(c.apiKey, c.provider, c.proxyOptions, c.signal),
  "vercel-token-pass": (c) => getVercelAiGatewayUsage(c.apiKey, c.proxyOptions, c.signal, true),
  "vercel-ai-gateway": (c) => getVercelAiGatewayUsage(c.apiKey, c.proxyOptions, c.signal),
  "codebuddy-cn": (c) => getCodeBuddyCnUsage(c.accessToken, c.apiKey, c.providerSpecificData, c.proxyOptions, c.signal),
  "codebuddy-intl": (c) => getCodeBuddyIntlUsage(c.accessToken, c.apiKey, c.providerSpecificData, c.proxyOptions, c.signal),
  "grok-cli": (c) => getGrokCliUsage(c.accessToken, c.providerSpecificData, c.proxyOptions, c.signal),
  kimi: (c) => getKimiUsage(c.accessToken, c.apiKey, c.proxyOptions, c.providerSpecificData, c.signal),
  "opencode-go": (c) => getOpenCodeGoUsage(resolveOpenCodeGoCredential(c), c.proxyOptions, c.signal),
  deepseek: (c) => getDeepseekUsage(c.apiKey, c.proxyOptions, c.signal),
  groq: (c) => getGroqUsage(c.apiKey, c.proxyOptions, c.signal),
  openrouter: (c) => getOpenRouterUsage(c.apiKey || c.accessToken, c.proxyOptions, c.signal),
  zed: (c) => getZedUsage(c.accessToken, c.providerSpecificData, c.proxyOptions, c.signal),
  chatgpt: (c) => getChatgptUsage(c),
  "xiaomi-mimo": (c) => getXiaomiMimoUsage(c.accessToken, c.providerSpecificData, c.proxyOptions, c.signal),
  commandcode: (c) => getCommandCodeUsage(c.apiKey, c.proxyOptions, c.signal),
  kenari: (c) => getKenariUsage(c.apiKey, c.proxyOptions, c.signal),
  synthetic: (c) => getSyntheticUsage(c.apiKey, c.proxyOptions, c.signal),
  deeprelay: (c) => getDeepRelayUsage(c.apiKey, c.proxyOptions, c.signal),
  openkodo: (c) => getOpenKodoUsage(c.apiKey, c.proxyOptions, c.signal),
  "opendesign-go": (c) => getOpenDesignUsage(c),
  clinepass: (c) => getClinepassUsage(c.accessToken, c.apiKey, c.proxyOptions, c.signal),
};

export async function getUsageForProvider(connection, proxyOptions = null, options = {}) {
  const signal = options.signal || null;
  throwIfAborted(signal);
  const { provider, id, accessToken, apiKey, providerSpecificData, projectId } = connection;
  const providerDataWithProjectId = {
    ...(providerSpecificData || {}),
    ...(projectId ? { projectId } : {}),
  };

  const handler = USAGE_HANDLERS[provider];
  if (!handler) return { message: `Usage API not implemented for ${provider}` };
  return await handler({
    provider,
    connectionId: id,
    accessToken,
    apiKey,
    providerSpecificData,
    providerDataWithProjectId,
    proxyOptions,
    signal,
    force: options.force === true,
    includeLive: options.includeLive !== false,
    planLimitHitAt: connection.planLimitHitAt || null,
    usageLink: connection.usageLink || null,
  });
}

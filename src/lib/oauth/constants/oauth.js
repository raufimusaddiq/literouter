import { CHATGPT_USAGE_LINK_OAUTH } from "open-sse/config/chatgptUsageLink.js";
import { platform, arch } from "os";
import { ANTIGRAVITY_OAUTH_CLIENT, GOOGLE_OAUTH_CLIENT } from "open-sse/providers/shared.js";
import { PROVIDER_OAUTH, PROVIDERS as REGISTRY_PROVIDERS } from "open-sse/providers/index.js";

function getOAuthPlatformEnum() {
  const os = platform();
  const architecture = arch();
  if (os === "darwin") return architecture === "arm64" ? 2 : 1;
  if (os === "linux") return architecture === "arm64" ? 4 : 3;
  if (os === "win32") return 5;
  return 0;
}

export const CLAUDE_CONFIG = { ...PROVIDER_OAUTH["claude"] };

export const CHATGPT_CONFIG = { ...PROVIDER_OAUTH["chatgpt"] };

export const CHATGPT_USAGE_CONFIG = { ...CHATGPT_USAGE_LINK_OAUTH, extraParams: { ...CHATGPT_USAGE_LINK_OAUTH.extraParams } };

export const GEMINI_CONFIG = { ...GOOGLE_OAUTH_CLIENT, ...PROVIDER_OAUTH["gemini-cli"] };

export const QODER_CONFIG = { ...PROVIDER_OAUTH["qoder"] };

export const IFLOW_CONFIG = { ...PROVIDER_OAUTH["iflow"] };

export const ANTIGRAVITY_CONFIG = {
  ...ANTIGRAVITY_OAUTH_CLIENT,
  ...PROVIDER_OAUTH["antigravity"],
  loadCodeAssistClientMetadata: JSON.stringify({ ideType: 9, platform: getOAuthPlatformEnum(), pluginType: 2 }),
};

export function getOAuthClientMetadata() {
  return { ideType: 9, platform: getOAuthPlatformEnum(), pluginType: 2 };
}

export const GOOGLE_AI_PLAN_CONFIG = {
  ...PROVIDER_OAUTH["google-ai-plan"],
  clientId: process.env.GOOGLE_AI_PLAN_CLIENT_ID || "",
  clientSecret: process.env.GOOGLE_AI_PLAN_CLIENT_SECRET || "",
};

export const GITHUB_CONFIG = { ...PROVIDER_OAUTH["github"] };

export const KIRO_CONFIG = { ...PROVIDER_OAUTH["kiro"] };

export const AWS_REGION_PATTERN = /^[a-z]{2}-[a-z]+-\d{1,2}$/;

export function assertValidAwsRegion(region) {
  if (typeof region !== "string" || !AWS_REGION_PATTERN.test(region)) {
    throw new Error("Invalid region");
  }
  return region;
}

export const CURSOR_CONFIG = {
  ...PROVIDER_OAUTH["cursor"],
  tokenStoragePaths: {
    linux: "~/.config/Cursor/User/globalStorage/state.vscdb",
    macos: "/Users/<user>/Library/Application Support/Cursor/User/globalStorage/state.vscdb",
    windows: "%APPDATA%\\Cursor\\User\\globalStorage\\state.vscdb",
  },
};

export const KIMI_CONFIG = {
  ...PROVIDER_OAUTH["kimi"],
  clientId:
    process.env.KIMI_CODING_OAUTH_CLIENT_ID ||
    process.env.KIMI_OAUTH_CLIENT_ID ||
    REGISTRY_PROVIDERS["kimi"]?.clientId ||
    PROVIDER_OAUTH["kimi"]?.clientId,
};
export const KILOCODE_CONFIG = { ...PROVIDER_OAUTH["kilocode"] };

export const CLINE_CONFIG = { ...PROVIDER_OAUTH["cline"] };

export const CLINEPASS_CONFIG = { ...PROVIDER_OAUTH["clinepass"] };

export const GITLAB_CONFIG = { ...PROVIDER_OAUTH["gitlab"] };

export const CODEBUDDY_CONFIG = { ...PROVIDER_OAUTH["codebuddy-cn"] };

export const CODEBUDDY_INTL_CONFIG = { ...PROVIDER_OAUTH["codebuddy-intl"] };

export const KIMCHI_CONFIG = { ...PROVIDER_OAUTH["kimchi"] };

export const GROK_CLI_CONFIG = { ...PROVIDER_OAUTH["grok-cli"] };

export const XIAOMI_MIMO_CONFIG = {
  platformUrl: process.env.MIMO_PLATFORM_URL || "https://platform.xiaomimimo.com",
  defaultBaseUrl: "https://api.xiaomimimo.com/v1",
  kn: "mimocode",
  callbackPath: "/",
  timeoutMs: 300000,
};

export const ZED_HOSTED_CONFIG = {
  webBaseUrl: "https://zed.dev",
  cloudBaseUrl: "https://cloud.zed.dev",
  llmBaseUrl: "https://cloud.zed.dev",
  defaultNativeAppPort: 58443,
  oauthTimeoutMs: 600_000,
};

export const OAUTH_TIMEOUT = 300000;

export const PROVIDERS = {
  CLAUDE: "claude",
  CHATGPT: "chatgpt",
  GEMINI: "gemini-cli",
  QODER: "qoder",
  IFLOW: "iflow",
  ANTIGRAVITY: "antigravity",
  GITHUB: "github",
  KIRO: "kiro",
  CURSOR: "cursor",
  KIMI: "kimi",
  KIMI_CODING: "kimi",
  KILOCODE: "kilocode",
  CLINE: "cline",
  CLINEPASS: "clinepass",
  GITLAB: "gitlab",
  CODEBUDDY: "codebuddy-cn",
  CODEBUDDY_INTL: "codebuddy-intl",
  KIMCHI: "kimchi",
  GROK_CLI: "grok-cli",
  ZED: "zed",
};

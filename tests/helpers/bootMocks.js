import { vi } from "#test/vi";

export function mockBootCollaborators() {
  const calls = {
    warn: vi.fn(),
    consoleCapture: vi.fn(),
    catalog: vi.fn(),
    modelSync: vi.fn(),
    kenariSync: vi.fn(),
    bootstrap: vi.fn(),
    outboundProxy: vi.fn(),
    claudeAgent: vi.fn(),
  };
  vi.mock("@/lib/auth/apiKeySecretWarning", () => ({ warnIfWeakApiKeySecret: (...a) => calls.warn(...a) }));
  vi.mock("@/lib/consoleLogBuffer", () => ({ initConsoleLogCapture: (...a) => calls.consoleCapture(...a) }));
  vi.mock("open-sse/providers/catalogOverride.js", () => ({
    installCatalogSource: (...a) => calls.catalog(...a),
    getCatalogPricing: () => null,
    getCatalogLimits: () => null,
    getCatalogModalities: () => null,
    invalidateCatalog: vi.fn(),
  }));
  vi.mock("@/lib/modelCatalog/sync.js", () => ({ startModelCatalogSync: (...a) => calls.modelSync(...a) }));
  vi.mock("@/lib/modelCatalog/kenariSync.js", () => ({ startKenariCatalogSync: (...a) => calls.kenariSync(...a) }));
  vi.mock("@/shared/services/bootstrap.js", () => {
    calls.bootstrap();
    return {};
  });
  vi.mock("@/lib/network/initOutboundProxy", () => {
    calls.outboundProxy();
    return { default: () => {}, ensureOutboundProxyInitialized: () => {} };
  });
  vi.mock("@/lib/claudeAgent/install.js", () => ({
    CLAUDE_AGENT_DIR: "",
    CLAUDE_AGENT_PACKAGE: "@anthropic-ai/claude-agent-sdk",
    CLAUDE_AGENT_VERSION: "0.3.337",
    INSTALL_LOG_TAIL_LINES: 8,
    packageRoot: () => "",
    findClaudeBinary: () => null,
    getInstallInfo: () => ({ installed: false, sdkVersion: null, claudePath: null, claudeVersion: null }),
    installClaudeAgent: () => Promise.resolve(null),
    isClaudeOAuthConnection: (conn) =>
      conn?.provider === "claude" && conn?.authType === "oauth" && typeof conn?.accessToken === "string" && conn.accessToken.includes("sk-ant-oat"),
    isClaudeSetupTokenConnection: (conn) => conn?.providerSpecificData?.claudeLoginMethod === "setup-token",
    ensureClaudeAgentInstalled: () => Promise.resolve(null),
    ensureClaudeAgentInstalledForConnections: (...a) => calls.claudeAgent(...a),
    getInstallLogTail: () => "",
    isInstalling: () => false,
    compareVersions: (a, b) => {
      const pa = String(a).split(".").map(Number);
      const pb = String(b).split(".").map(Number);
      for (let i = 0; i < 3; i += 1) {
        if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
      }
      return 0;
    },
  }));
  return calls;
}

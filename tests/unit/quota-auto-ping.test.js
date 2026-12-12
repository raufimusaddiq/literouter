import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "#test/vi";

vi.mock("open-sse/index.js", () => ({}), { virtual: true });

vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(),
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
}));

vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(),
}));

vi.mock("@/app/api/usage/[connectionId]/route.js", () => ({
  refreshAndUpdateCredentials: vi.fn(),
}));

vi.mock("@/shared/constants/config", () => ({
  QUOTA_AUTOPING_CONFIG: {
    tickIntervalMs: 60000,
    pingLeadMs: 5000,
    refreshAheadMs: 300000,
    failureCooldownMs: 900000,
    providers: {
      claude: {
        settingsKey: "claudeAutoPing",
        quotaKey: "session (5h)",
        pingModel: "claude-haiku-4-5-20251001",
        pingText: "hi",
        pingMaxTokens: 1,
      },
    },
  },
}));

vi.mock("open-sse/services/usage/claude.js", () => ({
  getClaudeUsage: vi.fn(),
}));

vi.mock("open-sse/executors/index.js", () => ({
  getExecutor: vi.fn(),
}));

describe("quota auto-ping", () => {
  let runQuotaAutoPingTick;
  let configureQuotaAutoPing;
  let deps;
  let state;
  let getClaudeUsage;
  let getExecutor;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useRealTimers();
    delete global.__quotaAutoPing;

    ({ getClaudeUsage } = await import("open-sse/services/usage/claude.js"));
    ({ getExecutor } = await import("open-sse/executors/index.js"));
    ({ runQuotaAutoPingTick, configureQuotaAutoPing } = await import("../../src/shared/services/quotaAutoPing.js"));

    deps = {
      getSettings: vi.fn(),
      getProviderConnections: vi.fn(),
      updateProviderConnection: vi.fn(),
      resolveConnectionProxyConfig: vi.fn().mockResolvedValue({}),
      refreshAndUpdateCredentials: vi.fn(async (connection) => ({ connection, refreshed: false })),
      getExecutor: vi.fn(() => ({
        execute: vi.fn().mockResolvedValue({ response: { ok: true } }),
      })),
    };
    state = { running: false, resetCache: {}, failureCache: {} };
    vi.setSystemTime(new Date("2026-01-01T12:00:00.000Z"));
  });

  it("does not ping when the setting is absent", async () => {
    deps.getSettings.mockResolvedValue({});

    await runQuotaAutoPingTick(deps, state);

    expect(deps.getProviderConnections).not.toHaveBeenCalled();
    expect(deps.getExecutor).not.toHaveBeenCalled();
  });

  it("starts the scheduler only when an account opts in", () => {
    vi.useFakeTimers();

    configureQuotaAutoPing({ claudeAutoPing: { connections: {} } });
    expect(vi.getTimerCount()).toBe(0);

    configureQuotaAutoPing({ claudeAutoPing: { connections: { "claude-1": true } } });
    expect(vi.getTimerCount()).toBe(1);
  });

  it("stops the scheduler when the last account opts out", () => {
    vi.useFakeTimers();
    configureQuotaAutoPing({ claudeAutoPing: { connections: { "claude-1": true } } });

    configureQuotaAutoPing({ claudeAutoPing: { connections: { "claude-1": false } } });

    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([10, 30, 54])("catches a Claude reset when the next tick is %p seconds late", async (seconds) => {
    const connection = { id: "claude-1", provider: "claude", authType: "oauth", accessToken: "token" };
    deps.getSettings.mockResolvedValue({ claudeAutoPing: { connections: { "claude-1": true } } });
    deps.getProviderConnections.mockImplementation(async ({ provider }) => provider === "claude" ? [connection] : []);
    deps.updateProviderConnection.mockImplementation(async (_id, patch) => Object.assign(connection, patch));
    getClaudeUsage.mockReset().mockResolvedValueOnce({
      quotas: { "session (5h)": { resetAt: "2026-01-01T12:00:00.000Z" } },
    }).mockResolvedValueOnce({
      quotas: { "session (5h)": { resetAt: "2026-01-01T17:00:00.000Z" } },
    }).mockResolvedValueOnce({
      quotas: { "session (5h)": { resetAt: "2026-01-01T22:00:00.000Z" } },
    });

    vi.setSystemTime(new Date(`2026-01-01T11:59:${String(seconds).padStart(2, "0")}.000Z`));
    await runQuotaAutoPingTick(deps, state);
    expect(deps.getExecutor).not.toHaveBeenCalled();

    vi.setSystemTime(new Date(`2026-01-01T12:00:${String(seconds).padStart(2, "0")}.000Z`));
    await runQuotaAutoPingTick(deps, state);
    expect(deps.getExecutor).toHaveBeenCalledTimes(1);
    expect(connection.lastPingedResetAt).toBe("2026-01-01T12:00:00.000Z");
    expect(connection.lastPingedResetKey).toBe("2026-01-01T12:00:00.000Z");

    vi.setSystemTime(new Date("2026-01-01T12:01:59.000Z"));
    await runQuotaAutoPingTick(deps, state);
    expect(deps.getExecutor).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date("2026-01-01T17:00:30.000Z"));
    await runQuotaAutoPingTick(deps, state);
    expect(deps.getExecutor).toHaveBeenCalledTimes(2);
    expect(connection.lastPingedResetKey).toBe("2026-01-01T17:00:00.000Z");
  });

  it.each(["HTTP error", "network error"])("retries a missed Claude reset after cooldown on %p", async (failure) => {
    deps.getSettings.mockResolvedValue({ claudeAutoPing: { connections: { "claude-1": true } } });
    deps.getProviderConnections.mockImplementation(async ({ provider }) => provider === "claude" ? [{
      id: "claude-1", provider: "claude", authType: "oauth", accessToken: "token",
    }] : []);
    state.resetCache["claude:claude-1"] = "2026-01-01T12:00:00.000Z";
    getClaudeUsage.mockReset().mockResolvedValue({
      quotas: { "session (5h)": { resetAt: "2026-01-01T17:00:00.000Z" } },
    });
    if (failure === "HTTP error") {
      deps.getExecutor.mockReturnValue({
        execute: vi.fn().mockResolvedValueOnce({ response: { ok: false } }).mockResolvedValue({ response: { ok: true } }),
      });
    } else {
      deps.getExecutor.mockReturnValue({
        execute: vi.fn().mockRejectedValueOnce(new Error("connection reset")).mockResolvedValue({ response: { ok: true } }),
      });
    }

    vi.setSystemTime(new Date("2026-01-01T12:00:30.000Z"));
    await runQuotaAutoPingTick(deps, state);
    expect(deps.getExecutor).toHaveBeenCalledTimes(1);
    expect(deps.updateProviderConnection).not.toHaveBeenCalled();
    expect(state.resetCache["claude:claude-1"]).toBe("2026-01-01T12:00:00.000Z");

    vi.setSystemTime(new Date("2026-01-01T12:01:30.000Z"));
    await runQuotaAutoPingTick(deps, state);
    expect(deps.getExecutor).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date("2026-01-01T12:16:00.000Z"));
    await runQuotaAutoPingTick(deps, state);
    expect(deps.getExecutor).toHaveBeenCalledTimes(2);
    expect(deps.updateProviderConnection).toHaveBeenCalledWith("claude-1", expect.objectContaining({
      lastPingedResetKey: "2026-01-01T12:00:00.000Z",
    }));
    expect(state.resetCache["claude:claude-1"]).toBe("2026-01-01T17:00:00.000Z");
    expect(state.failureCache["claude:claude-1"]).toBeUndefined();
  });

  it("does not catch up a Claude reset that was already pinged", async () => {
    deps.getSettings.mockResolvedValue({ claudeAutoPing: { connections: { "claude-1": true } } });
    deps.getProviderConnections.mockImplementation(async ({ provider }) => provider === "claude" ? [{
      id: "claude-1", provider: "claude", authType: "oauth", accessToken: "token",
      lastPingedResetKey: "2026-01-01T12:00:00.000Z",
    }] : []);
    state.resetCache["claude:claude-1"] = "2026-01-01T12:00:00.000Z";
    vi.setSystemTime(new Date("2026-01-01T12:00:30.000Z"));
    getClaudeUsage.mockResolvedValue({
      quotas: { "session (5h)": { resetAt: "2026-01-01T17:00:00.000Z" } },
    });

    await runQuotaAutoPingTick(deps, state);

    expect(deps.getExecutor).not.toHaveBeenCalled();
  });

  it("keeps Claude session quota key behavior", async () => {
    deps.getSettings.mockResolvedValue({ claudeAutoPing: { connections: { "claude-1": true } } });
    deps.getProviderConnections.mockImplementation(async ({ provider }) => (
      provider === "claude" ? [{ id: "claude-1", provider: "claude", authType: "oauth", accessToken: "token" }] : []
    ));
    getClaudeUsage.mockResolvedValue({
      quotas: { "session (5h)": { resetAt: "2026-01-01T11:59:00.000Z" } },
    });
    const execute = vi.fn().mockResolvedValue({ response: { ok: true } });
    deps.getExecutor.mockReturnValue({ execute });

    await runQuotaAutoPingTick(deps, state);

    expect(deps.getExecutor).toHaveBeenCalledWith("claude");
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      model: "claude-haiku-4-5-20251001",
      stream: false,
      body: {
        model: "claude-haiku-4-5-20251001",
        max_tokens: 1,
        messages: [{ role: "user", content: "hi" }],
      },
    }));
  });
});

import { beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "#test/vi";
import { useTempDataDirAtLoad } from "#test/tempDataDir";

useTempDataDirAtLoad("claude-live-");

vi.mock("@/lib/network/connectionProxy", () => ({
  pickProxyPoolId: vi.fn(),
  resolveConnectionProxyConfig: vi.fn().mockResolvedValue({}),
}));

const fetchMock = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  resolveProxyUrl: () => null,
  proxyIntended: () => false,
  normalizeString: (value) => (value === undefined || value === null ? "" : String(value).trim()),
  proxyAwareFetch: (...a) => fetchMock(...a),
}));

let claudeUsage;
let live;
let db;
let auth;

beforeEach(() => {
  fetchMock.mockReset();
  claudeUsage?.__resetClaudeUsageCacheForTests();
  live?.__resetClaudeLiveForTests();
});

beforeAll(async () => {
  claudeUsage = await import("../../open-sse/services/usage/claude.js");
  live = await import("../../open-sse/services/usage/claudeLive.js");
  db = await import("@/lib/db/index.js");
  await db.initDb();
  auth = await import("../../src/sse/services/auth.js");
});

describe("claude live usage windows", () => {
  it.each([
    ["five_hour", "session (5h)"],
    ["seven_day", "weekly (7d)"],
    ["seven_day_opus", "weekly opus (7d)"],
    ["seven_day_sonnet", "weekly sonnet (7d)"],
    ["overage", null],
    ["seven_day_", null],
    [undefined, null],
  ])("maps rate limit type %p to the poll quota name %p", (rateLimitType, expected) => {
    expect(live.liveWindowName(rateLimitType)).toBe(expected);
  });

  it("records utilization, reset and status per connection", () => {
    live.recordClaudeLiveRateLimit("conn-1", { rateLimitType: "five_hour", utilization: 0.44, resetsAt: 1_794_675_000, status: "allowed" }, 5_000);
    const merged = live.applyClaudeLiveUsage({ fetchedAt: 1_000, quotas: {} }, "conn-1");
    expect(merged.quotas["session (5h)"]).toMatchObject({
      used: 44,
      total: 100,
      remaining: 56,
      remainingPercentage: 56,
      source: "live",
      status: "allowed",
      updatedAt: new Date(5_000).toISOString(),
    });
    expect(new Date(merged.quotas["session (5h)"].resetAt).getTime()).toBe(1_794_675_000_000);
  });

  it("keeps poll data when the live record is older", () => {
    live.recordClaudeLiveRateLimit("conn-2", { rateLimitType: "five_hour", utilization: 0.9 }, 1_000);
    const poll = { fetchedAt: 2_000, quotas: { "session (5h)": { used: 10 } } };
    expect(live.applyClaudeLiveUsage(poll, "conn-2")).toBe(poll);
  });

  it("newer live data wins and keeps the poll reset when the event carries none", () => {
    live.recordClaudeLiveRateLimit("conn-3", { rateLimitType: "seven_day", utilization: 0.5 }, 3_000);
    const poll = {
      fetchedAt: 2_000,
      quotas: { "weekly (7d)": { used: 10, total: 100, remaining: 90, remainingPercentage: 90, resetAt: "2026-12-07T00:00:00.000Z" } },
    };
    const merged = live.applyClaudeLiveUsage(poll, "conn-3");
    expect(merged).not.toBe(poll);
    expect(merged.quotas["weekly (7d)"]).toMatchObject({ used: 50, remaining: 50, source: "live", resetAt: "2026-12-07T00:00:00.000Z" });
    expect(poll.quotas["weekly (7d)"].used).toBe(10);
  });

  it("records rate_limit_events through the executor iterator and passes messages through", async () => {
    const events = [
      { type: "rate_limit_event", rate_limit_info: { rateLimitType: "five_hour", utilization: 0.5, status: "allowed_warning" } },
      { type: "result", subtype: "success" },
    ];
    let index = 0;
    const wrapped = live.recordingIterator(
      { next: async () => (index < events.length ? { value: events[index++], done: false } : { value: undefined, done: true }) },
      "conn-4",
    );
    const seen = [];
    for await (const message of wrapped) seen.push(message);
    expect(seen).toEqual(events);
    const merged = live.applyClaudeLiveUsage({ fetchedAt: 0 }, "conn-4");
    expect(merged.quotas["session (5h)"]).toMatchObject({ used: 50, source: "live", status: "allowed_warning" });
  });

  it("getClaudeUsage serves live windows over the cached poll result", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ five_hour: { utilization: 10, resets_at: null } }) });
    const poll = await claudeUsage.getClaudeUsage("tok-1", null, { connectionId: "conn-5" });
    expect(poll.quotas["session (5h)"].used).toBe(10);
    expect(poll.quotas["session (5h)"].source).toBeUndefined();

    const again = await claudeUsage.getClaudeUsage("tok-1", null, { connectionId: "conn-5" });
    expect(again).toBe(poll);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    live.recordClaudeLiveRateLimit("conn-5", { rateLimitType: "five_hour", utilization: 0.5, status: "allowed" }, poll.fetchedAt + 1_000);
    const liveResult = await claudeUsage.getClaudeUsage("tok-1", null, { connectionId: "conn-5" });
    expect(liveResult.quotas["session (5h)"]).toMatchObject({ used: 50, source: "live" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("applies live windows when the poll result carries no quota windows", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, text: async () => "boom", json: async () => ({}) });
    const failed = await claudeUsage.getClaudeUsage("tok-f", null, { connectionId: "conn-6" });
    expect(failed.quotas).toBeUndefined();
    expect(failed.message).toBeTruthy();

    live.recordClaudeLiveRateLimit("conn-6", { rateLimitType: "five_hour", utilization: 0.3, status: "allowed" }, Date.now());
    const merged = await claudeUsage.getClaudeUsage("tok-f", null, { connectionId: "conn-6" });
    expect(merged.quotas["session (5h)"]).toMatchObject({ used: 30, source: "live" });
    expect(merged.message).toBeTruthy();
  });

  it("a rejected window puts the account on cooldown until its reset so fallback skips it", async () => {
    const a = await db.createProviderConnection({ provider: "claude", authType: "oauth", accessToken: "t1", name: "claude-live-a" });
    const b = await db.createProviderConnection({ provider: "claude", authType: "oauth", accessToken: "t2", name: "claude-live-b" });
    const resetsAtMs = Date.now() + 3_600_000;
    const decision = await auth.markAccountUnavailable(a.id, 429, "Claude Code plan limit reached", "claude", "m", resetsAtMs);
    expect(decision.shouldFallback).toBe(true);
    const locked = await db.getProviderConnectionById(a.id);
    expect(Math.abs(new Date(locked.modelLock_m).getTime() - resetsAtMs)).toBeLessThan(2_000);
    const credentials = await auth.getProviderCredentials("claude", null, "m");
    expect(credentials.connectionId).toBe(b.id);
  });
});
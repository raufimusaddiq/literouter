import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  buildUsageProxyOptions,
  hasQuotaCapacity,
  isClaudeUsageAvailable,
  planRateLimitRelease,
} from "../../src/sse/services/quotaRecovery.js";

const READ_STARTED = 1_800_000_000_000;
const READ_AT = READ_STARTED + 1_000;
const PAST = new Date(READ_STARTED - 3_600_000).toISOString();
const FUTURE = new Date(READ_STARTED + 86_400_000).toISOString();
const SECOND = 1_000;

function connection(overrides = {}) {
  return {
    id: "acc-1",
    provider: "claude",
    authType: "oauth",
    testStatus: "unavailable",
    errorCode: 429,
    lastErrorAt: PAST,
    quotaLockExpiries: Object.fromEntries(Object.entries(overrides).filter(([key]) => key.startsWith("modelLock_"))),
    ...overrides,
  };
}

function claudeUsage(session = 10, weekly = 20, scoped = {}) {
  return {
    plan: "Claude Code",
    quotas: {
      "session (5h)": { used: session, remainingPercentage: 100 - session },
      "weekly (7d)": { used: weekly, remainingPercentage: 100 - weekly },
      ...scoped,
    },
  };
}

const percentQuota = (remainingPercentage) => ({
  quotas: { weekly: { remainingPercentage, resetAt: FUTURE, unlimited: false } },
});
const usedQuota = (used) => ({ quotas: { weekly: { used, total: 100 } } });
const chatgptQuota = (remainingPercentage) => ({
  ...percentQuota(remainingPercentage),
  usageLinkStatus: "active",
});

describe("Claude window capacity", () => {
  propTest(
    "every global Claude window must be below 100%",
    property(gen.int({ min: 0, max: 100 }), gen.int({ min: 0, max: 100 }), (session, weekly) => {
      const usage = claudeUsage(session, weekly);
      expect(isClaudeUsageAvailable(usage, "claude-opus-5-5")).toBe(session < 100 && weekly < 100);
    }),
  );

  propTest(
    "a model-scoped weekly window blocks only its own model, and an account lock needs every window",
    property(
      gen.int({ min: 0, max: 100 }),
      gen.constantFrom("claude-opus-5-5", "claude-sonnet-5-5", null),
      (used, model) => {
        const usage = claudeUsage(10, 20, { "weekly opus (7d)": { used, remainingPercentage: 100 - used } });
        const expected = used < 100 || (model !== null && !model.includes("opus"));
        expect(isClaudeUsageAvailable(usage, model)).toBe(expected);
      },
    ),
  );

  propTest(
    "a soft failure, a foreign plan or an unmeasured window never proves capacity",
    property(
      gen.constantFrom(
        { message: "Claude connected. Unable to fetch usage" },
        { plan: "Unknown", quotas: { "session (5h)": { used: 10 } } },
        { plan: "Claude Code", quotas: { "session (5h)": { unlimited: true } } },
        { plan: "Claude Code", quotas: { "session (5h)": { used: 10 } } },
        { plan: "Claude Code", quotas: { "weekly (7d)": { used: 10 } } },
        { plan: "Claude Code", quotas: {} },
      ),
      (usage) => {
        expect(isClaudeUsageAvailable(usage, "claude-opus-5-5")).toBe(false);
      },
    ),
  );
});

describe("429 lock release provenance", () => {
  propTest(
    "unrelated or replaced locks survive a fresh read",
    property(gen.constantFrom(null, PAST), (previous) => {
      const key = "modelLock_gpt-6.3-astra";
      const conn = connection({ provider: "chatgpt", [key]: FUTURE, quotaLockExpiries: { [key]: previous } });
      expect(planRateLimitRelease(conn, chatgptQuota(40), READ_STARTED, READ_AT)).toBeNull();
    }),
  );
  propTest(
    "only a 429 account is ever released",
    property(gen.constantFrom(200, 401, 402, 403, 404, 500, 429), (status) => {
      const conn = connection({ provider: "chatgpt", errorCode: status, "modelLock_gpt-6.3-astra": FUTURE });
      const plan = planRateLimitRelease(conn, chatgptQuota(40), READ_STARTED, READ_AT);
      expect(Boolean(plan)).toBe(status === 429);
    }),
  );

  propTest(
    "recovery never touches a provider without a verified usage path",
    property(gen.constantFrom("glm", "gemini-cli", "antigravity", "openai"), (provider) => {
      const conn = connection({ provider, "modelLock_glm-5": FUTURE });
      expect(planRateLimitRelease(conn, chatgptQuota(40), READ_STARTED, READ_AT)).toBeNull();
    }),
  );

  propTest(
    "a 429 that landed during the usage read keeps the lock",
    property(gen.int({ min: 1, max: 60 * SECOND }), gen.constantFrom(true, false), (delta, valid) => {
      const lastErrorAt = valid ? new Date(READ_STARTED + delta).toISOString() : "not-a-date";
      const conn = connection({ provider: "chatgpt", lastErrorAt, "modelLock_gpt-6.3-astra": FUTURE });
      expect(planRateLimitRelease(conn, chatgptQuota(40), READ_STARTED, READ_AT)).toBeNull();
    }),
  );

  propTest(
    "a soft failure or an unmeasured window keeps every lock",
    property(
      gen.constantFrom(
        { message: "Usage API unavailable" },
        { quotas: {} },
        { quotas: { x: { unlimited: true } } },
        { quotas: { x: { used: 100, total: 100 } } },
        { quotas: { x: { used: null, total: 100 } } },
        { quotas: { x: { used: 10, total: null } } },
        { quotas: { x: { used: "10", total: "100" } } },
        { quotas: { a: { used: 10, total: 100 }, b: { used: null, total: 100 } } },
        { quotas: { a: { used: 10, total: 100 } }, quotasComplete: false },
      ),
      (usage) => {
        const conn = connection({ provider: "chatgpt", "modelLock_gpt-6.3-astra": FUTURE });
        expect(planRateLimitRelease(conn, { ...usage, usageLinkStatus: "active" }, READ_STARTED, READ_AT)).toBeNull();
      },
    ),
  );

  propTest(
    "an active window with capacity releases only its own lock and keeps the 429 status",
    property(gen.int({ min: 0, max: 100 }), gen.int({ min: 0, max: 100 }), (opusUsed, sonnetUsed) => {
      const conn = connection({
        "modelLock_claude-opus-5-5": FUTURE,
        "modelLock_claude-sonnet-5-5": FUTURE,
      });
      const usage = claudeUsage(10, 20, {
        "weekly opus (7d)": { used: opusUsed, remainingPercentage: 100 - opusUsed },
        "weekly sonnet (7d)": { used: sonnetUsed, remainingPercentage: 100 - sonnetUsed },
      });
      const plan = planRateLimitRelease(conn, usage, READ_STARTED, READ_AT);
      const expected = [
        ...(opusUsed < 100 ? ["modelLock_claude-opus-5-5"] : []),
        ...(sonnetUsed < 100 ? ["modelLock_claude-sonnet-5-5"] : []),
      ].sort();
      if (expected.length === 0) {
        expect(plan).toBeNull();
        return;
      }
      const cleared = Object.keys(plan.patch).filter((key) => key.startsWith("modelLock_")).sort();
      expect(cleared).toEqual(expected);
      expect(plan.released).toBe(expected.length);
      expect(plan.clearedStatus).toBe(expected.length === 2);
      expect(plan.patch.errorCode === null).toBe(expected.length === 2);
      expect(plan.patch.testStatus === "active").toBe(expected.length === 2);
    }),
  );

  propTest(
    "an expired lock under a stale 429 clears only when capacity is measured",
    property(gen.constantFrom(0, 1, 40, 99, 100), (remaining) => {
      const conn = connection({ provider: "chatgpt", "modelLock_gpt-6.3-astra": PAST });
      const plan = planRateLimitRelease(conn, chatgptQuota(remaining), READ_STARTED, READ_AT);
      if (remaining <= 0) {
        expect(plan).toBeNull();
        return;
      }
      expect(plan.patch["modelLock_gpt-6.3-astra"]).toBeNull();
      expect(plan.patch.errorCode).toBeNull();
      expect(plan.patch.testStatus).toBe("active");
      expect(plan.clearedStatus).toBe(true);
    }),
  );
});

describe("ChatGPT Plan usage capacity", () => {
  const windowPercents = gen.array(gen.int({ min: 0, max: 100 }), { minLength: 1, maxLength: 3 });
  const linkStatus = gen.constantFrom("active", "expired", "error", null);

  propTest(
    "a fresh linked read releases only when every measured window has capacity, even with a stale plan-limit notice",
    property(windowPercents, linkStatus, (percents, status) => {
      const quotas = Object.fromEntries(percents.map((used, index) => [`w${index}`, { used, total: 100 }]));
      const usage = {
        quotas,
        usageLinkStatus: status,
        limitReached: true,
        message: "Plan limit reached at 2026-12-12 08:00 UTC.",
      };
      const conn = connection({ provider: "chatgpt", "modelLock_gpt-6.3-astra": FUTURE });
      const plan = planRateLimitRelease(conn, usage, READ_STARTED, READ_AT);
      const expected = status === "active" && percents.every((used) => used < 100);
      expect(Boolean(plan)).toBe(expected);
      if (expected) {
        expect(plan.patch.planLimitHitAt).toBeNull();
        expect(plan.patch.errorCode).toBeNull();
        expect(plan.patch["modelLock_gpt-6.3-astra"]).toBeNull();
      }
    }),
  );

  propTest(
    "an unlinked ChatGPT account can never prove capacity",
    property(windowPercents, (percents) => {
      const quotas = Object.fromEntries(percents.map((used, index) => [`w${index}`, { used, total: 100 }]));
      const conn = connection({ provider: "chatgpt", "modelLock_gpt-6.3-astra": FUTURE });
      expect(planRateLimitRelease(conn, { quotas }, READ_STARTED, READ_AT)).toBeNull();
    }),
  );
});

describe("usage probe proxy options", () => {
  propTest(
    "strict proxy intent and the requested pool survive a failed pool resolution",
    property(gen.string({ minLength: 1, maxLength: 24 }), (poolId) => {
      const options = buildUsageProxyOptions({
        source: "missing-pool",
        proxyPoolId: poolId,
        connectionProxyEnabled: false,
        connectionProxyUrl: "",
        connectionNoProxy: "",
        vercelRelayUrl: "",
        strictProxy: true,
      });
      expect(options.proxyPoolId).toBe(poolId);
      expect(options.strictProxy).toBe(true);
    }),
  );

  propTest(
    "a resolved strict pool keeps strict routing while a non-strict pool stays optional",
    property(gen.constantFrom(true, false), (strict) => {
      const options = buildUsageProxyOptions({
        source: "pool",
        proxyPoolId: "pool-1",
        connectionProxyEnabled: true,
        connectionProxyUrl: "http://127.0.0.1:8080",
        connectionNoProxy: "",
        vercelRelayUrl: "",
        strictProxy: strict,
      });
      expect(options.strictProxy).toBe(strict);
      expect(options.proxyPoolId).toBe("pool-1");
    }),
  );
});

describe("quota capacity arithmetic", () => {
  propTest(
    "used/total and remainingPercentage agree at every boundary",
    property(gen.int({ min: 0, max: 100 }), gen.constantFrom(true, false), (remaining, asUsed) => {
      const quotas = asUsed
        ? { window: { used: 100 - remaining, total: 100 } }
        : { window: { remainingPercentage: remaining } };
      expect(hasQuotaCapacity(quotas)).toBe(remaining > 0);
      expect(hasQuotaCapacity(usedQuota(100 - remaining).quotas)).toBe(remaining > 0);
    }),
  );

  propTest(
    "an unlimited, unmeasured or coerced window contributes no capacity",
    property(gen.constantFrom(true, false, null, "100"), (value) => {
      expect(hasQuotaCapacity({ window: { unlimited: value } })).toBe(false);
      expect(hasQuotaCapacity({ window: { used: value, total: 100 } })).toBe(
        typeof value === "number" && value < 100,
      );
      expect(hasQuotaCapacity({ window: { used: 0, total: value } })).toBe(false);
    }),
  );

  propTest(
    "one unmeasured window blocks capacity even when another window is free",
    property(gen.int({ min: 0, max: 99 }), (used) => {
      expect(hasQuotaCapacity({ a: { used, total: 100 }, b: { used: null, total: 100 } })).toBe(false);
      expect(hasQuotaCapacity({ a: { used, total: 100 }, b: { unlimited: true } })).toBe(false);
    }),
  );

  propTest(
    "empty and non-object quota maps never prove capacity",
    property(gen.constantFrom({}, null, "quotas", []), (quotas) => {
      expect(hasQuotaCapacity(quotas)).toBe(false);
      expect(hasQuotaCapacity({ window: { unlimited: true } })).toBe(false);
    }),
  );
});

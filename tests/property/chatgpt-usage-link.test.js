import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { parseWhamUsage, windowLabel, getChatgptUsage, parseResetCredits, parseResetCreditConsume, listChatgptResetCredits, consumeChatgptResetCredit, withUsageLink } from "../../open-sse/services/usage/chatgpt.js";
import { sanitizeProviderConnection } from "../../src/app/api/providers/client/route.js";
import { toProviderConnectionResponse } from "../../src/lib/providerConnectionResponse.js";

const PERCENT = gen.int({ min: -50, max: 150 });
const PRESENT = gen.constantFrom(true, false);
const RESET = gen.constantFrom(
  null,
  "2026-01-01T00:00:00.000Z",
  1_800_000_000,
  "1800000000",
);
const TOKEN = gen.string({ minLength: 1, maxLength: 40 });

function windowGen() {
  return gen.record({
    used_percent: PERCENT,
    reset_at: RESET,
  });
}

const WHAM = gen.record({
  plan_type: gen.constantFrom("plus", "pro", "team", "unknown", ""),
  rate_limit: gen.record({
    primary_window: gen.oneOf(windowGen(), gen.constantFrom(null)),
    secondary_window: gen.oneOf(windowGen(), gen.constantFrom(null)),
  }),
});

describe("ChatGPT usage link windows", () => {
  propTest(
    "a reported window is clamped to 0..100 percent with a matching remainder",
    property(WHAM, (data) => {
      const { quotas } = parseWhamUsage(data);
      const primary = data.rate_limit?.primary_window;
      const secondary = data.rate_limit?.secondary_window;

      if (primary) {
        const row = quotas["5h limit"];
        expect(row.total).toBe(100);
        expect(row.used).toBeGreaterThanOrEqual(0);
        expect(row.used).toBeLessThanOrEqual(100);
        expect(row.unlimited).toBe(false);
        expect(row.remaining).toBeGreaterThanOrEqual(0);
        expect(row.used + row.remaining).toBe(100);
      } else {
        expect(quotas["5h limit"]).toBeUndefined();
      }

      if (secondary) {
        const row = quotas["Weekly limit"];
        expect(row.used).toBeGreaterThanOrEqual(0);
        expect(row.used).toBeLessThanOrEqual(100);
        expect(row.remaining).toBe(100 - row.used);
      } else {
        expect(quotas["Weekly limit"]).toBeUndefined();
      }
    }),
  );

  propTest(
    "missing windows produce no rows",
    property(PRESENT, PRESENT, (primary, secondary) => {
      const data = {
        rate_limit: {
          ...(primary ? { primary_window: { used_percent: 10 } } : {}),
          ...(secondary ? { secondary_window: { used_percent: 20 } } : {}),
        },
      };
      const { quotas } = parseWhamUsage(data);
      expect(Object.hasOwn(quotas, "5h limit")).toBe(primary);
      expect(Object.hasOwn(quotas, "Weekly limit")).toBe(secondary);
    }),
  );

  propTest(
    "a window with no finite percentage is omitted instead of defaulting to zero",
    property(gen.constantFrom(
      { reset_at: "2026-01-01T00:00:00.000Z" },
      { used_percent: null },
      { used_percent: "" },
      { used_percent: "abc" },
      { percent_used: null },
    ), (window) => {
      const parsed = parseWhamUsage({ rate_limit: { primary_window: window } });
      expect(parsed.quotas).toEqual({});
      expect(parsed.quotasComplete).toBe(false);
    }),
  );

  propTest(
    "one unmeasured window keeps the whole read incomplete",
    property(gen.int({ min: 0, max: 100 }), (used) => {
      const parsed = parseWhamUsage({
        rate_limit: {
          primary_window: { used_percent: used },
          secondary_window: { used_percent: null },
        },
      });
      expect(parsed.quotas["5h limit"].used).toBe(used);
      expect(parsed.quotasComplete).toBe(false);
    }),
  );

  propTest(
    "an unlinked connection keeps the existing message and no rows",
    property(gen.int({ min: 0, max: 4_102_444_800_000 }), gen.constantFrom(true, false), async (hitMs, hit) => {
      const planLimitHitAt = hit ? new Date(hitMs).toISOString() : null;
      const usage = await getChatgptUsage({ planLimitHitAt });
      expect(Object.keys(usage.quotas)).toEqual([]);
      expect(usage.usageLinkStatus).toBeUndefined();
      expect(usage.message.includes("chatgpt.com/settings/usage")).toBe(true);
    }),
  );
});

describe("ChatGPT usage window labels", () => {
  const SECONDS = gen.constantFrom(18000, 604800, 86400, 7200, 2700, 0, null);

  propTest(
    "a window is named by its length, falling back to its position only when the length is missing",
    property(SECONDS, gen.constantFrom("5h limit", "Weekly limit"), (seconds, fallback) => {
      const label = windowLabel({ limit_window_seconds: seconds }, fallback);
      const expected = !seconds ? fallback
        : seconds === 604800 ? "Weekly limit"
        : seconds % 86400 === 0 ? `${seconds / 86400}d limit`
        : seconds % 3600 === 0 ? `${seconds / 3600}h limit`
        : `${Math.round(seconds / 60)}m limit`;
      expect(label).toBe(expected);
    }),
  );

  propTest(
    "a weekly-only plan shows one Weekly row and no 5h row",
    property(gen.int({ min: 0, max: 100 }), (used) => {
      const { quotas } = parseWhamUsage({ plan_type: "prolite", rate_limit: { primary_window: { used_percent: used, limit_window_seconds: 604800 } } });
      expect(Object.keys(quotas)).toEqual(["Weekly limit"]);
      expect(quotas["Weekly limit"].used).toBe(used);
    }),
  );

  propTest(
    "two windows of the same length never overwrite each other",
    property(gen.constantFrom(18000, 604800), (seconds) => {
      const w = { used_percent: 5, limit_window_seconds: seconds };
      expect(Object.keys(parseWhamUsage({ rate_limit: { primary_window: w, secondary_window: w } }).quotas)).toHaveLength(2);
    }),
  );
});

describe("ChatGPT usage link secrets", () => {
  const secret = (label, raw) => `SECRET-${label}-${raw.replace(/[^A-Za-z0-9]/g, "x")}-END`;

  propTest(
    "the client sanitiser exposes link state without any stored token",
    property(TOKEN, TOKEN, TOKEN, gen.constantFrom("user@example.com", ""), (a, r, i, email) => {
      const tokens = [secret("a", a), secret("r", r), secret("i", i)];
      const safe = sanitizeProviderConnection({
        id: "c1",
        provider: "chatgpt",
        authType: "oauth",
        email: "user@example.com",
        providerSpecificData: { baseUrl: "https://example.com" },
        usageLink: {
          accessToken: tokens[0],
          refreshToken: tokens[1],
          idToken: tokens[2],
          expiresAt: "2030-01-01T00:00:00.000Z",
          accountId: "acct",
          email,
          status: "active",
        },
      });
      const serialized = JSON.stringify(safe);
      for (const token of tokens) expect(serialized.includes(token)).toBe(false);
      expect(safe.usageLink).toBeUndefined();
      expect(safe.providerSpecificData.usageLinked).toBe(true);
      expect(safe.providerSpecificData.usageLinkedEmail).toBe(email || undefined);
      expect(safe.providerSpecificData.usageLinkStatus).toBe("active");
    }),
  );

  propTest(
    "the dashboard connection response also drops link tokens",
    property(TOKEN, gen.constantFrom("active", "expired"), (raw, status) => {
      const token = secret("a", raw);
      const safe = toProviderConnectionResponse({
        id: "c1",
        provider: "chatgpt",
        accessToken: secret("main", raw),
        usageLink: { accessToken: token, refreshToken: token, email: "user@example.com", status },
      });
      const serialized = JSON.stringify(safe);
      expect(serialized.includes(token)).toBe(false);
      expect(serialized.includes(secret("main", raw))).toBe(false);
      expect(safe.usageLink).toBeUndefined();
      expect(safe.providerSpecificData.usageLinked).toBe(true);
      expect(safe.providerSpecificData.usageLinkStatus).toBe(status);
    }),
  );

  propTest(
    "a connection without a link reports no link state",
    property(TOKEN, (raw) => {
      const safe = toProviderConnectionResponse({ id: "c1", provider: "chatgpt", accessToken: secret("m", raw) });
      expect(safe.providerSpecificData?.usageLinked).toBeUndefined();
      expect(JSON.stringify(safe).includes(secret("m", raw))).toBe(false);
    }),
  );
});

describe("ChatGPT usage link failure paths", () => {
  const HIT = gen.constantFrom(null, "2026-12-12T08:00:00.000Z");
  const fresh = { accessToken: "a-old", refreshToken: "r-old", expiresAt: "2099-01-01T00:00:00.000Z", accountId: "acct", email: "user@example.com", status: "active" };
  const stale = { ...fresh, expiresAt: "2000-01-01T00:00:00.000Z" };
  let run = 0;

  function recorder() {
    const writes = [];
    return { writes, persist: async (connectionId, link, expected) => { writes.push({ connectionId, link, expected }); return true; } };
  }

  propTest(
    "a wham/usage outage keeps the notice, the limit marker and no quota rows",
    property(gen.constantFrom(500, 502, 503), HIT, async (status, planLimitHitAt) => {
      const { writes, persist } = recorder();
      const usage = await getChatgptUsage(
        { connectionId: "c1", usageLink: fresh, planLimitHitAt },
        { fetch: async () => new Response("{}", { status }), persist },
      );
      expect(Object.keys(usage.quotas)).toEqual([]);
      expect(usage.usageLinkStatus).toBe("error");
      expect(usage.message).toContain(`temporarily unavailable (${status})`);
      expect(usage.message).toContain("chatgpt.com/settings/usage");
      expect(usage.limitReached === true).toBe(planLimitHitAt !== null);
      expect(writes).toEqual([]);
    }),
  );

  propTest(
    "a rejected refresh marks the link expired only against the token it refreshed from",
    property(gen.constantFrom("invalid_grant", "refresh_token_reused"), HIT, async (code, planLimitHitAt) => {
      const { writes, persist } = recorder();
      const usage = await getChatgptUsage(
        { connectionId: "c1", usageLink: { ...stale, refreshToken: `r-${code}-${++run}` }, planLimitHitAt },
        { fetch: async () => new Response(JSON.stringify({ error: code }), { status: 400 }), persist },
      );
      expect(Object.keys(usage.quotas)).toEqual([]);
      expect(usage.usageLinkStatus).toBe("expired");
      expect(usage.message).toContain("relink");
      expect(usage.limitReached === true).toBe(planLimitHitAt !== null);
      expect(writes).toHaveLength(1);
      expect(writes[0].expected).toBe(`r-${code}-${run}`);
      expect(writes[0].link.status).toBe("expired");
      expect(JSON.stringify(writes[0].link)).not.toContain("r-");
    }),
  );

  propTest(
    "a successful refresh is persisted against the old token and then read",
    property(gen.int({ min: 0, max: 100 }), async (usedPercent) => {
      const { writes, persist } = recorder();
      const fetchImpl = async (url) => String(url).includes("/oauth/token")
        ? Response.json({ access_token: "a-new", refresh_token: "r-new", expires_in: 3600 })
        : Response.json({ plan_type: "plus", rate_limit: { primary_window: { used_percent: usedPercent } } });
      const oldToken = `r-old-${++run}`;
      const usage = await getChatgptUsage({ connectionId: "c1", usageLink: { ...stale, refreshToken: oldToken } }, { fetch: fetchImpl, persist });
      expect(writes).toHaveLength(1);
      expect(writes[0].expected).toBe(oldToken);
      expect(writes[0].link.refreshToken).toBe("r-new");
      expect(usage.usageLinkStatus).toBe("active");
      expect(usage.quotas["5h limit"].remaining).toBe(100 - usedPercent);
    }),
  );
});

describe("ChatGPT reset credits", () => {
  const secret = (label, raw) => `SECRET-${label}-${raw.replace(/[^A-Za-z0-9]/g, "x")}-END`;
  const COUNT = gen.oneOf(
    gen.int({ min: -50, max: 50 }),
    gen.constantFrom(null, "3", "", "abc", 2.5),
  );
  const TIME = gen.oneOf(
    gen.int({ min: 0, max: 4_102_444_800_000 }),
    gen.constantFrom(null, "2026-01-01T00:00:00.000Z", "1800000000", "", "not-a-date"),
  );
  const CREDITS = gen.record({
    available_count: COUNT,
    credits: gen.array(
      gen.record({
        status: gen.constantFrom("available", "used", "", null),
        granted_at: TIME,
        expires_at: TIME,
      }),
      { maxLength: 4 },
    ),
  });
  const freshLink = { accessToken: "a-old", refreshToken: "r-old", expiresAt: "2099-01-01T00:00:00.000Z", accountId: "acct", status: "active" };
  const staleLink = { ...freshLink, expiresAt: "2000-01-01T00:00:00.000Z" };
  let run = 0;

  propTest(
    "the credit list keeps a non-negative count and ISO-or-null dates",
    property(CREDITS, (payload) => {
      const parsed = parseResetCredits(payload);
      expect(Number.isFinite(parsed.availableCount)).toBe(true);
      expect(parsed.availableCount).toBeGreaterThanOrEqual(0);
      expect(parsed.credits).toHaveLength(payload.credits.length);
      for (const credit of parsed.credits) {
        expect(typeof credit.status).toBe("string");
        for (const date of [credit.grantedAt, credit.expiresAt]) {
          if (date === null) continue;
          expect(typeof date).toBe("string");
          expect(Number.isFinite(Date.parse(date))).toBe(true);
        }
      }
    }),
  );

  propTest(
    "without available_count, the count is the number of available credits listed",
    property(gen.array(gen.constantFrom("available", "AVAILABLE", "used", "expired", null), { maxLength: 6 }), (statuses) => {
      const parsed = parseResetCredits({ credits: statuses.map((status) => ({ status })) });
      expect(parsed.availableCount).toBe(statuses.filter((s) => String(s || "").toLowerCase() === "available").length);
      expect(parsed.credits).toHaveLength(statuses.length);
    }),
  );

  propTest(
    "a payload without a credit array parses to an empty, zeroed list",
    property(gen.constantFrom(null, "", 0, true, "credits"), (payload) => {
      const parsed = parseResetCredits(payload);
      expect(parsed.availableCount).toBe(0);
      expect(parsed.credits).toEqual([]);
    }),
  );

  const STATUS = gen.constantFrom(200, 201, 400, 404, 409, 429, 500, 502);
  const CODE = gen.constantFrom("reset", "no_credit", "other", null);
  const WINDOWS = gen.oneOf(gen.int({ min: -3, max: 5 }), gen.constantFrom(null, "2", "x"));

  propTest(
    "consume maps success, no_credit and every other status consistently",
    property(gen.record({ status: STATUS, code: CODE, windowsReset: WINDOWS }), ({ status, code, windowsReset }) => {
      const result = parseResetCreditConsume({ code, windows_reset: windowsReset, message: "m" }, status);
      const normalized = Math.max(0, typeof windowsReset === "number" ? windowsReset : typeof windowsReset === "string" && Number.isFinite(Number(windowsReset)) ? Number(windowsReset) : 0);
      expect(result.status).toBe(status);
      expect(result.windowsReset).toBe(normalized);
      expect(result.noCredit).toBe(code === "no_credit");
      expect(result.ok).toBe(status >= 200 && status < 300 && (code === "reset" || normalized > 0));
    }),
  );

  propTest(
    "the credit list never echoes the stored access token",
    property(TOKEN, async (raw) => {
      const token = secret("reset", raw);
      const result = await listChatgptResetCredits(
        { connectionId: "c1", usageLink: { ...freshLink, accessToken: token, refreshToken: token } },
        {
          fetch: async () => Response.json({ available_count: 1, credits: [{ status: "available", granted_at: 1_800_000_000, expires_at: "2030-01-01T00:00:00.000Z" }] }),
          persist: async () => true,
        },
      );
      expect(result.ok).toBe(true);
      expect(result.availableCount).toBe(1);
      expect(result.credits[0].expiresAt).toBe("2030-01-01T00:00:00.000Z");
      expect(JSON.stringify(result).includes(token)).toBe(false);
    }),
  );

  propTest(
    "the shared helper refreshes only over the refresh token it read",
    property(gen.int({ min: 0, max: 1_000 }), async (tag) => {
      const writes = [];
      const persist = async (connectionId, link, expected) => {
        writes.push({ connectionId, link, expected });
        return true;
      };
      const oldToken = `r-cas-${++run}-${tag}`;
      const fetchImpl = async (url) => String(url).includes("/oauth/token")
        ? Response.json({ access_token: "a-new", refresh_token: "r-new", expires_in: 3600 })
        : Response.json({});
      const result = await withUsageLink(
        { connectionId: "c1", usageLink: { ...staleLink, refreshToken: oldToken } },
        { fetch: fetchImpl, persist },
        async () => Response.json({}),
      );
      expect(result.response.ok).toBe(true);
      expect(writes).toHaveLength(1);
      expect(writes[0].connectionId).toBe("c1");
      expect(writes[0].expected).toBe(oldToken);
      expect(writes[0].link.refreshToken).not.toBe(oldToken);
    }),
  );

  propTest(
    "live quota drops the caption and surfaces the credit count when reported",
    property(gen.record({
      withCredits: gen.constantFrom(true, false),
      count: gen.constantFrom(-5, 0, 4, "2", null),
      planLimitHitAt: gen.constantFrom(null, "2026-12-12T08:00:00.000Z"),
    }), async ({ withCredits, count, planLimitHitAt }) => {
      const payload = {
        plan_type: "plus",
        rate_limit: { primary_window: { used_percent: 10 } },
        ...(withCredits ? { rate_limit_reset_credits: { available_count: count } } : {}),
      };
      const usage = await getChatgptUsage(
        { connectionId: "c1", usageLink: freshLink, planLimitHitAt },
        { fetch: async () => Response.json(payload), persist: async () => true },
      );
      expect(usage.quotas["5h limit"].used).toBe(10);
      expect(Object.hasOwn(usage, "message")).toBe(planLimitHitAt !== null);
      if (planLimitHitAt) expect(usage.message).toContain("Plan limit reached");
      expect(Object.hasOwn(usage, "resetCredits")).toBe(withCredits);
      if (withCredits) expect(usage.resetCredits.availableCount).toBeGreaterThanOrEqual(0);
    }),
  );
});

describe("ChatGPT reset credit safety", () => {
  let seq = 0;
  const staleRow = (token) => ({ id: "row-1", provider: "chatgpt", usageLink: { accessToken: "a", refreshToken: token, expiresAt: "2000-01-01T00:00:00.000Z", accountId: "acct", status: "active" } });

  propTest(
    "a database row (id, no connectionId) still persists the rotated token to that row",
    property(gen.int({ min: 0, max: 1_000 }), async (tag) => {
      const writes = [];
      const token = `r-row-${++seq}-${tag}`;
      const fetchImpl = async (url) => String(url).includes("/oauth/token")
        ? Response.json({ access_token: "a-new", refresh_token: `r-new-${seq}`, expires_in: 3600 })
        : Response.json({ available_count: 1, credits: [] });
      await listChatgptResetCredits(staleRow(token), { fetch: fetchImpl, persist: async (id, link, expected) => { writes.push({ id, expected }); return true; } });
      expect(writes).toEqual([{ id: "row-1", expected: token }]);
    }),
  );

  propTest(
    "a credit list still rejected after a refresh asks for a relink, never a raw 401",
    property(gen.constantFrom(401, 403), async (status) => {
      const token = `r-list-${++seq}`;
      const fetchImpl = async (url) => String(url).includes("/oauth/token")
        ? Response.json({ access_token: "a-new", refresh_token: `r-list-next-${seq}`, expires_in: 3600 })
        : Response.json({ detail: "unauthorized" }, { status });
      const fresh = { ...staleRow(token), usageLink: { ...staleRow(token).usageLink, expiresAt: "2099-01-01T00:00:00.000Z" } };
      const result = await listChatgptResetCredits(fresh, { fetch: fetchImpl, persist: async () => true });
      expect(result.error).toBe("expired");
    }),
  );

  propTest(
    "an auth failure on the spend refreshes the token but never re-sends the spend",
    property(gen.constantFrom(401, 403), async (status) => {
      let spends = 0;
      const token = `r-spend-${++seq}`;
      const fetchImpl = async (url) => {
        if (String(url).includes("/oauth/token")) return Response.json({ access_token: "a-new", refresh_token: `r-next-${seq}`, expires_in: 3600 });
        spends += 1;
        return Response.json({ detail: "unauthorized" }, { status });
      };
      const fresh = { ...staleRow(token), usageLink: { ...staleRow(token).usageLink, expiresAt: "2099-01-01T00:00:00.000Z" } };
      const result = await consumeChatgptResetCredit(fresh, "123e4567-e89b-42d3-a456-426614174000", { fetch: fetchImpl, persist: async () => true });
      expect(spends).toBe(1);
      expect(result.error).toBe("upstream");
      expect(result.status).toBe(503);
    }),
  );
});

import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { parseWhamUsage, getChatgptUsage } from "../../open-sse/services/usage/chatgpt.js";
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

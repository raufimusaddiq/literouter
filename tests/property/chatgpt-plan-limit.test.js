import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { formatPlanLimitNotice, getChatgptUsage, isPlanLimitError } from "../../open-sse/services/usage/chatgpt.js";

const TEXT = gen.string({ minLength: 0, maxLength: 60 });
const CODE = gen.constantFrom(
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_workplace_individual_usage_limit_exceeded",
);
const OTHER_PROVIDER = gen.constantFrom("claude", "openai", "kenari", "xai", "");
const HIT_MS = gen.int({ min: 0, max: 4_102_444_800_000 });

describe("ChatGPT plan limit", () => {
  propTest(
    "a plan-limit code anywhere in a ChatGPT error is detected, and only for ChatGPT",
    property(TEXT, CODE, TEXT, OTHER_PROVIDER, (before, code, after, other) => {
      const body = `${before}${code}${after}`;
      expect(isPlanLimitError("chatgpt", body)).toBe(true);
      expect(isPlanLimitError(other, body)).toBe(false);
    }),
  );

  propTest(
    "text without a plan-limit code is never a plan limit",
    property(TEXT, (text) => {
      const clean = text.replaceAll("subscription_sharing", "");
      expect(isPlanLimitError("chatgpt", clean)).toBe(false);
    }),
  );

  propTest(
    "a recorded hit shows a notice with no invented reset time; no hit shows none",
    property(HIT_MS, gen.constantFrom(true, false), async (hitMs, hit) => {
      const planLimitHitAt = hit ? new Date(hitMs).toISOString() : null;
      const usage = await getChatgptUsage({ planLimitHitAt });
      expect(usage.limitReached === true).toBe(hit);
      expect(usage.message.includes("Plan limit reached")).toBe(hit);
      expect(Object.keys(usage.quotas)).toEqual([]);
      if (hit) expect(formatPlanLimitNotice(planLimitHitAt)).toContain("no reset time");
    }),
  );
});

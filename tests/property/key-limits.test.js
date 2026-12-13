import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { KEY_LIMIT_MAX, API_KEY_NAME_MAX_LENGTH, API_KEY_NOTE_MAX_LENGTH } from "../../src/shared/constants/apiKeys.js";
import {
  isKeyExpired,
  keyLimitStatus,
  limitPeriodBounds,
  limitPeriodKey,
  validateKeyLimitInput,
  validateKeyProfileInput,
} from "../../src/shared/utils/keyLimits.js";

const RESETS = ["never", "daily", "weekly", "monthly"];
const TYPES = gen.constantFrom("usd", "tokens");
const RESET = gen.constantFrom(...RESETS);
const AMOUNT = gen.int({ min: 1, max: 1_000_000 });
const USED = gen.int({ min: 0, max: 2_000_000 });

describe("key limit input", () => {
  propTest(
    "accepts every positive whole amount with a known type and reset",
    property(TYPES, RESET, AMOUNT, (type, reset, value) => {
      const checked = validateKeyLimitInput({ limit: { type, value, reset } });
      expect(checked.ok, `${type}/${reset}/${value}`).toBe(true);
      expect(checked.value.limit).toEqual({ type, value, reset });
    }),
  );

  it("rejects unknown types, resets and out-of-range amounts", () => {
    expect(validateKeyLimitInput({ limit: { type: "eur", value: 1, reset: "monthly" } }).ok).toBe(false);
    expect(validateKeyLimitInput({ limit: { type: "usd", value: 1, reset: "yearly" } }).ok).toBe(false);
    expect(validateKeyLimitInput({ limit: { type: "usd", value: 0, reset: "monthly" } }).ok).toBe(false);
    expect(validateKeyLimitInput({ limit: { type: "usd", value: KEY_LIMIT_MAX.usd + 1, reset: "monthly" } }).ok).toBe(false);
    expect(validateKeyLimitInput({ limit: { type: "tokens", value: 1.5, reset: "daily" } }).ok).toBe(false);
  });

  it("treats null and empty expiry as no expiry and rejects invalid dates", () => {
    expect(validateKeyLimitInput({ expiresAt: null })).toEqual({ ok: true, value: { expiresAt: null } });
    expect(validateKeyLimitInput({ expiresAt: "" })).toEqual({ ok: true, value: { expiresAt: null } });
    expect(validateKeyLimitInput({ expiresAt: "not-a-date" }).ok).toBe(false);
    expect(validateKeyLimitInput({ expiresAt: "2999-01-01T00:00:00.000Z" }).value.expiresAt).toBe("2999-01-01T00:00:00.000Z");
  });

  it("accepts only real numbers for limit values", () => {
    for (const value of [true, false, [5], ["5"], "5", {}, NaN, Infinity]) {
      expect(validateKeyLimitInput({ limit: { type: "usd", value, reset: "monthly" } }).ok, String(value)).toBe(false);
    }
    expect(validateKeyLimitInput({ limit: { type: "usd", value: 0.5, reset: "monthly" } }).ok).toBe(true);
  });

  it("accepts only date strings for expiry", () => {
    for (const expiresAt of [true, 0, [1], {}, new Date()]) {
      expect(validateKeyLimitInput({ expiresAt }).ok, String(expiresAt)).toBe(false);
    }
  });
});

describe("key profile input", () => {
  it("mirrors the PUT rules for name and note", () => {
    expect(validateKeyProfileInput({ name: "  key  " }).value).toEqual({ name: "key" });
    expect(validateKeyProfileInput({ name: "" }).ok).toBe(false);
    expect(validateKeyProfileInput({ name: 7 }).ok).toBe(false);
    expect(validateKeyProfileInput({ name: "k".repeat(API_KEY_NAME_MAX_LENGTH + 1) }).ok).toBe(false);
    expect(validateKeyProfileInput({ note: null }).value).toEqual({ note: null });
    expect(validateKeyProfileInput({ note: "  hi  " }).value).toEqual({ note: "hi" });
    expect(validateKeyProfileInput({ note: 7 }).ok).toBe(false);
    expect(validateKeyProfileInput({ note: "n".repeat(API_KEY_NOTE_MAX_LENGTH + 1) }).ok).toBe(false);
  });
});

describe("key limit periods and status", () => {
  it("bounds calendar periods from the supplied clock", () => {
    const sunday = new Date(2026, 11, 13, 15, 0, 0);
    expect(limitPeriodBounds("daily", sunday).start).toEqual(new Date(2026, 11, 13));
    expect(limitPeriodBounds("daily", sunday).end).toEqual(new Date(2026, 11, 14));
    expect(limitPeriodBounds("weekly", sunday).start).toEqual(new Date(2026, 11, 7));
    expect(limitPeriodBounds("weekly", sunday).end).toEqual(new Date(2026, 11, 14));
    expect(limitPeriodBounds("monthly", sunday).start).toEqual(new Date(2026, 11, 1));
    expect(limitPeriodBounds("monthly", sunday).end).toEqual(new Date(2027, 0, 1));
    expect(limitPeriodBounds("never", sunday)).toEqual({ start: null, end: null });
    expect(limitPeriodKey("daily", sunday)).toBe("daily:2026-12-13");
    expect(limitPeriodKey("weekly", sunday)).toBe("weekly:2026-12-07");
    expect(limitPeriodKey("monthly", sunday)).toBe("monthly:2026-12-01");
    expect(limitPeriodKey("never", sunday)).toBe("never");
  });

  propTest(
    "blocks exactly at the limit and reports the used ratio",
    property(AMOUNT, USED, (value, used) => {
      const status = keyLimitStatus(
        { limit: { type: "usd", value, reset: "monthly" } },
        { cost: used, tokens: used },
        new Date(2026, 11, 13),
      );
      expect(status.blocked, `${used}/${value}`).toBe(used >= value);
      expect(status.used).toBe(used);
      expect(status.ratio).toBe(used / value);
    }),
  );

  it("measures tokens for token limits and cost otherwise", () => {
    const usage = { cost: 3, tokens: 9 };
    expect(keyLimitStatus({ limit: { type: "tokens", value: 10, reset: "never" } }, usage).used).toBe(9);
    expect(keyLimitStatus({ limit: { type: "usd", value: 10, reset: "never" } }, usage).used).toBe(3);
    expect(keyLimitStatus({ expiresAt: null }, usage)).toBeNull();
  });

  it("flags an expiry at or before the clock", () => {
    const now = new Date("2026-12-13T12:00:00.000Z");
    expect(isKeyExpired({ expiresAt: "2026-12-13T12:00:00.000Z" }, now)).toBe(true);
    expect(isKeyExpired({ expiresAt: "2026-12-13T12:00:00.001Z" }, now)).toBe(false);
    expect(isKeyExpired({ expiresAt: "not-a-date" }, now)).toBe(true);
    expect(isKeyExpired({}, now)).toBe(false);
    expect(keyLimitStatus({ expiresAt: "2026-12-13T11:00:00.000Z" }, null, now)).toEqual({
      expired: true,
      expiresAt: "2026-12-13T11:00:00.000Z",
      limit: null,
    });
  });
});

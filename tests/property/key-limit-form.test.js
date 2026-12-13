import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { KEY_LIMIT_MAX, KEY_LIMIT_RESETS } from "../../src/shared/constants/apiKeys.js";
import {
  limitFormFromKey,
  limitFormError,
  limitPayloadFromForm,
  toDateInput,
} from "../../src/web/pages/dashboard/endpoint/keyLimitForm.js";

const RESET = gen.constantFrom(...KEY_LIMIT_RESETS.map((r) => r.value));
const LIMIT = gen.oneOf(
  gen.record({ type: gen.constantFrom("usd"), value: gen.int({ min: 1, max: KEY_LIMIT_MAX.usd }) }),
  gen.record({ type: gen.constantFrom("tokens"), value: gen.int({ min: 1, max: KEY_LIMIT_MAX.tokens }) }),
);
const BAD_AMOUNT = gen.oneOf(
  gen.int({ min: -1000000, max: 0 }),
  gen.constantFrom("", "abc", "1.5", "Infinity", "0.0001"),
);

const form = (patch) => ({
  mode: "none",
  amount: "",
  reset: "monthly",
  expiry: "never",
  customDate: "",
  originalExpiresAt: null,
  ...patch,
});

describe("API key limit form", () => {
  propTest(
    "a valid limit round trips through the form without changing type, amount or reset",
    property(LIMIT, RESET, ({ type, value }, reset) => {
      const input = form({ mode: type, amount: String(value), reset });
      expect(limitFormError(input)).toBeNull();
      const payload = limitPayloadFromForm(input);
      expect(payload).toEqual({ limit: { type, value, reset }, expiresAt: null });
      const back = limitFormFromKey({ limit: payload.limit, expiresAt: payload.expiresAt });
      expect(back.mode).toBe(type);
      expect(back.amount).toBe(String(value));
      expect(back.reset).toBe(reset);
      expect(back.expiry).toBe("never");
      expect(back.originalExpiresAt).toBeNull();
    }),
  );

  propTest(
    "a non-positive or non-numeric amount is refused for every reset",
    property(BAD_AMOUNT, RESET, (amount, reset) => {
      const message = limitFormError(form({ mode: "tokens", amount: String(amount), reset }));
      expect(message === null).toBe(Number.isInteger(Number(amount)) && Number(amount) > 0);
    }),
  );

  propTest(
    "an amount above the ceiling is refused and one at the ceiling is accepted",
    property(gen.constantFrom("usd", "tokens"), (type) => {
      const max = KEY_LIMIT_MAX[type];
      expect(limitFormError(form({ mode: type, amount: String(max) }))).toBeNull();
      expect(limitFormError(form({ mode: type, amount: String(max + 1) }))).toMatch(/at most/);
    }),
  );

  propTest(
    "a past custom expiry is refused while the key's own existing expiry is kept",
    property(gen.int({ min: 1, max: 3650 }), (daysAgo) => {
      const past = new Date(Date.now() - daysAgo * 86400000);
      const pastString = toDateInput(past);
      expect(limitFormError(form({ expiry: "custom", customDate: pastString }))).toMatch(/future/);
      const original = new Date(past.getFullYear(), past.getMonth(), past.getDate(), 23, 59, 59, 999).toISOString();
      expect(limitFormError(form({ expiry: "custom", customDate: pastString, originalExpiresAt: original }))).toBeNull();
      expect(limitPayloadFromForm(form({ expiry: "custom", customDate: pastString, originalExpiresAt: original })).expiresAt).toBe(original);
    }),
  );

  it("a preset expiry lands in the future and a missing custom date is refused", () => {
    const payload = limitPayloadFromForm(form({ expiry: "7d" }));
    expect(new Date(payload.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(payload.limit).toBeNull();
    expect(limitFormError(form({ expiry: "custom" }))).toBe("Pick an expiry date.");
  });

  it("a key without limit or expiry opens as unlimited and never expiring", () => {
    expect(limitFormFromKey({})).toEqual(form({}));
    expect(limitPayloadFromForm(form({}))).toEqual({ limit: null, expiresAt: null });
  });
});

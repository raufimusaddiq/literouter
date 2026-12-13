import {
  KEY_LIMIT_RESETS,
  KEY_LIMIT_DEFAULT_RESET,
  KEY_LIMIT_MAX,
  KEY_EXPIRY_PRESETS,
} from "@/shared/constants/apiKeys.js";
import { formatLimitAmount } from "@/shared/utils/keyLimits.js";

export const NO_LIMIT = "none";

const pad2 = (n) => String(n).padStart(2, "0");

export function toDateInput(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function limitFormFromKey(key) {
  const expires = key?.expiresAt ? new Date(key.expiresAt) : null;
  return {
    mode: key?.limit?.type || NO_LIMIT,
    amount: key?.limit ? String(key.limit.value) : "",
    reset: key?.limit?.reset || KEY_LIMIT_DEFAULT_RESET,
    expiry: expires ? "custom" : "never",
    customDate: expires ? toDateInput(expires) : "",
    originalExpiresAt: key?.expiresAt || null,
  };
}

export function expiryDate(form) {
  const preset = KEY_EXPIRY_PRESETS.find((p) => p.value === form.expiry);
  if (preset?.days) return new Date(Date.now() + preset.days * 86400000);
  if (form.expiry !== "custom" || !form.customDate) return null;
  const original = form.originalExpiresAt ? new Date(form.originalExpiresAt) : null;
  if (original && toDateInput(original) === form.customDate) return original;
  const [y, m, d] = form.customDate.split("-").map(Number);
  return new Date(y, m - 1, d, 23, 59, 59, 999);
}

export function limitFormError(form) {
  if (form.mode !== NO_LIMIT) {
    const n = Number(form.amount);
    if (form.amount === "" || !Number.isFinite(n) || n <= 0) return "Enter a limit greater than 0.";
    if (form.mode === "tokens" && !Number.isInteger(n)) return "Token limit must be a whole number.";
    if (n > KEY_LIMIT_MAX[form.mode]) return `Limit must be at most ${formatLimitAmount(form.mode, KEY_LIMIT_MAX[form.mode])}.`;
  }
  if (form.expiry === "custom") {
    if (!form.customDate) return "Pick an expiry date.";
    const isOriginal = form.originalExpiresAt && toDateInput(new Date(form.originalExpiresAt)) === form.customDate;
    if (!isOriginal && expiryDate(form) <= new Date()) return "Expiry date must be in the future.";
  }
  return null;
}

export function limitPayloadFromForm(form) {
  const expires = expiryDate(form);
  return {
    limit: form.mode === NO_LIMIT ? null : { type: form.mode, value: Number(form.amount), reset: form.reset },
    expiresAt: expires ? expires.toISOString() : null,
  };
}

export function limitSummary(form) {
  const parts = [];
  if (form.mode !== NO_LIMIT && Number(form.amount) > 0) {
    const amount = formatLimitAmount(form.mode, Number(form.amount));
    const per = KEY_LIMIT_RESETS.find((r) => r.value === form.reset)?.per || "";
    parts.push(`Requests are blocked once this key uses ${amount} ${per}.`);
  } else {
    parts.push("No usage limit.");
  }
  const expires = expiryDate(form);
  parts.push(expires ? `Stops working after ${expires.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}.` : "Never expires.");
  return parts.join(" ");
}

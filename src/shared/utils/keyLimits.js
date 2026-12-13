import {
  API_KEY_NAME_MAX_LENGTH,
  API_KEY_NOTE_MAX_LENGTH,
  KEY_LIMIT_TYPES,
  KEY_LIMIT_RESETS,
  KEY_LIMIT_MAX,
} from "@/shared/constants/apiKeys.js";

const TYPE_VALUES = KEY_LIMIT_TYPES.map((t) => t.value);
const RESET_VALUES = KEY_LIMIT_RESETS.map((r) => r.value);
const pad = (n) => String(n).padStart(2, "0");

export function limitPeriodBounds(reset, now = new Date()) {
  const y = now.getFullYear(), m = now.getMonth(), d = now.getDate();
  if (reset === "daily") return { start: new Date(y, m, d), end: new Date(y, m, d + 1) };
  if (reset === "weekly") {
    const monday = d - ((now.getDay() + 6) % 7);
    return { start: new Date(y, m, monday), end: new Date(y, m, monday + 7) };
  }
  if (reset === "monthly") return { start: new Date(y, m, 1), end: new Date(y, m + 1, 1) };
  return { start: null, end: null };
}

export function limitPeriodKey(reset, now = new Date()) {
  const { start } = limitPeriodBounds(reset, now);
  if (!start) return "never";
  return `${reset}:${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`;
}

export function isKeyExpired(key, now = new Date()) {
  if (!key?.expiresAt) return false;
  const expires = new Date(key.expiresAt);
  return Number.isNaN(expires.getTime()) || expires <= now;
}

export function usageForLimit(limit, usage) {
  if (!limit) return 0;
  return limit.type === "tokens" ? usage?.tokens || 0 : usage?.cost || 0;
}

export function keyLimitStatus(key, usage, now = new Date()) {
  const limit = key?.limit || null;
  if (!limit && !key?.expiresAt) return null;
  const expired = isKeyExpired(key, now);
  if (!limit) return { expired, expiresAt: key.expiresAt, limit: null };
  const used = usageForLimit(limit, usage);
  const { end } = limitPeriodBounds(limit.reset, now);
  return {
    expired,
    expiresAt: key.expiresAt || null,
    limit,
    used,
    ratio: used / limit.value,
    blocked: used >= limit.value,
    resetsAt: end ? end.toISOString() : null,
  };
}

export function formatLimitAmount(type, n, { unit = true } = {}) {
  const value = Number(n) || 0;
  if (type === "tokens") {
    const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(value);
    return unit ? `${compact} tokens` : compact;
  }
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(value);
}

function parseLimit(input) {
  if (input === null) return { ok: true, value: null };
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "limit must be an object or null" };
  }
  const { type, value, reset } = input;
  if (!TYPE_VALUES.includes(type)) return { ok: false, error: `limit.type must be one of: ${TYPE_VALUES.join(", ")}` };
  if (!RESET_VALUES.includes(reset)) return { ok: false, error: `limit.reset must be one of: ${RESET_VALUES.join(", ")}` };
  const max = KEY_LIMIT_MAX[type];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > max) {
    return { ok: false, error: `Limit must be greater than 0 and at most ${max}` };
  }
  if (type === "tokens" && !Number.isInteger(value)) return { ok: false, error: "Token limit must be a whole number" };
  return { ok: true, value: { type, value, reset } };
}

export function validateKeyLimitInput(body) {
  const value = {};
  if (body?.limit !== undefined) {
    const parsed = parseLimit(body.limit);
    if (!parsed.ok) return parsed;
    value.limit = parsed.value;
  }
  if (body?.expiresAt !== undefined) {
    if (body.expiresAt === null || body.expiresAt === "") value.expiresAt = null;
    else {
      if (typeof body.expiresAt !== "string") {
        return { ok: false, error: "expiresAt must be a valid date string" };
      }
      const date = new Date(body.expiresAt);
      if (Number.isNaN(date.getTime())) {
        return { ok: false, error: "expiresAt must be a valid date string" };
      }
      value.expiresAt = date.toISOString();
    }
  }
  return { ok: true, value };
}

export function validateKeyProfileInput(input) {
  const value = {};
  if (input?.name !== undefined) {
    if (typeof input.name !== "string" || !input.name.trim()) {
      return { ok: false, error: "Name is required" };
    }
    const name = input.name.trim();
    if (name.length > API_KEY_NAME_MAX_LENGTH) {
      return { ok: false, error: `Name must be ${API_KEY_NAME_MAX_LENGTH} characters or fewer` };
    }
    value.name = name;
  }
  if (input?.note !== undefined) {
    if (input.note !== null && typeof input.note !== "string") {
      return { ok: false, error: "Note must be a string" };
    }
    const note = (input.note || "").trim();
    if (note.length > API_KEY_NOTE_MAX_LENGTH) {
      return { ok: false, error: `Note must be ${API_KEY_NOTE_MAX_LENGTH} characters or fewer` };
    }
    value.note = note || null;
  }
  return { ok: true, value };
}

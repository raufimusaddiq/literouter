import crypto from "crypto";

const FINGERPRINT_RE = /^fp_[0-9a-f]{16}$/;

let derived = { secret: null, key: null };
function fingerprintMacKey() {
  const secret = process.env.API_KEY_SECRET || "endpoint-proxy-api-key-secret";
  if (derived.secret !== secret) {
    derived = { secret, key: crypto.scryptSync(secret, "literouter-client-key-fingerprint", 32) };
  }
  return derived.key;
}

export const REDACTED = "[REDACTED]";

export function isKeyFingerprint(value) {
  return typeof value === "string" && FINGERPRINT_RE.test(value);
}

export function fingerprintKey(key) {
  if (!key || typeof key !== "string") return null;
  const trimmed = key.trim();
  if (!trimmed) return null;
  if (isKeyFingerprint(trimmed)) return trimmed;
  return "fp_" + crypto.createHmac("sha256", fingerprintMacKey()).update(trimmed).digest("hex").slice(0, 16);
}

const CLIENT_KEY_HEADERS = new Set(["authorization", "x-api-key", "api-key"]);
const SECRET_HEADER_PARTS = ["authorization", "api-key", "apikey", "cookie", "token", "secret", "credential"];

const SAFE_UPSTREAM_HEADERS = new Set([
  "accept-ranges",
  "age",
  "cache-control",
  "connection",
  "content-encoding",
  "content-language",
  "content-length",
  "content-type",
  "date",
  "etag",
  "expires",
  "last-modified",
  "openai-processing-ms",
  "openai-version",
  "pragma",
  "request-id",
  "retry-after",
  "server",
  "transfer-encoding",
  "vary",
  "via",
  "x-request-id",
  "x-envoy-upstream-service-time"
]);

const SAFE_UPSTREAM_PREFIXES = [
  "ratelimit-",
  "anthropic-ratelimit-",
  "x-ratelimit-",
  "x-request-id-",
  "x-trace-",
  "traceparent",
  "tracestate",
  "cf-ray"
];

function headerEntries(headers) {
  if (!headers || typeof headers !== "object") return [];
  if (Array.isArray(headers)) {
    return headers.filter((entry) => Array.isArray(entry) && entry.length >= 2 && typeof entry[0] === "string").map(([name, value]) => [name, value]);
  }
  if (typeof headers.entries === "function") {
    try {
      return Array.from(headers.entries()).filter((entry) => Array.isArray(entry) && entry.length >= 2 && typeof entry[0] === "string");
    } catch {
      return [];
    }
  }
  return Object.entries(headers);
}

function hasSecretPart(lower) {
  return SECRET_HEADER_PARTS.some((part) => lower.includes(part));
}

function isSafeUpstreamHeader(lower) {
  if (hasSecretPart(lower)) return false;
  if (SAFE_UPSTREAM_HEADERS.has(lower)) return true;
  return SAFE_UPSTREAM_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function redactClientHeaders(headers) {
  const out = {};
  for (const [name, value] of headerEntries(headers)) {
    if (typeof name !== "string") continue;
    const lower = name.toLowerCase();
    if (CLIENT_KEY_HEADERS.has(lower)) {
      const raw = typeof value === "string" ? value.replace(/^\s*bearer\s+/i, "") : value;
      out[name] = fingerprintKey(raw) || REDACTED;
    } else if (hasSecretPart(lower)) {
      out[name] = REDACTED;
    } else {
      out[name] = value;
    }
  }
  return out;
}

export function redactUpstreamHeaders(headers) {
  const out = {};
  for (const [name, value] of headerEntries(headers)) {
    if (typeof name !== "string") continue;
    const lower = name.toLowerCase();
    out[name] = isSafeUpstreamHeader(lower) ? value : REDACTED;
  }
  return out;
}

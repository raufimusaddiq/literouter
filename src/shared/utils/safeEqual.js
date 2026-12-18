import crypto from "crypto";

const digestKey = crypto.randomBytes(32);

export function digestSecret(value) {
  return crypto.createHmac("sha256", digestKey).update(String(value ?? "")).digest();
}

export function digestEqual(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b) || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function safeEqual(a, b) {
  return digestEqual(digestSecret(a), digestSecret(b));
}

export const TENANT_LABEL_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function parseTenantLabel(value) {
  return typeof value === "string" && TENANT_LABEL_RE.test(value) ? value : null;
}

export function tenantFromHeaders(headers) {
  if (!headers || typeof headers !== "object") return null;
  if (typeof headers.get === "function") return parseTenantLabel(headers.get("x-tenant"));
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "x-tenant") return parseTenantLabel(value);
  }
  return null;
}

export function withoutTenantHeader(headers) {
  if (!headers || typeof headers !== "object") return headers;
  if (typeof headers.entries === "function") {
    const out = {};
    for (const [key, value] of headers.entries()) {
      if (key.toLowerCase() !== "x-tenant") out[key] = value;
    }
    return out;
  }
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "x-tenant") out[key] = value;
  }
  return out;
}

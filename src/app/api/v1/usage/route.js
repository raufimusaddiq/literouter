import { getAdapter } from "@/lib/db/driver.js";
import { validateApiKey } from "@/lib/db/index.js";
import { flushUsageQueue } from "@/lib/db/repos/usageRepo.js";
import { getLocalDateKey } from "@/lib/db/repos/usageHelpers.js";
import { fingerprintKey } from "open-sse/utils/keyFingerprint.js";
import { extractClientApiKey } from "@/sse/services/keyAccess.js";
import { TENANT_LABEL_RE } from "@/shared/utils/tenant.js";
import { json } from "@/server/http.js";

const MAX_AGE_MS = 100 * 86400000;
const BASE_HEADERS = { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" };

const QUARTER_HOUR = "substr(timestamp, 1, 14) || substr('0' || (CAST(substr(timestamp, 15, 2) AS INTEGER) / 15 * 15), -2) || ':00.000Z'";
const SUMS = ["calls", "inputTokens", "outputTokens", "cachedTokens", "costUsd", "unpricedCalls"];

function foldByDay(grouped, boundary) {
  const days = new Map();
  for (const row of grouped) {
    const day = boundary === "utc" ? row.slot.slice(0, 10) : getLocalDateKey(row.slot);
    const id = JSON.stringify([day, row.tenant, row.model, row.provider]);
    let out = days.get(id);
    if (!out) {
      out = { day, tenant: row.tenant ?? null, model: row.model, provider: row.provider, calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0, unpricedCalls: 0 };
      days.set(id, out);
    }
    for (const key of SUMS) out[key] += Number(row[key]) || 0;
  }
  return [...days.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
}

function fail(status, message) {
  return json({ error: { message, type: status === 401 ? "authentication_error" : "invalid_request_error" } }, { status, headers: BASE_HEADERS });
}

export async function OPTIONS() {
  return new Response(null, {
    headers: {
      ...BASE_HEADERS,
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

export async function GET(request) {
  const apiKey = extractClientApiKey(request);
  if (!apiKey || !(await validateApiKey(apiKey))) return fail(401, "Invalid API key");

  const { searchParams } = new URL(request.url);
  const sinceRaw = searchParams.get("since");
  if (!sinceRaw) return fail(400, "Missing since");
  const sinceMs = Date.parse(sinceRaw);
  if (!Number.isFinite(sinceMs) || sinceMs < Date.now() - MAX_AGE_MS) return fail(400, "Invalid since");

  const tenantRaw = searchParams.get("tenant");
  let tenant = null;
  if (tenantRaw !== null) {
    if (!TENANT_LABEL_RE.test(tenantRaw)) return fail(400, "Invalid tenant");
    tenant = tenantRaw;
  }

  const dayBoundary = searchParams.get("dayBoundary") ?? "local";
  if (dayBoundary !== "local" && dayBoundary !== "utc") return fail(400, "Invalid dayBoundary");

  try { await flushUsageQueue(); } catch {}

  const db = await getAdapter();
  const keyFp = fingerprintKey(apiKey);
  const sinceIso = new Date(sinceMs).toISOString();
  const filterParams = [keyFp, sinceIso];
  const tenantClause = tenant ? " AND tenant = ?" : "";
  if (tenant) filterParams.push(tenant);

  const grouped = db.all(
    `SELECT ${QUARTER_HOUR} AS slot, tenant, model, provider,
            COUNT(*) AS calls,
            COALESCE(SUM(promptTokens), 0) AS inputTokens,
            COALESCE(SUM(completionTokens), 0) AS outputTokens,
            COALESCE(SUM(CASE WHEN json_valid(tokens) THEN COALESCE(NULLIF(json_extract(tokens, '$.cached_tokens'), 0), json_extract(tokens, '$.cache_read_input_tokens'), 0) ELSE 0 END), 0) AS cachedTokens,
            COALESCE(SUM(cost), 0) AS costUsd,
            COALESCE(SUM(CASE WHEN (COALESCE(promptTokens, 0) + COALESCE(completionTokens, 0)) > 0 AND COALESCE(cost, 0) = 0 AND COALESCE(model, '') NOT LIKE '%:free' THEN 1 ELSE 0 END), 0) AS unpricedCalls
       FROM usageHistory
      WHERE apiKey = ? AND timestamp >= ? AND status = 'ok'${tenantClause}
      GROUP BY slot, tenant, model, provider
      ORDER BY slot, tenant, model, provider`,
    filterParams
  );

  const labelParams = [keyFp];
  const labelTenantClause = tenant ? " AND tenant = ?" : "";
  if (tenant) labelParams.push(tenant);
  const labelled = db.get(
    `SELECT MIN(timestamp) AS ts FROM usageHistory
      WHERE apiKey = ? AND status = 'ok' AND tenant IS NOT NULL AND tenant <> ''${labelTenantClause}`,
    labelParams
  );

  return json({
    currency: "USD",
    since: sinceRaw,
    dayBoundary,
    rows: foldByDay(grouped, dayBoundary),
    labelledSince: labelled?.ts || null,
  }, { headers: BASE_HEADERS });
}

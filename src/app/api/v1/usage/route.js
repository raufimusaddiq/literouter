import { getAdapter } from "@/lib/db/driver.js";
import { validateApiKey } from "@/lib/db/index.js";
import { flushUsageQueue } from "@/lib/db/repos/usageRepo.js";
import { fingerprintKey } from "open-sse/utils/keyFingerprint.js";
import { extractClientApiKey } from "@/sse/services/keyAccess.js";
import { TENANT_LABEL_RE } from "@/shared/utils/tenant.js";
import { json } from "@/server/http.js";

const MAX_AGE_MS = 100 * 86400000;
const BASE_HEADERS = { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" };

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

  try { await flushUsageQueue(); } catch {}

  const db = await getAdapter();
  const keyFp = fingerprintKey(apiKey);
  const sinceIso = new Date(sinceMs).toISOString();
  const filterParams = [keyFp, sinceIso];
  const tenantClause = tenant ? " AND tenant = ?" : "";
  if (tenant) filterParams.push(tenant);

  const grouped = db.all(
    `SELECT date(timestamp) AS day, tenant, model, provider,
            COUNT(*) AS calls,
            COALESCE(SUM(promptTokens), 0) AS inputTokens,
            COALESCE(SUM(completionTokens), 0) AS outputTokens,
            COALESCE(SUM(CASE WHEN json_valid(tokens) THEN COALESCE(NULLIF(json_extract(tokens, '$.cached_tokens'), 0), json_extract(tokens, '$.cache_read_input_tokens'), 0) ELSE 0 END), 0) AS cachedTokens,
            COALESCE(SUM(cost), 0) AS costUsd,
            COALESCE(SUM(CASE WHEN (COALESCE(promptTokens, 0) + COALESCE(completionTokens, 0)) > 0 AND COALESCE(cost, 0) = 0 AND COALESCE(model, '') NOT LIKE '%:free' THEN 1 ELSE 0 END), 0) AS unpricedCalls
       FROM usageHistory
      WHERE apiKey = ? AND timestamp >= ? AND status = 'ok'${tenantClause}
      GROUP BY date(timestamp), tenant, model, provider
      ORDER BY day, tenant, model, provider`,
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
    rows: grouped.map((row) => ({
      day: row.day,
      tenant: row.tenant ?? null,
      model: row.model,
      provider: row.provider,
      calls: Number(row.calls) || 0,
      inputTokens: Number(row.inputTokens) || 0,
      outputTokens: Number(row.outputTokens) || 0,
      cachedTokens: Number(row.cachedTokens) || 0,
      costUsd: Number(row.costUsd) || 0,
      unpricedCalls: Number(row.unpricedCalls) || 0,
    })),
    labelledSince: labelled?.ts || null,
  }, { headers: BASE_HEADERS });
}

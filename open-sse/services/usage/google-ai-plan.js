import { getModelsByProviderId } from "../../config/providerModels.js";
import { GOOGLE_AI_PLAN_USER_AGENT } from "../../providers/registry/google-ai-plan.js";
import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { readBodyBounded } from "../../utils/requestTimeouts.js";
import { parseResetTime, toFiniteNumber, U, throwIfAborted } from "./shared.js";

const PROVIDER = "google-ai-plan";
const PLAN = "Google AI Ultra";
const QUOTA_METHOD = ":getUsagePerUserQuota";
export const GOOGLE_AI_PLAN_QUOTA_TIMEOUT_MS = 10000;
export const GOOGLE_AI_PLAN_QUOTA_CONCURRENCY = 3;
const TOTAL = 100;

function clampPercent(value) {
  return Math.max(0, Math.min(100, toFiniteNumber(value, 0)));
}

function quotaRows(model, body) {
  const items = Array.isArray(body?.quotaItems) ? body.quotaItems : [];
  return items
    .filter((item) => item && typeof item === "object")
    .map((item) => {
      const remaining = clampPercent(item.remainingPercentage);
      const type = typeof item.type === "string" ? item.type.toLowerCase() : "";
      const named = type && type !== "tokens";
      return [
        named ? `${model.id}:${type}` : model.id,
        {
          name: named ? `${model.name} (${type})` : model.name,
          used: TOTAL - remaining,
          total: TOTAL,
          remaining,
          remainingPercentage: remaining,
          resetAt: parseResetTime(item.resetTime),
          unlimited: false,
        },
      ];
    });
}

async function fetchModelQuota(model, accessToken, quotaBaseUrl, proxyOptions, signal) {
  try {
    const response = await proxyAwareFetch(
      `${quotaBaseUrl}/${encodeURIComponent(model.id)}${QUOTA_METHOD}`,
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${accessToken}`,
          "User-Agent": GOOGLE_AI_PLAN_USER_AGENT,
        },
        signal,
      },
      proxyOptions,
    );
    if (!response.ok) {
      response.body?.cancel().catch(() => {});
      return { status: response.status, rows: [] };
    }
    const text = await readBodyBounded(response, { signal, maxBytes: 1024 * 1024 });
    return { status: 0, rows: quotaRows(model, JSON.parse(text)) };
  } catch {
    return { status: null, rows: [] };
  }
}

export async function getGoogleAiPlanUsage(accessToken, proxyOptions = null, signal = null, options = {}) {
  throwIfAborted(signal);
  if (!accessToken) {
    return { plan: PLAN, message: "Google AI Ultra access token not available." };
  }

  const quotaBaseUrl = U(PROVIDER).quotaBaseUrl;
  const models = getModelsByProviderId(PROVIDER);
  if (!quotaBaseUrl || models.length === 0) {
    return { plan: PLAN, message: "Google AI Ultra quota endpoint is not configured." };
  }

  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0
    ? options.timeoutMs
    : GOOGLE_AI_PLAN_QUOTA_TIMEOUT_MS;

  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
  timer?.unref?.();
  const requestSignal = signal
    ? AbortSignal.any([signal, timeoutController.signal])
    : timeoutController.signal;
  const results = models.map(() => ({ status: null, rows: [] }));
  let cursor = 0;

  async function worker() {
    while (!requestSignal.aborted && cursor < models.length) {
      const index = cursor++;
      results[index] = await fetchModelQuota(models[index], accessToken, quotaBaseUrl, proxyOptions, requestSignal);
    }
  }

  const count = Math.min(GOOGLE_AI_PLAN_QUOTA_CONCURRENCY, models.length);
  try {
    await Promise.all(Array.from({ length: count }, worker));
  } finally {
    clearTimeout(timer);
  }
  throwIfAborted(signal);

  const rows = results.flatMap((result) => result.rows);
  if (rows.length > 0) {
    return { plan: PLAN, quotas: Object.fromEntries(rows) };
  }

  if (results.some((result) => result.status === 401)) {
    return { plan: PLAN, message: "Google AI Ultra authentication failed. Reconnect the account." };
  }
  const failed = results.find((result) => result.status);
  if (failed?.status === 403) {
    return { plan: PLAN, message: "This Google account doesn't have an eligible Google AI Ultra plan." };
  }
  return {
    plan: PLAN,
    message: failed
      ? `Google AI Ultra quota error (${failed.status}).`
      : results.some((result) => result.status === null)
        ? "Google AI Ultra quota request failed."
        : "Google AI Ultra returned no quota data.",
  };
}

import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { U, parseResetTime, toFiniteNumber, withAbortSignal, rethrowIfAborted } from "./shared.js";

const USAGE_URL = "https://api.openkodo.dev/api/plugin/usage";

function quotaWindow(used, total, resetAt) {
  const u = toFiniteNumber(used);
  const t = toFiniteNumber(total);
  return {
    used: u,
    total: t,
    remainingPercentage: t > 0 ? Math.max(0, Math.round(((t - u) / t) * 100)) : 0,
    resetAt: parseResetTime(resetAt),
  };
}

export async function getOpenKodoUsage(apiKey = null, proxyOptions = null, signal = null) {
  if (!apiKey || typeof apiKey !== "string" || !apiKey.trim()) {
    return { message: "OpenKodo API key not available. Add a key to view usage." };
  }

  try {
    const response = await proxyAwareFetch(
      U("openkodo").url || USAGE_URL,
      withAbortSignal({
        headers: {
          Authorization: `Bearer ${apiKey.trim()}`,
          Accept: "application/json",
        },
      }, signal),
      proxyOptions,
    );

    if (response.status === 401 || response.status === 403) {
      return { message: "OpenKodo authentication failed. Check the API key." };
    }
    if (!response.ok) {
      return { message: `OpenKodo usage API error (${response.status}).` };
    }

    const data = await response.json().catch(() => null);
    if (!data?.plan) return { message: "OpenKodo connected. No plan data returned." };

    const included = toFiniteNumber(data.credits_included_micros);
    const planUsed = Math.max(0, included - toFiniteNumber(data.credits_remaining_micros));

    return {
      plan: typeof data.plan === "string" ? data.plan : "OpenKodo",
      quotas: {
        "Plan credits": quotaWindow(planUsed, included, data.period_end),
        "5-hour window": quotaWindow(data.cost_5h_micros, data.credits_per_5h_micros, data.resets_5h_at),
        "7-day window": quotaWindow(data.cost_7d_micros, data.credits_per_week_micros, data.resets_7d_at),
      },
    };
  } catch (error) {
    rethrowIfAborted(signal, error);
    return { message: `OpenKodo error: ${error.message}` };
  }
}
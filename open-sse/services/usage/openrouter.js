import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { parseResetTime, rethrowIfAborted, toFiniteNumber, withAbortSignal } from "./shared.js";

const KEY_URL = "https://openrouter.ai/api/v1/key";
const CREDITS_URL = "https://openrouter.ai/api/v1/credits";

const nextUtcMidnight = () => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
};

async function readJson(response, signal) {
  try {
    return await response.json();
  } catch (error) {
    rethrowIfAborted(signal, error);
    return null;
  }
}

async function readText(response, signal) {
  try {
    return await response.text();
  } catch (error) {
    rethrowIfAborted(signal, error);
    return "";
  }
}

function fetchUsage(url, apiKey, proxyOptions, signal) {
  return proxyAwareFetch(
    url,
    withAbortSignal({
      method: "GET",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${apiKey.trim()}`,
        Accept: "application/json",
      },
    }, signal),
    proxyOptions,
  );
}

export async function getOpenRouterUsage(apiKey = null, proxyOptions = null, signal = null) {
  if (!apiKey || typeof apiKey !== "string" || !apiKey.trim()) {
    return { message: "OpenRouter API key not available. Add a key to view usage." };
  }

  let keyRes;
  try {
    keyRes = await fetchUsage(KEY_URL, apiKey, proxyOptions, signal);
  } catch (error) {
    rethrowIfAborted(signal, error);
    return {
      plan: "OpenRouter",
      message: `Unable to fetch OpenRouter usage right now. (${error.message})`,
      quotas: {},
    };
  }

  if (keyRes.status === 401 || keyRes.status === 403) {
    return { plan: "OpenRouter", message: "OpenRouter authentication failed. Check the API key." };
  }

  if (!keyRes.ok) {
    const errText = await readText(keyRes, signal);
    return {
      plan: "OpenRouter",
      message: `OpenRouter usage API error (${keyRes.status})${errText ? `: ${errText.slice(0, 120)}` : ""}`,
    };
  }

  const keyData = await readJson(keyRes, signal);
  if (!keyData || typeof keyData !== "object" || !keyData.data || typeof keyData.data !== "object") {
    return { message: "OpenRouter usage response was not JSON." };
  }

  const key = keyData.data;
  const isFreeTier = Boolean(key.is_free_tier);
  const quotas = {};

  if (!isFreeTier) {
    let creditsRes = null;
    try {
      creditsRes = await fetchUsage(CREDITS_URL, apiKey, proxyOptions, signal);
    } catch (error) {
      rethrowIfAborted(signal, error);
    }

    if (creditsRes?.ok) {
      const creditsData = await readJson(creditsRes, signal);
      const cd = creditsData?.data ?? creditsData;
      if (cd && typeof cd === "object") {
        quotas.credits = {
          name: "Credits",
          unit: "USD",
          used: toFiniteNumber(cd.total_usage ?? cd.used ?? cd.spent ?? cd.usage, 0),
          total: toFiniteNumber(cd.total_credits ?? cd.balance ?? cd.credit_balance ?? cd.limit, 0),
          resetAt: null,
        };
      }
    }

    const budget = key.effective_budget;
    if (budget && typeof budget === "object") {
      quotas.budget = {
        name: "Budget",
        unit: "USD",
        used: toFiniteNumber(budget.spend_usd, 0),
        total: toFiniteNumber(budget.limit_usd, 0),
        resetAt: budget.resets_at ? parseResetTime(budget.resets_at) : null,
      };
    }
  }

  const fr = key.free_model_daily_requests;
  if (fr && typeof fr === "object") {
    quotas.free_requests = {
      name: "Free requests",
      unit: "requests",
      used: toFiniteNumber(fr.used, 0),
      total: toFiniteNumber(fr.limit, 0),
      resetAt: nextUtcMidnight(),
    };
  }

  return { plan: "OpenRouter", quotas };
}

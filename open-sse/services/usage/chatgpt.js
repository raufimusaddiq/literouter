import { CHATGPT_USAGE_LINK_OAUTH } from "../../config/chatgptUsageLink.js";
import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { dedupRefresh } from "../tokenRefresh/dedup.js";
import { parseResetTime, toFiniteNumber, withAbortSignal, rethrowIfAborted } from "./shared.js";

const USAGE_SETTINGS_URL = "https://chatgpt.com/settings/usage";
const USAGE_LINK_FAILED_SUFFIX = "Usage link expired or rejected; relink.";

export const CHATGPT_USAGE_MESSAGE =
  `OpenAI does not expose ChatGPT plan quota to apps on this sign-in. Check ${USAGE_SETTINGS_URL} for plan usage; the five-hour limit is shared across every app using the plan.`;

const PLAN_LIMIT_CODES = [
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_workplace_individual_usage_limit_exceeded",
];

const USAGE_LINK_CONFIG = CHATGPT_USAGE_LINK_OAUTH;
const REFRESH_LEAD_MS = 600000;
const UNRECOVERABLE_REFRESH_MARKERS = [
  "invalid_grant",
  "refresh_token_expired",
  "refresh_token_reused",
  "refresh_token_invalidated",
];

export function isPlanLimitError(providerId, errorText) {
  if (providerId !== "chatgpt" || typeof errorText !== "string") return false;
  return PLAN_LIMIT_CODES.some((code) => errorText.includes(code));
}

export function formatChatgptPlan(planType) {
  const raw = String(planType || "").trim();
  if (!raw) return "ChatGPT";
  const known = { plus: "ChatGPT Plus", pro: "ChatGPT Pro", prolite: "ChatGPT Pro Lite", team: "ChatGPT Team", business: "ChatGPT Business", enterprise: "ChatGPT Enterprise" };
  return known[raw.toLowerCase()] || `ChatGPT ${raw.charAt(0).toUpperCase()}${raw.slice(1)}`;
}

export function formatPlanLimitNotice(planLimitHitAt) {
  const hitMs = Date.parse(planLimitHitAt || "");
  if (!Number.isFinite(hitMs)) return null;
  return `Plan limit reached at ${new Date(hitMs).toISOString().replace("T", " ").slice(0, 16)} UTC. OpenAI gives no reset time; check ${USAGE_SETTINGS_URL}.`;
}

export function formatWhamWindow(window) {
  const used = window?.used_percent ?? window?.percent_used;
  if (!Number.isFinite(used)) return null;
  const clamped = Math.max(0, Math.min(100, used));
  return {
    used: clamped,
    total: 100,
    remaining: Math.max(0, 100 - clamped),
    resetAt: parseResetTime(window?.reset_at ?? window?.resets_at ?? window?.resetAt ?? null),
    unlimited: false,
  };
}

export function windowLabel(window, fallback) {
  const seconds = toFiniteNumber(window?.limit_window_seconds, 0);
  if (seconds <= 0) return fallback;
  if (seconds === 604800) return "Weekly limit";
  if (seconds % 86400 === 0) return `${seconds / 86400}d limit`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h limit`;
  return `${Math.round(seconds / 60)}m limit`;
}

export function parseWhamUsage(data) {
  const root = data && typeof data === "object" && !Array.isArray(data) ? data : {};
  const rateLimits = root.rate_limits && typeof root.rate_limits === "object" && !Array.isArray(root.rate_limits)
    ? root.rate_limits
    : null;
  const body = root.rate_limit
    || rateLimits?.codex
    || root.rate_limits_by_limit_id?.codex
    || rateLimits
    || {};
  const primary = body.primary_window || body.primary;
  const secondary = body.secondary_window || body.secondary;
  const quotas = {};
  let quotasComplete = true;
  for (const [window, fallback] of [[primary, "5h limit"], [secondary, "Weekly limit"]]) {
    if (!window) continue;
    if ((window.used_percent ?? window.percent_used) < 0) quotasComplete = false;
    const row = formatWhamWindow(window);
    if (!row) {
      quotasComplete = false;
      continue;
    }
    let label = windowLabel(window, fallback);
    if (Object.hasOwn(quotas, label)) label = `${label} (2)`;
    quotas[label] = row;
  }
  const credits = root.rate_limit_reset_credits;
  return {
    plan: root.plan_type || root.summary?.plan || null,
    quotas,
    quotasComplete,
    resetCredits: credits && typeof credits === "object" && !Array.isArray(credits)
      ? { availableCount: Math.max(0, toFiniteNumber(credits.available_count ?? credits.availableCount, 0)) }
      : null,
  };
}

function toIsoDate(value) {
  if (!value) return null;
  const date = value instanceof Date
    ? value
    : new Date(typeof value === "number" && value < 1e12 ? value * 1000 : value);
  const time = date.getTime();
  return Number.isFinite(time) ? date.toISOString() : null;
}

export function parseResetCredits(data) {
  const root = data && typeof data === "object" && !Array.isArray(data) ? data : {};
  const credits = Array.isArray(root.credits) ? root.credits : [];
  return {
    availableCount: Math.max(0, toFiniteNumber(
      root.available_count ?? root.availableCount,
      credits.filter((credit) => String(credit?.status || "").toLowerCase() === "available").length,
    )),
    credits: credits.map((credit) => ({
      status: String(credit?.status || "unknown"),
      grantedAt: toIsoDate(credit?.granted_at ?? credit?.grantedAt),
      expiresAt: toIsoDate(credit?.expires_at ?? credit?.expiresAt),
    })),
  };
}

export function parseResetCreditConsume(data, status) {
  const body = data && typeof data === "object" && !Array.isArray(data) ? data : {};
  const code = typeof body.code === "string" ? body.code : null;
  const windowsReset = Math.max(0, toFiniteNumber(body.windows_reset ?? body.windowsReset, 0));
  const httpStatus = Number.isInteger(status) ? status : 0;
  return {
    ok: httpStatus >= 200 && httpStatus < 300 && (code === "reset" || windowsReset > 0),
    noCredit: code === "no_credit",
    status: httpStatus,
    code,
    windowsReset,
    message: typeof body.message === "string" ? body.message : null,
  };
}

function baseUsage(connection) {
  const plan = formatChatgptPlan(connection.providerSpecificData?.chatgptPlanType);
  const limitNotice = formatPlanLimitNotice(connection.planLimitHitAt);
  return {
    plan,
    ...(limitNotice ? { planLimitHitAt: connection.planLimitHitAt, limitReached: true } : {}),
    message: limitNotice ? `${limitNotice} ${CHATGPT_USAGE_MESSAGE}` : `${plan}: ${CHATGPT_USAGE_MESSAGE}`,
    quotas: {},
  };
}

function linkFailure(base, status) {
  if (Number.isInteger(status) && status > 0 && status !== 401 && status !== 403) {
    return { ...base, message: `${base.message} Usage API temporarily unavailable (${status}).`, usageLinkStatus: "error" };
  }
  return { ...base, message: `${base.message} ${USAGE_LINK_FAILED_SUFFIX}`, usageLinkStatus: "expired" };
}

export async function persistUsageLink(connectionId, usageLink, expectedRefreshToken) {
  if (!connectionId) return false;
  try {
    const { mutateProviderConnection } = await import("@/lib/db/index.js");
    let written = false;
    await mutateProviderConnection(connectionId, (existing) => {
      const current = existing.usageLink;
      if (!current || current.refreshToken !== expectedRefreshToken) return null;
      written = true;
      return { usageLink };
    });
    return written;
  } catch {
    return false;
  }
}

export function linkOwnerId(connection) {
  return connection?.connectionId || connection?.id || null;
}

function linkIsFresh(usageLink) {
  if (!usageLink?.accessToken) return false;
  const expiresMs = Date.parse(usageLink.expiresAt || "");
  if (!Number.isFinite(expiresMs)) return true;
  return expiresMs - Date.now() > REFRESH_LEAD_MS;
}

function expiredLink(usageLink) {
  return {
    accountId: usageLink.accountId || null,
    email: usageLink.email || null,
    linkedAt: usageLink.linkedAt || null,
    status: "expired",
  };
}

async function refreshUsageLink(connection, usageLink, deps) {
  return dedupRefresh("chatgpt-usage", usageLink.refreshToken, async () => {
    let response;
    try {
      response = await deps.fetch(USAGE_LINK_CONFIG.tokenUrl, withAbortSignal({
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: USAGE_LINK_CONFIG.clientId,
          refresh_token: usageLink.refreshToken,
          scope: USAGE_LINK_CONFIG.scope,
        }),
      }, deps.signal));
    } catch (error) {
      rethrowIfAborted(deps.signal, error);
      return null;
    }

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      let code = "";
      try {
        const parsed = JSON.parse(errorText);
        code = String(parsed?.error?.code || parsed?.error || "");
      } catch {
        code = "";
      }
      if (UNRECOVERABLE_REFRESH_MARKERS.some((marker) => code.includes(marker))) {
        return { error: "permanent" };
      }
      return null;
    }

    const tokens = await response.json().catch(() => null);
    if (!tokens?.access_token) return null;

    const next = {
      ...usageLink,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || usageLink.refreshToken,
      idToken: tokens.id_token || usageLink.idToken || null,
      expiresAt: tokens.expires_in
        ? new Date(Date.now() + tokens.expires_in * 1000).toISOString()
        : usageLink.expiresAt || null,
      status: "active",
    };
    await deps.persist(linkOwnerId(connection), next, usageLink.refreshToken);
    return next;
  });
}

function linkHeaders(usageLink, extra = {}) {
  return {
    Authorization: `Bearer ${usageLink.accessToken}`,
    Accept: "application/json",
    originator: "codex_cli_rs",
    ...(usageLink.accountId ? { "chatgpt-account-id": usageLink.accountId } : {}),
    ...extra,
  };
}

function fetchWhamUsage(usageLink, proxyOptions, deps) {
  return deps.request(USAGE_LINK_CONFIG.usageUrl, withAbortSignal({ method: "GET", headers: linkHeaders(usageLink) }, deps.signal), proxyOptions);
}

async function markExpired(connection, usageLink, deps) {
  await deps.persist(linkOwnerId(connection), expiredLink(usageLink), usageLink.refreshToken);
}

function resultSignal(overrides = {}, connection = {}) {
  return overrides.signal || connection.signal || null;
}

function usageLinkDeps(overrides = {}, signal = null) {
  return {
    fetch: overrides.fetch || fetch,
    request: overrides.fetch ? (url, init) => overrides.fetch(url, init) : proxyAwareFetch,
    persist: overrides.persist || persistUsageLink,
    signal,
  };
}

async function prepareUsageLink(connection, usageLink, deps) {
  if (linkIsFresh(usageLink)) return { usageLink };
  if (!usageLink.refreshToken) {
    await markExpired(connection, usageLink, deps);
    return { error: "expired" };
  }
  const refreshed = await refreshUsageLink(connection, usageLink, deps);
  if (refreshed?.error === "permanent") {
    await markExpired(connection, usageLink, deps);
    return { error: "expired" };
  }
  if (!refreshed) return { error: "unavailable", status: 503 };
  return { usageLink: refreshed };
}

export async function withUsageLink(connection = {}, overrides = {}, run, { replayAfterRefresh = true } = {}) {
  const usageLink = connection.usageLink;
  if (!usageLink) return { error: "missing" };
  if (usageLink.status === "expired" || !usageLink.accessToken) return { error: "expired" };

  const deps = usageLinkDeps(overrides, resultSignal(overrides, connection));

  try {
    const prepared = await prepareUsageLink(connection, usageLink, deps);
    if (prepared.error) return prepared;
    let active = prepared.usageLink;
    let response = await run(active, deps);
    if ((response.status === 401 || response.status === 403) && active.refreshToken) {
      const retried = await refreshUsageLink(connection, active, deps);
      if (retried?.error === "permanent") {
        await markExpired(connection, active, deps);
        return { error: "expired" };
      }
      if (!retried) return { error: "unavailable", status: 503 };
      active = retried;
      if (!replayAfterRefresh) return { usageLink: active, response };
      response = await run(active, deps);
    }
    return { usageLink: active, response };
  } catch (error) {
    rethrowIfAborted(deps.signal, error);
    return { error: "unavailable", status: 503 };
  }
}

export async function getChatgptUsage(connection = {}, overrides = {}) {
  const base = baseUsage(connection);
  const result = await withUsageLink(connection, overrides, (usageLink, deps) =>
    fetchWhamUsage(usageLink, connection.proxyOptions, deps));
  if (result.error === "missing") return base;
  if (result.error) return linkFailure(base, result.status);
  if (!result.response.ok) return linkFailure(base, result.response.status);

  const parsed = parseWhamUsage(await result.response.json().catch(() => null));
  const { message, ...rest } = base;
  return {
    ...rest,
    ...(base.limitReached ? { message } : {}),
    plan: parsed.plan ? formatChatgptPlan(parsed.plan) : base.plan,
    usageLinkStatus: "active",
    quotas: parsed.quotas,
    quotasComplete: parsed.quotasComplete,
    ...(parsed.resetCredits ? { resetCredits: parsed.resetCredits } : {}),
  };
}

const RESET_CREDIT_HEADERS = { "OpenAI-Beta": "codex-1" };

export async function listChatgptResetCredits(connection = {}, overrides = {}) {
  const result = await withUsageLink(connection, overrides, (usageLink, deps) =>
    deps.request(
      USAGE_LINK_CONFIG.resetCreditsUrl,
      withAbortSignal({ method: "GET", headers: linkHeaders(usageLink, RESET_CREDIT_HEADERS) }, resultSignal(overrides, connection)),
      connection.proxyOptions,
    ));
  if (result.error) return result;
  if (result.response.status === 401 || result.response.status === 403) return { error: "expired" };

  const data = await result.response.json().catch(() => null);
  if (!result.response.ok) {
    const detail = data?.message || data?.error?.message || data?.error || data?.detail;
    return {
      error: "upstream",
      status: result.response.status,
      message: typeof detail === "string" ? detail : `Reset credits API unavailable (${result.response.status}).`,
    };
  }
  return { ok: true, ...parseResetCredits(data) };
}

export async function consumeChatgptResetCredit(connection = {}, redeemRequestId, overrides = {}) {
  const result = await withUsageLink(connection, overrides, (usageLink, deps) =>
    deps.request(
      USAGE_LINK_CONFIG.resetCreditsConsumeUrl,
      withAbortSignal({
        method: "POST",
        headers: linkHeaders(usageLink, { ...RESET_CREDIT_HEADERS, "Content-Type": "application/json" }),
        body: JSON.stringify({ redeem_request_id: redeemRequestId }),
      }, resultSignal(overrides, connection)),
      connection.proxyOptions,
    ), { replayAfterRefresh: false });
  if (result.error) return result;
  if (result.response.status === 401 || result.response.status === 403) {
    return { error: "upstream", status: 503, message: "The usage link sign-in was refreshed before the reset went through. Press Reset again; the same request is reused." };
  }

  const data = await result.response.json().catch(() => null);
  return parseResetCreditConsume(data, result.response.status);
}

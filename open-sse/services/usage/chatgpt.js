import { CHATGPT_USAGE_LINK_OAUTH } from "../../config/chatgptUsageLink.js";
import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { dedupRefresh } from "../tokenRefresh/dedup.js";
import { parseResetTime, toFiniteNumber } from "./shared.js";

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
  const known = { plus: "ChatGPT Plus", pro: "ChatGPT Pro", team: "ChatGPT Team", business: "ChatGPT Business", enterprise: "ChatGPT Enterprise" };
  return known[raw.toLowerCase()] || `ChatGPT ${raw.charAt(0).toUpperCase()}${raw.slice(1)}`;
}

export function formatPlanLimitNotice(planLimitHitAt) {
  const hitMs = Date.parse(planLimitHitAt || "");
  if (!Number.isFinite(hitMs)) return null;
  return `Plan limit reached at ${new Date(hitMs).toISOString().replace("T", " ").slice(0, 16)} UTC. OpenAI gives no reset time; check ${USAGE_SETTINGS_URL}.`;
}

export function formatWhamWindow(window) {
  const used = Math.max(0, Math.min(100, toFiniteNumber(window?.used_percent ?? window?.percent_used, 0)));
  return {
    used,
    total: 100,
    remaining: Math.max(0, 100 - used),
    resetAt: parseResetTime(window?.reset_at ?? window?.resets_at ?? window?.resetAt ?? null),
    unlimited: false,
  };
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
  if (primary) quotas["5h limit"] = formatWhamWindow(primary);
  if (secondary) quotas["Weekly limit"] = formatWhamWindow(secondary);
  return {
    plan: root.plan_type || root.summary?.plan || null,
    quotas,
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

async function persistUsageLink(connectionId, usageLink) {
  if (!connectionId) return;
  try {
    const { mutateProviderConnection } = await import("@/lib/db/index.js");
    await mutateProviderConnection(connectionId, () => ({ usageLink }));
  } catch {
  }
}

function linkIsFresh(usageLink) {
  if (!usageLink?.accessToken) return false;
  const expiresMs = Date.parse(usageLink.expiresAt || "");
  if (!Number.isFinite(expiresMs)) return true;
  return expiresMs - Date.now() > REFRESH_LEAD_MS;
}

async function refreshUsageLink(connection, usageLink) {
  return dedupRefresh("chatgpt-usage", usageLink.refreshToken, async () => {
    if (!USAGE_LINK_CONFIG.tokenUrl || !USAGE_LINK_CONFIG.clientId) return null;
    let response;
    try {
      response = await fetch(USAGE_LINK_CONFIG.tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: USAGE_LINK_CONFIG.clientId,
          refresh_token: usageLink.refreshToken,
          scope: USAGE_LINK_CONFIG.scope || "openid profile email offline_access",
        }),
      });
    } catch {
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
    if (!tokens?.access_token) return { error: "permanent" };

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
    await persistUsageLink(connection.connectionId, next);
    return next;
  });
}

async function prepareUsageLink(connection, usageLink) {
  if (linkIsFresh(usageLink)) return usageLink;
  if (!usageLink.refreshToken) return { error: "permanent" };
  return refreshUsageLink(connection, usageLink);
}

function fetchWhamUsage(usageLink, proxyOptions) {
  const headers = {
    Authorization: `Bearer ${usageLink.accessToken}`,
    Accept: "application/json",
    originator: "codex_cli_rs",
  };
  if (usageLink.accountId) headers["chatgpt-account-id"] = usageLink.accountId;
  return proxyAwareFetch(USAGE_LINK_CONFIG.usageUrl || "https://chatgpt.com/backend-api/wham/usage", {
    method: "GET",
    headers,
  }, proxyOptions);
}

export async function getChatgptUsage(connection = {}) {
  const base = baseUsage(connection);
  const usageLink = connection.usageLink;
  if (!usageLink) return base;

  try {
    const prepared = await prepareUsageLink(connection, usageLink);
    if (prepared?.error === "permanent") {
      await persistUsageLink(connection.connectionId, {
        accountId: usageLink.accountId || null,
        email: usageLink.email || null,
        linkedAt: usageLink.linkedAt || null,
        status: "expired",
      });
      return linkFailure(base);
    }
    if (!prepared) return linkFailure(base);

    let active = prepared;
    let response = await fetchWhamUsage(active, connection.proxyOptions);
    if (response.status === 401 || response.status === 403) {
      const retried = await refreshUsageLink(connection, active);
      if (!retried) return linkFailure(base);
      if (retried.error === "permanent") {
        await persistUsageLink(connection.connectionId, {
          accountId: usageLink.accountId || null,
          email: usageLink.email || null,
          linkedAt: usageLink.linkedAt || null,
          status: "expired",
        });
        return linkFailure(base);
      }
      active = retried;
      response = await fetchWhamUsage(active, connection.proxyOptions);
    }
    if (!response.ok) return linkFailure(base, response.status);

    const parsed = parseWhamUsage(await response.json().catch(() => null));
    const plan = parsed.plan ? formatChatgptPlan(parsed.plan) : base.plan;
    const limitNotice = formatPlanLimitNotice(connection.planLimitHitAt);
    return {
      plan,
      ...(limitNotice ? { planLimitHitAt: connection.planLimitHitAt, limitReached: true } : {}),
      message: limitNotice
        ? `${limitNotice} ${CHATGPT_USAGE_MESSAGE}`
        : "Live ChatGPT plan quota from the linked Codex sign-in.",
      usageLinkStatus: "active",
      quotas: parsed.quotas,
    };
  } catch {
    return linkFailure(base);
  }
}

const USAGE_SETTINGS_URL = "https://chatgpt.com/settings/usage";

export const CHATGPT_USAGE_MESSAGE =
  `OpenAI does not expose ChatGPT plan quota to apps on this sign-in. Check ${USAGE_SETTINGS_URL} for plan usage; the five-hour limit is shared across every app using the plan.`;

const PLAN_LIMIT_CODES = [
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_workplace_individual_usage_limit_exceeded",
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

export async function getChatgptUsage(connection = {}) {
  const plan = formatChatgptPlan(connection.providerSpecificData?.chatgptPlanType);
  const limitNotice = formatPlanLimitNotice(connection.planLimitHitAt);
  return {
    plan,
    ...(limitNotice ? { planLimitHitAt: connection.planLimitHitAt, limitReached: true } : {}),
    message: limitNotice ? `${limitNotice} ${CHATGPT_USAGE_MESSAGE}` : `${plan}: ${CHATGPT_USAGE_MESSAGE}`,
    quotas: {},
  };
}

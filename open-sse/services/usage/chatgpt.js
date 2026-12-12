const USAGE_SETTINGS_URL = "https://chatgpt.com/settings/usage";

export const CHATGPT_USAGE_MESSAGE =
  `OpenAI does not expose ChatGPT plan quota to apps on this sign-in. Check ${USAGE_SETTINGS_URL} for plan usage; the five-hour limit is shared across every app using the plan.`;

export function formatChatgptPlan(planType) {
  const raw = String(planType || "").trim();
  if (!raw) return "ChatGPT";
  const known = { plus: "ChatGPT Plus", pro: "ChatGPT Pro", team: "ChatGPT Team", business: "ChatGPT Business", enterprise: "ChatGPT Enterprise" };
  return known[raw.toLowerCase()] || `ChatGPT ${raw.charAt(0).toUpperCase()}${raw.slice(1)}`;
}

export async function getChatgptUsage(connection = {}) {
  const plan = formatChatgptPlan(connection.providerSpecificData?.chatgptPlanType);
  return {
    plan,
    message: `${plan}: ${CHATGPT_USAGE_MESSAGE}`,
    quotas: {},
  };
}

export const PROVIDER_ALIASES = {
  "github": "github-copilot",
  "glm": "zai",
  "glm-cn": "zhipuai",
  "claude": "anthropic",
  "gemini": "google",
  "kimi": "moonshotai",
  "kimi-cn": "moonshotai-cn",
  "qwen": "alibaba",
  "qwen-cn": "alibaba-cn",
  "zhipu": "zhipuai",
  "hunyuan": "tencent",
  "doubao": "volcengine",
  "cloudflare-ai": "cloudflare-workers-ai",
  "muse": "meta",
  "vercel-token-pass": "vercel",
  "vercel-ai-gateway": "vercel",
  "fireworks": "fireworks-ai",
  "kilocode": "kilo",
  "kilo-gateway": "kilo",
  "kn": "kenari",
  "oc": "opencode",
  "ocg": "opencode-go",
  "subquadratic": "subq",
};

const REASONING_SUFFIX = /\([^()]+\)\s*$/;

export function stripReasoningSuffix(model) {
  return typeof model === "string" ? model.replace(REASONING_SUFFIX, "").trim() : model;
}

export function isFreePricingModel(model) {
  if (typeof model !== "string") return false;
  const id = stripReasoningSuffix(model).toLowerCase();
  return id.endsWith(":free") || id.endsWith("-free");
}

function delimiterVariants(id) {
  return [
    id,
    id.replace(/(\d)-(\d)(?!\d)/g, "$1.$2"),
    id.replace(/(\d)\.(\d)(?!\d)/g, "$1-$2"),
  ];
}

export function pricingIdVariants(model) {
  if (typeof model !== "string") return [];
  const clean = stripReasoningSuffix(model);
  return [...new Set(delimiterVariants(clean))];
}

export function findModelKey(models, model) {
  if (!models || typeof model !== "string") return null;
  const probe = new Set(pricingIdVariants(model).map((value) => value.toLowerCase()));
  for (const key of Object.keys(models)) {
    if (pricingIdVariants(key).some((value) => probe.has(value.toLowerCase()))) return key;
  }
  return null;
}

export function modelIdParts(model) {
  if (typeof model !== "string") return { bases: [], suffix: "" };
  const clean = stripReasoningSuffix(model);
  const colon = clean.indexOf(":");
  const base = colon >= 0 ? clean.slice(0, colon) : clean;
  const suffix = colon >= 0 ? clean.slice(colon).toLowerCase() : "";
  const bare = base.includes("/") ? base.split("/").pop() : base;
  const bases = new Set();
  for (const candidate of [base, bare]) {
    const lower = candidate.toLowerCase();
    for (const variant of delimiterVariants(lower)) bases.add(variant);
  }
  return { bases: [...bases], suffix };
}

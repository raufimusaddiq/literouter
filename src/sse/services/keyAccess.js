import { getApiKeyByKey, getApiKeyPeriodUsage } from "@/lib/db/repos/apiKeysRepo.js";
import { getConfigVersion } from "@/lib/db/configVersion.js";
import { isKeyExpired, keyLimitStatus, formatLimitAmount } from "@/shared/utils/keyLimits.js";
import { getCombos } from "@/lib/db/repos/combosRepo.js";
import { getModelInfo, getComboModels } from "./model.js";
import { resolveProviderId } from "@/shared/constants/providers.js";
import {
  KEY_ACCESS_COMBO_OWNER,
  KEY_ACCESS_PROVIDER_AS_MODEL_KINDS,
  keyAccessDeniedMessage,
} from "@/shared/constants/keyAccess.js";
import { errorResponse, buildErrorBody } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { FORMATS } from "open-sse/translator/formats.js";
import { getBudgetSpend } from "@/lib/db/repos/keyBudgetRepo.js";
import { isUsageAccountingDegraded } from "@/lib/db/repos/usageRepo.js";
import * as log from "../utils/logger.js";

const lower = (s) => String(s).toLowerCase();
const canonicalModel = (provider, model) => lower(`${provider}/${model}`);

export function extractClientApiKey(request) {
  const headers = request?.headers;
  if (!headers?.get) return null;
  const auth = headers.get("Authorization");
  if (auth?.startsWith("Bearer ")) return auth.slice(7);
  const xApiKey = headers.get("x-api-key");
  if (xApiKey) return xApiKey;
  const googKey = headers.get("x-goog-api-key");
  if (googKey) return googKey;
  try {
    return new URL(request.url).searchParams.get("key") || null;
  } catch {
    return null;
  }
}

function keyLimitResponse(status, type, code, message, retryAfterSec) {
  const headers = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "x-should-retry": "false" };
  if (retryAfterSec) headers["retry-after"] = String(retryAfterSec);
  return new Response(JSON.stringify({ type: "error", error: { type, code, message } }), { status, headers });
}

export async function checkKeyLimits(record, now = new Date()) {
  const name = record.name || record.id;
  if (isKeyExpired(record, now)) {
    log.warn("AUTH", `key-limits: key "${name}" expired at ${record.expiresAt}`);
    return keyLimitResponse(HTTP_STATUS.UNAUTHORIZED, "authentication_error", "key_expired",
      `API key "${name}" expired at ${record.expiresAt}.`);
  }
  if (record.limitInvalid) {
    log.warn("AUTH", `key-limits: key "${name}" refused (stored limit is invalid)`);
    return errorResponse(HTTP_STATUS.FORBIDDEN, `API key "${name}" has an invalid usage limit stored; re-save its limit`, null, FORMATS.OPENAI, "invalid_key_limit");
  }
  if (!record.limit) return null;
  const status = keyLimitStatus(record, await getApiKeyPeriodUsage(record, record.limit.reset, now), now);
  if (!status.blocked) return null;
  const { type, value, reset } = record.limit;
  const period = reset === "never" ? "total" : reset;
  const used = formatLimitAmount(type, status.used);
  log.warn("AUTH", `key-limits: key "${name}" used ${used} of its ${period} limit ${formatLimitAmount(type, value)}`);
  const tail = status.resetsAt ? ` Resets at ${status.resetsAt}.` : " Raise the limit in the dashboard to continue.";
  const retryAfterSec = status.resetsAt ? Math.max(1, Math.ceil((new Date(status.resetsAt) - now) / 1000)) : null;
  return keyLimitResponse(HTTP_STATUS.RATE_LIMITED, "rate_limit_error", "quota_exceeded",
    `API key "${name}" reached its ${period} limit of ${formatLimitAmount(type, value)} (${used} used).${tail}`, retryAfterSec);
}

export async function getVerifiedApiKeyRecord(apiKey) {
  if (!apiKey) return null;
  const record = await getApiKeyByKey(apiKey);
  if (!record || record.isActive !== true || isKeyExpired(record)) return null;
  return record;
}

export async function getKeyAccessContext(request, record) {
  if (record === undefined) {
    const apiKey = extractClientApiKey(request);
    if (!apiKey) return null;
    record = await getApiKeyByKey(apiKey);
  }
  if (!record) return null;
  const restricted = record.access?.restricted === true;
  const budgetInvalid = record.budgetInvalid === true;
  const limitInvalid = record.limitInvalid === true;
  const denied = await checkKeyLimits(record);
  if (!restricted && !record.budget && !record.limit && !budgetInvalid && !limitInvalid && !denied) return null;
  return {
    keyId: record.id,
    keyName: record.name || record.id,
    restricted,
    allow: record.access?.allow || [],
    budget: record.budget || null,
    limit: record.limit || null,
    budgetInvalid,
    limitInvalid,
    denied,
    _sets: null,
  };
}

function meteredByCost(ctx) {
  return ctx?.limit?.type === "usd" || ctx?.budget?.maxCost != null;
}

function keyPricingDeniedResponse(ctx, requested) {
  log.warn("AUTH", `key-limits: key "${ctx.keyName}" refused unpriced "${requested}" (USD limit)`);
  return errorResponse(
    HTTP_STATUS.FORBIDDEN,
    `API key "${ctx.keyName}" has a USD limit but model "${requested}" has no pricing; request refused`,
    null,
    undefined,
    "model_not_priced",
  );
}

async function resolveMeteredTargets(requested, provider, model) {
  if (provider && model) return [{ provider, model }];
  if (typeof requested !== "string" || !requested) return null;
  const comboModels = await getComboModels(requested);
  if (comboModels) {
    const targets = [];
    for (const entry of comboModels) {
      const info = await getModelInfo(entry);
      if (!info?.provider || !info.model) return null;
      targets.push({ provider: info.provider, model: info.model });
    }
    return targets;
  }
  const info = await getModelInfo(requested);
  return info?.provider && info.model ? [{ provider: info.provider, model: info.model }] : null;
}

async function enforceKeyPricing(ctx, requested, provider, model) {
  if (!ctx || !meteredByCost(ctx)) return null;
  const targets = await resolveMeteredTargets(requested, provider, model);
  if (!targets) return keyPricingDeniedResponse(ctx, requested || provider || "");
  const { getPricingForModel } = await import("@/lib/db/repos/pricingRepo.js");
  for (const target of targets) {
    let pricing = null;
    try {
      pricing = await getPricingForModel(target.provider, target.model);
    } catch {
      pricing = null;
    }
    if (!pricing) return keyPricingDeniedResponse(ctx, `${target.provider}/${target.model}`);
  }
  return null;
}

const ALLOW_SETS_TTL_MS = 5000;
const allowSetsCache = new Map();



async function getAllowSets(ctx) {
  if (ctx._sets) return ctx._sets;
  const allowSig = JSON.stringify(ctx.allow);
  const version = getConfigVersion();
  const cached = ctx.keyId ? allowSetsCache.get(ctx.keyId) : null;
  if (cached && cached.version === version && cached.allowSig === allowSig && cached.expiresAt > Date.now()) {
    ctx._sets = cached.sets;
    return ctx._sets;
  }
  const comboNames = new Set((await getCombos()).map((c) => lower(c.name)));
  const combos = new Set();
  const models = new Set();
  const providers = new Set();
  for (const entry of ctx.allow) {
    const key = lower(entry);
    if (comboNames.has(key)) {
      combos.add(key);
      continue;
    }
    const info = await getModelInfo(entry);
    if (info?.provider && info.model) models.add(canonicalModel(info.provider, info.model));
    if (!entry.includes("/")) providers.add(lower(resolveProviderId(entry)));
  }
  ctx._sets = { combos, models, providers };
  if (ctx.keyId) allowSetsCache.set(ctx.keyId, { allowSig, version, expiresAt: Date.now() + ALLOW_SETS_TTL_MS, sets: ctx._sets });
  return ctx._sets;
}

async function isModelStringAllowed(ctx, requested) {
  const sets = await getAllowSets(ctx);
  const info = await getModelInfo(requested);
  if (!info?.provider) return sets.combos.has(lower(requested));
  return sets.models.has(canonicalModel(info.provider, info.model));
}

export function keyAccessDeniedResponse(ctx, requested) {
  log.warn("AUTH", `key-access: key "${ctx.keyName}" denied "${requested}"`);
  return errorResponse(HTTP_STATUS.FORBIDDEN, keyAccessDeniedMessage(requested), null, undefined, "model_not_allowed");
}

export async function isRestrictedKeyModelAllowed(ctx, requested) {
  if (typeof requested !== "string" || !requested) return false;
  const sets = await getAllowSets(ctx);
  const comboModels = await getComboModels(requested);
  return comboModels ? sets.combos.has(lower(requested)) : isModelStringAllowed(ctx, requested);
}

export async function enforceKeyAccess(ctx, requested) {
  if (!ctx) return null;
  if (ctx.denied) return ctx.denied;
  const pricingDenied = await enforceKeyPricing(ctx, requested);
  if (pricingDenied) return pricingDenied;
  if (!ctx.restricted) return null;
  return await isRestrictedKeyModelAllowed(ctx, requested)
    ? null
    : keyAccessDeniedResponse(ctx, String(requested ?? ""));
}

export async function enforceKeyAccessResolved(ctx, requested, provider, model) {
  if (!ctx) return null;
  if (ctx.denied) return ctx.denied;
  const pricingDenied = await enforceKeyPricing(ctx, requested, provider, model);
  if (pricingDenied) return pricingDenied;
  if (!ctx.restricted) return null;
  const label = requested || (provider ? `${provider}/${model ?? ""}` : "");
  if (!provider || !model) return keyAccessDeniedResponse(ctx, label);
  const sets = await getAllowSets(ctx);
  return sets.models.has(canonicalModel(provider, model)) ? null : keyAccessDeniedResponse(ctx, label);
}

export async function enforceKeyAccessProvider(ctx, requested, comboModels) {
  if (!ctx) return null;
  if (ctx.denied) return ctx.denied;
  if (!ctx.restricted) return null;
  if (typeof requested !== "string" || !requested) return keyAccessDeniedResponse(ctx, String(requested ?? ""));
  const sets = await getAllowSets(ctx);
  const allowed = comboModels
    ? sets.combos.has(lower(requested))
    : sets.providers.has(lower(resolveProviderId(requested)));
  return allowed ? null : keyAccessDeniedResponse(ctx, requested);
}

export function keyBudgetDeniedResponse(ctx, spend, dimension) {
  const budget = ctx.budget;
  const label = budget.period === "day" ? "daily" : "monthly";
  const limit = dimension === "tokens" ? `${budget.maxTokens} tokens` : `$${budget.maxCost}`;
  const message = `API key "${ctx.keyName}" reached its ${label} ${dimension} budget of ${limit}`;
  const retryAfter = Math.max(1, Math.ceil((Date.parse(spend.resetsAt) - Date.now()) / 1000));
  log.warn("AUTH", `key-budget: key "${ctx.keyName}" refused (${label} ${dimension} budget ${limit})`);
  const body = buildErrorBody(HTTP_STATUS.RATE_LIMITED, message, FORMATS.OPENAI);
  body.error.type = "insufficient_quota";
  body.error.code = "insufficient_quota";
  return new Response(JSON.stringify(body), {
    status: HTTP_STATUS.RATE_LIMITED,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "retry-after": String(retryAfter),
    },
  });
}

export function keyBudgetInvalidResponse(ctx) {
  const message = `API key "${ctx.keyName}" has an invalid budget stored; re-save its budget`;
  log.warn("AUTH", `key-budget: key "${ctx.keyName}" refused (stored budget is invalid)`);
  return errorResponse(HTTP_STATUS.FORBIDDEN, message, null, FORMATS.OPENAI, "invalid_key_budget");
}

export function keyAccountingDegradedResponse(ctx) {
  const name = ctx?.keyName || ctx?.keyId || "unknown";
  const message = `API key "${name}" is temporarily unavailable while usage accounting is recovering`;
  log.warn("AUTH", `key-accounting: key "${name}" refused (usage accounting degraded)`);
  return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, message, { "retry-after": "1" }, FORMATS.OPENAI, "usage_accounting_degraded");
}

export async function enforceKeyBudget(ctx) {
  if (!ctx) return null;
  if (ctx.denied) return ctx.denied;
  if (ctx.budgetInvalid) return keyBudgetInvalidResponse(ctx);
  if (ctx.keyId && isUsageAccountingDegraded(ctx.keyId)) return keyAccountingDegradedResponse(ctx);
  if (!ctx.budget) return null;
  const spend = await getBudgetSpend(ctx.keyId, ctx.budget.period);
  const overTokens = ctx.budget.maxTokens != null && spend.tokens >= ctx.budget.maxTokens;
  const overCost = ctx.budget.maxCost != null && spend.cost >= ctx.budget.maxCost;
  if (!overTokens && !overCost) return null;
  return keyBudgetDeniedResponse(ctx, spend, overTokens ? "tokens" : "cost");
}

export async function filterAdapterModels(ctx, augmented, original) {
  if (!ctx || !Array.isArray(augmented)) return augmented;
  const keep = new Set(original || []);
  const out = [];
  for (const m of augmented) {
    if (await enforceKeyPricing(ctx, m)) continue;
    if (ctx.restricted === false || keep.has(m) || await isModelStringAllowed(ctx, m)) out.push(m);
    else log.info("AUTH", `key-access: key "${ctx.keyName}" skips adapter model "${m}" (not allowed)`);
  }
  return out;
}

export async function filterModelsListForKey(ctx, list) {
  if (!ctx || ctx.restricted === false || !Array.isArray(list)) return list;
  const sets = await getAllowSets(ctx);
  const out = [];
  for (const entry of list) {
    if (!entry?.id) continue;
    if (entry.owned_by === KEY_ACCESS_COMBO_OWNER) {
      if (sets.combos.has(lower(entry.id))) out.push(entry);
      continue;
    }
    const info = await getModelInfo(entry.id);
    if (!info?.provider) { out.push(entry); continue; }
    if (KEY_ACCESS_PROVIDER_AS_MODEL_KINDS.includes(entry.kind)) {
      if (sets.providers.has(lower(info.provider))) out.push(entry);
      continue;
    }
    if (sets.models.has(canonicalModel(info.provider, info.model))) out.push(entry);
  }
  return out;
}

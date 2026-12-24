import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { resolveProviderAlias } from "./model.js";
import { ROLE, GEMINI_ROLE, CLAUDE_BLOCK, RESPONSES_ITEM } from "../translator/schema/index.js";

const CAPABILITY_KEYS = ["vision", "pdf", "audioInput", "videoInput"];
const HARD_CAPS = new Set(CAPABILITY_KEYS);

function normalizeCapEntry(entry) {
  if (Array.isArray(entry)) {
    return { enabled: true, roundRobin: false, models: entry.map((e) => e?.model || e).filter(Boolean) };
  }
  if (entry && typeof entry === "object") {
    return {
      enabled: entry.enabled !== false,
      roundRobin: !!entry.roundRobin,
      models: Array.isArray(entry.models) ? entry.models.filter(Boolean) : [],
    };
  }
  return { enabled: false, roundRobin: false, models: [] };
}

export function getCapacityAdapterConfig(cap, settings) {
  return normalizeCapEntry(settings?.capacityAdapter?.[cap]);
}

export function getCapacityAdapterModels(settings) {
  const seen = new Set();
  const models = [];
  for (const cap of CAPABILITY_KEYS) {
    const { enabled, models: pool } = getCapacityAdapterConfig(cap, settings);
    if (!enabled) continue;
    for (const m of pool) {
      if (!seen.has(m)) {
        seen.add(m);
        models.push(m);
      }
    }
  }
  return models;
}

export function getCapacityAdapterStrategy(cap, settings) {
  const { enabled, roundRobin } = getCapacityAdapterConfig(cap, settings);
  return enabled && roundRobin ? "round-robin" : "fallback";
}

export function getActiveAdapterStrategy(requiredCapabilities, settings) {
  const hard = [...(requiredCapabilities || [])].filter((c) => HARD_CAPS.has(c));
  for (const cap of hard) {
    const { enabled, models } = getCapacityAdapterConfig(cap, settings);
    if (!enabled || models.length === 0) continue;
    return getCapacityAdapterStrategy(cap, settings);
  }
  return "fallback";
}

export const CAPABILITY_TIER = { FULL: 0, HARD_ONLY: 1, UNSUPPORTED: 2 };

export function createCapabilityRanker(required, comboLookup = null, ancestors = null) {
  const hard = [...required].filter((cap) => HARD_CAPS.has(cap));
  const soft = [...required].filter((cap) => !HARD_CAPS.has(cap));
  const scores = new Map();

  function leafTier(id) {
    const slash = id.indexOf("/");
    const provider = slash > 0 ? resolveProviderAlias(id.slice(0, slash)) : "";
    const model = slash > 0 ? id.slice(slash + 1) : id;
    const caps = getCapabilitiesForModel(provider, model);
    if (!hard.every((cap) => caps[cap] === true)) return CAPABILITY_TIER.UNSUPPORTED;
    return soft.every((cap) => caps[cap] === true) ? CAPABILITY_TIER.FULL : CAPABILITY_TIER.HARD_ONLY;
  }

  return (id) => {
    if (scores.has(id)) return scores.get(id);
    let best = CAPABILITY_TIER.UNSUPPORTED;
    const pending = new Set([id]);
    for (const member of pending) {
      if (typeof member !== "string" || !member || ancestors?.has(member)) continue;
      if (!scores.has(member)) {
        if (comboLookup && !member.includes("/") && Object.hasOwn(comboLookup, member)) {
          const children = comboLookup[member];
          if (Array.isArray(children)) for (const child of children) pending.add(child);
          continue;
        }
        scores.set(member, leafTier(member));
      }
      best = Math.min(best, scores.get(member));
      if (best === CAPABILITY_TIER.FULL) break;
    }
    scores.set(id, best);
    return best;
  };
}

export function augmentModelsWithCapacityAdapter(models, requiredCapabilities, settings, rank = null) {
  if (!Array.isArray(models) || !models.length || ![...(requiredCapabilities || [])].some((cap) => HARD_CAPS.has(cap))) return models;
  const tierOf = rank || createCapabilityRanker(requiredCapabilities);
  const supportsInput = (id) => tierOf(id) !== CAPABILITY_TIER.UNSUPPORTED;
  if (models.some(supportsInput)) return models;

  const pool = getCapacityAdapterModels(settings).filter((m) => !models.includes(m) && supportsInput(m));
  return pool.length ? [...pool, ...models] : models;
}

const CHARS_PER_TOKEN = 4;
const HEAD_KEEP = 6;

function valueLength(val) {
  if (typeof val === "string") return val.length;
  if (Array.isArray(val)) return blockLength(val);
  if (val && typeof val === "object") {
    try {
      return JSON.stringify(val).length;
    } catch {
      return 50;
    }
  }
  return 0;
}

function blockLength(content) {
  if (typeof content === "string") return content.length;
  if (Array.isArray(content)) {
    return content.reduce((sum, b) => {
      if (!b || typeof b !== "object") return sum;
      if (typeof b.text === "string") return sum + b.text.length;
      if (b.type === CLAUDE_BLOCK.TOOL_USE) return sum + (b.name?.length || 0) + valueLength(b.input);
      if (b.type === CLAUDE_BLOCK.TOOL_RESULT) return sum + valueLength(b.content);
      if (b.functionCall) return sum + (b.functionCall.name?.length || 0) + valueLength(b.functionCall.args);
      if (b.functionResponse) return sum + (b.functionResponse.name?.length || 0) + valueLength(b.functionResponse.response);
      return sum + 50;
    }, 0);
  }
  return 0;
}

function itemLength(m) {
  if (!m || typeof m !== "object") return 0;
  let len = blockLength(m.content ?? m.parts);
  if (Array.isArray(m.tool_calls)) {
    for (const tc of m.tool_calls) {
      len += (tc?.function?.name?.length || 0) + valueLength(tc?.function?.arguments);
    }
  }
  if (m.type === RESPONSES_ITEM.FUNCTION_CALL || m.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL) {
    len += (m.name?.length || 0) + valueLength(m.arguments ?? m.input);
  }
  if (m.type === RESPONSES_ITEM.FUNCTION_CALL_OUTPUT || m.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL_OUTPUT) {
    len += valueLength(m.output);
  }
  if (m.type === RESPONSES_ITEM.REASONING) {
    len += blockLength(m.summary);
  }
  return len;
}

function isSystemItem(m) {
  return m?.role === ROLE.SYSTEM || m?.role === ROLE.DEVELOPER;
}

function isAssistantItem(m) {
  return m?.role === ROLE.ASSISTANT
    || m?.role === GEMINI_ROLE.MODEL
    || m?.type === RESPONSES_ITEM.FUNCTION_CALL
    || m?.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL
    || m?.type === RESPONSES_ITEM.REASONING;
}

function isToolCallItem(m) {
  if (!m || typeof m !== "object") return false;
  if (m.role === ROLE.ASSISTANT && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) return true;
  if (m.type === RESPONSES_ITEM.FUNCTION_CALL || m.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL) return true;
  if (m.role === ROLE.ASSISTANT && Array.isArray(m.content) && m.content.some((b) => b?.type === CLAUDE_BLOCK.TOOL_USE)) return true;
  if (m.role === GEMINI_ROLE.MODEL && Array.isArray(m.parts) && m.parts.some((p) => p?.functionCall)) return true;
  return false;
}

function isToolResultItem(m) {
  if (!m || typeof m !== "object") return false;
  if (m.role === ROLE.TOOL || m.role === "function") return true;
  if (m.type === RESPONSES_ITEM.FUNCTION_CALL_OUTPUT || m.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL_OUTPUT) return true;
  if (m.role === ROLE.USER && Array.isArray(m.content) && m.content.some((b) => b?.type === CLAUDE_BLOCK.TOOL_RESULT)) return true;
  if (m.role === GEMINI_ROLE.USER && Array.isArray(m.parts) && m.parts.some((p) => p?.functionResponse)) return true;
  return false;
}

function getToolCallIds(m) {
  const ids = [];
  if (!m || typeof m !== "object") return ids;
  if (m.role === ROLE.ASSISTANT && Array.isArray(m.tool_calls)) {
    for (const tc of m.tool_calls) {
      if (tc?.id) ids.push(tc.id);
    }
  }
  if ((m.type === RESPONSES_ITEM.FUNCTION_CALL || m.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL) && m.call_id) {
    ids.push(m.call_id);
  }
  if (m.role === ROLE.ASSISTANT && Array.isArray(m.content)) {
    for (const b of m.content) {
      if (b?.type === CLAUDE_BLOCK.TOOL_USE && b.id) ids.push(b.id);
    }
  }
  return ids;
}

function getToolResultIds(m) {
  const ids = [];
  if (!m || typeof m !== "object") return ids;
  if (m.role === ROLE.TOOL && m.tool_call_id) {
    ids.push(m.tool_call_id);
  }
  if ((m.type === RESPONSES_ITEM.FUNCTION_CALL_OUTPUT || m.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL_OUTPUT) && m.call_id) {
    ids.push(m.call_id);
  }
  if (m.role === ROLE.USER && Array.isArray(m.content)) {
    for (const b of m.content) {
      if (b?.type === CLAUDE_BLOCK.TOOL_RESULT && b.tool_use_id) ids.push(b.tool_use_id);
    }
  }
  return ids;
}

export function stripHistoryForContext(body, contextWindow) {
  const key = Array.isArray(body.messages) ? "messages"
    : Array.isArray(body.input) ? "input"
    : Array.isArray(body.contents) ? "contents"
    : null;
  if (!key) return body;
  const arr = body[key];
  if (!arr || arr.length === 0) return body;

  const systemMsgs = arr.filter((m) => isSystemItem(m));
  const rest = arr.filter((m) => !isSystemItem(m));
  if (rest.length === 0) return body;

  const budgetChars = (contextWindow || 200000) * 0.8 * CHARS_PER_TOKEN;
  const baseSystemChars = valueLength(body.instructions) + valueLength(body.system);
  const systemChars = systemMsgs.reduce((s, m) => s + itemLength(m), 0);
  const fullTotal = baseSystemChars + systemChars + rest.reduce((s, m) => s + itemLength(m), 0);
  if (fullTotal <= budgetChars) return body;

  let tailStart = rest.length - 1;
  while (tailStart >= 0 && !isAssistantItem(rest[tailStart])) tailStart--;
  tailStart += 1;

  if (rest.slice(tailStart).some((m) => isToolResultItem(m))) {
    const neededIds = new Set();
    let hasIdlessToolResult = false;
    for (let idx = tailStart; idx < rest.length; idx++) {
      if (!isToolResultItem(rest[idx])) continue;
      const ids = getToolResultIds(rest[idx]);
      if (ids.length === 0) hasIdlessToolResult = true;
      for (const id of ids) neededIds.add(id);
    }

    const satisfiedIds = new Set();
    let absorbedToolCall = false;
    const absorbItem = (item) => {
      if (isToolCallItem(item)) absorbedToolCall = true;
      for (const id of getToolCallIds(item)) {
        satisfiedIds.add(id);
        neededIds.delete(id);
      }
      for (const id of getToolResultIds(item)) {
        if (!satisfiedIds.has(id)) neededIds.add(id);
      }
    };

    while (tailStart > 0 && isAssistantItem(rest[tailStart - 1])) {
      tailStart--;
      absorbItem(rest[tailStart]);
    }

    while (tailStart > 0 && (neededIds.size > 0 || (hasIdlessToolResult && !absorbedToolCall))) {
      tailStart--;
      absorbItem(rest[tailStart]);
    }

    while (tailStart > 0 && rest[tailStart - 1]?.type === RESPONSES_ITEM.REASONING) {
      tailStart--;
    }
  }

  const tail = rest.slice(tailStart);
  const older = rest.slice(0, tailStart);
  if (older.length === 0) return body;

  const olderUnits = [];
  let idx = 0;
  while (idx < older.length) {
    if (isAssistantItem(older[idx])) {
      const unit = [];
      let hasToolCall = false;
      while (idx < older.length && isAssistantItem(older[idx])) {
        if (isToolCallItem(older[idx])) hasToolCall = true;
        unit.push(older[idx]);
        idx++;
      }
      if (hasToolCall) {
        while (idx < older.length && isToolResultItem(older[idx])) {
          unit.push(older[idx]);
          idx++;
        }
      }
      olderUnits.push(unit);
    } else {
      olderUnits.push([older[idx]]);
      idx++;
    }
  }

  const headUnits = [];
  let headMsgCount = 0;
  for (const unit of olderUnits) {
    if (headMsgCount >= HEAD_KEEP) break;
    headUnits.push(unit);
    headMsgCount += unit.length;
  }

  const unitLength = (unit) => unit.reduce((s, m) => s + itemLength(m), 0);
  const tailChars = tail.reduce((s, m) => s + itemLength(m), 0);
  let total = baseSystemChars + systemChars + tailChars + headUnits.reduce((s, u) => s + unitLength(u), 0);

  while (total > budgetChars && headUnits.length > 0) {
    const dropped = headUnits.pop();
    total -= unitLength(dropped);
  }

  const head = headUnits.flat();
  if (head.length === older.length) return body;
  return { ...body, [key]: [...systemMsgs, ...head, ...tail] };
}

export function withCapacityAdapterStripping(handleSingleModel, adapterModels) {
  const adapterSet = new Set(adapterModels);
  if (adapterSet.size === 0) return handleSingleModel;
  return (body, modelStr, ...rest) => {
    if (adapterSet.has(modelStr)) {
      const slash = modelStr.indexOf("/");
      const provider = slash > 0 ? resolveProviderAlias(modelStr.slice(0, slash)) : "";
      const model = slash > 0 ? modelStr.slice(slash + 1) : modelStr;
      const { contextWindow } = getCapabilitiesForModel(provider, model);
      body = stripHistoryForContext(body, contextWindow);
    }
    return handleSingleModel(body, modelStr, ...rest);
  };
}

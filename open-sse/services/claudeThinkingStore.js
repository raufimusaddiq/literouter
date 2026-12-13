import { createHash } from "node:crypto";

const TTL_MS = 1000 * 60 * 60;
const MAX_ENTRIES = 1000;
const MAX_ENTRY_CHARS = 2 * 1024 * 1024;
const MAX_TOTAL_CHARS = 64 * 1024 * 1024;

const SEEN_TTL_MS = 1000 * 60 * 60 * 12;
const MAX_SEEN = 50_000;

const entries = new Map();
const seenSignatures = new Map();
let totalChars = 0;

function normalizeModel(model) {
  if (typeof model !== "string") return "";
  const leaf = model.trim().toLowerCase().split("/").pop();
  return leaf.replace(/\s*(\([^()]*\)|\[[^\[\]]*\])\s*$/, "").replace(/-\d{8}$/, "");
}

function bindingKey({ provider, model, connectionId }) {
  const m = normalizeModel(model);
  if (!provider || !m || !connectionId) return null;
  return `${provider}\u0000${m}\u0000${connectionId}`;
}

function blockSize(block) {
  return block.type === "thinking"
    ? (block.thinking?.length || 0) + block.signature.length
    : block.data.length;
}

function deleteKey(key) {
  const entry = entries.get(key);
  if (!entry) return;
  entries.delete(key);
  totalChars -= entry.size;
}

function prune(now) {
  for (const [key, entry] of entries) {
    if (entry.expiresAt <= now) deleteKey(key);
  }
  while (entries.size > MAX_ENTRIES || totalChars > MAX_TOTAL_CHARS) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    deleteKey(oldest);
  }
}

function replayableBlock(block) {
  if (block?.type === "thinking" && typeof block.signature === "string" && block.signature) {
    return { type: "thinking", thinking: typeof block.thinking === "string" ? block.thinking : "", signature: block.signature };
  }
  if (block?.type === "redacted_thinking" && typeof block.data === "string" && block.data) {
    return { type: "redacted_thinking", data: block.data };
  }
  return null;
}

function collectSegments(content) {
  const segments = [];
  let pending = [];
  let size = 0;
  for (const block of content) {
    if (block?.type === "thinking" || block?.type === "redacted_thinking") {
      const replayable = replayableBlock(block);
      if (!replayable) return null;
      pending.push(replayable);
      size += blockSize(replayable);
    } else if (block?.type === "tool_use" && typeof block.id === "string" && block.id) {
      segments.push({ toolUseId: block.id, blocks: pending });
      pending = [];
    }
  }
  if (!segments.length || pending.length || size === 0 || size > MAX_ENTRY_CHARS) return null;
  return { segments, size };
}

export function storeClaudeThinking({ content, provider, model, connectionId }) {
  const key = bindingKey({ provider, model, connectionId });
  if (!key || !Array.isArray(content)) return false;
  const collected = collectSegments(content);
  if (!collected) return false;

  const now = Date.now();
  for (const { toolUseId } of collected.segments) {
    deleteKey(toolUseId);
    entries.set(toolUseId, { key, segments: collected.segments, size: collected.size, expiresAt: now + TTL_MS });
    totalChars += collected.size;
  }
  prune(now);
  return true;
}

export function restoreClaudeThinking({ toolUseIds, provider, model, connectionId }) {
  const key = bindingKey({ provider, model, connectionId });
  if (!key || !Array.isArray(toolUseIds) || !toolUseIds.length) return null;
  prune(Date.now());
  for (const id of toolUseIds) {
    const entry = entries.get(id);
    if (!entry) continue;
    if (entry.key !== key) return null;
    return entry.segments.map((s) => ({ toolUseId: s.toolUseId, blocks: s.blocks.map((b) => ({ ...b })) }));
  }
  return null;
}

export function forgetClaudeThinking(toolUseIds) {
  if (!Array.isArray(toolUseIds)) return;
  const doomed = new Set();
  for (const id of toolUseIds) {
    const entry = entries.get(id);
    if (entry) for (const s of entry.segments) doomed.add(s.toolUseId);
  }
  for (const id of doomed) deleteKey(id);
}

function seenKey(provider, model, signature, connectionId) {
  const m = normalizeModel(model);
  if (!provider || !m || !connectionId || typeof signature !== "string" || !signature) return null;
  return `${provider}\u0000${m}\u0000${connectionId}\u0000${createHash("sha256").update(signature).digest("hex")}`;
}

export function rememberClaudeSignatures({ content, provider, model, connectionId }) {
  if (!Array.isArray(content)) return;
  const now = Date.now();
  for (const block of content) {
    if (block?.type !== "thinking") continue;
    const key = seenKey(provider, model, block.signature, connectionId);
    if (!key) continue;
    seenSignatures.delete(key);
    seenSignatures.set(key, now + SEEN_TTL_MS);
  }
  for (const [key, expiresAt] of seenSignatures) {
    if (expiresAt > now && seenSignatures.size <= MAX_SEEN) break;
    seenSignatures.delete(key);
  }
}

export function isKnownClaudeSignature({ signature, provider, model, connectionId }) {
  const key = seenKey(provider, model, signature, connectionId);
  const expiresAt = key ? seenSignatures.get(key) : undefined;
  return expiresAt !== undefined && expiresAt > Date.now();
}

function storedOwner(block, key = null) {
  const replayable = replayableBlock(block);
  if (!replayable) return null;
  const same = (b) => b.type === replayable.type && (b.type === "thinking" ? b.signature === replayable.signature : b.data === replayable.data);
  for (const [toolUseId, entry] of entries) {
    if (key && entry.key !== key) continue;
    if (entry.segments.some((s) => s.blocks.some(same))) return toolUseId;
  }
  return null;
}

const THINKING_REJECTED_RE = [
  /invalid\s+[`'"]?signature[`'"]?\s+in\s+[`'"]?thinking[`'"]?\s+block/i,
  /thinking[`'"]?\s+or\s+[`'"]?redacted_thinking[`'"]?\s+blocks\s+in\s+the\s+latest\s+assistant\s+message\s+cannot\s+be\s+modified/i,
];

const MAX_ERROR_TEXT = 64 * 1024;

async function readBoundedError(response) {
  const reader = response.clone().body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (text.length <= MAX_ERROR_TEXT) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return text.slice(0, MAX_ERROR_TEXT);
  } finally {
    reader.cancel().catch(() => {});
  }
  return text.slice(0, MAX_ERROR_TEXT);
}

export async function buildThinkingRecoveryBody(response, body, binding = null) {
  if (!Array.isArray(body?.messages) || entries.size === 0) return null;
  const key = binding ? bindingKey(binding) : null;
  if (binding && !key) return null;
  const errorText = await readBoundedError(response);
  if (!THINKING_REJECTED_RE.some((re) => re.test(errorText))) return null;

  const owners = [];
  const messages = body.messages.map((msg) => {
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return msg;
    const content = msg.content.filter((block) => {
      if (block?.type !== "thinking" && block?.type !== "redacted_thinking") return true;
      const owner = storedOwner(block, key);
      if (owner) owners.push(owner);
      return !owner;
    });
    return content.length === msg.content.length ? msg : { ...msg, content };
  });
  if (!owners.length) return null;
  forgetClaudeThinking(owners);
  return { ...body, messages };
}

export function clearClaudeThinkingStore() {
  entries.clear();
  seenSignatures.clear();
  totalChars = 0;
}

export function getClaudeThinkingStoreSize() {
  return entries.size;
}

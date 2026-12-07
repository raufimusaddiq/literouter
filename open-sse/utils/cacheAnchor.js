import crypto from "node:crypto";
import { createTtlLruMap } from "./ttlLruMap.js";
import { MEMORY_CONFIG } from "../config/runtimeConfig.js";

const CACHE_5M = { type: "ephemeral" };
const CACHE_1H = { type: "ephemeral", ttl: "1h" };
const LONG_GAP_MS = 5 * 60 * 1000;
const MEDIA_TYPES = new Set([
  "image", "image_url", "input_image", "document", "document_url",
  "input_file", "file", "container_upload", "audio", "video",
]);

const prefixStore = createTtlLruMap("cache:anchorPrefix", {
  maxSize: 1000,
  ttlMs: MEMORY_CONFIG.sessionTtlMs,
  cleanupIntervalMs: MEMORY_CONFIG.sessionCleanupIntervalMs,
});

const digest = (text) => crypto.createHash("sha256").update(String(text)).digest("hex").slice(0, 16);

function mediaSource(block) {
  return block?.source?.data || block?.source?.url || block?.image_url?.url ||
    block?.document_url?.url || block?.file_url?.url || block?.url || block?.data || "";
}

function hashMedia(block, cache) {
  const hit = cache.get(block);
  if (hit) return hit;
  const value = digest(`${block?.type || ""}|${mediaSource(block)}`);
  cache.set(block, value);
  return value;
}

function stableBlock(block, cache) {
  if (Array.isArray(block)) return block.map((item) => stableBlock(item, cache));
  if (!block || typeof block !== "object") return block;
  if (MEDIA_TYPES.has(block.type)) return { type: block.type, $media: hashMedia(block, cache) };
  const out = {};
  for (const [key, value] of Object.entries(block)) {
    if (key === "cache_control") continue;
    out[key] = stableBlock(value, cache);
  }
  return out;
}

function blockHash(role, block, cache) {
  if (block == null) return "null";
  if (typeof block !== "object") return digest(`${role}|${block}`);
  if (block.type === "text") return digest(`${role}|text|${block.text || ""}`);
  return digest(`${role}|${block.type || "?"}|${JSON.stringify(stableBlock(block, cache))}`);
}

function messageEntries(messages) {
  const out = [];
  for (const msg of messages) {
    if (!msg || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) out.push({ role: msg.role || "", block });
  }
  return out;
}

function mediaSet(entries, cache) {
  const out = new Set();
  for (const { block } of entries) {
    if (MEDIA_TYPES.has(block?.type)) out.add(hashMedia(block, cache));
  }
  return out;
}

function countCacheBlocks(body) {
  let n = 0;
  if (Array.isArray(body?.system)) for (const b of body.system) if (b?.cache_control) n++;
  if (Array.isArray(body?.tools)) for (const t of body.tools) if (t?.cache_control) n++;
  if (Array.isArray(body?.messages)) {
    for (const m of body.messages) {
      if (Array.isArray(m?.content)) for (const b of m.content) if (b?.cache_control) n++;
    }
  }
  return n;
}

function relocateChangedMedia(messages, previousMedia, cache) {
  if (!previousMedia || previousMedia.size === 0) return;
  let lastUser = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user" && Array.isArray(messages[i].content)) {
      lastUser = messages[i];
      break;
    }
  }
  if (!lastUser) return;

  const moved = [];
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    msg.content = msg.content.filter((block) => {
      if (!MEDIA_TYPES.has(block?.type)) return true;
      if (previousMedia.has(hashMedia(block, cache))) return true;
      moved.push(block);
      return false;
    });
  }
  if (moved.length === 0) return;
  lastUser.content.push(...moved);
  for (let i = messages.length - 1; i >= 0; i--) {
    if (Array.isArray(messages[i]?.content) && messages[i].content.length === 0) messages.splice(i, 1);
  }
}

export function applyCacheAnchor(body, { sessionId, model = "", relocateMedia = false, now = Date.now() } = {}) {
  if (!body || !Array.isArray(body.messages) || body.messages.length === 0 || !sessionId) return body;

  const key = `${model}|${sessionId}`;
  const previous = prefixStore.get(key);
  const mediaCache = new Map();
  if (relocateMedia && previous?.media) relocateChangedMedia(body.messages, previous.media, mediaCache);

  const entries = messageEntries(body.messages);
  const messages = entries.map(({ role, block }) => blockHash(role, block, mediaCache));

  if (!previous) {
    prefixStore.set(key, { messages, media: mediaSet(entries, mediaCache), at: now });
    return body;
  }

  for (const { block } of entries) {
    if (block && typeof block === "object") delete block.cache_control;
  }

  let anchor = -1;
  if (previous.messages?.length) {
    const n = Math.min(previous.messages.length, messages.length);
    let i = 0;
    while (i < n && previous.messages[i] === messages[i]) i++;
    anchor = i === n ? messages.length - 1 : i - 1;
  }

  if (anchor >= 0 && anchor < entries.length && countCacheBlocks(body) < 4) {
    const target = entries[anchor]?.block;
    if (target && typeof target === "object") {
      const gap = now - (previous.at || 0);
      target.cache_control = gap > LONG_GAP_MS ? { ...CACHE_1H } : { ...CACHE_5M };
    }
  }

  prefixStore.set(key, { messages, media: mediaSet(entries, mediaCache), at: now });
  return body;
}

export function clearCacheAnchorStore() {
  prefixStore.clear();
}

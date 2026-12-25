
import fs from "node:fs";
import path from "node:path";
import { LIVE_CATALOG_VERSION, invalidateLiveCatalog, liveCatalogFile } from "open-sse/providers/liveCatalog.js";

const FETCH_TIMEOUT_MS = 30000;
const SYNC_INTERVAL_MS = 60 * 60 * 1000;
const STARTUP_DELAY_MS = 60 * 1000;
const RETRY_DELAY_MS = 30 * 60 * 1000;

const KIND_BY_ENDPOINT = {
  chat: "llm",
  images: "image",
  audio_speech: "tts",
  audio_transcription: "stt",
  videos: "video",
  music: "tts",
};

const KNOWN_REASONING_LEVELS = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);

const positive = (n) => (Number.isFinite(n) && n > 0 ? n : undefined);

const kindOf = (m) => (Array.isArray(m.endpoints) ? m.endpoints : [])
  .map((endpoint) => (Object.hasOwn(KIND_BY_ENDPOINT, endpoint) ? KIND_BY_ENDPOINT[endpoint] : undefined))
  .find(Boolean);

export function normalizeKenariModels(body) {
  const list = Array.isArray(body) ? body : body?.data;
  if (!Array.isArray(list)) return {};
  const pairs = [];
  for (const m of list) {
    if (!m || typeof m.id !== "string" || !m.id) continue;
    const entry = {};
    if (typeof m.name === "string" && m.name) entry.name = m.name;
    const kind = kindOf(m);
    if (kind && kind !== "llm") continue;
    if (kind) entry.kind = kind;
    const contextWindow = positive(m.context_length);
    if (contextWindow) entry.contextWindow = contextWindow;
    const maxOutput = positive(m.max_output_tokens);
    if (maxOutput) entry.maxOutput = maxOutput;
    const input = Array.isArray(m.modalities?.input) ? m.modalities.input : [];
    if (input.includes("image")) entry.vision = true;
    if (input.includes("pdf")) entry.pdf = true;
    if (input.includes("audio")) entry.audioInput = true;
    if (input.includes("video")) entry.videoInput = true;
    if (typeof m.reasoning === "boolean") entry.reasoning = m.reasoning;
    if (typeof m.reasoning_toggle === "boolean") entry.reasoningToggle = m.reasoning_toggle;
    if (Array.isArray(m.supported_reasoning_levels)) {
      const levels = [...new Set(m.supported_reasoning_levels.filter((l) => KNOWN_REASONING_LEVELS.has(l)))];
      if (levels.length) entry.reasoningLevels = levels;
    }
    if (typeof m.tool_call === "boolean") entry.tools = m.tool_call;
    pairs.push([m.id, entry]);
  }
  return Object.fromEntries(pairs);
}

export function normalizeOpenKodoModels(body) {
  const list = Array.isArray(body) ? body : body?.data;
  if (!Array.isArray(list)) return {};
  const pairs = [];
  for (const m of list) {
    if (!m || typeof m.id !== "string" || !m.id) continue;
    const maxOutput = positive(m.max_output_tokens) ?? positive(m.max_completion_tokens);
    if (!maxOutput) continue;
    const entry = { kind: "llm", maxOutput };
    if (typeof m.name === "string" && m.name) entry.name = m.name;
    const contextWindow = positive(m.context_length);
    if (contextWindow) entry.contextWindow = contextWindow;
    const input = Array.isArray(m.architecture?.input_modalities) ? m.architecture.input_modalities : [];
    if (input.includes("image")) entry.vision = true;
    pairs.push([m.id, entry]);
  }
  return Object.fromEntries(pairs);
}

function writeAtomic(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, contents, "utf8");
  fs.renameSync(`${file}.tmp`, file);
}

const SOURCES = {
  kenari: {
    url: "https://kenari.id/v1/models",
    normalize: normalizeKenariModels,
    disabled: () => isOff(process.env.KENARI_CATALOG_SYNC),
  },
  openkodo: {
    url: "https://api.openkodo.dev/v1/models",
    normalize: normalizeOpenKodoModels,
    disabled: () => isOff(process.env.OPENKODO_CATALOG_SYNC),
  },
};

const isOff = (value) => String(value || "").toLowerCase() === "off";

const running = new Set();
const timers = new Map();

export async function syncLiveCatalog(provider) {
  if (running.has(provider)) return null;
  running.add(provider);
  try {
    const { url, normalize } = SOURCES[provider];
    const response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const models = normalize(await response.json());
    const count = Object.keys(models).length;
    if (!count) throw new Error("no models in response");

    const serialized = JSON.stringify({ v: LIVE_CATALOG_VERSION, syncedAt: Date.now(), models });
    writeAtomic(liveCatalogFile(provider), serialized);
    invalidateLiveCatalog(provider);

    const result = { status: "updated", models: count, bytes: Buffer.byteLength(serialized) };
    console.log(`[${provider}Catalog] ${count} models, ${(result.bytes / 1024).toFixed(1)}KB`);
    return result;
  } catch (error) {
    console.log(`[${provider}Catalog] sync failed: ${error?.message || error}`);
    return null;
  } finally {
    running.delete(provider);
  }
}

export function startLiveCatalogSync() {
  for (const [provider, source] of Object.entries(SOURCES)) {
    if (timers.has(provider) || source.disabled()) continue;
    const schedule = (delay) => {
      const timer = setTimeout(async () => {
        const result = await syncLiveCatalog(provider);
        schedule(result ? SYNC_INTERVAL_MS : RETRY_DELAY_MS);
      }, delay);
      timer.unref?.();
      timers.set(provider, timer);
    };
    schedule(STARTUP_DELAY_MS);
  }
}

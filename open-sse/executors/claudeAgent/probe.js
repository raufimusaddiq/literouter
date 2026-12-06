import fs from "node:fs";
import path from "node:path";
import { CLAUDE_AGENT_DIR, getInstallInfo, compareVersions } from "@/lib/claudeAgent/install.js";
import { loadClaudeAgentSdk } from "@/lib/claudeAgent/loader.js";
import { getProviderConnectionById, mutateProviderConnection } from "@/lib/db/index.js";
import { PROVIDERS } from "../../config/providers.js";
import { resolveProxyUrl, proxyIntended } from "../../utils/proxyFetch.js";
import { acquireRunSlot, canStartRun } from "./runSlots.js";
import { buildOptions, closeSession } from "./shared.js";
import {
  CLAUDE_CATALOG_TTL_MS,
  isClaudeCatalogFresh,
  mergeClaudeCatalogModels,
  normalizeInitModels,
  readClaudeCatalog,
} from "../../services/claudeCatalog.js";

export const PROBE_TIMEOUT_MS = 60 * 1000;
const CONTEXT_DISCOVERY_VERSION = "2.1.257";
const probeAttempts = new Map();

function connectionIdOf(connection) {
  return connection?.id || connection?.connectionId || null;
}

function proxyOptionsOf(connection) {
  const psd = connection?.providerSpecificData || {};
  return {
    proxyPoolId: psd.connectionProxyPoolId || null,
    strictProxy: psd.strictProxy === true,
    connectionProxyEnabled: psd.connectionProxyEnabled === true,
    connectionProxyUrl: psd.connectionProxyUrl || "",
    connectionNoProxy: psd.connectionNoProxy || "",
  };
}

function accountOf(init) {
  const account = init?.account;
  if (!account || typeof account !== "object") return null;
  const out = {};
  for (const key of ["email", "organization", "subscriptionType"]) {
    if (typeof account[key] === "string" && account[key]) out[key] = account[key];
  }
  return Object.keys(out).length ? out : null;
}

export function catalogFromInit(init, savedModels) {
  const models = mergeClaudeCatalogModels(savedModels, init?.models || []);
  const catalog = { models, fetchedAt: new Date().toISOString() };
  const account = accountOf(init);
  if (account) catalog.account = account;
  const version = typeof init?.claude_code_version === "string" ? init.claude_code_version : "";
  if (version) catalog.claudeCodeVersion = version;
  return catalog;
}

async function storeCatalog(connectionId, init, { force = false } = {}) {
  const connection = await getProviderConnectionById(connectionId, { clone: false });
  if (!connection) return null;
  const saved = readClaudeCatalog(connection);
  const catalog = catalogFromInit(init, saved?.models);
  const unchanged = !force && isClaudeCatalogFresh(saved)
    && JSON.stringify(saved.models) === JSON.stringify(catalog.models);
  if (unchanged) return saved;
  await mutateProviderConnection(connectionId, (existing) => ({
    providerSpecificData: { ...(existing.providerSpecificData || {}), claudeCatalog: catalog },
  }));
  return catalog;
}

export function captureClaudeInit(session, connectionId) {
  if (!connectionId || typeof session?.initializationResult !== "function") return Promise.resolve(null);
  return session.initializationResult()
    .then((init) => storeCatalog(connectionId, { ...init, models: normalizeInitModels(init?.models) }))
    .catch(() => null);
}

async function discoverContextWindows(session, models) {
  for (const model of models) {
    try {
      await session.setModel(model.id);
      const usage = await session.getContextUsage({ detail: "summary" });
      if (Number.isSafeInteger(usage?.rawMaxTokens) && usage.rawMaxTokens > 0) {
        model.contextWindow = usage.rawMaxTokens;
      }
    } catch {}
  }
}

export async function probeClaudeModels(connection, { force = false } = {}) {
  const connectionId = connectionIdOf(connection);
  if (!connectionId) return readClaudeCatalog(connection);
  const current = (await getProviderConnectionById(connectionId, { clone: false })) || connection;
  const saved = readClaudeCatalog(current);
  if (!force) {
    if (isClaudeCatalogFresh(saved)) return saved;
    if (Date.now() - (probeAttempts.get(connectionId) || 0) < CLAUDE_CATALOG_TTL_MS) return saved;
  }
  probeAttempts.set(connectionId, Date.now());

  const info = getInstallInfo();
  if (!info.installed) return saved;
  let sdk;
  try {
    sdk = await loadClaudeAgentSdk();
  } catch {
    return saved;
  }
  const proxyOptions = proxyOptionsOf(current);
  const proxyUrl = resolveProxyUrl(PROVIDERS.claude?.baseUrl || "", proxyOptions);
  if (!proxyUrl && proxyOptions.strictProxy === true && proxyIntended(proxyOptions)) return saved;

  const profile = await import("@/lib/claudeAgent/profile.js");
  const profileDir = await profile.ensureClaudeProfile(current);
  if (!canStartRun(connectionId)) return saved ? { ...saved, probeSkipped: "busy" } : null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  timer.unref?.();
  let release;
  try {
    release = await acquireRunSlot(connectionId, controller.signal);
  } catch {
    clearTimeout(timer);
    return saved ? { ...saved, probeSkipped: "busy" } : null;
  }
  profile.markClaudeProfileBusy(connectionId, 1);
  let cwd = null;
  try {
    const workRoot = path.join(CLAUDE_AGENT_DIR, "runs");
    fs.mkdirSync(workRoot, { recursive: true });
    cwd = fs.mkdtempSync(path.join(workRoot, "run-"));
    let stop;
    const stopped = new Promise((resolve) => { stop = resolve; });
    const prompt = (async function* () { await stopped; })();
    const options = buildOptions({
      info,
      profileDir,
      body: {},
      model: undefined,
      toolServer: null,
      cwd,
      signal: controller.signal,
      proxyOptions,
      proxyUrl: proxyUrl || "",
      credentials: current,
    });
    const session = sdk.query({ prompt, options });
    let init;
    try {
      init = await session.initializationResult();
      const models = normalizeInitModels(init?.models);
      const version = typeof init?.claude_code_version === "string" ? init.claude_code_version : "";
      if (version && compareVersions(version, CONTEXT_DISCOVERY_VERSION) >= 0) {
        await discoverContextWindows(session, models);
      }
      init = { ...init, models };
    } finally {
      stop();
      await closeSession(session);
    }
    return await storeCatalog(connectionId, init, { force: true });
  } catch {
    return saved;
  } finally {
    clearTimeout(timer);
    if (cwd) fs.rmSync(cwd, { recursive: true, force: true });
    profile.markClaudeProfileBusy(connectionId, -1);
    release();
    profile.syncProfileCredentials(current).catch(() => {});
  }
}
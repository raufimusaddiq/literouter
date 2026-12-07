import fs from "fs";
import path from "path";
import { DATA_DIR } from "@/lib/dataDir.js";
import { bunCommand } from "@/lib/runtimeBun.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";

export const CLAUDE_AGENT_DIR = path.join(DATA_DIR, "claude-agent");
export const CLAUDE_AGENT_PACKAGE = "@anthropic-ai/claude-agent-sdk";
export const CLAUDE_AGENT_VERSION = "0.3.337";
export const TESTED = { lowest: CLAUDE_AGENT_VERSION, highest: CLAUDE_AGENT_VERSION };
export const INSTALL_LOG_TAIL_LINES = 8;
export const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const INSTALL_LOG = path.join(CLAUDE_AGENT_DIR, "install.log");
const STATE_FILE = path.join(CLAUDE_AGENT_DIR, "state.json");
const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const REGISTRY_URL = `https://registry.npmjs.org/${CLAUDE_AGENT_PACKAGE}`;
const LATEST_CACHE_MS = 6 * 60 * 60 * 1000;
const LATEST_FAILURE_CACHE_MS = 15 * 60 * 1000;
const LATEST_TIMEOUT_MS = 10 * 1000;
const INSTALL_RETRY_COOLDOWN_MS = 60 * 1000;

let installInFlight = null;
let lastInstallFailure = 0;

function ensureDir() {
  if (!fs.existsSync(CLAUDE_AGENT_DIR)) fs.mkdirSync(CLAUDE_AGENT_DIR, { recursive: true });
}

export function isVersion(value) {
  return typeof value === "string" && VERSION_PATTERN.test(value);
}

export function compareVersions(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

function readChosenFromState() {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    return isVersion(state?.version) ? state.version : null;
  } catch {
    return null;
  }
}

export function chosenVersion() {
  return readChosenFromState() || CLAUDE_AGENT_VERSION;
}

function saveChosenVersion(version) {
  ensureDir();
  fs.writeFileSync(STATE_FILE, `${JSON.stringify({ version }, null, 2)}\n`);
}

export function packageRoot() {
  return path.join(CLAUDE_AGENT_DIR, "node_modules", CLAUDE_AGENT_PACKAGE);
}

function platformPackage(platform, arch, preferMusl) {
  const ext = platform === "win32" ? ".exe" : "";
  const candidates = platform === "linux"
    ? (preferMusl
      ? [`${CLAUDE_AGENT_PACKAGE}-linux-${arch}-musl`, `${CLAUDE_AGENT_PACKAGE}-linux-${arch}`]
      : [`${CLAUDE_AGENT_PACKAGE}-linux-${arch}`, `${CLAUDE_AGENT_PACKAGE}-linux-${arch}-musl`])
    : [`${CLAUDE_AGENT_PACKAGE}-${platform}-${arch}`];
  return candidates.map((name) => ({
    name,
    binary: path.join(CLAUDE_AGENT_DIR, "node_modules", name, `claude${ext}`),
  }));
}

export function findClaudeBinary({
  platform = process.platform,
  arch = process.arch,
  exists = fs.existsSync,
  preferMusl = platform === "linux" && process.report?.getReport?.()?.header?.glibcVersionRuntime === undefined,
} = {}) {
  for (const candidate of platformPackage(platform, arch, preferMusl)) {
    if (exists(candidate.binary)) return candidate.binary;
  }
  return null;
}

function readClaudeVersion(binary) {
  try {
    const child = Bun.spawnSync([binary, "--version"], { stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
    if (child.exitCode !== 0) return null;
    const out = new TextDecoder().decode(child.stdout).trim();
    return out ? out.split("\n")[0] : null;
  } catch {
    return null;
  }
}

let installInfoCache = null;

function readInstallInfo() {
  try {
    const pkgJson = path.join(packageRoot(), "package.json");
    if (!fs.existsSync(pkgJson)) return { installed: false, sdkVersion: null, claudePath: null, claudeVersion: null };
    const pkg = JSON.parse(fs.readFileSync(pkgJson, "utf8"));
    const claudePath = findClaudeBinary();
    if (!claudePath) return { installed: false, sdkVersion: null, claudePath: null, claudeVersion: null };
    return {
      installed: true,
      sdkVersion: pkg.version || null,
      claudePath,
      claudeVersion: readClaudeVersion(claudePath),
    };
  } catch {
    return { installed: false, sdkVersion: null, claudePath: null, claudeVersion: null };
  }
}

export function getInstallInfo() {
  if (installInfoCache && isInstallCurrent()) return installInfoCache;
  const info = readInstallInfo();
  installInfoCache = info.installed ? info : null;
  return info;
}

function isInstallCurrent(version = chosenVersion()) {
  try {
    const pkgJson = path.join(packageRoot(), "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgJson, "utf8"));
    return pkg.version === version && findClaudeBinary() !== null;
  } catch {
    return false;
  }
}

export function isInstalling() {
  return installInFlight !== null;
}

export function installClaudeAgent({ version, force = false } = {}) {
  if (version !== undefined && version !== null && !isVersion(version)) {
    const err = new Error(`invalid version "${version}" — expected x.y.z`);
    err.code = "INVALID_VERSION";
    return Promise.reject(err);
  }
  if (installInFlight) return installInFlight;
  const target = version || chosenVersion();
  if (!force && isInstallCurrent(target)) {
    if (version) saveChosenVersion(version);
    return Promise.resolve(getInstallInfo());
  }
  installInfoCache = null;
  installInFlight = runInstall(target)
    .then((info) => {
      saveChosenVersion(target);
      return info;
    })
    .catch((err) => {
      lastInstallFailure = Date.now();
      throw err;
    })
    .finally(() => { installInFlight = null; installInfoCache = null; });
  return installInFlight;
}

async function runInstall(version) {
  const bun = bunCommand().command;
  if (!bun) {
    const err = new Error("bun executable not found — Bun is required to install the Claude Agent SDK");
    err.code = "NPM_NOT_FOUND";
    throw err;
  }

  ensureDir();
  const pkgJson = path.join(CLAUDE_AGENT_DIR, "package.json");
  if (!fs.existsSync(pkgJson)) {
    fs.writeFileSync(pkgJson, JSON.stringify({ name: "literouter-claude-agent-host", private: true }, null, 2));
  }

  const outFd = fs.openSync(INSTALL_LOG, "a");
  fs.writeSync(outFd, `\n[${new Date().toISOString()}] bun add ${CLAUDE_AGENT_PACKAGE}@${version}\n`);

  try {
    const child = Bun.spawn([bun, "add", `${CLAUDE_AGENT_PACKAGE}@${version}`], {
      cwd: CLAUDE_AGENT_DIR,
      stdin: "ignore",
      stdout: outFd,
      stderr: outFd,
      windowsHide: true,
      env: { ...process.env, ...bunCommand().env },
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, INSTALL_TIMEOUT_MS);
    const code = await child.exited.finally(() => clearTimeout(timer));
    if (timedOut) throw new Error("bun add timed out after 5 minutes — see install.log");
    if (code !== 0) throw new Error(`bun add exited with code ${code} — see install.log`);
  } finally {
    fs.closeSync(outFd);
  }

  const info = getInstallInfo();
  if (!info.installed) throw new Error("install finished but the SDK is missing — see install.log");
  return info;
}

export function isClaudeOAuthConnection(conn) {
  return conn?.provider === "claude"
    && conn?.authType === "oauth"
    && typeof conn?.accessToken === "string"
    && conn.accessToken.includes("sk-ant-oat");
}

export function isClaudeSetupTokenConnection(conn) {
  return conn?.providerSpecificData?.claudeLoginMethod === "setup-token";
}

export function ensureClaudeAgentInstalled() {
  if (isInstallCurrent()) return Promise.resolve(null);
  if (Date.now() - lastInstallFailure < INSTALL_RETRY_COOLDOWN_MS) return Promise.resolve(null);
  return installClaudeAgent().catch((err) => {
    console.error("[claude-agent] install failed:", err.message);
    return null;
  });
}

export async function ensureClaudeAgentInstalledForConnections() {
  const { getProviderConnections } = await import("@/lib/db/repos/connectionsRepo.js");
  const connections = await getProviderConnections({}, { clone: false });
  if (!connections.some(isClaudeOAuthConnection)) return;
  return ensureClaudeAgentInstalled();
}

export function resetInstallState() {
  lastInstallFailure = 0;
}

export function getInstallLogTail(maxLines = INSTALL_LOG_TAIL_LINES) {
  try {
    if (!fs.existsSync(INSTALL_LOG)) return "";
    const lines = fs.readFileSync(INSTALL_LOG, "utf8").split(/\r?\n/).filter(Boolean);
    return lines.slice(-maxLines).join("\n");
  } catch {
    return "";
  }
}

let latestCache = null;

export function clearLatestCache() {
  latestCache = null;
}

export async function getLatestSdkInfo({ fresh = false } = {}) {
  if (!fresh && latestCache && Date.now() - latestCache.at < latestCache.ttl) return latestCache.info;
  try {
    const res = await proxyAwareFetch(REGISTRY_URL, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(LATEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`registry returned ${res.status}`);
    const body = await res.json();
    const latest = body?.["dist-tags"]?.latest;
    if (!isVersion(latest)) throw new Error("registry has no usable dist-tags.latest");
    const bundled = body?.versions?.[latest]?.claudeCodeVersion;
    const info = { latest, claudeCodeVersion: isVersion(bundled) ? bundled : null };
    latestCache = { at: Date.now(), info, ttl: LATEST_CACHE_MS };
    return info;
  } catch {
    latestCache = { at: Date.now(), info: null, ttl: LATEST_FAILURE_CACHE_MS };
    return null;
  }
}
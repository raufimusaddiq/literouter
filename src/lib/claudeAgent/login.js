import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { CLAUDE_AGENT_DIR, getInstallInfo, ensureClaudeAgentInstalled, isInstalling } from "@/lib/claudeAgent/install.js";
import { profileDir, ensureClaudeProfile, syncProfileCredentials, clearProfileCredentials, clearProfileSyncMarker } from "@/lib/claudeAgent/profile.js";
import { renderTerminal } from "@/lib/claudeAgent/terminal.js";
import { createProviderConnection, deleteProviderConnection, getProviderConnectionById, updateProviderConnection } from "@/lib/db/index.js";
import { resolveProxyUrl, proxyIntended, normalizeString } from "open-sse/utils/proxyFetch.js";

export const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
export const SETTLED_GRACE_MS = 5 * 60 * 1000;
const OUTPUT_LIMIT_CHARS = 32 * 1024;
const TERMINAL_SIZE = { cols: 500, rows: 50 };
const ENTER_DELAY_MS = 300;
const DRAIN_TIMEOUT_MS = 1000;
const VIEW_TAIL_CHARS = 4000;
const CODE = /^[A-Za-z0-9._~+\/=#-]{1,4096}$/;
const LINK = /https?:\/\/[^\s"'<>`]+/g;
const TOKEN = /sk-ant-oat01-[A-Za-z0-9_-]+/g;
const SIGN_IN_HOST = /https?:\/\/(?:claude\.ai|claude\.com|platform\.claude\.com|console\.anthropic\.com)\//;
const REFUSAL = /(?:OAuth error|Couldn't log in):\s*(.+)/;
const LOGIN_TARGET_URL = "https://claude.ai";
export const LOGIN_MODES = {
  "claude-login": { args: ["auth", "login", "--claudeai"], method: "claude-login" },
  "setup-token": { args: ["setup-token"], method: "setup-token" },
};

const jobs = new Map();

function scheduleCatalogProbe(connectionId) {
  Promise.all([
    import("open-sse/executors/claudeAgent/probe.js"),
    getProviderConnectionById(connectionId),
  ])
    .then(([{ probeClaudeModels }, connection]) => {
      if (connection) return probeClaudeModels(connection, { force: true });
      return null;
    })
    .catch(() => {});
}

function scheduleEviction(job) {
  const timer = setTimeout(() => {
    for (const [key, current] of jobs) {
      if (current === job) jobs.delete(key);
    }
  }, SETTLED_GRACE_MS);
  timer.unref?.();
}

function maskedTail(buffer) {
  return buffer.replace(TOKEN, "[token]").slice(-VIEW_TAIL_CHARS);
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

class LoginJob {
  constructor({ key, connection, mode, info, dir, proxyOptions }) {
    this.key = key;
    this.connection = connection;
    this.mode = mode;
    this.claudePath = info.claudePath;
    this.dir = dir;
    this.isNew = !connection;
    const proxyUrl = resolveProxyUrl(LOGIN_TARGET_URL, proxyOptions);
    if (!proxyUrl && proxyOptions.strictProxy === true && proxyIntended(proxyOptions)) {
      const err = new Error("Proxy required but none resolved (strictProxy=true)");
      err.code = "PROXY_REQUIRED";
      throw err;
    }
    this.env = { ...process.env, CLAUDE_CONFIG_DIR: this.dir, DISABLE_AUTOUPDATER: "1" };
    if (proxyUrl) {
      this.env.HTTPS_PROXY = proxyUrl;
      this.env.HTTP_PROXY = proxyUrl;
      const noProxy = normalizeString(proxyOptions.connectionNoProxy);
      if (noProxy) this.env.NO_PROXY = noProxy;
    }
    this.raw = "";
    this.screen = "";
    this.url = null;
    this.token = null;
    this.refusal = null;
    this.exitCode = null;
    this.stopped = false;
    this.timedOut = false;
    this.signedIn = false;
    this.error = null;
    this.env.TERM = "xterm-256color";
    const decoder = new TextDecoder();
    let closed;
    const drained = new Promise((resolve) => { closed = resolve; });
    const io = process.platform === "win32"
      ? { stdin: "pipe", stdout: "pipe", stderr: "pipe" }
      : { terminal: { ...TERMINAL_SIZE, data: (_terminal, chunk) => this.absorb(decoder.decode(chunk, { stream: true })), exit: () => closed() } };
    this.proc = Bun.spawn([info.claudePath, ...LOGIN_MODES[mode].args], {
      cwd: this.dir,
      env: this.env,
      windowsHide: true,
      ...io,
    });
    this.timer = setTimeout(() => {
      this.timedOut = true;
      this.proc.kill("SIGTERM");
    }, LOGIN_TIMEOUT_MS);
    this.timer.unref?.();
    this.pumping = this.proc.terminal
      ? this.proc.exited.then(() => Promise.race([drained, Bun.sleep(DRAIN_TIMEOUT_MS)]))
      : Promise.all([this.pump(this.proc.stdout), this.pump(this.proc.stderr)]);
    this.exited = this.proc.exited
      .then((code) => this.settle(code), () => this.settle(-1))
      .catch(() => {});
  }

  isOver() {
    return this.stopped || this.proc.exitCode !== null || this.proc.signalCode !== null;
  }

  pump(stream) {
    const decoder = new TextDecoder();
    return (async () => {
      for await (const chunk of stream) {
        this.absorb(decoder.decode(chunk, { stream: true }));
      }
      this.absorb(decoder.decode());
    })();
  }

  absorb(text) {
    if (!text) return;
    this.raw += text;
    if (this.raw.length > OUTPUT_LIMIT_CHARS) this.raw = this.raw.slice(-OUTPUT_LIMIT_CHARS);
    this.screen = renderTerminal(this.raw);
    const links = this.screen.match(LINK) ?? [];
    if (links.length) this.url = links.find((link) => SIGN_IN_HOST.test(link)) ?? links[0];
    if (this.mode === "setup-token") {
      const tokens = this.screen.match(TOKEN);
      if (tokens) this.token = tokens[tokens.length - 1];
    }
    const refused = this.screen.match(REFUSAL);
    if (refused && !this.refusal) {
      this.refusal = refused[1].trim();
      if (!this.isOver()) this.proc.kill("SIGTERM");
    }
  }

  cleanupTemp() {
    if (this.isNew) fs.rmSync(this.dir, { recursive: true, force: true });
  }

  async settle(code) {
    clearTimeout(this.timer);
    try {
      await this.pumping;
      this.exitCode = code;
      if (this.stopped) {
        this.cleanupTemp();
        return;
      }
      if (this.timedOut) {
        this.error = `Timed out after ${LOGIN_TIMEOUT_MS / 60000} minutes`;
        this.cleanupTemp();
        return;
      }
      if (this.refusal || code !== 0) {
        this.error = this.refusal || `claude exited with code ${code}`;
        this.cleanupTemp();
        return;
      }
      if (this.mode !== "setup-token" && !this.profileSignedIn()) {
        this.error = "claude auth status says the profile is not signed in";
        this.cleanupTemp();
        return;
      }
      if (this.mode === "setup-token" && !this.token) {
        this.error = "claude printed no setup token";
        this.cleanupTemp();
        return;
      }
      try {
        await this.persist();
        this.signedIn = true;
      } catch (error) {
        this.error = error?.message || "The sign-in could not be saved";
        this.cleanupTemp();
        if (this.createdRowId) await deleteProviderConnection(this.createdRowId).catch(() => {});
      }
    } finally {
      this.proc.terminal?.close();
      scheduleEviction(this);
    }
  }

  profileSignedIn() {
    try {
      return Bun.spawnSync([this.claudePath, "auth", "status"], {
        cwd: this.dir,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: this.env,
        windowsHide: true,
      }).exitCode === 0;
    } catch {
      return false;
    }
  }

  async persist() {
    let id = this.connection?.id || this.key;
    if (this.isNew) {
      const created = await createProviderConnection({ provider: "claude", authType: "oauth", name: "Claude Code" });
      id = created.id;
      this.createdRowId = id;
      fs.renameSync(this.dir, profileDir(id));
      this.connection = created;
      jobs.set(id, this);
    }
    const stored = await getProviderConnectionById(id);
    const conn = stored || this.connection || {};
    const providerSpecificData = { ...(conn.providerSpecificData || {}), claudeLoginMethod: LOGIN_MODES[this.mode].method };
    if (this.mode === "setup-token") {
      clearProfileCredentials(id);
      await updateProviderConnection(id, {
        testStatus: "active",
        accessToken: this.token,
        authType: "oauth",
        refreshToken: null,
        expiresAt: null,
        expiresIn: null,
        providerSpecificData,
      });
      scheduleCatalogProbe(id);
      return;
    }
    clearProfileSyncMarker(id);
    await syncProfileCredentials(conn);
    await updateProviderConnection(id, { testStatus: "active", providerSpecificData });
    scheduleCatalogProbe(id);
  }

  submit(code) {
    if (this.isOver()) return false;
    if (!this.proc.terminal) {
      this.proc.stdin.write(`${code}\n`);
      return true;
    }
    this.proc.terminal.write(code);
    setTimeout(() => {
      if (!this.isOver()) this.proc.terminal.write("\r");
    }, ENTER_DELAY_MS);
    return true;
  }

  cancel() {
    if (this.isOver()) return;
    this.stopped = true;
    this.proc.kill("SIGTERM");
  }

  view() {
    return {
      connectionId: this.connection?.id || this.key,
      mode: this.mode,
      running: !this.isOver(),
      url: this.url,
      output: maskedTail(this.screen),
      exitCode: this.exitCode,
      signedIn: this.signedIn,
      stopped: this.stopped,
      timedOut: this.timedOut,
      error: this.error,
    };
  }
}

export async function startClaudeLogin({ connectionId = null, mode = "claude-login" } = {}) {
  if (!LOGIN_MODES[mode]) {
    const err = new Error(`Unknown login mode "${mode}"`);
    err.code = "INVALID_MODE";
    throw err;
  }
  const info = getInstallInfo();
  if (!info.installed) {
    ensureClaudeAgentInstalled();
    return { installed: false, installing: isInstalling() };
  }
  let connection = null;
  let key;
  let dir;
  if (connectionId) {
    connection = await getProviderConnectionById(connectionId);
    if (!connection) {
      const err = new Error(`Connection ${connectionId} not found`);
      err.code = "NOT_FOUND";
      throw err;
    }
    key = String(connectionId);
    dir = profileDir(key);
    await ensureClaudeProfile(connection);
  } else {
    key = `pending-${randomUUID()}`;
    dir = path.join(CLAUDE_AGENT_DIR, "profiles", key);
    await ensureClaudeProfile({ id: key });
  }
  const proxyOptions = proxyOptionsOf(connection);
  jobs.get(key)?.cancel();
  const job = new LoginJob({ key, connection, mode, info, dir, proxyOptions });
  jobs.set(key, job);
  return job.view();
}

export function getClaudeLogin(connectionId) {
  return jobs.get(String(connectionId))?.view() ?? null;
}

export function submitClaudeLoginCode(connectionId, code) {
  const job = jobs.get(String(connectionId));
  if (!job || job.isOver()) return null;
  const line = String(code).trim();
  if (!CODE.test(line)) {
    const err = new Error("Invalid sign-in code");
    err.code = "INVALID_CODE";
    throw err;
  }
  job.submit(line);
  return job.view();
}

export function cancelClaudeLogin(connectionId) {
  const job = jobs.get(String(connectionId));
  if (!job) return null;
  job.cancel();
  return job.view();
}

export const __test__ = { jobs };
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { CLAUDE_AGENT_DIR, getInstallInfo, ensureClaudeAgentInstalled, isInstalling } from "@/lib/claudeAgent/install.js";
import { profileDir, ensureClaudeProfile, syncProfileCredentials } from "@/lib/claudeAgent/profile.js";
import { createProviderConnection, deleteProviderConnection, getProviderConnectionById, updateProviderConnection } from "@/lib/db/index.js";
import { resolveProxyUrl, proxyIntended, normalizeString } from "open-sse/utils/proxyFetch.js";

export const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
export const SETTLED_GRACE_MS = 5 * 60 * 1000;
const OUTPUT_LIMIT_CHARS = 32 * 1024;
const VIEW_TAIL_CHARS = 4000;
const CODE = /^[A-Za-z0-9._~+\/=#-]{1,4096}$/;
const LINK = /https?:\/\/[^\s"'<>`]+/g;
const TOKEN = /sk-ant-oat01-[A-Za-z0-9_-]+/g;
const SIGN_IN_HOST = /https?:\/\/(?:claude\.ai|console\.anthropic\.com)\//;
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
    this.proc = Bun.spawn([info.claudePath, ...LOGIN_MODES[mode].args], {
      cwd: this.dir,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: this.env,
      windowsHide: true,
    });
    this.buffer = "";
    this.url = null;
    this.token = null;
    this.exitCode = null;
    this.stopped = false;
    this.timedOut = false;
    this.signedIn = false;
    this.error = null;
    this.timer = setTimeout(() => {
      this.timedOut = true;
      this.proc.kill("SIGTERM");
    }, LOGIN_TIMEOUT_MS);
    this.timer.unref?.();
    this.pumping = Promise.all([this.pump(this.proc.stdout), this.pump(this.proc.stderr)]);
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
    this.buffer += text;
    if (this.buffer.length > OUTPUT_LIMIT_CHARS) this.buffer = this.buffer.slice(-OUTPUT_LIMIT_CHARS);
    const links = this.buffer.match(LINK) ?? [];
    if (links.length) {
      if (!this.url) this.url = links[0];
      const preferred = links.find((link) => SIGN_IN_HOST.test(link));
      if (preferred && !SIGN_IN_HOST.test(this.url)) this.url = preferred;
    }
    if (this.mode === "setup-token") {
      const tokens = this.buffer.match(TOKEN);
      if (tokens) this.token = tokens[tokens.length - 1];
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
      if (code !== 0) {
        this.error = `claude exited with code ${code}`;
        this.cleanupTemp();
        return;
      }
      let status;
      try {
        status = Bun.spawnSync([this.claudePath, "auth", "status"], {
          cwd: this.dir,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          env: this.env,
          windowsHide: true,
        });
      } catch {
        status = { exitCode: 1 };
      }
      if (status.exitCode !== 0) {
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
      scheduleEviction(this);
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
      await updateProviderConnection(id, {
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
    await syncProfileCredentials(conn);
    await updateProviderConnection(id, { providerSpecificData });
    scheduleCatalogProbe(id);
  }

  submit(code) {
    if (this.isOver()) return false;
    this.proc.stdin.write(`${code}\n`);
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
      output: maskedTail(this.buffer),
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
import { getInstallInfo, ensureClaudeAgentInstalled, isInstalling } from "@/lib/claudeAgent/install.js";
import { profileDir, ensureClaudeProfile, syncProfileCredentials } from "@/lib/claudeAgent/profile.js";
import { createProviderConnection, getProviderConnectionById, updateProviderConnection } from "@/lib/db/index.js";

export const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const OUTPUT_LIMIT_CHARS = 32 * 1024;
const VIEW_TAIL_CHARS = 4000;
const CODE = /^[A-Za-z0-9._~+\/=#-]{1,4096}$/;
const LINK = /https?:\/\/[^\s"'<>`]+/g;
const TOKEN = /sk-ant-oat01-[A-Za-z0-9_-]+/g;
export const LOGIN_MODES = {
  "claude-login": { args: ["auth", "login", "--claudeai"], method: "claude-login" },
  "setup-token": { args: ["setup-token"], method: "setup-token" },
};

const jobs = new Map();

function maskedTail(buffer) {
  return buffer.replace(TOKEN, "[token]").slice(-VIEW_TAIL_CHARS);
}

class LoginJob {
  constructor({ connection, mode, info }) {
    this.connectionId = connection.id;
    this.mode = mode;
    this.claudePath = info.claudePath;
    this.dir = profileDir(connection.id);
    this.env = { ...process.env, CLAUDE_CONFIG_DIR: this.dir, DISABLE_AUTOUPDATER: "1" };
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
    this.exited = this.proc.exited.then((code) => this.settle(code), () => this.settle(-1));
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
    const links = this.buffer.match(LINK);
    if (links) this.url = links[links.length - 1];
    if (this.mode === "setup-token") {
      const tokens = this.buffer.match(TOKEN);
      if (tokens) this.token = tokens[tokens.length - 1];
    }
  }

  async settle(code) {
    clearTimeout(this.timer);
    await this.pumping;
    this.exitCode = code;
    if (this.stopped) return;
    if (this.timedOut) {
      this.error = `Timed out after ${LOGIN_TIMEOUT_MS / 60000} minutes`;
      return;
    }
    if (code !== 0) {
      this.error = `claude exited with code ${code}`;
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
      return;
    }
    if (this.mode === "setup-token" && !this.token) {
      this.error = "claude printed no setup token";
      return;
    }
    this.signedIn = true;
    await this.persist();
  }

  async persist() {
    const stored = await getProviderConnectionById(this.connectionId);
    const conn = stored || {};
    const providerSpecificData = { ...(conn.providerSpecificData || {}), claudeLoginMethod: LOGIN_MODES[this.mode].method };
    if (this.mode === "setup-token") {
      await updateProviderConnection(this.connectionId, {
        accessToken: this.token,
        authType: "oauth",
        refreshToken: null,
        expiresAt: null,
        expiresIn: null,
        providerSpecificData,
      });
      return;
    }
    await syncProfileCredentials(conn);
    await updateProviderConnection(this.connectionId, { providerSpecificData });
  }

  submit(code) {
    const line = String(code).replace(/[\r\n]+/g, "");
    this.proc.stdin.write(`${line}\n`);
  }

  cancel() {
    if (this.exitCode !== null || this.stopped) return;
    this.stopped = true;
    this.proc.kill("SIGTERM");
  }

  view() {
    return {
      connectionId: this.connectionId,
      mode: this.mode,
      running: this.exitCode === null && !this.stopped && !this.timedOut,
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
  let connection = connectionId ? await getProviderConnectionById(connectionId) : null;
  if (connectionId && !connection) {
    const err = new Error(`Connection ${connectionId} not found`);
    err.code = "NOT_FOUND";
    throw err;
  }
  if (!connection) {
    connection = await createProviderConnection({ provider: "claude", authType: "oauth", name: "Claude Code" });
  }
  await ensureClaudeProfile(connection);
  jobs.get(connection.id)?.cancel();
  const job = new LoginJob({ connection, mode, info });
  jobs.set(connection.id, job);
  return job.view();
}

export function getClaudeLogin(connectionId) {
  return jobs.get(String(connectionId))?.view() ?? null;
}

export function submitClaudeLoginCode(connectionId, code) {
  const job = jobs.get(String(connectionId));
  if (!job || job.exitCode !== null || job.stopped) return null;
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
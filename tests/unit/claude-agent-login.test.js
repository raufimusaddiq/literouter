import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { vi } from "#test/vi";
import { useTempDataDirAtLoad } from "#test/tempDataDir";

useTempDataDirAtLoad("claude-login-");

let install;
let db;
let login;
const realSpawn = Bun.spawn;
const realSpawnSync = Bun.spawnSync;

function seedInstall() {
  fs.rmSync(path.join(install.CLAUDE_AGENT_DIR, "node_modules"), { recursive: true, force: true });
  fs.mkdirSync(install.packageRoot(), { recursive: true });
  fs.writeFileSync(
    path.join(install.packageRoot(), "package.json"),
    JSON.stringify({ name: install.CLAUDE_AGENT_PACKAGE, version: install.CLAUDE_AGENT_VERSION }),
  );
  const binary = install.findClaudeBinary({ exists: () => true });
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, "");
  fs.chmodSync(binary, 0o755);
}

function fakeProc({ stdout = [], stderr = [], exitCode = 0 } = {}) {
  const state = { writes: [], kills: [] };
  let resolveExited;
  const exited = new Promise((resolve) => { resolveExited = resolve; });
  const toStream = (chunks) => ({
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield new TextEncoder().encode(chunk);
    },
  });
  return {
    state,
    resolveExited,
    proc: {
      stdin: { write: (text) => state.writes.push(text) },
      stdout: toStream(stdout),
      stderr: toStream(stderr),
      exited,
      kill: (signal) => { state.kills.push(signal); resolveExited(exitCode); },
    },
  };
}

function stubSpawn(fake) {
  Bun.spawn = () => fake.proc;
}

async function makeConnection(name = "login-test") {
  return db.createProviderConnection({ provider: "claude", authType: "oauth", name });
}

function writeCredentials(connId, oauth) {
  const file = path.join(install.CLAUDE_AGENT_DIR, "profiles", String(connId), ".credentials.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: oauth }));
}

beforeAll(async () => {
  install = await import("@/lib/claudeAgent/install.js");
  db = await import("@/lib/db/index.js");
  await db.initDb();
  seedInstall();
  login = await import("@/lib/claudeAgent/login.js");
});

afterEach(() => {
  Bun.spawn = realSpawn;
  Bun.spawnSync = realSpawnSync;
  vi.useRealTimers();
  for (const job of login.__test__.jobs.values()) job.cancel();
  login.__test__.jobs.clear();
});

afterAll(() => {
  Bun.spawn = realSpawn;
  Bun.spawnSync = realSpawnSync;
});

describe("claude agent login", () => {
  it("parses the sign-in URL from the job output", async () => {
    const conn = await makeConnection("url-parse");
    const fake = fakeProc({ stdout: ["Open https://claude.ai/oauth/code?state=1 and paste the code\n"] });
    stubSpawn(fake);
    const view = await login.startClaudeLogin({ connectionId: conn.id });
    await login.__test__.jobs.get(conn.id).pumping;
    expect(view.running).toBe(true);
    expect(login.getClaudeLogin(conn.id).url).toBe("https://claude.ai/oauth/code?state=1");
    expect(view.connectionId).toBe(conn.id);
    expect(view.mode).toBe("claude-login");
  });

  it("writes the pasted code to the job's stdin", async () => {
    const conn = await makeConnection("code-submit");
    const fake = fakeProc();
    stubSpawn(fake);
    await login.startClaudeLogin({ connectionId: conn.id });
    const view = login.submitClaudeLoginCode(conn.id, "abc123");
    expect(fake.state.writes).toEqual(["abc123\n"]);
    expect(view.running).toBe(true);
    fake.resolveExited(0);
    await login.__test__.jobs.get(conn.id).exited;
    expect(login.submitClaudeLoginCode(conn.id, "late")).toBeNull();
  });

  it("signs in on exit 0 with a passing auth status and syncs the profile credentials", async () => {
    const conn = await makeConnection("claude-login-ok");
    const fake = fakeProc({ stdout: ["signed in\n"] });
    stubSpawn(fake);
    Bun.spawnSync = () => ({ exitCode: 0 });
    await login.startClaudeLogin({ connectionId: conn.id });
    writeCredentials(conn.id, { accessToken: "a-new", refreshToken: "r-new", expiresAt: Date.now() + 3_600_000 });
    fake.resolveExited(0);
    await login.__test__.jobs.get(conn.id).exited;

    const view = login.getClaudeLogin(conn.id);
    expect(view.signedIn).toBe(true);
    expect(view.running).toBe(false);
    const stored = await db.getProviderConnectionById(conn.id);
    expect(stored.accessToken).toBe("a-new");
    expect(stored.refreshToken).toBe("r-new");
    expect(stored.providerSpecificData.claudeLoginMethod).toBe("claude-login");
    const marker = path.join(install.CLAUDE_AGENT_DIR, "profiles", conn.id, ".literouter-sync.json");
    expect(fs.existsSync(marker)).toBe(true);
  });

  it("fails on a non-zero exit", async () => {
    const conn = await makeConnection("claude-login-fail");
    const fake = fakeProc({ stderr: ["boom\n"], exitCode: 1 });
    stubSpawn(fake);
    await login.startClaudeLogin({ connectionId: conn.id });
    fake.resolveExited(1);
    await login.__test__.jobs.get(conn.id).exited;

    const view = login.getClaudeLogin(conn.id);
    expect(view.signedIn).toBe(false);
    expect(view.error).toBe("claude exited with code 1");
  });

  it("fails when the auth status check rejects the profile", async () => {
    const conn = await makeConnection("auth-status-fail");
    const fake = fakeProc();
    stubSpawn(fake);
    Bun.spawnSync = () => ({ exitCode: 1 });
    await login.startClaudeLogin({ connectionId: conn.id });
    fake.resolveExited(0);
    await login.__test__.jobs.get(conn.id).exited;

    const view = login.getClaudeLogin(conn.id);
    expect(view.signedIn).toBe(false);
    expect(view.error).toBe("claude auth status says the profile is not signed in");
  });

  it("times out after ten minutes", async () => {
    vi.useFakeTimers();
    const conn = await makeConnection("timeout");
    const fake = fakeProc();
    stubSpawn(fake);
    await login.startClaudeLogin({ connectionId: conn.id });
    await vi.advanceTimersByTimeAsync(login.LOGIN_TIMEOUT_MS);
    await login.__test__.jobs.get(conn.id).exited;

    const view = login.getClaudeLogin(conn.id);
    expect(fake.state.kills).toContain("SIGTERM");
    expect(view.timedOut).toBe(true);
    expect(view.signedIn).toBe(false);
    expect(view.error).toBe("Timed out after 10 minutes");
  });

  it("cancels a running job", async () => {
    const conn = await makeConnection("cancel");
    const fake = fakeProc();
    stubSpawn(fake);
    await login.startClaudeLogin({ connectionId: conn.id });
    const view = login.cancelClaudeLogin(conn.id);
    expect(fake.state.kills).toContain("SIGTERM");
    expect(view.stopped).toBe(true);
    expect(view.running).toBe(false);
    fake.resolveExited(0);
    await login.__test__.jobs.get(conn.id).exited;
    expect(login.getClaudeLogin(conn.id).signedIn).toBe(false);
  });

  it("captures the setup token and stores it without a refresh token", async () => {
    const conn = await makeConnection("setup-token");
    const token = "sk-ant-oat01-abcdef0123456789";
    const fake = fakeProc({ stdout: [`Visit https://claude.ai/oauth/code\n${token}\n`] });
    stubSpawn(fake);
    Bun.spawnSync = () => ({ exitCode: 0 });
    await login.startClaudeLogin({ connectionId: conn.id, mode: "setup-token" });
    fake.resolveExited(0);
    await login.__test__.jobs.get(conn.id).exited;

    const stored = await db.getProviderConnectionById(conn.id);
    expect(stored.accessToken).toBe(token);
    expect(stored.refreshToken).toBeNull();
    expect(stored.expiresAt).toBeNull();
    expect(stored.providerSpecificData.claudeLoginMethod).toBe("setup-token");
    const view = login.getClaudeLogin(conn.id);
    expect(view.signedIn).toBe(true);
    expect(view.output).toContain("[token]");
    expect(view.output).not.toContain(token);
  });

  it("fails a setup-token sign-in that prints no token", async () => {
    const conn = await makeConnection("setup-token-no-token");
    const fake = fakeProc({ stdout: ["done\n"] });
    stubSpawn(fake);
    Bun.spawnSync = () => ({ exitCode: 0 });
    await login.startClaudeLogin({ connectionId: conn.id, mode: "setup-token" });
    fake.resolveExited(0);
    await login.__test__.jobs.get(conn.id).exited;

    const view = login.getClaudeLogin(conn.id);
    expect(view.signedIn).toBe(false);
    expect(view.error).toBe("claude printed no setup token");
  });

  it("rejects a code outside the allowed charset or length", async () => {
    const conn = await makeConnection("bad-code");
    const fake = fakeProc();
    stubSpawn(fake);
    await login.startClaudeLogin({ connectionId: conn.id });
    expect(() => login.submitClaudeLoginCode(conn.id, "ab!cd")).toThrow("Invalid sign-in code");
    expect(() => login.submitClaudeLoginCode(conn.id, "a".repeat(4097))).toThrow("Invalid sign-in code");
    expect(fake.state.writes).toEqual([]);
    const view = login.submitClaudeLoginCode(conn.id, "ok#code=1");
    expect(fake.state.writes).toEqual(["ok#code=1\n"]);
    expect(view.running).toBe(true);
  });

  it("keeps one job per connection and replaces a running one", async () => {
    const conn = await makeConnection("one-job");
    const first = fakeProc();
    stubSpawn(first);
    await login.startClaudeLogin({ connectionId: conn.id });
    const second = fakeProc();
    Bun.spawn = () => second.proc;
    await login.startClaudeLogin({ connectionId: conn.id, mode: "setup-token" });

    expect(first.state.kills).toContain("SIGTERM");
    const view = login.getClaudeLogin(conn.id);
    expect(view.mode).toBe("setup-token");
    expect(view.connectionId).toBe(conn.id);
  });

  it("creates a connection for a sign-in started without one", async () => {
    const fake = fakeProc();
    stubSpawn(fake);
    const view = await login.startClaudeLogin({});
    expect(view.running).toBe(true);
    const created = (await db.getProviderConnections({})).find((c) => c.id === view.connectionId);
    expect(created?.provider).toBe("claude");
    expect(created?.name).toBe("Claude Code");
  });

  it("reports the runtime installing when nothing is installed", async () => {
    fs.rmSync(path.join(install.CLAUDE_AGENT_DIR, "node_modules"), { recursive: true, force: true });
    let loginSpawns = 0;
    Bun.spawn = (argv) => {
      if (argv[1] !== "add") loginSpawns += 1;
      return { exited: Promise.resolve(0), kill() {} };
    };
    const view = await login.startClaudeLogin({});
    expect(view.installed).toBe(false);
    expect(loginSpawns).toBe(0);
    expect(login.__test__.jobs.size).toBe(0);
    seedInstall();
  });

  it("rejects an unknown mode", async () => {
    const conn = await makeConnection("bad-mode");
    await expect(login.startClaudeLogin({ connectionId: conn.id, mode: "bogus" })).rejects.toThrow("bogus");
  });
});
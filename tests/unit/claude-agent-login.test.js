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
  const proc = {
    stdin: { write: (text) => state.writes.push(text) },
    stdout: toStream(stdout),
    stderr: toStream(stderr),
    exited,
    exitCode: null,
    signalCode: null,
    kill: (signal) => { state.kills.push(signal); proc.exitCode = exitCode; resolveExited(exitCode); },
  };
  return { state, proc, finish: (code) => { proc.exitCode = code; resolveExited(code); } };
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

  it.each([
    ["See https://example.com/start\nThen https://claude.ai/oauth/code?x=1\n", "https://claude.ai/oauth/code?x=1"],
    ["https://claude.ai/first\nhttps://example.com/second\n", "https://claude.ai/first"],
    ["https://example.com/only\n", "https://example.com/only"],
  ])("selects the sign-in URL from the printed links", async (stdout, expected) => {
    const conn = await makeConnection("url-select");
    const fake = fakeProc({ stdout: [stdout] });
    stubSpawn(fake);
    await login.startClaudeLogin({ connectionId: conn.id });
    await login.__test__.jobs.get(conn.id).pumping;
    expect(login.getClaudeLogin(conn.id).url).toBe(expected);
  });

  it("writes the pasted code to the job's stdin", async () => {
    const conn = await makeConnection("code-submit");
    const fake = fakeProc();
    stubSpawn(fake);
    await login.startClaudeLogin({ connectionId: conn.id });
    const view = login.submitClaudeLoginCode(conn.id, "abc123");
    expect(fake.state.writes).toEqual(["abc123\n"]);
    expect(view.running).toBe(true);
    fake.finish(0);
    await login.__test__.jobs.get(conn.id).exited;
    expect(login.submitClaudeLoginCode(conn.id, "late")).toBeNull();
  });

  it("refuses a code once the job has exited", async () => {
    const conn = await makeConnection("dead-stdin");
    const fake = fakeProc();
    stubSpawn(fake);
    await login.startClaudeLogin({ connectionId: conn.id });
    fake.finish(0);
    expect(login.submitClaudeLoginCode(conn.id, "abc123")).toBeNull();
    expect(fake.state.writes).toEqual([]);
  });

  it("keeps a finished sign-in when a cancel lands after claude exited", async () => {
    const conn = await makeConnection("late-cancel");
    const fake = fakeProc({ stdout: ["signed in\n"] });
    stubSpawn(fake);
    Bun.spawnSync = () => ({ exitCode: 0 });
    await login.startClaudeLogin({ connectionId: conn.id });
    fake.finish(0);
    login.cancelClaudeLogin(conn.id);
    await login.__test__.jobs.get(conn.id).exited;
    const view = login.getClaudeLogin(conn.id);
    expect(view.signedIn).toBe(true);
    expect(view.stopped).toBe(false);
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

  it("signs in on exit 0 with a passing auth status and syncs the profile credentials", async () => {
    const conn = await makeConnection("claude-login-ok");
    const fake = fakeProc({ stdout: ["signed in\n"] });
    stubSpawn(fake);
    Bun.spawnSync = () => ({ exitCode: 0 });
    await login.startClaudeLogin({ connectionId: conn.id });
    writeCredentials(conn.id, { accessToken: "a-new", refreshToken: "r-new", expiresAt: Date.now() + 3_600_000 });
    fake.finish(0);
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
    fake.finish(1);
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
    fake.finish(0);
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
    fake.finish(0);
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
    fake.finish(0);
    await login.__test__.jobs.get(conn.id).exited;

    const view = login.getClaudeLogin(conn.id);
    expect(view.signedIn).toBe(false);
    expect(view.error).toBe("claude printed no setup token");
  });

  it("creates no connection until the sign-in succeeds", async () => {
    const fake = fakeProc({ stdout: ["signed in\n"] });
    stubSpawn(fake);
    Bun.spawnSync = () => ({ exitCode: 0 });
    const view = await login.startClaudeLogin({});
    expect(view.running).toBe(true);
    expect(view.connectionId).toMatch(/^pending-/);
    const before = await db.getProviderConnections({});
    writeCredentials(view.connectionId, { accessToken: "a-new", refreshToken: "r-new", expiresAt: Date.now() + 3_600_000 });
    fake.finish(0);
    await login.__test__.jobs.get(view.connectionId).exited;

    const after = await db.getProviderConnections({});
    expect(after).toHaveLength(before.length + 1);
    const created = after.find((c) => !before.some((b) => b.id === c.id));
    expect(created?.provider).toBe("claude");
    expect(created?.name).toBe("Claude Code");
    expect(created?.accessToken).toBe("a-new");
    expect(created?.providerSpecificData.claudeLoginMethod).toBe("claude-login");
    const tempDir = path.join(install.CLAUDE_AGENT_DIR, "profiles", view.connectionId);
    expect(fs.existsSync(tempDir)).toBe(false);
    expect(fs.existsSync(path.join(install.CLAUDE_AGENT_DIR, "profiles", created.id))).toBe(true);
  });

  it("removes the temporary profile when a new sign-in is cancelled", async () => {
    const fake = fakeProc();
    stubSpawn(fake);
    const before = (await db.getProviderConnections({})).length;
    const view = await login.startClaudeLogin({});
    const tempDir = path.join(install.CLAUDE_AGENT_DIR, "profiles", view.connectionId);
    expect(fs.existsSync(tempDir)).toBe(true);
    login.cancelClaudeLogin(view.connectionId);
    await login.__test__.jobs.get(view.connectionId).exited;
    expect(fs.existsSync(tempDir)).toBe(false);
    expect((await db.getProviderConnections({})).length).toBe(before);
  });

  it("reports a persist failure instead of a phantom sign-in", async () => {
    const fake = fakeProc({ stdout: ["signed in\n"] });
    stubSpawn(fake);
    Bun.spawnSync = () => ({ exitCode: 0 });
    const before = (await db.getProviderConnections({})).length;
    const view = await login.startClaudeLogin({});
    const tempDir = path.join(install.CLAUDE_AGENT_DIR, "profiles", view.connectionId);
    const realRename = fs.renameSync;
    fs.renameSync = () => { throw new Error("rename failed"); };
    try {
      fake.finish(0);
      await login.__test__.jobs.get(view.connectionId).exited;
    } finally {
      fs.renameSync = realRename;
    }
    const failed = login.getClaudeLogin(view.connectionId);
    expect(failed.signedIn).toBe(false);
    expect(failed.error).toContain("rename failed");
    expect(fs.existsSync(tempDir)).toBe(false);
    expect((await db.getProviderConnections({})).length).toBe(before);
  });

  it("re-keys a settled job to the connection id and evicts it after the grace", async () => {
    vi.useFakeTimers();
    const fake = fakeProc({ stdout: ["signed in\n"] });
    stubSpawn(fake);
    Bun.spawnSync = () => ({ exitCode: 0 });
    const beforeList = await db.getProviderConnections({});
    const view = await login.startClaudeLogin({});
    const pendingKey = view.connectionId;
    writeCredentials(pendingKey, { accessToken: "a-new", refreshToken: "r-new", expiresAt: Date.now() + 3_600_000 });
    fake.finish(0);
    await login.__test__.jobs.get(pendingKey).exited;

    const after = await db.getProviderConnections({});
    const created = after.find((c) => !beforeList.some((b) => b.id === c.id));
    expect(login.getClaudeLogin(created.id)?.signedIn).toBe(true);
    expect(login.getClaudeLogin(pendingKey)?.signedIn).toBe(true);

    await vi.advanceTimersByTimeAsync(login.SETTLED_GRACE_MS + 1000);
    expect(login.getClaudeLogin(created.id)).toBeNull();
    expect(login.getClaudeLogin(pendingKey)).toBeNull();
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

  it("applies the connection proxy posture to the login child", async () => {
    const conn = await db.createProviderConnection({
      provider: "claude",
      authType: "oauth",
      name: "proxy-login",
      providerSpecificData: { connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.internal:8080" },
    });
    const fake = fakeProc();
    const envs = [];
    Bun.spawn = (argv, opts) => { envs.push(opts.env); return fake.proc; };
    await login.startClaudeLogin({ connectionId: conn.id });
    expect(envs[0].HTTPS_PROXY).toBe("http://proxy.internal:8080");
    expect(envs[0].HTTP_PROXY).toBe("http://proxy.internal:8080");
    expect(envs[0].CLAUDE_CONFIG_DIR).toBe(path.join(install.CLAUDE_AGENT_DIR, "profiles", conn.id));
  });

  it("fails closed under strictProxy when no proxy resolves", async () => {
    const conn = await db.createProviderConnection({
      provider: "claude",
      authType: "oauth",
      name: "strict-login",
      providerSpecificData: { strictProxy: true, connectionProxyPoolId: "pool-1" },
    });
    vi.stubEnv("HTTPS_PROXY", undefined);
    vi.stubEnv("HTTP_PROXY", undefined);
    vi.stubEnv("ALL_PROXY", undefined);
    try {
      await expect(login.startClaudeLogin({ connectionId: conn.id })).rejects.toThrow("Proxy required but none resolved");
    } finally {
      vi.unstubAllEnvs();
    }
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

  function terminalProc() {
    const fake = fakeProc();
    const writes = [];
    let options;
    fake.proc.terminal = { write: (text) => writes.push(text), close: () => {} };
    Bun.spawn = (_argv, opts) => { options = opts; return fake.proc; };
    const print = (text) => options.terminal.data(fake.proc.terminal, new TextEncoder().encode(text));
    const end = (code) => { options.terminal.exit(); fake.finish(code); };
    return { ...fake, writes, print, end };
  }

  it("reads a cursor-drawn terminal and presses Enter apart from the code", async () => {
    const conn = await makeConnection("pty");
    const fake = terminalProc();
    await login.startClaudeLogin({ connectionId: conn.id, mode: "setup-token" });
    fake.print("\x1b[2GPaste\x1b[8Gcode\r\r\n\x1b]8;;https://claude.ai/oauth/authorize?abc\x07\x1b[38;2;1;2;3mhttps://claude.ai/oauth/auth");
    fake.print("orize?abc\x1b[39m\x1b]8;;\x07\r\r\n");
    const view = login.getClaudeLogin(conn.id);
    expect(view.url).toBe("https://claude.ai/oauth/authorize?abc");
    expect(view.output).toContain("Paste code");

    vi.useFakeTimers();
    login.submitClaudeLoginCode(conn.id, "abc#def");
    expect(fake.writes).toEqual(["abc#def"]);
    await vi.advanceTimersByTimeAsync(300);
    expect(fake.writes).toEqual(["abc#def", "\r"]);
  });

  it("stores a terminal setup token without asking auth status and clears the error state", async () => {
    const conn = await makeConnection("pty-token");
    await db.updateProviderConnection(conn.id, { testStatus: "unavailable", lastError: "rejected" });
    writeCredentials(conn.id, { accessToken: "", refreshToken: "" });
    const fake = terminalProc();
    Bun.spawnSync = () => ({ exitCode: 1 });
    await login.startClaudeLogin({ connectionId: conn.id, mode: "setup-token" });
    fake.print("Your token:\r\n\r\n\x1b[2Gsk-ant-oat01-abcdef0123456789\r\n");
    fake.end(0);
    await login.__test__.jobs.get(conn.id).exited;

    expect(login.getClaudeLogin(conn.id).signedIn).toBe(true);
    const stored = await db.getProviderConnectionById(conn.id);
    expect(stored.accessToken).toBe("sk-ant-oat01-abcdef0123456789");
    expect(stored.testStatus).toBe("active");
    expect(stored.lastError).toBeNull();
    expect(fs.existsSync(path.join(install.CLAUDE_AGENT_DIR, "profiles", conn.id, ".credentials.json"))).toBe(false);
  });

  it("ends the job with the refusal claude printed", async () => {
    const conn = await makeConnection("pty-refused");
    const fake = terminalProc();
    await login.startClaudeLogin({ connectionId: conn.id, mode: "setup-token" });
    fake.print("\u2718\x1b[4GOAuth error: That code wasn't accepted.\r\n\x1b[2GPress Enter to retry\r\n");
    expect(fake.state.kills).toContain("SIGTERM");
    fake.end(0);
    await login.__test__.jobs.get(conn.id).exited;
    const view = login.getClaudeLogin(conn.id);
    expect(view.signedIn).toBe(false);
    expect(view.error).toBe("That code wasn't accepted.");
  });

  it("rejects an unknown mode", async () => {
    const conn = await makeConnection("bad-mode");
    await expect(login.startClaudeLogin({ connectionId: conn.id, mode: "bogus" })).rejects.toThrow("bogus");
  });
});

describe("blanked claude profile", () => {
  const file = (id) => path.join(install.CLAUDE_AGENT_DIR, "profiles", id, ".credentials.json");
  const read = (id) => JSON.parse(fs.readFileSync(file(id), "utf8")).claudeAiOauth;

  it("is rewritten only when the database holds a newer refresh token", async () => {
    const { ensureClaudeProfile } = await import("@/lib/claudeAgent/profile.js");
    const conn = await db.createProviderConnection({ provider: "claude", authType: "oauth", name: "blanked", accessToken: "a1", refreshToken: "r1" });
    await ensureClaudeProfile(conn);
    writeCredentials(conn.id, { accessToken: "", refreshToken: "" });
    await ensureClaudeProfile(conn);
    expect(read(conn.id).refreshToken).toBe("");

    await db.updateProviderConnection(conn.id, { accessToken: "a2", refreshToken: "r2" });
    await ensureClaudeProfile(conn);
    expect(read(conn.id).refreshToken).toBe("r2");
  });
});

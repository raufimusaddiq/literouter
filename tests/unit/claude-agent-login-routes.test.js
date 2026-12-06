import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { useTempDataDirAtLoad } from "#test/tempDataDir";

useTempDataDirAtLoad("claude-login-routes-");

const realSpawn = Bun.spawn;
let install;
let db;
let login;
let startRoute;
let codeRoute;
let statusRoute;
let cancelRoute;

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

function fakeProc() {
  const state = { writes: [], kills: [] };
  let resolveExited;
  const exited = new Promise((resolve) => { resolveExited = resolve; });
  const empty = {
    async *[Symbol.asyncIterator]() {},
  };
  const proc = {
    stdin: { write: (text) => state.writes.push(text) },
    stdout: empty,
    stderr: empty,
    exited,
    exitCode: null,
    signalCode: null,
    kill: (signal) => { state.kills.push(signal); proc.exitCode = 0; resolveExited(0); },
  };
  return { state, proc, finish: (code) => { proc.exitCode = code; resolveExited(code); } };
}

const post = (route, url, body) =>
  route.POST(new Request(`http://localhost${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
const get = (route, url) => route.GET(new Request(`http://localhost${url}`));

beforeAll(async () => {
  install = await import("@/lib/claudeAgent/install.js");
  db = await import("@/lib/db/index.js");
  await db.initDb();
  seedInstall();
  login = await import("@/lib/claudeAgent/login.js");
  startRoute = await import("../../src/app/api/claude-agent/login/route.js");
  codeRoute = await import("../../src/app/api/claude-agent/login/code/route.js");
  statusRoute = await import("../../src/app/api/claude-agent/login/status/route.js");
  cancelRoute = await import("../../src/app/api/claude-agent/login/cancel/route.js");
});

afterEach(() => {
  Bun.spawn = realSpawn;
  for (const job of login.__test__.jobs.values()) job.cancel();
  login.__test__.jobs.clear();
});

afterAll(() => {
  Bun.spawn = realSpawn;
});

describe("claude agent login routes", () => {
  it("starts a login job without creating a connection yet", async () => {
    const fake = fakeProc();
    Bun.spawn = () => fake.proc;
    const res = await post(startRoute, "/api/claude-agent/login", {});
    const view = await res.json();
    expect(res.status).toBe(200);
    expect(view.running).toBe(true);
    expect(view.mode).toBe("claude-login");
    expect(view.connectionId).toMatch(/^pending-/);
    const connections = await db.getProviderConnections({});
    expect(connections.some((c) => c.name === "Claude Code")).toBe(false);
  });

  it("reports a job's status and an empty status for an unknown connection", async () => {
    const fake = fakeProc();
    Bun.spawn = () => fake.proc;
    const started = await post(startRoute, "/api/claude-agent/login", {});
    const { connectionId } = await started.json();

    const found = await get(statusRoute, `/api/claude-agent/login/status?connectionId=${connectionId}`);
    const foundView = await found.json();
    expect(foundView.running).toBe(true);

    const missing = await get(statusRoute, "/api/claude-agent/login/status?connectionId=nope");
    expect(await missing.json()).toEqual({ found: false });
  });

  it("submits the code, refuses an empty code and a finished job", async () => {
    const fake = fakeProc();
    Bun.spawn = () => fake.proc;
    const started = await post(startRoute, "/api/claude-agent/login", {});
    const { connectionId } = await started.json();

    const submitted = await post(codeRoute, "/api/claude-agent/login/code", { connectionId, code: "abc123" });
    expect(submitted.status).toBe(200);
    expect(fake.state.writes).toEqual(["abc123\n"]);

    const empty = await post(codeRoute, "/api/claude-agent/login/code", { connectionId, code: "  " });
    expect(empty.status).toBe(400);

    const invalid = await post(codeRoute, "/api/claude-agent/login/code", { connectionId, code: "ab!cd" });
    expect(invalid.status).toBe(400);
    expect(fake.state.writes).toEqual(["abc123\n"]);

    fake.finish(0);
    await login.__test__.jobs.get(connectionId).exited;
    const finished = await post(codeRoute, "/api/claude-agent/login/code", { connectionId, code: "abc123" });
    expect(finished.status).toBe(409);
  });

  it("cancels the running job and answers 409 when nothing is running", async () => {
    const fake = fakeProc();
    Bun.spawn = () => fake.proc;
    const started = await post(startRoute, "/api/claude-agent/login", {});
    const { connectionId } = await started.json();

    const cancelled = await post(cancelRoute, "/api/claude-agent/login/cancel", { connectionId });
    const view = await cancelled.json();
    expect(cancelled.status).toBe(200);
    expect(view.stopped).toBe(true);
    expect(fake.state.kills).toContain("SIGTERM");

    login.__test__.jobs.clear();
    const nothing = await post(cancelRoute, "/api/claude-agent/login/cancel", { connectionId });
    expect(nothing.status).toBe(409);
  });
});
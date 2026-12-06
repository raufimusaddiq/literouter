import { beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { useTempDataDirAtLoad } from "#test/tempDataDir";

useTempDataDirAtLoad("claude-agent-");

let install;
let platformBinary;
let platformDir;
const realSpawn = Bun.spawn;

beforeAll(async () => {
  install = await import("../../src/lib/claudeAgent/install.js");
  platformBinary = install.findClaudeBinary({ exists: () => true });
  platformDir = dirname(platformBinary);
});

function seedInstall(version = install.CLAUDE_AGENT_VERSION, withBinary = true) {
  rmSync(join(install.CLAUDE_AGENT_DIR, "node_modules"), { recursive: true, force: true });
  mkdirSync(install.packageRoot(), { recursive: true });
  writeFileSync(join(install.packageRoot(), "package.json"), JSON.stringify({ name: install.CLAUDE_AGENT_PACKAGE, version }));
  if (withBinary) {
    mkdirSync(platformDir, { recursive: true });
    writeFileSync(platformBinary, "");
  }
}

function withFakeSpawn(buildInstall, run) {
  seedInstall("0.0.1");
  const seen = [];
  Bun.spawn = (argv, opts) => {
    seen.push(argv);
    seedInstall();
    const p = buildInstall(opts);
    return { exited: p, kill() {} };
  };
  return run(seen).finally(() => { Bun.spawn = realSpawn; });
}

describe("claude agent install", () => {
  it("installs the pinned version with bun add", async () => {
    await withFakeSpawn(() => Promise.resolve(0), async (seen) => {
      await install.installClaudeAgent();
      expect(seen[0][1]).toBe("add");
      expect(seen[0][2]).toBe(`@anthropic-ai/claude-agent-sdk@${install.CLAUDE_AGENT_VERSION}`);
    });
  });

  it("returns the install info without spawning when the pin is already installed", async () => {
    seedInstall();
    let spawned = 0;
    Bun.spawn = () => { spawned++; return { exited: Promise.resolve(0), kill() {} }; };
    const info = await install.installClaudeAgent();
    Bun.spawn = realSpawn;
    expect(spawned).toBe(0);
    expect(info.installed).toBe(true);
    expect(info.sdkVersion).toBe(install.CLAUDE_AGENT_VERSION);
  });

  it("runs one install while another is in flight", async () => {
    let release;
    await withFakeSpawn(() => new Promise((r) => { release = () => r(0); }), async (seen) => {
      const a = install.installClaudeAgent();
      const b = install.installClaudeAgent();
      expect(a).toBe(b);
      release();
      await a;
      expect(seen.length).toBe(1);
    });
  });

  it("reports installing only while an install is in flight", async () => {
    expect(install.isInstalling()).toBe(false);
    let release;
    await withFakeSpawn(() => new Promise((r) => { release = () => r(0); }), async () => {
      const pending = install.installClaudeAgent({ force: true });
      expect(install.isInstalling()).toBe(true);
      release();
      await pending;
    });
    expect(install.isInstalling()).toBe(false);
  });

  it("reports a non-zero exit as an install failure", async () => {
    await withFakeSpawn(() => Promise.resolve(3), async () => {
      await expect(install.installClaudeAgent()).rejects.toThrow("bun add exited with code 3");
    });
  });

  it("getInstallInfo has the status shape with nothing installed", () => {
    seedInstall();
    rmSync(join(install.CLAUDE_AGENT_DIR, "node_modules"), { recursive: true, force: true });
    expect(install.getInstallInfo()).toEqual({ installed: false, sdkVersion: null, claudePath: null, claudeVersion: null });
  });

  it("getInstallInfo is false when the SDK is installed without the platform binary", () => {
    seedInstall(install.CLAUDE_AGENT_VERSION, false);
    expect(install.getInstallInfo().installed).toBe(false);
  });

  it("ensure is a no-op when the pinned version with binary is installed", async () => {
    seedInstall();
    let spawned = 0;
    Bun.spawn = () => { spawned++; return { exited: Promise.resolve(0), kill() {} }; };
    const result = await install.ensureClaudeAgentInstalled();
    Bun.spawn = realSpawn;
    expect(spawned).toBe(0);
    expect(result).toBeNull();
  });

  it("ensure installs when the installed version differs from the pin", async () => {
    await withFakeSpawn(() => Promise.resolve(0), async (seen) => {
      seedInstall("0.0.1");
      await install.ensureClaudeAgentInstalled();
      expect(seen.length).toBe(1);
      expect(seen[0][2]).toBe(`@anthropic-ai/claude-agent-sdk@${install.CLAUDE_AGENT_VERSION}`);
    });
  });

  it.each([
    ["linux", "x64", false, "@anthropic-ai/claude-agent-sdk-linux-x64/claude"],
    ["linux", "x64", true, "@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude"],
    ["linux", "arm64", true, "@anthropic-ai/claude-agent-sdk-linux-arm64-musl/claude"],
    ["darwin", "arm64", false, "@anthropic-ai/claude-agent-sdk-darwin-arm64/claude"],
    ["win32", "x64", false, "@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe"],
  ])("locates the claude binary on %s-%s (musl=%s)", (platform, arch, preferMusl, suffix) => {
    const binary = install.findClaudeBinary({
      platform,
      arch,
      preferMusl,
      exists: (p) => p.endsWith(suffix),
    });
    expect(binary.endsWith(suffix)).toBe(true);
    expect(binary.startsWith(install.CLAUDE_AGENT_DIR)).toBe(true);
  });

  it("falls back to the glibc binary when the musl one is absent", () => {
    const binary = install.findClaudeBinary({
      platform: "linux",
      arch: "x64",
      preferMusl: true,
      exists: (p) => !p.includes("-musl"),
    });
    expect(binary.endsWith("claude-agent-sdk-linux-x64/claude")).toBe(true);
  });

  it("recognises only claude connections holding a sk-ant-oat token", () => {
    const is = install.isClaudeOAuthConnection;
    expect(is({ provider: "claude", authType: "oauth", accessToken: "sk-ant-oat01-x" })).toBe(true);
    expect(is({ provider: "claude", authType: "oauth", accessToken: "sk-ant-api01-x" })).toBe(false);
    expect(is({ provider: "codex", authType: "oauth", accessToken: "sk-ant-oat01-x" })).toBe(false);
    expect(is({ provider: "claude", authType: "apikey", accessToken: "sk-ant-oat01-x" })).toBe(false);
  });

  it("throws NOT_INSTALLED from the loader while nothing is installed", async () => {
    seedInstall();
    rmSync(join(install.CLAUDE_AGENT_DIR, "node_modules"), { recursive: true, force: true });
    const { loadClaudeAgentSdk } = await import("../../src/lib/claudeAgent/loader.js");
    await expect(loadClaudeAgentSdk()).rejects.toThrow("Claude Agent SDK is not installed");
  });

  it("memoizes the install info so --version runs once", () => {
    const realSpawnSync = Bun.spawnSync;
    let spawns = 0;
    Bun.spawnSync = (...args) => { spawns += 1; return realSpawnSync(...args); };
    try {
      rmSync(join(install.CLAUDE_AGENT_DIR, "node_modules"), { recursive: true, force: true });
      expect(install.getInstallInfo().installed).toBe(false);
      seedInstall();
      const first = install.getInstallInfo();
      const second = install.getInstallInfo();
      expect(first.installed).toBe(true);
      expect(second).toEqual(first);
      expect(spawns).toBe(1);
    } finally {
      Bun.spawnSync = realSpawnSync;
    }
  });
});
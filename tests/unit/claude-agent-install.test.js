import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { CLAUDE_AGENT_DIR, CLAUDE_AGENT_PACKAGE, CLAUDE_AGENT_VERSION, ensureClaudeAgentInstalled, findClaudeBinary, getInstallInfo, installClaudeAgent, isClaudeOAuthConnection, packageRoot } from "../../src/lib/claudeAgent/install.js";

const realSpawn = Bun.spawn;

const platformBinary = findClaudeBinary({ exists: () => true });
const platformDir = dirname(platformBinary);

function seedInstall(version = CLAUDE_AGENT_VERSION, withBinary = true) {
  rmSync(join(CLAUDE_AGENT_DIR, "node_modules"), { recursive: true, force: true });
  mkdirSync(packageRoot(), { recursive: true });
  writeFileSync(join(packageRoot(), "package.json"), JSON.stringify({ name: CLAUDE_AGENT_PACKAGE, version }));
  if (withBinary) {
    mkdirSync(platformDir, { recursive: true });
    writeFileSync(platformBinary, "");
  }
}

function withFakeSpawn(buildInstall, run) {
  const seen = [];
  Bun.spawn = (argv, opts) => {
    seen.push(argv);
    seedInstall(CLAUDE_AGENT_VERSION, true);
    const p = buildInstall(opts);
    return { exited: p, kill() {} };
  };
  return run(seen).finally(() => { Bun.spawn = realSpawn; });
}

describe("claude agent install", () => {
  it("installs the pinned version with bun add", async () => {
    await withFakeSpawn(() => Promise.resolve(0), async (seen) => {
      await installClaudeAgent();
      expect(seen[0][1]).toBe("add");
      expect(seen[0][2]).toBe(`@anthropic-ai/claude-agent-sdk@${CLAUDE_AGENT_VERSION}`);
    });
  });

  it("runs one install while another is in flight", async () => {
    let release;
    await withFakeSpawn(() => new Promise((r) => { release = () => r(0); }), async (seen) => {
      const a = installClaudeAgent();
      const b = installClaudeAgent();
      expect(a).toBe(b);
      release();
      await a;
      expect(seen.length).toBe(1);
    });
  });

  it("reports a non-zero exit as an install failure", async () => {
    await withFakeSpawn(() => Promise.resolve(3), async () => {
      expect(installClaudeAgent()).rejects.toThrow("bun add exited with code 3");
    });
  });

  it("getInstallInfo has the status shape with nothing installed", () => {
    seedInstall();
    rmSync(join(CLAUDE_AGENT_DIR, "node_modules"), { recursive: true, force: true });
    expect(getInstallInfo()).toEqual({ installed: false, sdkVersion: null, claudePath: null, claudeVersion: null });
  });

  it("getInstallInfo is false when the SDK is installed without the platform binary", () => {
    seedInstall(CLAUDE_AGENT_VERSION, false);
    expect(getInstallInfo().installed).toBe(false);
  });

  it("ensure is a no-op when the pinned version with binary is installed", async () => {
    seedInstall(CLAUDE_AGENT_VERSION, true);
    let spawned = 0;
    Bun.spawn = () => { spawned++; return { exited: Promise.resolve(0), kill() {} }; };
    const result = await ensureClaudeAgentInstalled();
    Bun.spawn = realSpawn;
    expect(spawned).toBe(0);
    expect(result).toBeNull();
  });

  it("ensure installs when the installed version differs from the pin", async () => {
    await withFakeSpawn(() => Promise.resolve(0), async (seen) => {
      seedInstall("0.0.1", true);
      await ensureClaudeAgentInstalled();
      expect(seen.length).toBe(1);
      expect(seen[0][2]).toBe(`@anthropic-ai/claude-agent-sdk@${CLAUDE_AGENT_VERSION}`);
    });
  });

  it.each([
    ["linux", "x64", false, "@anthropic-ai/claude-agent-sdk-linux-x64/claude"],
    ["linux", "x64", true, "@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude"],
    ["linux", "arm64", true, "@anthropic-ai/claude-agent-sdk-linux-arm64-musl/claude"],
    ["darwin", "arm64", false, "@anthropic-ai/claude-agent-sdk-darwin-arm64/claude"],
    ["win32", "x64", false, "@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe"],
  ])("locates the claude binary on %s-%s (musl=%s)", (platform, arch, preferMusl, suffix) => {
    const binary = findClaudeBinary({
      platform,
      arch,
      preferMusl,
      exists: (p) => p.endsWith(suffix),
    });
    expect(binary.endsWith(suffix)).toBe(true);
    expect(binary.startsWith(CLAUDE_AGENT_DIR)).toBe(true);
  });

  it("falls back to the glibc binary when the musl one is absent", () => {
    const binary = findClaudeBinary({
      platform: "linux",
      arch: "x64",
      preferMusl: true,
      exists: (p) => !p.includes("-musl"),
    });
    expect(binary.endsWith("claude-agent-sdk-linux-x64/claude")).toBe(true);
  });

  it("recognises only claude connections holding a sk-ant-oat token", () => {
    expect(isClaudeOAuthConnection({ provider: "claude", authType: "oauth", accessToken: "sk-ant-oat01-x" })).toBe(true);
    expect(isClaudeOAuthConnection({ provider: "claude", authType: "oauth", accessToken: "sk-ant-api01-x" })).toBe(false);
    expect(isClaudeOAuthConnection({ provider: "codex", authType: "oauth", accessToken: "sk-ant-oat01-x" })).toBe(false);
    expect(isClaudeOAuthConnection({ provider: "claude", authType: "apikey", accessToken: "sk-ant-oat01-x" })).toBe(false);
  });

  it("throws NOT_INSTALLED from the loader while nothing is installed", async () => {
    seedInstall();
    rmSync(join(CLAUDE_AGENT_DIR, "node_modules"), { recursive: true, force: true });
    const { loadClaudeAgentSdk } = await import("../../src/lib/claudeAgent/loader.js");
    expect(loadClaudeAgentSdk()).rejects.toThrow("Claude Agent SDK is not installed");
  });
});
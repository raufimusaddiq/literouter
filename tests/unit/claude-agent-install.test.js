import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_AGENT_DIR, CLAUDE_AGENT_PACKAGE, CLAUDE_AGENT_VERSION, findClaudeBinary, getInstallInfo, installClaudeAgent, isClaudeOAuthConnection } from "../../src/lib/claudeAgent/install.js";

const realSpawn = Bun.spawn;

function withFakeSpawn(buildInstall, run) {
  const seen = [];
  Bun.spawn = (argv, opts) => {
    seen.push(argv);
    const pkg = join(CLAUDE_AGENT_DIR, "node_modules", CLAUDE_AGENT_PACKAGE);
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: CLAUDE_AGENT_PACKAGE, version: CLAUDE_AGENT_VERSION }));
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
    rmSync(join(CLAUDE_AGENT_DIR, "node_modules", CLAUDE_AGENT_PACKAGE, "package.json"), { force: true });
    expect(getInstallInfo()).toEqual({ installed: false, sdkVersion: null, claudePath: null, claudeVersion: null });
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
    rmSync(join(CLAUDE_AGENT_DIR, "node_modules", CLAUDE_AGENT_PACKAGE, "package.json"), { force: true });
    const { loadClaudeAgentSdk } = await import("../../src/lib/claudeAgent/loader.js");
    expect(loadClaudeAgentSdk()).rejects.toThrow("Claude Agent SDK is not installed");
  });
});
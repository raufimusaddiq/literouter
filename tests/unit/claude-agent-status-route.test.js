import { beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { useTempDataDirAtLoad } from "#test/tempDataDir";

useTempDataDirAtLoad("claude-agent-status-");

let install;
let route;
let platformBinary;
let platformDir;

beforeAll(async () => {
  install = await import("../../src/lib/claudeAgent/install.js");
  route = await import("../../src/app/api/claude-agent/status/route.js");
  platformBinary = install.findClaudeBinary({ exists: () => true });
  platformDir = dirname(platformBinary);
});

describe("GET /api/claude-agent/status", () => {
  it("reports installed, installing and only the card's log lines", async () => {
    rmSync(join(install.CLAUDE_AGENT_DIR, "node_modules"), { recursive: true, force: true });
    mkdirSync(install.packageRoot(), { recursive: true });
    writeFileSync(join(install.packageRoot(), "package.json"), JSON.stringify({ name: install.CLAUDE_AGENT_PACKAGE, version: install.CLAUDE_AGENT_VERSION }));
    mkdirSync(platformDir, { recursive: true });
    writeFileSync(platformBinary, "");
    const logPath = join(install.CLAUDE_AGENT_DIR, "install.log");
    rmSync(logPath, { force: true });
    writeFileSync(logPath, Array.from({ length: 12 }, (_, i) => `line-${i + 1}`).join("\n"));

    const res = await route.GET();
    const body = await res.json();

    expect(body.installed).toBe(true);
    expect(body.sdkVersion).toBe(install.CLAUDE_AGENT_VERSION);
    expect(body.installing).toBe(false);
    const lines = body.logTail.split("\n");
    expect(lines).toHaveLength(install.INSTALL_LOG_TAIL_LINES);
    expect(lines.at(-1)).toBe("line-12");
  });
});
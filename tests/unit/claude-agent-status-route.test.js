import { beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { vi } from "#test/vi";
import { useTempDataDirAtLoad } from "#test/tempDataDir";

useTempDataDirAtLoad("claude-agent-status-");

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  NODE_FETCH_DEFAULT_HEADERS: {},
  isStaleSocketError: () => false,
  resolveProxyUrl: () => null,
  proxyIntended: () => false,
  normalizeString: (value) => (value === undefined || value === null ? "" : String(value).trim()),
  proxyAwareFetch: vi.fn(),
}));

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";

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

beforeEach(() => {
  proxyAwareFetch.mockReset();
  install.clearLatestCache();
});

function seedPin() {
  rmSync(join(install.CLAUDE_AGENT_DIR, "node_modules"), { recursive: true, force: true });
  rmSync(join(install.CLAUDE_AGENT_DIR, "state.json"), { force: true });
  mkdirSync(install.packageRoot(), { recursive: true });
  writeFileSync(join(install.packageRoot(), "package.json"), JSON.stringify({ name: install.CLAUDE_AGENT_PACKAGE, version: install.CLAUDE_AGENT_VERSION }));
  mkdirSync(platformDir, { recursive: true });
  writeFileSync(platformBinary, "");
}

function registryResponse(latest, claudeCodeVersion = null) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve({
      "dist-tags": { latest },
      versions: { [latest]: claudeCodeVersion ? { claudeCodeVersion } : {} },
    }),
  };
}

describe("GET /api/claude-agent/status", () => {
  it("reports installed, installing and only the card's log lines", async () => {
    seedPin();
    const logPath = join(install.CLAUDE_AGENT_DIR, "install.log");
    rmSync(logPath, { force: true });
    writeFileSync(logPath, Array.from({ length: 12 }, (_, i) => `line-${i + 1}`).join("\n"));
    proxyAwareFetch.mockResolvedValue(registryResponse(install.CLAUDE_AGENT_VERSION));

    const res = await route.GET();
    const body = await res.json();

    expect(body.installed).toBe(true);
    expect(body.sdkVersion).toBe(install.CLAUDE_AGENT_VERSION);
    expect(body.installing).toBe(false);
    const lines = body.logTail.split("\n");
    expect(lines).toHaveLength(install.INSTALL_LOG_TAIL_LINES);
    expect(lines.at(-1)).toBe("line-12");
  });

  it("reports the chosen version, the tested range and the newest update flags", async () => {
    seedPin();
    proxyAwareFetch.mockResolvedValue(registryResponse("0.3.400", "2.1.400"));

    const body = await (await route.GET()).json();

    expect(body.chosenVersion).toBe(install.CLAUDE_AGENT_VERSION);
    expect(body.tested).toEqual({ lowest: install.CLAUDE_AGENT_VERSION, highest: install.CLAUDE_AGENT_VERSION });
    expect(body.latest).toBe("0.3.400");
    expect(body.claudeCodeVersion).toBe("2.1.400");
    expect(body.updateAvailable).toBe(true);
    expect(body.latestUntested).toBe(true);
  });

  it("reports no update when the newest is the chosen version", async () => {
    seedPin();
    proxyAwareFetch.mockResolvedValue(registryResponse(install.CLAUDE_AGENT_VERSION));

    const body = await (await route.GET()).json();

    expect(body.latest).toBe(install.CLAUDE_AGENT_VERSION);
    expect(body.updateAvailable).toBe(false);
    expect(body.latestUntested).toBe(false);
  });

  it("reports null newest fields when the registry does not answer", async () => {
    seedPin();
    proxyAwareFetch.mockRejectedValue(new Error("offline"));

    const body = await (await route.GET()).json();

    expect(body.latest).toBeNull();
    expect(body.claudeCodeVersion).toBeNull();
    expect(body.updateAvailable).toBe(false);
    expect(body.latestUntested).toBe(false);
    expect(body.chosenVersion).toBe(install.CLAUDE_AGENT_VERSION);
  });
});
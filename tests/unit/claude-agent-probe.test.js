import { beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { vi } from "#test/vi";
import { useTempDataDirAtLoad } from "#test/tempDataDir";

useTempDataDirAtLoad("claude-probe-");

const sdkState = vi.hoisted(() => ({ sdk: null, queries: 0 }));
vi.mock("@/lib/claudeAgent/loader.js", () => ({
  loadClaudeAgentSdk: async () => sdkState.sdk,
}));

let install;
let db;
let probe;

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
}

function fakeSdk({ models, version = "2.1.257", failInit = false, contextWindow = 1000000 } = {}) {
  const init = {
    models,
    account: { email: "acc@example.com", organization: "Org", subscriptionType: "max", tokenSource: "oauth" },
    claude_code_version: version,
  };
  return {
    query() {
      sdkState.queries += 1;
      return {
        initializationResult: async () => {
          if (failInit) throw new Error("claude did not start");
          return init;
        },
        setModel: async () => {},
        getContextUsage: async () => ({ rawMaxTokens: contextWindow }),
        interrupt: async () => {},
        close: () => {},
        [Symbol.asyncIterator]() {
          return { next: async () => ({ done: true }) };
        },
      };
    },
  };
}

const listedModels = [
  { value: "claude-opus-5", displayName: "Claude Opus 5" },
  { value: "opus", displayName: "Opus", resolvedModel: "claude-opus-5" },
];

async function claudeConnection(name) {
  const created = await db.createProviderConnection({
    provider: "claude", authType: "oauth", accessToken: "seed-token", name,
  });
  await db.updateProviderConnection(created.id, { accessToken: "sk-ant-oat01-x" });
  return db.getProviderConnectionById(created.id);
}

async function storedCatalog(connectionId) {
  const connection = await db.getProviderConnectionById(connectionId);
  return connection.providerSpecificData?.claudeCatalog || null;
}

beforeAll(async () => {
  install = await import("@/lib/claudeAgent/install.js");
  seedInstall();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  probe = await import("../../open-sse/executors/claudeAgent/probe.js");
});

describe("claude model probe", () => {
  it("persists the account's models, account info and version with fetchedAt", async () => {
    const connection = await claudeConnection("Acc A");
    sdkState.sdk = fakeSdk({ models: listedModels });
    const catalog = await probe.probeClaudeModels(connection);
    expect(catalog.models.map((model) => model.id)).toEqual(["claude-opus-5", "opus"]);
    expect(catalog.models.find((model) => model.id === "opus").resolvedModel).toBe("claude-opus-5");
    expect(catalog.models.every((model) => model.contextWindow === 1000000)).toBe(true);
    expect(catalog.account).toMatchObject({ email: "acc@example.com", subscriptionType: "max" });
    expect(catalog.claudeCodeVersion).toBe("2.1.257");
    expect(Date.parse(catalog.fetchedAt)).toBeGreaterThan(0);
    const stored = await storedCatalog(connection.id);
    expect(stored.fetchedAt).toBe(catalog.fetchedAt);
    expect(stored.claudeCodeVersion).toBe("2.1.257");
  });

  it("does not probe again within ten minutes unless forced", async () => {
    const connection = await claudeConnection("Acc B");
    sdkState.sdk = fakeSdk({ models: listedModels });
    const before = sdkState.queries;
    await probe.probeClaudeModels(connection);
    const afterFirst = sdkState.queries;
    expect(afterFirst).toBe(before + 1);
    await probe.probeClaudeModels(connection);
    expect(sdkState.queries).toBe(afterFirst);
    await probe.probeClaudeModels(connection, { force: true });
    expect(sdkState.queries).toBe(afterFirst + 1);
  });

  it("keeps the stored catalog when the probe fails", async () => {
    const connection = await claudeConnection("Acc C");
    sdkState.sdk = fakeSdk({ models: listedModels });
    const first = await probe.probeClaudeModels(connection);
    sdkState.sdk = fakeSdk({ models: listedModels, failInit: true });
    const second = await probe.probeClaudeModels(connection, { force: true });
    expect(second.models).toEqual(first.models);
    expect(second.fetchedAt).toBe(first.fetchedAt);
  });

  it("skips context discovery below the discovering Claude Code version", async () => {
    const connection = await claudeConnection("Acc D");
    sdkState.sdk = fakeSdk({ models: listedModels, version: "2.1.200" });
    const catalog = await probe.probeClaudeModels(connection);
    expect(catalog.models.every((model) => model.contextWindow === undefined)).toBe(true);
  });

  it("does not respawn after a failed probe within ten minutes", async () => {
    const connection = await claudeConnection("Acc G");
    sdkState.sdk = fakeSdk({ models: listedModels, failInit: true });
    await probe.probeClaudeModels(connection);
    const afterFail = sdkState.queries;
    expect(afterFail).toBeGreaterThan(0);
    await probe.probeClaudeModels(connection);
    expect(sdkState.queries).toBe(afterFail);
    await probe.probeClaudeModels(connection, { force: true });
    expect(sdkState.queries).toBe(afterFail + 1);
  });

  it("returns the saved catalog with a busy note when every run slot is taken", async () => {
    const connection = await claudeConnection("Acc H");
    sdkState.sdk = fakeSdk({ models: listedModels });
    const first = await probe.probeClaudeModels(connection);
    const { beginRun, endRun } = await import("../../open-sse/executors/claudeAgent/runSlots.js");
    for (let i = 0; i < 4; i += 1) beginRun(connection.id);
    const skipped = await probe.probeClaudeModels(connection, { force: true });
    for (let i = 0; i < 4; i += 1) endRun(connection.id);
    expect(skipped.probeSkipped).toBe("busy");
    expect(skipped.models).toEqual(first.models);
    const stored = await storedCatalog(connection.id);
    expect(stored.probeSkipped).toBeUndefined();
  });

  it("captureClaudeInit stores the init catalog of a running session", async () => {
    const connection = await claudeConnection("Acc E");
    sdkState.sdk = fakeSdk({ models: listedModels });
    const session = sdkState.sdk.query();
    await probe.captureClaudeInit(session, connection.id);
    const catalog = await storedCatalog(connection.id);
    expect(catalog.models.map((model) => model.id)).toEqual(["claude-opus-5", "opus"]);
  });

  it("captureClaudeInit leaves a fresh unchanged catalog untouched", async () => {
    const connection = await claudeConnection("Acc F");
    sdkState.sdk = fakeSdk({ models: listedModels });
    await probe.probeClaudeModels(connection);
    const before = await storedCatalog(connection.id);
    const session = sdkState.sdk.query();
    await probe.captureClaudeInit(session, connection.id);
    const after = await storedCatalog(connection.id);
    expect(after.fetchedAt).toBe(before.fetchedAt);
  });
});
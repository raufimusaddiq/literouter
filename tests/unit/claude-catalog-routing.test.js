import { beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { useTempDataDirAtLoad } from "#test/tempDataDir";

useTempDataDirAtLoad("claude-routing-");

let install;
let db;
let auth;

function seedInstall() {
  fs.mkdirSync(install.packageRoot(), { recursive: true });
  fs.writeFileSync(
    path.join(install.packageRoot(), "package.json"),
    JSON.stringify({ name: install.CLAUDE_AGENT_PACKAGE, version: install.CLAUDE_AGENT_VERSION }),
  );
  const binary = install.findClaudeBinary({ exists: () => true });
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, "");
}

async function claudeConnection(name, models) {
  const created = await db.createProviderConnection({
    provider: "claude", authType: "oauth", accessToken: "sk-ant-oat01-x", name,
  });
  if (models) {
    await db.updateProviderConnection(created.id, {
      providerSpecificData: { claudeCatalog: { models, fetchedAt: new Date().toISOString() } },
    });
  }
  return db.getProviderConnectionById(created.id);
}

beforeAll(async () => {
  install = await import("@/lib/claudeAgent/install.js");
  seedInstall();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  auth = await import("../../src/sse/services/auth.js");
});

describe("claude catalog routing", () => {
  it("routes a model to the account that lists it, skipping the account that omits it", async () => {
    const lists = await claudeConnection("Lists Opus", [{ id: "claude-opus-5", name: "Claude Opus 5" }]);
    const other = await claudeConnection("Lists Sonnet", [{ id: "claude-sonnet-5", name: "Claude Sonnet 5" }]);
    const credentials = await auth.getProviderCredentials("claude", null, "claude-opus-5");
    expect(credentials.connectionId).toBe(lists.id);
    const skipped = await auth.getProviderCredentials("claude", null, "claude-sonnet-5");
    expect(skipped.connectionId).toBe(other.id);
  });

  it("keeps today's selection when no account lists the model", async () => {
    const connections = await db.getProviderConnections({ provider: "claude" });
    const first = connections.find((c) => c.priority === 1);
    const credentials = await auth.getProviderCredentials("claude", null, "claude-ghost-model");
    expect(credentials.connectionId).toBe(first.id);
  });

  it("does not lock or cool down the skipped account", async () => {
    await auth.getProviderCredentials("claude", null, "claude-opus-5");
    const connections = await db.getProviderConnections({ provider: "claude" });
    const skipped = connections.find((c) => c.priority === 2);
    expect(Object.keys(skipped).filter((key) => key.startsWith("modelLock_"))).toHaveLength(0);
    expect(skipped.testStatus).not.toBe("unavailable");
  });

  it("never skips an account without a catalog", async () => {
    const noCatalog = await claudeConnection("No Catalog", null);
    const listed = await db.getProviderConnections({ provider: "claude" });
    const withCatalog = listed.find((c) => c.providerSpecificData?.claudeCatalog);
    const credentials = await auth.getProviderCredentials("claude", new Set([withCatalog.id]), "claude-opus-5");
    expect(credentials.connectionId).toBe(noCatalog.id);
  });
});
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { vi } from "#test/vi";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let profile;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lr-claude-profile-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  profile = await import("@/lib/claudeAgent/profile.js");
});

afterAll(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

function credentialsFile(dir) {
  return path.join(dir, ".credentials.json");
}

function readCredentials(dir) {
  return JSON.parse(fs.readFileSync(credentialsFile(dir), "utf8"));
}

async function createConnection(name, fields = {}) {
  return db.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    name,
    accessToken: "a1",
    refreshToken: "r1",
    expiresAt: "2026-12-06T00:00:00.000Z",
    scope: "user:inference user:profile",
    ...fields,
  });
}

describe("claude agent profile", () => {
  it("seeds .credentials.json and .claude.json in the shape Claude Code expects", async () => {
    const conn = {
      id: "seed-shape",
      provider: "claude",
      authType: "oauth",
      accessToken: "a1",
      refreshToken: "r1",
      expiresAt: "2026-12-06T00:00:00.000Z",
      scope: "user:inference user:profile",
    };
    const dir = await profile.ensureClaudeProfile(conn);

    expect(dir).toBe(path.join(tempDir, "claude-agent", "profiles", "seed-shape"));
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(credentialsFile(dir)).mode & 0o777).toBe(0o600);

    const seeded = readCredentials(dir);
    expect(seeded.claudeAiOauth.accessToken).toBe("a1");
    expect(seeded.claudeAiOauth.refreshToken).toBe("r1");
    expect(seeded.claudeAiOauth.expiresAt).toBe(Date.parse("2026-12-06T00:00:00.000Z"));
    expect(seeded.claudeAiOauth.scopes).toEqual(["user:inference", "user:profile"]);
    expect("subscriptionType" in seeded.claudeAiOauth).toBe(false);

    expect(JSON.parse(fs.readFileSync(path.join(dir, ".claude.json"), "utf8")).hasCompletedOnboarding).toBe(true);
  });

  it("does not clobber tokens Claude Code already rotated", async () => {
    const conn = await createConnection("rotated", { accessToken: "a1", refreshToken: "r1" });
    await profile.ensureClaudeProfile(conn);

    const dir = profile.profileDir(conn.id);
    const rotated = readCredentials(dir);
    rotated.claudeAiOauth.accessToken = "a2";
    rotated.claudeAiOauth.refreshToken = "r2";
    fs.writeFileSync(credentialsFile(dir), JSON.stringify(rotated));

    await profile.ensureClaudeProfile({ ...conn, accessToken: "a1", refreshToken: "r1" });

    expect(readCredentials(dir).claudeAiOauth.refreshToken).toBe("r2");
  });

  it("keeps the rotated file token across an unrelated DB update and syncs it into the DB", async () => {
    const conn = await createConnection("unrelated-update", { accessToken: "a1", refreshToken: "r1" });
    await profile.ensureClaudeProfile(conn);

    const dir = profile.profileDir(conn.id);
    const rotated = readCredentials(dir);
    rotated.claudeAiOauth.refreshToken = "r2";
    fs.writeFileSync(credentialsFile(dir), JSON.stringify(rotated));

    await db.updateProviderConnection(conn.id, { testStatus: "active" });
    await profile.ensureClaudeProfile(conn);
    expect(readCredentials(dir).claudeAiOauth.refreshToken).toBe("r2");

    await profile.syncProfileCredentials(conn);
    const stored = await db.getProviderConnectionById(conn.id);
    expect(stored.refreshToken).toBe("r2");
  });

  it("reconnect rewrites the stale profile file from the DB", async () => {
    const conn = await createConnection("reconnect", { accessToken: "a1", refreshToken: "r1" });
    await profile.ensureClaudeProfile(conn);

    const dir = profile.profileDir(conn.id);
    const rotated = readCredentials(dir);
    rotated.claudeAiOauth.refreshToken = "r2";
    fs.writeFileSync(credentialsFile(dir), JSON.stringify(rotated));

    await db.updateProviderConnection(conn.id, { accessToken: "a3", refreshToken: "r3" });
    const synced = await profile.syncProfileCredentials(conn);

    expect(readCredentials(dir).claudeAiOauth.refreshToken).toBe("r3");
    expect(synced.refreshToken).toBe("r3");
    const stored = await db.getProviderConnectionById(conn.id);
    expect(stored.refreshToken).toBe("r3");
  });

  it("syncProfileCredentials writes the rotated tokens back to the connection", async () => {
    const conn = await createConnection("sync-back");
    await profile.ensureClaudeProfile(conn);

    const dir = profile.profileDir(conn.id);
    const rotated = readCredentials(dir);
    rotated.claudeAiOauth.accessToken = "a2";
    rotated.claudeAiOauth.refreshToken = "r2";
    rotated.claudeAiOauth.expiresAt = Date.now() + 3600 * 1000;
    fs.writeFileSync(credentialsFile(dir), JSON.stringify(rotated));

    const synced = await profile.syncProfileCredentials(conn);
    expect(synced.accessToken).toBe("a2");
    expect(synced.refreshToken).toBe("r2");

    const stored = await db.getProviderConnectionById(conn.id);
    expect(stored.accessToken).toBe("a2");
    expect(stored.refreshToken).toBe("r2");
    expect(stored.expiresIn).toBeGreaterThan(3500);
  });

  it("claude refresh skips the network when a profile exists and its token is fresh", async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (...args) => {
      fetchCalls += 1;
      return originalFetch(...args);
    };
    try {
      const expiresAt = new Date(Date.now() + 3600 * 1000).toISOString();
      const creds = await profile.ensureClaudeProfile({
        id: "net-skip",
        provider: "claude",
        authType: "oauth",
        accessToken: "a1",
        refreshToken: "r1",
        expiresAt,
      });
      expect(fs.existsSync(credentialsFile(creds))).toBe(true);

      const { getAccessToken } = await import("open-sse/services/tokenRefresh.js");
      const result = await getAccessToken("claude", { connectionId: "net-skip", refreshToken: "r1", accessToken: "a1", expiresAt });

      expect(fetchCalls).toBe(0);
      expect(result.accessToken).toBe("a1");
      expect(result.refreshToken).toBe("r1");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("network refresh receives the synced token, not the consumed one", async () => {
    const conn = await createConnection("net-synced", {
      accessToken: "a1",
      refreshToken: "r1",
      expiresAt: "2027-01-01T00:00:00.000Z",
    });
    await profile.ensureClaudeProfile(conn);

    const dir = profile.profileDir(conn.id);
    const rotated = readCredentials(dir);
    rotated.claudeAiOauth.refreshToken = "r2";
    rotated.claudeAiOauth.expiresAt = Date.now() - 1000;
    fs.writeFileSync(credentialsFile(dir), JSON.stringify(rotated));

    let seen;
    const result = await profile.refreshClaudeToken(conn, async (creds) => {
      seen = creds;
      return { accessToken: "a3", refreshToken: "r3", expiresIn: 3600 };
    });

    expect(seen.refreshToken).toBe("r2");
    expect(result.refreshToken).toBe("r3");
  });

  it("network refresh for a profiled connection writes the new tokens back", async () => {
    const conn = {
      id: "write-back",
      provider: "claude",
      authType: "oauth",
      accessToken: "a1",
      refreshToken: "r1",
      expiresAt: "2026-11-01T00:00:00.000Z",
    };
    await profile.ensureClaudeProfile(conn);

    const result = await profile.refreshClaudeToken(conn, async () => ({ accessToken: "a2", refreshToken: "r2", expiresIn: 3600 }));
    expect(result.refreshToken).toBe("r2");

    const oauth = profile.readProfileCredentials(conn.id);
    expect(oauth.accessToken).toBe("a2");
    expect(oauth.refreshToken).toBe("r2");
    expect(oauth.expiresAt).toBeGreaterThan(Date.now());
  });

  it("skips the network refresh while the profile is busy", async () => {
    const conn = {
      id: "busy-1",
      provider: "claude",
      authType: "oauth",
      accessToken: "a1",
      refreshToken: "r1",
      expiresAt: "2026-11-01T00:00:00.000Z",
    };
    await profile.ensureClaudeProfile(conn);
    profile.markClaudeProfileBusy(conn.id, 1);
    expect(profile.isClaudeProfileBusy(conn.id)).toBe(true);

    let networkCalls = 0;
    const result = await profile.refreshClaudeToken(conn, async () => {
      networkCalls += 1;
      return { accessToken: "a2", refreshToken: "r2" };
    });

    expect(networkCalls).toBe(0);
    expect(result.refreshToken).toBe("r1");

    profile.markClaudeProfileBusy(conn.id, -1);
    expect(profile.isClaudeProfileBusy(conn.id)).toBe(false);
  });

  it("leaves a setup-token connection unrefreshed", async () => {
    const conn = {
      id: "setup-token-1",
      provider: "claude",
      authType: "oauth",
      accessToken: "sk-ant-oat01-x",
      providerSpecificData: { claudeLoginMethod: "setup-token" },
    };
    let networkCalls = 0;
    const result = await profile.refreshClaudeToken(conn, async () => {
      networkCalls += 1;
      return { accessToken: "fresh" };
    });
    expect(networkCalls).toBe(0);
    expect(result).toBe(conn);
  });

  it("seeds no refresh credentials for a setup-token connection", async () => {
    const conn = {
      id: "setup-token-2",
      provider: "claude",
      authType: "oauth",
      accessToken: "sk-ant-oat01-x",
      providerSpecificData: { claudeLoginMethod: "setup-token" },
    };
    const dir = await profile.ensureClaudeProfile(conn);
    expect(fs.existsSync(credentialsFile(dir))).toBe(false);
  });

  it("deleting claude connections removes their profile folders", async () => {
    const single = await createConnection("delete-me");
    const bulk = await createConnection("delete-bulk");
    const singleDir = profile.profileDir(single.id);
    const bulkDir = profile.profileDir(bulk.id);
    await profile.ensureClaudeProfile(single);
    await profile.ensureClaudeProfile(bulk);
    expect(fs.existsSync(singleDir)).toBe(true);

    await db.deleteProviderConnection(single.id);
    expect(fs.existsSync(singleDir)).toBe(false);

    await db.deleteProviderConnectionsByProvider("claude");
    expect(fs.existsSync(bulkDir)).toBe(false);
  });
});
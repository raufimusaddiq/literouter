import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "@/lib/dataDir.js";
import { getProviderConnectionById, updateProviderConnection } from "@/lib/db/index.js";

export const CLAUDE_AGENT_DIR = path.join(DATA_DIR, "claude-agent");

export function profileDir(connectionId) {
  return path.join(CLAUDE_AGENT_DIR, "profiles", String(connectionId));
}

function connectionIdOf(connection) {
  return connection?.id || connection?.connectionId || null;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writePrivateJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
  fs.chmodSync(file, 0o600);
}

function expiresAtMs(connection) {
  const parsed = Date.parse(connection?.expiresAt || "");
  if (Number.isFinite(parsed)) return parsed;
  if (connection?.expiresIn) return Date.now() + connection.expiresIn * 1000;
  return null;
}

function buildSeed(connection) {
  const oauth = {
    accessToken: connection?.accessToken,
    refreshToken: connection?.refreshToken,
    expiresAt: expiresAtMs(connection),
    scopes: String(connection?.scope || "").split(/\s+/).filter(Boolean),
  };
  if (connection?.subscriptionType) oauth.subscriptionType = connection.subscriptionType;
  return { claudeAiOauth: oauth };
}

function shouldSeed(file, connection) {
  const existing = readJson(file)?.claudeAiOauth;
  if (!existing?.refreshToken) return true;
  if (existing.refreshToken === connection?.refreshToken) return false;
  const dbMs = Date.parse(connection?.lastRefreshAt || connection?.updatedAt || "");
  if (!Number.isFinite(dbMs)) return false;
  return fs.statSync(file).mtimeMs < dbMs;
}

export async function ensureClaudeProfile(connection) {
  const id = connectionIdOf(connection);
  const stored = id ? await getProviderConnectionById(id).catch(() => null) : null;
  const conn = stored || connection || {};
  const dir = profileDir(id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);

  const credentialsFile = path.join(dir, ".credentials.json");
  if (conn.refreshToken && shouldSeed(credentialsFile, conn)) {
    writePrivateJson(credentialsFile, buildSeed(conn));
  }

  const claudeJson = path.join(dir, ".claude.json");
  if (!fs.existsSync(claudeJson)) writePrivateJson(claudeJson, { hasCompletedOnboarding: true });

  return dir;
}

export function readProfileCredentials(connectionId) {
  return readJson(path.join(profileDir(connectionId), ".credentials.json"))?.claudeAiOauth || null;
}

function toSyncedCredentials(oauth) {
  return {
    accessToken: oauth.accessToken,
    refreshToken: oauth.refreshToken,
    expiresAt: oauth.expiresAt ? new Date(oauth.expiresAt).toISOString() : undefined,
  };
}

export async function syncProfileCredentials(connection) {
  const id = connectionIdOf(connection);
  if (!id) return null;
  const oauth = readProfileCredentials(id);
  if (!oauth?.accessToken || !oauth?.refreshToken) return null;

  const changed = connection?.accessToken !== oauth.accessToken || connection?.refreshToken !== oauth.refreshToken;
  if (!changed) return toSyncedCredentials(oauth);

  const file = path.join(profileDir(id), ".credentials.json");
  const fileMs = fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0;
  const dbMs = Date.parse(connection?.lastRefreshAt || connection?.updatedAt || "");
  if (Number.isFinite(dbMs) && fileMs < dbMs) return toSyncedCredentials(oauth);

  await updateProviderConnection(id, {
    accessToken: oauth.accessToken,
    refreshToken: oauth.refreshToken,
    ...(oauth.expiresAt
      ? {
          expiresAt: new Date(oauth.expiresAt).toISOString(),
          expiresIn: Math.max(1, Math.floor((oauth.expiresAt - Date.now()) / 1000)),
        }
      : {}),
    lastRefreshAt: new Date().toISOString(),
  });

  return toSyncedCredentials(oauth);
}

export async function refreshClaudeViaProfile(connection) {
  const id = connectionIdOf(connection);
  if (!id || !connection?.refreshToken) return null;
  await ensureClaudeProfile(connection);
  return syncProfileCredentials(connection);
}

export function removeClaudeProfile(connectionId) {
  fs.rmSync(profileDir(connectionId), { recursive: true, force: true });
}
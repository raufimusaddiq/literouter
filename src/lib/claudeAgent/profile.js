import fs from "node:fs";
import path from "node:path";
import { CLAUDE_AGENT_DIR, isClaudeSetupTokenConnection } from "@/lib/claudeAgent/install.js";
import { getProviderConnectionById, updateProviderConnection } from "@/lib/db/index.js";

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
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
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

export async function ensureClaudeProfile(connection) {
  const id = connectionIdOf(connection);
  const stored = id ? await getProviderConnectionById(id).catch(() => null) : null;
  const conn = stored || connection || {};
  const dir = profileDir(id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);

  const credentialsFile = path.join(dir, ".credentials.json");
  const onDisk = readJson(credentialsFile)?.claudeAiOauth;
  const blanked = onDisk && !onDisk.accessToken && !onDisk.refreshToken && conn.refreshToken !== readSyncMarker(dir);
  if (conn.refreshToken && (!fs.existsSync(credentialsFile) || blanked)) {
    writePrivateJson(credentialsFile, buildSeed(conn));
    writeSyncMarker(dir, conn.refreshToken);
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

function syncMarkerFile(dir) {
  return path.join(dir, ".literouter-sync.json");
}

function readSyncMarker(dir) {
  return readJson(syncMarkerFile(dir))?.refreshToken || null;
}

function writeSyncMarker(dir, refreshToken) {
  writePrivateJson(syncMarkerFile(dir), { refreshToken });
}

export function clearProfileSyncMarker(connectionId) {
  fs.rmSync(syncMarkerFile(profileDir(connectionId)), { force: true });
}

export function clearProfileCredentials(connectionId) {
  fs.rmSync(path.join(profileDir(connectionId), ".credentials.json"), { force: true });
  clearProfileSyncMarker(connectionId);
}

export async function syncProfileCredentials(connection) {
  const id = connectionIdOf(connection);
  if (!id) return null;
  const oauth = readProfileCredentials(id);
  if (!oauth?.accessToken || !oauth?.refreshToken) return null;

  const dir = profileDir(id);
  const stored = await getProviderConnectionById(id).catch(() => null);
  const dbConn = stored || connection;
  const dbRefresh = dbConn?.refreshToken;
  const marker = readSyncMarker(dir);

  const fileWins = oauth.refreshToken === dbRefresh || !marker || marker === dbRefresh;
  if (fileWins) {
    if (oauth.refreshToken !== dbRefresh) {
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
    }
    writeSyncMarker(dir, oauth.refreshToken);
    return toSyncedCredentials(oauth);
  }

  const seed = buildSeed(dbConn);
  writePrivateJson(path.join(dir, ".credentials.json"), seed);
  writeSyncMarker(dir, seed.claudeAiOauth.refreshToken);
  return toSyncedCredentials(seed.claudeAiOauth);
}

function writeProfileCredentials(connectionId, refreshed) {
  const dir = profileDir(connectionId);
  const file = path.join(dir, ".credentials.json");
  const data = readJson(file);
  if (!data?.claudeAiOauth) return;
  const oauth = data.claudeAiOauth;
  if (refreshed.accessToken) oauth.accessToken = refreshed.accessToken;
  if (refreshed.refreshToken) oauth.refreshToken = refreshed.refreshToken;
  const expiresAtMs = Number.isFinite(Date.parse(refreshed.expiresAt || ""))
    ? Date.parse(refreshed.expiresAt)
    : refreshed.expiresIn
      ? Date.now() + refreshed.expiresIn * 1000
      : null;
  if (expiresAtMs) oauth.expiresAt = expiresAtMs;
  writePrivateJson(file, data);
  writeSyncMarker(dir, oauth.refreshToken);
}

function tokenNeedsRefresh(credentials) {
  const ms = Date.parse(credentials?.expiresAt || "");
  return !Number.isFinite(ms) || ms <= Date.now();
}

const profileBusyCounts = new Map();

export function markClaudeProfileBusy(connectionId, delta) {
  const id = String(connectionId);
  const next = (profileBusyCounts.get(id) || 0) + delta;
  if (next > 0) profileBusyCounts.set(id, next);
  else profileBusyCounts.delete(id);
}

export function isClaudeProfileBusy(connectionId) {
  return (profileBusyCounts.get(String(connectionId)) || 0) > 0;
}

export async function refreshClaudeToken(connection, networkRefresh) {
  if (isClaudeSetupTokenConnection(connection)) return connection;
  const id = connectionIdOf(connection);
  if (!id || !connection?.refreshToken) return networkRefresh ? networkRefresh(connection) : null;
  if (!isClaudeProfileBusy(id)) await ensureClaudeProfile(connection);
  const synced = await syncProfileCredentials(connection);
  if (synced && !tokenNeedsRefresh(synced)) return synced;
  if (isClaudeProfileBusy(id)) return synced || null;
  const result = await networkRefresh?.(synced || connection);
  if (result) writeProfileCredentials(id, result);
  return result || synced || null;
}

export function removeClaudeProfile(connectionId) {
  fs.rmSync(profileDir(connectionId), { recursive: true, force: true });
}
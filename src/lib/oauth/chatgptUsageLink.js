import { getProviderConnectionById, mutateProviderConnection } from "@/lib/db/index.js";

function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

async function loadChatgptConnection(connectionId) {
  const id = typeof connectionId === "string" ? connectionId.trim() : "";
  if (!id) throw new Error("Usage link target is missing");
  const connection = await getProviderConnectionById(id);
  if (!connection || connection.provider !== "chatgpt") {
    throw new Error("Usage links attach to an existing ChatGPT Plan connection");
  }
  return connection;
}

export async function applyUsageLink(connectionId, tokens = {}) {
  const connection = await loadChatgptConnection(connectionId);
  const targetEmail = normalizeEmail(connection.email);
  if (!targetEmail) {
    throw new Error("ChatGPT Plan connection has no email; sign in to ChatGPT Plan again before linking usage");
  }
  const linkEmail = normalizeEmail(tokens.email);
  if (linkEmail !== targetEmail) {
    throw new Error(
      `Codex sign-in account ${tokens.email || "(no email)"} does not match this ChatGPT Plan account ${connection.email}`,
    );
  }
  if (typeof tokens.accessToken !== "string" || !tokens.accessToken) {
    throw new Error("Usage link sign-in returned no access token");
  }

  const usageLink = {
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken || null,
    idToken: tokens.idToken || null,
    expiresAt: tokens.expiresIn
      ? new Date(Date.now() + tokens.expiresIn * 1000).toISOString()
      : null,
    accountId: tokens.accountId || null,
    email: connection.email,
    linkedAt: new Date().toISOString(),
    status: "active",
  };

  const updated = await mutateProviderConnection(connection.id, () => ({ usageLink }));
  if (!updated) throw new Error("ChatGPT Plan connection disappeared during usage link");
  return updated;
}

export async function unlinkUsage(connectionId) {
  const connection = await loadChatgptConnection(connectionId);
  const updated = await mutateProviderConnection(connection.id, () => ({ usageLink: null }));
  if (!updated) throw new Error("ChatGPT Plan connection disappeared during usage unlink");
  return updated;
}

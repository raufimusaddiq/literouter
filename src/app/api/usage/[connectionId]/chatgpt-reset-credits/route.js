import "open-sse/index.js";

import { getProviderConnectionById, updateProviderConnection } from "@/lib/localDb";
import { buildClearModelLocksUpdate } from "open-sse/services/accountFallback.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { consumeChatgptResetCredit, listChatgptResetCredits } from "open-sse/services/usage/chatgpt.js";

const LINK_REQUIRED =
  "Link usage first: add a Codex sign-in to this ChatGPT Plan connection from its quota card, then retry.";

const FAILURE_MESSAGES = {
  expired: "Usage link expired or rejected; relink.",
  unavailable: "Usage link refresh failed; try again.",
};

function failure(result, extra = {}) {
  const status = result.error === "expired"
    ? 400
    : result.status >= 400 && result.status < 500 ? result.status : 502;
  return Response.json({ error: FAILURE_MESSAGES[result.error] || result.message, ...extra }, { status });
}

async function getResetConnection(connectionId) {
  const connection = await getProviderConnectionById(connectionId);
  if (!connection) {
    return { response: Response.json({ error: "Connection not found" }, { status: 404 }) };
  }
  if (connection.provider !== "chatgpt") {
    return { response: Response.json({ error: "Reset credits are only available for ChatGPT Plan connections." }, { status: 400 }) };
  }
  const link = connection.usageLink;
  if (!link || !link.accessToken || link.status === "expired") {
    return { response: Response.json({ error: LINK_REQUIRED }, { status: 400 }) };
  }

  const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData);
  connection.proxyOptions = {
    connectionProxyEnabled: proxyConfig.connectionProxyEnabled === true,
    connectionProxyUrl: proxyConfig.connectionProxyUrl || "",
    connectionNoProxy: proxyConfig.connectionNoProxy || "",
    vercelRelayUrl: proxyConfig.vercelRelayUrl || "",
    strictProxy: false,
  };
  return { connection };
}

async function clearLocalLocks(connection) {
  try {
    await updateProviderConnection(connection.id, {
      testStatus: "active",
      planLimitHitAt: null,
      ...buildClearModelLocksUpdate(connection),
    });
  } catch (error) {
    console.warn(`[ChatGPT Reset Credits] failed to clear local locks: ${error.message}`);
  }
}

export async function GET(_request, { params }) {
  try {
    const { connectionId } = await params;
    const resolved = await getResetConnection(connectionId);
    if (resolved.response) return resolved.response;

    const result = await listChatgptResetCredits(resolved.connection);
    if (result.error) return failure(result);
    return Response.json({ availableCount: result.availableCount, credits: result.credits });
  } catch (error) {
    console.warn(`[ChatGPT Reset Credits] ${error.message}`);
    return Response.json({ error: error.message }, { status: 500 });
  }
}

const REDEEM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request, { params }) {
  try {
    const { connectionId } = await params;
    const resolved = await getResetConnection(connectionId);
    if (resolved.response) return resolved.response;

    const connection = resolved.connection;
    const body = await request.json().catch(() => null);
    const redeemRequestId = typeof body?.redeemRequestId === "string" ? body.redeemRequestId.trim() : "";
    if (!REDEEM_ID.test(redeemRequestId)) {
      return Response.json({ error: "A redeemRequestId UUID is required; the dashboard reuses it when retrying an unconfirmed reset." }, { status: 400 });
    }
    const result = await consumeChatgptResetCredit(connection, redeemRequestId);
    if (result.error) return failure(result);

    if (result.ok) {
      await clearLocalLocks(connection);
      return Response.json({
        code: result.code,
        reset: true,
        windows_reset: result.windowsReset,
        redeemRequestId,
      });
    }

    if (result.noCredit) {
      return Response.json({
        code: "no_credit",
        reset: false,
        windows_reset: result.windowsReset,
        message: "No reset credits available.",
      }, { status: 409 });
    }

    return failure(
      { status: result.status, message: result.message || "Reset credit consume returned an unexpected response." },
      { code: result.code || "unknown_response", reset: false, windows_reset: result.windowsReset },
    );
  } catch (error) {
    console.warn(`[ChatGPT Reset Credits] ${error.message}`);
    return Response.json({ error: error.message }, { status: 500 });
  }
}

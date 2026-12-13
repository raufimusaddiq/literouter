import crypto from "crypto";
import { json } from "@/server/http.js";
import {
  getProvider,
  generateAuthData,
  exchangeTokens,
  requestDeviceCode,
  pollForToken
} from "@/lib/oauth/providers";
import { createProviderConnection, getProviderConnectionById, updateProviderConnection } from "@/models";
import { isLegacyAccessTokenProvider, createLegacyAccessTokenConnection } from "@/lib/oauth/accessTokenConnection";
import { getAuthorizationAttempt } from "@/lib/oauth/authorizationAttempts";
import { parseGitLabBaseUrl } from "@/shared/utils/gitlabBaseUrl";
import { readDesktopPassToken } from "open-sse/shared/mimoAccount.js";
import {
  startChatgptProxy,
  stopChatgptProxy,
  registerChatgptSession,
  getChatgptSessionStatus,
  clearChatgptSession,
  startChatgptUsageProxy,
  stopChatgptUsageProxy,
  registerChatgptUsageSession,
  getChatgptUsageSessionStatus,
  clearChatgptUsageSession,
  startXaiProxy,
  stopXaiProxy,
  registerXaiSession,
  getXaiSessionStatus,
  clearXaiSession,
  startZedProxy,
  stopZedProxy,
  registerZedSession,
  getZedSessionStatus,
  clearZedSession,
  startXiaomiMimoProxy,
  stopXiaomiMimoProxy,
  registerXiaomiMimoSession,
  getXiaomiMimoSessionStatus,
  clearXiaomiMimoSession,
} from "@/lib/oauth/utils/server";
import { ZED_HOSTED_CONFIG } from "@/lib/oauth/constants/oauth";
import { applyUsageLink, unlinkUsage } from "@/lib/oauth/chatgptUsageLink";

async function completeXaiManualCode(code, state) {
  const session = state ? getXaiSessionStatus(state) : null;
  if (!session) {
    throw new Error("xAI OAuth session not found; restart the login flow and paste the code again");
  }
  if (!code) throw new Error("Missing xAI authorization code");

  try {
    const tokenData = await exchangeTokens(
      "xai",
      code,
      session.redirectUri,
      session.codeVerifier,
      state
    );
    const connection = await createProviderConnection({
      provider: "xai",
      authType: "oauth",
      ...tokenData,
      expiresAt: tokenData.expiresIn
        ? new Date(Date.now() + tokenData.expiresIn * 1000).toISOString()
        : null,
      testStatus: "active",
    });
    clearXaiSession(state);
    stopXaiProxy();
    return {
      id: connection.id,
      provider: connection.provider,
      email: connection.email,
      displayName: connection.displayName,
    };
  } catch (err) {
    clearXaiSession(state);
    stopXaiProxy();
    throw err;
  }
}

async function saveOAuthConnection(provider, data, reconnectConnectionId) {
  if (!reconnectConnectionId) return createProviderConnection(data);
  const existing = await getProviderConnectionById(String(reconnectConnectionId));
  if (!existing || existing.provider !== provider) {
    const err = new Error("Connection to reconnect not found for this provider");
    err.code = "RECONNECT_NOT_FOUND";
    throw err;
  }
  const { name, priority, isActive, providerSpecificData, expiresAt, ...tokenFields } = data;
  const fresh = Object.fromEntries(Object.entries(tokenFields).filter(([, v]) => v != null));
  return updateProviderConnection(existing.id, {
    ...fresh,
    expiresAt,
    ...(providerSpecificData
      ? { providerSpecificData: { ...(existing.providerSpecificData || {}), ...providerSpecificData } }
      : {}),
  });
}

export async function GET(request, { params }) {
  try {
    const { provider, action } = await params;
    const { searchParams } = new URL(request.url);

    if (action === "authorize") {
      if (provider === "xiaomi-mimo") {
        const { generateKeyPair, buildAuthorizeUrl, getKeyName } = await import("@/lib/oauth/providers/xiaomi-mimo");
        const { publicKey, privateKeyDer } = generateKeyPair();
        const state = searchParams.get("state") || crypto.randomUUID();

        const proxyResult = await startXiaomiMimoProxy();
        if (!proxyResult.success) {
          return json({ error: `Failed to start callback server: ${proxyResult.reason}` }, { status: 500 });
        }

        registerXiaomiMimoSession({ state, privateKeyDer });

        const redirectUri = proxyResult.callbackUrl;
        const authorizeUrl = buildAuthorizeUrl(publicKey, redirectUri, getKeyName());

        return json({
          state,
          authorizeUrl,
          redirectUri,
          port: proxyResult.port,
        });
      }

      const redirectUri = searchParams.get("redirect_uri") || "http://localhost:8080/callback";
      const reservedParams = new Set(["redirect_uri"]);
      const meta = {};
      searchParams.forEach((value, key) => { if (!reservedParams.has(key)) meta[key] = value; });
      if (provider === "zed") {
        try { const p = new URL(redirectUri).port; if (p) meta.nativeAppPort = p; } catch {}
      }
      if (provider === "gitlab" && meta.baseUrl && !parseGitLabBaseUrl(meta.baseUrl)) {
        return json({ error: "GitLab base URL must be an http(s) URL" }, { status: 400 });
      }
      const authData = await generateAuthData(provider, redirectUri, Object.keys(meta).length ? meta : undefined);
      return json(authData);
    }

    if (action === "start-proxy") {
      if (provider === "zed") {
        const result = await startZedProxy(searchParams.get("native_app_port") || ZED_HOSTED_CONFIG.defaultNativeAppPort);
        return json(result);
      }
      if (provider === "xiaomi-mimo") {
        const result = await startXiaomiMimoProxy();
        return json(result);
      }
      if (!["chatgpt", "chatgpt-usage", "xai"].includes(provider)) {
        return json({ error: "Proxy only supported for chatgpt/chatgpt-usage/xai" }, { status: 400 });
      }
      const state = searchParams.get("state");
      const appPort = searchParams.get("app_port");
      if (!appPort) {
        return json({ error: "Missing app_port" }, { status: 400 });
      }
      if (provider === "chatgpt") {
        if (!state) return json({ error: "Missing state" }, { status: 400 });
        const attempt = getAuthorizationAttempt("chatgpt", state);
        if (!attempt) {
          return json({ error: "ChatGPT sign-in attempt is missing, expired or already used" }, { status: 400 });
        }
        const result = await startChatgptProxy(Number(appPort));
        const serverSide = result.success
          ? registerChatgptSession({
              state,
              redirectUri: attempt.redirectUri,
              reconnectConnectionId: attempt.reconnectConnectionId,
            })
          : false;
        return json({ ...result, serverSide });
      }
      if (provider === "chatgpt-usage") {
        if (!state) return json({ error: "Missing state" }, { status: 400 });
        const attempt = getAuthorizationAttempt("chatgpt-usage", state);
        if (!attempt) {
          return json({ error: "Usage link sign-in attempt is missing, expired or already used" }, { status: 400 });
        }
        const result = await startChatgptUsageProxy(Number(appPort));
        const serverSide = result.success
          ? registerChatgptUsageSession({
              state,
              redirectUri: attempt.redirectUri,
              reconnectConnectionId: attempt.reconnectConnectionId,
            })
          : false;
        return json({ ...result, serverSide });
      }
      const codeVerifier = searchParams.get("code_verifier");
      const redirectUri = searchParams.get("redirect_uri");
      const result = await startXaiProxy(Number(appPort));
      let serverSide = false;
      if (result.success && state && codeVerifier && redirectUri) {
        serverSide = registerXaiSession({ state, codeVerifier, redirectUri });
      }
      return json({ ...result, serverSide });
    }

    if (action === "poll-status") {
      const state = searchParams.get("state");
      if (!state) {
        return json({ error: "Missing state" }, { status: 400 });
      }
      let session;
      if (provider === "zed") session = getZedSessionStatus(state);
      else if (provider === "xai") session = getXaiSessionStatus(state);
      else if (provider === "chatgpt") session = getChatgptSessionStatus(state);
      else if (provider === "chatgpt-usage") session = getChatgptUsageSessionStatus(state);
      else if (provider === "xiaomi-mimo") session = getXiaomiMimoSessionStatus(state);
      else return json({ error: "Poll only supported for chatgpt/xai/zed/xiaomi-mimo" }, { status: 400 });
      if (!session) return json({ status: "unknown" });
      if (session.status === "done" || session.status === "error") {
        const payload = { ...session };
        if (provider === "xiaomi-mimo") {
          if (session.status === "error") {
            clearXiaomiMimoSession(state);
            stopXiaomiMimoProxy();
          }
          return json(payload);
        }
        if (provider === "zed") clearZedSession(state);
        else if (provider === "xai") clearXaiSession(state);
        else if (provider === "chatgpt-usage") clearChatgptUsageSession(state);
        else clearChatgptSession(state);
        return json(payload);
      }
      return json({ status: session.status });
    }

    if (action === "stop-proxy") {
      if (provider === "zed") stopZedProxy();
      else if (provider === "xai") stopXaiProxy();
      else if (provider === "chatgpt") stopChatgptProxy();
      else if (provider === "chatgpt-usage") stopChatgptUsageProxy();
      else if (provider === "xiaomi-mimo") stopXiaomiMimoProxy();
      else return json({ error: "Proxy only supported for chatgpt/xai" }, { status: 400 });
      return json({ success: true });
    }

    if (action === "device-code") {
      const providerData = getProvider(provider);
      if (providerData.flowType !== "device_code") {
        return json({ error: "Provider does not support device code flow" }, { status: 400 });
      }

      const authData = await generateAuthData(provider, null);
      const startUrl = searchParams.get("start_url");
      const region = searchParams.get("region");
      const authMethod = searchParams.get("auth_method");
      const deviceOptions = provider === "kiro"
        ? {
            ...(startUrl ? { startUrl } : {}),
            ...(region ? { region } : {}),
            ...(authMethod ? { authMethod } : {}),
          }
        : undefined;
      
      const noPkceDeviceProviders = [
        "github",
        "kiro",
        "kimi",
        "kimi-coding",
        "kilocode",
        "codebuddy-cn",
        "codebuddy-intl",
        "qoder",
        "grok-cli",
        "opencode-go",
      ];
      let deviceData;
      if (noPkceDeviceProviders.includes(provider)) {
        deviceData = await requestDeviceCode(provider, undefined, deviceOptions);
      } else {
        deviceData = await requestDeviceCode(provider, authData.codeChallenge, deviceOptions);
      }

      return json({
        ...deviceData,
        codeVerifier: deviceData.codeVerifier || authData.codeVerifier,
      });
    }

    return json({ error: "Unknown action" }, { status: 400 });
  } catch (error) {
    console.log("OAuth GET error:", error);
    return json({ error: error.message }, { status: 500 });
  }
}

export async function POST(request, { params }) {
  try {
    const { provider, action } = await params;
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "Invalid or empty request body" }, { status: 400 });
    }

    if (action === "register-session") {
      const searchParams = new URL(request.url).searchParams;
      const state = searchParams.get("state") || body?.state;
      if (!state) return json({ error: "Missing state" }, { status: 400 });
      let ok = false;
      if (provider === "zed") ok = registerZedSession({ state, codeVerifier: body?.codeVerifier, systemId: body?.systemId });
      else return json({ error: "register-session only supported for zed" }, { status: 400 });
      return json({ success: ok });
    }

    if (action === "exchange") {
      const { code, redirectUri, codeVerifier, state, meta, systemId, reconnectConnectionId } = body;

      if (provider === "xiaomi-mimo") {
        if (!state) {
          return json({ error: "Missing state" }, { status: 400 });
        }
        const session = getXiaomiMimoSessionStatus(state);
        if (!session || session.status !== "done" || !session.result) {
          return json(
            { error: session?.error || "OAuth session not completed. Please restart the login flow." },
            { status: 400 },
          );
        }
        const { uid, accessToken, baseUrl } = session.result;

        let passToken = null;
        try {
          passToken = await readDesktopPassToken();
        } catch {
        }

        try {
          const connection = await createProviderConnection({
            provider: "xiaomi-mimo",
            authType: "oauth",
            accessToken,
            refreshToken: null,
            expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
            email: uid ? `${uid}@xiaomi` : null,
            displayName: uid ? `Xiaomi ${uid}` : "Xiaomi MiMo",
            providerSpecificData: {
              uid: uid || null,
              baseUrl: baseUrl || "https://api.xiaomimimo.com/v1",
              authMethod: "oauth",
              mimoPassToken: passToken?.passToken || null,
              mimoUserId: passToken?.userId || null,
              mimoCUserId: passToken?.cUserId || null,
            },
            testStatus: "active",
          });
          clearXiaomiMimoSession(state);
          stopXiaomiMimoProxy();
          return json({
            success: true,
            connection: {
              id: connection.id,
              provider: connection.provider,
              email: connection.email,
              displayName: connection.displayName,
            },
          });
        } catch (err) {
          clearXiaomiMimoSession(state);
          stopXiaomiMimoProxy();
          return json({ error: err.message }, { status: 500 });
        }
      }

      if (code && code.startsWith("eyJ") && code.includes(".")) {
        if (!isLegacyAccessTokenProvider(provider)) {
          return json({ error: "Bare access tokens are only supported for the legacy OpenAI provider" }, { status: 400 });
        }
        const connection = await createLegacyAccessTokenConnection(provider, code);
        return json({
          success: true,
          connection: {
            id: connection.id,
            provider: connection.provider,
            email: connection.email,
            displayName: connection.displayName,
          }
        });
      }

      const noPkceExchangeProviders = ["cline", "clinepass", "kimchi"];
      if (!code) {
        return json({ error: "Missing required fields" }, { status: 400 });
      }
      if (provider === "chatgpt" || provider === "chatgpt-usage") {
        if (!state || !String(state).trim()) {
          return json({ error: "Missing state" }, { status: 400 });
        }
      } else if (!redirectUri || (!codeVerifier && !noPkceExchangeProviders.includes(provider))) {
        return json({ error: "Missing required fields" }, { status: 400 });
      }

      const tokenData = await exchangeTokens(provider, code, redirectUri, codeVerifier, state, {
        ...(meta || {}),
        ...(systemId ? { systemId } : {}),
        ...(provider === "chatgpt" && reconnectConnectionId ? { reconnectConnectionId } : {}),
      });

      if (provider === "chatgpt-usage") {
        const { reconnectConnectionId: targetConnectionId, ...linkTokens } = tokenData;
        await applyUsageLink(targetConnectionId, linkTokens);
        return json({ success: true, connection: { id: targetConnectionId, provider: "chatgpt", usageLinked: true } });
      }

      const {
        reconnectConnectionId: attemptReconnectConnectionId,
        ...connectionData
      } = tokenData;
      const targetReconnectConnectionId = provider === "chatgpt"
        ? (attemptReconnectConnectionId || reconnectConnectionId)
        : reconnectConnectionId;

      const connection = await saveOAuthConnection(provider, {
        provider,
        authType: "oauth",
        ...connectionData,
        expiresAt: connectionData.expiresIn
          ? new Date(Date.now() + connectionData.expiresIn * 1000).toISOString()
          : null,
        testStatus: "active",
      }, targetReconnectConnectionId);

      return json({ 
        success: true, 
        connection: {
          id: connection.id,
          provider: connection.provider,
          email: connection.email,
          displayName: connection.displayName,
        }
      });
    }

    if (action === "poll") {
      const { deviceCode, codeVerifier, extraData, reconnectConnectionId } = body;

      if (!deviceCode) {
        return json({ error: "Missing device code" }, { status: 400 });
      }

      const noPkceProviders = ["github", "kimi", "kimi-coding", "kilocode", "codebuddy-cn", "codebuddy-intl", "opencode-go"];
      let result;
      if (noPkceProviders.includes(provider)) {
        result = await pollForToken(provider, deviceCode, null, extraData);
      } else if (provider === "kiro") {
        result = await pollForToken(provider, deviceCode, null, extraData);
      } else if (provider === "qoder") {
        if (!codeVerifier) {
          return json({ error: "Missing code verifier" }, { status: 400 });
        }
        result = await pollForToken(provider, deviceCode, codeVerifier, extraData);
      } else {
        if (!codeVerifier) {
          return json({ error: "Missing code verifier" }, { status: 400 });
        }
        result = await pollForToken(provider, deviceCode, codeVerifier);
      }

      if (result.success) {
        const providerId = provider === "kimi-coding" ? "kimi" : provider;
        const connection = await saveOAuthConnection(providerId, {
          provider: providerId,
          authType: "oauth",
          ...result.tokens,
          expiresAt: result.tokens.expiresIn 
            ? new Date(Date.now() + result.tokens.expiresIn * 1000).toISOString() 
            : null,
          testStatus: "active",
        }, reconnectConnectionId);

        return json({ 
          success: true, 
          connection: {
            id: connection.id,
            provider: connection.provider,
          }
        });
      }

      const isPending = result.pending || result.error === "authorization_pending" || result.error === "slow_down";
      
      return json({
        success: false,
        error: result.error,
        errorDescription: result.errorDescription,
        pending: isPending,
      });
    }

    if (action === "unlink") {
      if (provider !== "chatgpt-usage") {
        return json({ error: "Unlink is only supported for the ChatGPT usage link" }, { status: 400 });
      }
      const connectionId = typeof body?.connectionId === "string" ? body.connectionId.trim() : "";
      if (!connectionId) return json({ error: "Missing connectionId" }, { status: 400 });
      const connection = await unlinkUsage(connectionId);
      return json({ success: true, connection: { id: connection.id, provider: connection.provider, usageLinked: false } });
    }

    if (action === "manual-code") {
      if (provider !== "xai") {
        return json({ error: "Manual code only supported for xai" }, { status: 400 });
      }
      const { code, state } = body;
      const connection = await completeXaiManualCode(String(code || "").trim(), String(state || "").trim());
      return json({ success: true, connection });
    }

    return json({ error: "Unknown action" }, { status: 400 });
  } catch (error) {
    console.log("OAuth POST error:", error?.message || "unknown error");
    return json({ error: error.message }, { status: error.code === "RECONNECT_NOT_FOUND" ? 404 : 500 });
  }
}

import http from "http";
import { URL } from "url";
import { CHATGPT_CONFIG, CHATGPT_USAGE_CONFIG, ZED_HOSTED_CONFIG } from "../constants/oauth.js";
import { decryptCallback } from "../providers/xiaomi-mimo.js";
import { createProviderConnection } from "@/models";
import { applyUsageLink } from "../chatgptUsageLink.js";

const ATTEMPT_PROXY_PROVIDERS = new Set(["chatgpt", "chatgpt-usage"]);

function isLoopbackOrigin(origin) {
  if (!origin) return true;
  return /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin);
}


export function startLocalServer(onCallback, fixedPort = null) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, `http://localhost`);

      if (url.pathname === "/callback" || url.pathname === "/auth/callback") {
        const params = Object.fromEntries(url.searchParams);

        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Authentication Successful</title>
  <style>
    body { font-family: system-ui; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; background: #f5f5f5; }
    .container { text-align: center; padding: 2rem; background: white; border-radius: 8px; box-shadow: 0 2px 10px rgba(0,0,0,0.1); }
    .success { color: #22c55e; font-size: 3rem; }
    h1 { margin: 1rem 0; }
    p { color: #666; }
    #countdown { font-weight: bold; }
  </style>
</head>
<body>
  <div class="container">
    <div class="success">&#10003;</div>
    <h1>Authentication Successful</h1>
    <p id="message">Closing in <span id="countdown">3</span> seconds...</p>
  </div>
  <script>
    let count = 3;
    const countdown = document.getElementById("countdown");
    const message = document.getElementById("message");
    const timer = setInterval(() => {
      count--;
      countdown.textContent = count;
      if (count <= 0) {
        clearInterval(timer);
        window.close();
        setTimeout(() => {
          message.textContent = "Please close this tab manually.";
        }, 500);
      }
    }, 1000);
  </script>
</body>
</html>`);

        onCallback(params);
      } else {
        res.writeHead(404);
        res.end("Not found");
      }
    });

    const portToUse = fixedPort || 0;
    server.listen(portToUse, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        server,
        port,
        close: () => server.close(),
      });
    });

    server.on("error", (err) => {
      if (err.code === "EADDRINUSE" && fixedPort) {
        reject(new Error(`Port ${fixedPort} is already in use. Please close other applications using this port.`));
      } else {
        reject(err);
      }
    });
  });
}

export function waitForCallback(timeoutMs = 300000) {
  return new Promise((resolve, reject) => {
    let resolved = false;

    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        reject(new Error("Authentication timeout"));
      }
    }, timeoutMs);

    const onCallback = (params) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeout);
        resolve(params);
      }
    };

    resolve.__onCallback = onCallback;
  });
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderOAuthResultPage(success, message) {
  const color = success ? "#22c55e" : "#ef4444";
  const icon = success ? "&#10003;" : "&#10007;";
  const title = success ? "Authentication Successful" : "Authentication Failed";
  const safeMessage = escapeHtml(message);
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:system-ui;display:flex;justify-content:center;align-items:center;height:100vh;margin:0;background:#f5f5f5}.c{text-align:center;padding:2rem;background:#fff;border-radius:8px;box-shadow:0 2px 10px rgba(0,0,0,.1)}.i{color:${color};font-size:3rem}h1{margin:1rem 0}p{color:#666}</style>
</head><body><div class="c"><div class="i">${icon}</div><h1>${title}</h1><p>${safeMessage}</p><p>Closing in <span id="cd">3</span>s...</p>
<script>let n=3;const c=document.getElementById("cd");const t=setInterval(()=>{n--;c.textContent=n;if(n<=0){clearInterval(t);window.close();}},1000);</script>
</div></body></html>`;
}

export async function persistProxyConnection({ provider, tokenData, reconnectConnectionId = null }) {
  const {
    reconnectConnectionId: resultReconnectId,
    ...connectionData
  } = tokenData;
  const targetConnectionId = ATTEMPT_PROXY_PROVIDERS.has(provider)
    ? (resultReconnectId || reconnectConnectionId)
    : null;
  const expiresAt = connectionData.expiresIn
    ? new Date(Date.now() + connectionData.expiresIn * 1000).toISOString()
    : null;

  if (provider === "chatgpt-usage") {
    if (!targetConnectionId) throw new Error("Usage link has no ChatGPT Plan connection to attach to");
    return applyUsageLink(targetConnectionId, tokenData);
  }

  if (targetConnectionId) {
    const { getProviderConnectionById, updateProviderConnection } = await import("@/models");
    const existing = await getProviderConnectionById(targetConnectionId);
    if (!existing || existing.provider !== provider) {
      throw new Error("Connection to reconnect not found for this provider");
    }
    return updateProviderConnection(targetConnectionId, {
      ...connectionData,
      expiresAt,
      testStatus: "active",
    });
  }

  return createProviderConnection({
    provider,
    authType: "oauth",
    ...connectionData,
    expiresAt,
    testStatus: "active",
  });
}

export function createFixedPortProxy({ provider, port, timeoutMs, exchange }) {
  const sessions = new Map();
  let server = null;
  let timer = null;
  let activePort = null;

  const stop = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (server) {
      server.close();
      server = null;
    }
    activePort = null;
  };

  const start = (appPort) =>
    new Promise((resolve) => {
      if (server) {
        resolve({ success: true, port: activePort });
        return;
      }

      const created = http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");

        if (url.pathname !== "/callback" && url.pathname !== "/auth/callback") {
          res.writeHead(404);
          res.end("Not found");
          return;
        }

        const state = url.searchParams.get("state");
        const session = state ? sessions.get(state) : null;

        if (ATTEMPT_PROXY_PROVIDERS.has(provider) && (!session || session.status !== "pending" ||
          url.pathname !== "/auth/callback" ||
          !(provider === "chatgpt-usage" ? [`localhost:${activePort}`, `127.0.0.1:${activePort}`] : [`127.0.0.1:${activePort}`]).includes(req.headers.host))) {
          res.writeHead(400);
          res.end("Invalid ChatGPT callback");
          return;
        }

        if (session) {
          if (ATTEMPT_PROXY_PROVIDERS.has(provider)) session.status = "exchanging";
          try {
            const errorParam = url.searchParams.get("error");
            if (errorParam) {
              throw new Error(url.searchParams.get("error_description") || errorParam);
            }
            const code = url.searchParams.get("code");
            if (!code) throw new Error("No authorization code received");

            const tokenData = await exchange({ provider, code, state, session, clientId: url.searchParams.get("client_id") });
            const connection = await persistProxyConnection({
              provider,
              tokenData,
              reconnectConnectionId: session.reconnectConnectionId,
            });

            session.status = "done";
            session.connectionId = connection.id;
            session.email = connection.email;

            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(renderOAuthResultPage(true, "You can close this window."));
          } catch (err) {
            session.status = "error";
            session.error = err.message;
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(renderOAuthResultPage(false, err.message));
          } finally {
            stop();
          }
          return;
        }

        res.writeHead(302, { Location: `http://localhost:${appPort}/callback${url.search}` });
        res.end();
        stop();
      });

      server = created;

      created.listen(port, "127.0.0.1", () => {
        activePort = created.address().port;
        timer = setTimeout(stop, timeoutMs);
        resolve({ success: true, port: activePort });
      });

      created.on("error", (err) => {
        server = null;
        if (err.code === "EADDRINUSE") {
          resolve({ success: false, reason: "port_busy" });
        } else {
          resolve({ success: false, reason: err.message });
        }
      });
    });

  const registerSession = ({ state, codeVerifier, redirectUri, reconnectConnectionId }) => {
    if (!state || (!codeVerifier && !ATTEMPT_PROXY_PROVIDERS.has(provider)) || !redirectUri) return false;
    sessions.set(state, {
      ...(ATTEMPT_PROXY_PROVIDERS.has(provider) ? {} : { codeVerifier }),
      redirectUri,
      reconnectConnectionId: reconnectConnectionId || null,
      status: "pending",
      createdAt: Date.now(),
    });
    if (ATTEMPT_PROXY_PROVIDERS.has(provider)) setTimeout(() => sessions.delete(state), timeoutMs + 60000).unref();
    return true;
  };

  return {
    start,
    stop,
    registerSession,
    getSession: (state) => sessions.get(state) || null,
    clearSession: (state) => {
      sessions.delete(state);
    },
  };
}

async function exchangeProviderCode(provider, { code, state, session, clientId }) {
  const { exchangeTokens } = await import("../providers.js");
  const meta = provider === "chatgpt" && clientId ? { chatgptClientId: clientId } : undefined;
  return exchangeTokens(provider, code, session.redirectUri, session.codeVerifier, state, meta);
}

const chatgptProxy = createFixedPortProxy({
  provider: "chatgpt",
  port: CHATGPT_CONFIG.fixedPort,
  timeoutMs: 300000,
  exchange: (ctx) => exchangeProviderCode("chatgpt", ctx),
});

const chatgptUsageProxy = createFixedPortProxy({
  provider: "chatgpt-usage",
  port: CHATGPT_USAGE_CONFIG.fixedPort,
  timeoutMs: 300000,
  exchange: (ctx) => exchangeProviderCode("chatgpt-usage", ctx),
});

const xaiProxy = createFixedPortProxy({
  provider: "xai",
  port: 56121,
  timeoutMs: 300000,
  exchange: (ctx) => exchangeProviderCode("xai", ctx),
});

export function registerChatgptSession(session) {
  return chatgptProxy.registerSession(session);
}

export function getChatgptSessionStatus(state) {
  return chatgptProxy.getSession(state);
}

export function clearChatgptSession(state) {
  chatgptProxy.clearSession(state);
}

export function startChatgptProxy(appPort) {
  return chatgptProxy.start(appPort);
}

export function stopChatgptProxy() {
  chatgptProxy.stop();
}

export function registerChatgptUsageSession(session) {
  return chatgptUsageProxy.registerSession(session);
}

export function getChatgptUsageSessionStatus(state) {
  return chatgptUsageProxy.getSession(state);
}

export function clearChatgptUsageSession(state) {
  chatgptUsageProxy.clearSession(state);
}

export function startChatgptUsageProxy(appPort) {
  return chatgptUsageProxy.start(appPort);
}

export function stopChatgptUsageProxy() {
  chatgptUsageProxy.stop();
}

export function registerXaiSession(session) {
  return xaiProxy.registerSession(session);
}

export function getXaiSessionStatus(state) {
  return xaiProxy.getSession(state);
}

export function clearXaiSession(state) {
  xaiProxy.clearSession(state);
}

export function startXaiProxy(appPort) {
  return xaiProxy.start(appPort);
}

export function stopXaiProxy() {
  xaiProxy.stop();
}


let zedProxyServer = null;
let zedProxyTimeout = null;
let zedProxyPort = null;
let zedSession = null;

export function registerZedSession({ state, codeVerifier, systemId }) {
  if (!state || !codeVerifier) return false;
  zedSession = {
    state,
    codeVerifier,
    systemId: systemId || null,
    status: "pending",
    createdAt: Date.now(),
  };
  return true;
}
export function getZedSessionStatus(state) {
  if (!zedSession) return null;
  if (state && zedSession.state !== state) return null;
  return zedSession;
}
export function clearZedSession(state) {
  if (!state || (zedSession && zedSession.state === state)) zedSession = null;
}

export function startZedProxy(preferredPort = 0) {
  return new Promise((resolve) => {
    if (zedProxyServer) {
      if (zedProxyTimeout) clearTimeout(zedProxyTimeout);
      zedProxyTimeout = setTimeout(() => { console.log("[Zed proxy] timeout, stopping"); stopZedProxy(); }, ZED_HOSTED_CONFIG.oauthTimeoutMs);
      resolve({ success: true, port: zedProxyPort, callbackUrl: `http://127.0.0.1:${zedProxyPort}/` });
      return;
    }
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://localhost");
      const redacted = Object.fromEntries(url.searchParams);
      for (const k of ["access_token", "user_id", "code_verifier", "state"]) {
        if (redacted[k]) redacted[k] = "<redacted>";
      }
      console.log("[Zed proxy]", req.method, url.pathname, JSON.stringify(redacted));
      if (url.pathname !== "/" && url.pathname !== "/callback") {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const session = zedSession;
      if (!session) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderOAuthResultPage(false, "No active Zed login session"));
        return;
      }
      if (!isLoopbackOrigin(req.headers.origin)) {
        res.writeHead(403, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderOAuthResultPage(false, "Cross-origin callback rejected"));
        return;
      }
      const qp = url.searchParams;
      const hasZedParams =
        qp.has("user_id") || qp.has("userId") ||
        qp.has("access_token") || qp.has("accessToken") || qp.has("token");
      if (!hasZedParams) {
        console.log(`[Zed proxy] ignoring non-callback ${req.method} ${url.pathname} (session kept, server kept)`);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderOAuthResultPage(false, "Waiting for Zed sign-in — this request carried no login data."));
        return;
      }
      const rawCallback = url.search ? `${url.pathname}?${url.searchParams.toString()}` : url.pathname;
      try {
        const { exchangeTokens } = await import("../providers.js");
        const tokenData = await exchangeTokens(
          "zed",
          rawCallback,
          null,
          session.codeVerifier,
          session.state,
          session.systemId ? { systemId: session.systemId } : undefined,
        );
        const connection = await createProviderConnection({
          provider: "zed",
          authType: "oauth",
          ...tokenData,
          testStatus: "active",
        });
        session.status = "done";
        session.connectionId = connection.id;
        session.email = connection.email;
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderOAuthResultPage(true, "You can close this window."));
        stopZedProxy();
      } catch (err) {
        session.status = "error";
        session.error = err.message;
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderOAuthResultPage(false, err.message));
      }
    });
    const tryPort = Number(preferredPort) || 0;
    server.on("error", (err) => {
      if (err.code === "EADDRINUSE" && tryPort !== 0) {
        console.log(`[Zed proxy] port ${tryPort} busy, falling back to random`);
        server.listen(0, "127.0.0.1", () => {
          zedProxyServer = server;
          zedProxyPort = server.address().port;
          zedProxyTimeout = setTimeout(() => stopZedProxy(), ZED_HOSTED_CONFIG.oauthTimeoutMs);
          console.log(`[Zed proxy] listening on random port ${zedProxyPort}`);
          resolve({ success: true, port: zedProxyPort, callbackUrl: `http://127.0.0.1:${zedProxyPort}/` });
        });
      } else {
        console.log(`[Zed proxy] listen error: ${err.message}`);
        resolve({ success: false, reason: err.message });
      }
    });
    server.listen(tryPort, "127.0.0.1", () => {
      zedProxyServer = server;
      zedProxyPort = server.address().port;
      zedProxyTimeout = setTimeout(() => { console.log("[Zed proxy] timeout, stopping"); stopZedProxy(); }, ZED_HOSTED_CONFIG.oauthTimeoutMs);
      console.log(`[Zed proxy] listening on port ${zedProxyPort}`);
      resolve({ success: true, port: zedProxyPort, callbackUrl: `http://127.0.0.1:${zedProxyPort}/` });
    });
  });
}

export function stopZedProxy() {
  console.log(`[Zed proxy] stopping (port ${zedProxyPort || "-"})`);
  if (zedProxyTimeout) { clearTimeout(zedProxyTimeout); zedProxyTimeout = null; }
  if (zedProxyServer) { zedProxyServer.close(); zedProxyServer = null; }
  zedProxyPort = null;
}


let xiaomiMimoProxyServer = null;
let xiaomiMimoProxyPort = null;
let xiaomiMimoProxyTimeout = null;

const xiaomiMimoSessions = new Map();

export function registerXiaomiMimoSession({ state, privateKeyDer }) {
  if (!state || !privateKeyDer) return false;
  xiaomiMimoSessions.set(state, {
    privateKeyDer,
    status: "pending",
    createdAt: Date.now(),
  });
  return true;
}

export function getXiaomiMimoSessionStatus(state) {
  const s = xiaomiMimoSessions.get(state);
  if (!s) return null;
  return { status: s.status, result: s.result || null, error: s.error || null };
}

export function clearXiaomiMimoSession(state) {
  xiaomiMimoSessions.delete(state);
}

function renderXiaomiMimoResultPage(success, message) {
  const color = success ? "#22c55e" : "#ef4444";
  const icon = success ? "&#10003;" : "&#10007;";
  const title = success ? "Authentication Successful" : "Authentication Failed";
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>${title}</title>
<style>
  body { font-family: system-ui; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; background: #f5f5f5; }
  .container { text-align: center; padding: 2rem; background: white; border-radius: 8px; box-shadow: 0 2px 10px rgba(0,0,0,0.1); }
  .icon { color: ${color}; font-size: 3rem; }
  h1 { margin: 1rem 0; font-size: 1.25rem; }
  p { color: #666; font-size: 0.875rem; }
</style>
</head>
<body>
  <div class="container">
    <div class="icon">${icon}</div>
    <h1>${title}</h1>
    <p>${message || (success ? "You can close this tab and return to LiteRouter." : "Please try again.")}</p>
    ${success ? "<script>setTimeout(() => window.close(), 3000);</script>" : ""}
  </div>
</body>
</html>`;
}

export function startXiaomiMimoProxy() {
  return new Promise((resolve) => {
    if (xiaomiMimoProxyServer) {
      resolve({
        success: true,
        port: xiaomiMimoProxyPort,
        callbackUrl: `http://127.0.0.1:${xiaomiMimoProxyPort}/`,
      });
      return;
    }

    const server = http.createServer(async (req, res) => {
      if (!isLoopbackOrigin(req.headers.origin)) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }

      const url = new URL(req.url, "http://127.0.0.1");
      const u = url.searchParams.get("u");

      if (!u) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderXiaomiMimoResultPage(false, "Missing encrypted payload (u parameter)."));
        return;
      }

      const pendingSessions = [...xiaomiMimoSessions.entries()]
        .filter(([, s]) => s.status === "pending");

      if (pendingSessions.length === 0) {
        res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderXiaomiMimoResultPage(false, "No active OAuth session. Please restart the login flow."));
        return;
      }

      try {
        let result = null;
        let matchedState = null;

        for (const [state, session] of pendingSessions) {
          try {
            result = decryptCallback(session.privateKeyDer, u);
            matchedState = state;
            break;
          } catch {
          }
        }

        if (!result || !matchedState) {
          throw new Error("Could not decrypt with any pending session key");
        }

        if (!result.sk) {
          throw new Error("Decrypted payload missing sk (API key)");
        }

        const session = xiaomiMimoSessions.get(matchedState);
        if (session) {
          session.status = "done";
          session.result = {
            uid: result.uid,
            accessToken: result.sk,
            baseUrl: result.url || "https://api.xiaomimimo.com/v1",
          };
        }

        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderXiaomiMimoResultPage(true, "Xiaomi account linked. You can close this tab."));
        console.log("[xiaomi-mimo oauth] callback decrypted, uid:", result.uid);
      } catch (err) {
        console.error("[xiaomi-mimo oauth] decrypt failed:", err.message);
        for (const [, session] of pendingSessions) {
          session.status = "error";
          session.error = err.message;
        }
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderXiaomiMimoResultPage(false, `Decryption failed: ${err.message}`));
      }
    });

    server.on("error", (err) => {
      console.log("[xiaomi-mimo oauth] listen error:", err.message);
      resolve({ success: false, reason: err.message });
    });

    server.listen(0, "127.0.0.1", () => {
      xiaomiMimoProxyServer = server;
      xiaomiMimoProxyPort = server.address().port;
      xiaomiMimoProxyTimeout = setTimeout(() => {
        console.log("[xiaomi-mimo oauth] timeout, stopping");
        stopXiaomiMimoProxy();
      }, 300000);
      console.log(`[xiaomi-mimo oauth] listening on port ${xiaomiMimoProxyPort}`);
      resolve({
        success: true,
        port: xiaomiMimoProxyPort,
        callbackUrl: `http://127.0.0.1:${xiaomiMimoProxyPort}/`,
      });
    });
  });
}

export function stopXiaomiMimoProxy() {
  console.log(`[xiaomi-mimo oauth] stopping (port ${xiaomiMimoProxyPort || "-"})`);
  if (xiaomiMimoProxyTimeout) { clearTimeout(xiaomiMimoProxyTimeout); xiaomiMimoProxyTimeout = null; }
  if (xiaomiMimoProxyServer) { xiaomiMimoProxyServer.close(); xiaomiMimoProxyServer = null; }
  xiaomiMimoProxyPort = null;
  xiaomiMimoSessions.clear();
}

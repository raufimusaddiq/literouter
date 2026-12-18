import { BaseExecutor, discardResponse } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { createRequestSignal, createRequestBudget, throwIfAborted } from "../utils/requestTimeouts.js";
import { FETCH_CONNECT_TIMEOUT_MS, NON_STREAM_TOTAL_TIMEOUT_MS } from "../config/runtimeConfig.js";
import { createHash } from "crypto";
import os from "os";

const BOOTSTRAP_URL = "https://api.xiaomimimo.com/api/free-ai/bootstrap";
const CHAT_URL = PROVIDERS["mimo-free"].baseUrl;
const SESSION_AFFINITY_PREFIX = "ses_";
const SESSION_ID_LENGTH = 24;
const JWT_FALLBACK_TTL_SEC = 3000;
const JWT_EXPIRY_BUFFER_MS = 300000;
const SESSION_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";

const USER_AGENTS = [
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
];

export const MIMO_SYSTEM_MARKER =
  "You are MiMoCode, an interactive CLI tool that helps users with software engineering tasks.";

let cachedJwt = null;
let jwtExpiresAt = 0;

function generateFingerprint() {
  let username = "unknown-user";
  try {
    username = os.userInfo().username;
  } catch {
  }
  const cpu = (os.cpus()[0]?.model || "unknown-cpu").trim();
  const seed = `${os.hostname()}|${os.platform()}|${os.arch()}|${cpu}|${username}`;
  return createHash("sha256").update(seed).digest("hex");
}

function generateSessionId() {
  let id = SESSION_AFFINITY_PREFIX;
  for (let i = 0; i < SESSION_ID_LENGTH; i++) {
    id += SESSION_CHARS[Math.floor(Math.random() * SESSION_CHARS.length)];
  }
  return id;
}

function parseJwtExp(jwt) {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split(".")[1], "base64").toString());
    if (payload.exp) return payload.exp * 1000;
  } catch {
  }
  return Date.now() + JWT_FALLBACK_TTL_SEC * 1000;
}

function injectSystemMarker(body) {
  const messages = body?.messages;
  if (!Array.isArray(messages)) return body;
  const hasMarker = messages.some(
    (m) => m?.role === "system" && typeof m.content === "string" && m.content.includes(MIMO_SYSTEM_MARKER)
  );
  if (hasMarker) return body;
  return { ...body, messages: [{ role: "system", content: MIMO_SYSTEM_MARKER }, ...messages] };
}

function resetJwtCache() {
  cachedJwt = null;
  jwtExpiresAt = 0;
}

async function bootstrapJwt(proxyOptions = null, signal = null, deadline = null, budget = null) {
  if (cachedJwt && Date.now() < jwtExpiresAt - JWT_EXPIRY_BUFFER_MS) {
    return cachedJwt;
  }

  const reqSignal = createRequestSignal(signal, { stream: false, deadline });
  try {
    throwIfAborted(reqSignal.signal);
    const response = await proxyAwareFetch(BOOTSTRAP_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)],
      },
      body: JSON.stringify({ client: generateFingerprint() }),
      signal: reqSignal.signal,
    }, proxyOptions, budget);

    if (!response.ok) {
      discardResponse(response);
      throw new Error(`MiMo bootstrap failed: ${response.status}`);
    }

    const data = await response.json();
    if (!data.jwt) {
      throw new Error("MiMo bootstrap returned no JWT");
    }

    cachedJwt = data.jwt;
    jwtExpiresAt = parseJwtExp(data.jwt);
    return cachedJwt;
  } catch (error) {
    const timeout = reqSignal.timeoutError();
    if (timeout) throw timeout;
    throw error;
  } finally {
    reqSignal.dispose();
  }
}

export class MimoFreeExecutor extends BaseExecutor {
  constructor() {
    super("mimo-free", PROVIDERS["mimo-free"]);
    this.sessionId = generateSessionId();
  }

  buildUrl() {
    return CHAT_URL;
  }

  buildHeaders(credentials, stream = true) {
    return {
      "Content-Type": "application/json",
      "X-Mimo-Source": "mimocode-cli-free",
      "User-Agent": USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)],
      "x-session-affinity": this.sessionId,
      "Accept": stream ? "text/event-stream" : "application/json",
    };
  }

  transformRequest(model, body) {
    return injectSystemMarker(body);
  }

  async execute(args) {
    const { model, body, stream, credentials, signal, log, proxyOptions = null } = args;
    const providerTimeoutMs = this.config?.timeoutMs;
    const timeoutMs = providerTimeoutMs || FETCH_CONNECT_TIMEOUT_MS;
    const totalTimeoutMs = providerTimeoutMs || NON_STREAM_TOTAL_TIMEOUT_MS;
    const deadline = args.deadline ?? Date.now() + (stream ? timeoutMs : totalTimeoutMs);
    const budget = args.budget || createRequestBudget({ maxSends: 4 });
    let jwt;
    try {
      jwt = await bootstrapJwt(proxyOptions, signal, deadline, budget);
    } catch (error) {
      log?.error?.("AUTH", `MiMo bootstrap failed: ${error.message}`);
      throw error;
    }

    const url = this.buildUrl();
    const transformedBody = this.transformRequest(model, body);
    const headers = { ...this.buildHeaders(credentials, stream), "Authorization": `Bearer ${jwt}` };
    const bodyStr = JSON.stringify(transformedBody);
    const reqSignal = createRequestSignal(signal, { stream, headersTimeoutMs: timeoutMs, totalTimeoutMs, deadline });
    log?.debug?.("FETCH", `MIMO-FREE → ${url} | body=${bodyStr.length}B`);

    try {
      throwIfAborted(reqSignal.signal);
      let response = await proxyAwareFetch(url, { method: "POST", headers, body: bodyStr, signal: reqSignal.signal }, proxyOptions, budget);

      if ((response.status === 401 || response.status === 403) && !reqSignal.signal.aborted) {
        log?.debug?.("AUTH", `MiMo auth failed (${response.status}), re-bootstrapping...`);
        discardResponse(response);
        resetJwtCache();
        jwt = await bootstrapJwt(proxyOptions, reqSignal.signal, deadline, budget);
        headers["Authorization"] = `Bearer ${jwt}`;
        response = await proxyAwareFetch(url, { method: "POST", headers, body: bodyStr, signal: reqSignal.signal }, proxyOptions, budget);
      }

      reqSignal.headersArrived();
      return { response, url, headers, transformedBody, dispose: reqSignal.dispose, budget, deadline };
    } catch (error) {
      reqSignal.dispose();
      const timeout = reqSignal.timeoutError();
      if (timeout) throw timeout;
      throw error;
    }
  }
}

export const __test__ = {
  generateFingerprint, generateSessionId, bootstrapJwt, resetJwtCache, parseJwtExp,
  injectSystemMarker, MIMO_SYSTEM_MARKER, BOOTSTRAP_URL, CHAT_URL, SESSION_AFFINITY_PREFIX,
};

export default MimoFreeExecutor;

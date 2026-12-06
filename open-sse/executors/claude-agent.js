import fs from "node:fs";
import path from "node:path";
import { BaseExecutor } from "./base.js";
import { DefaultExecutor } from "./default.js";
import { PROVIDERS } from "../config/providers.js";
import { errorResponse } from "../utils/error.js";
import { FORMATS } from "../translator/formats.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";
import { throwIfAborted } from "../utils/requestTimeouts.js";
import { CLAUDE_AGENT_DIR, getInstallInfo, ensureClaudeAgentInstalled, isClaudeOAuthConnection } from "@/lib/claudeAgent/install.js";
import { loadClaudeAgentSdk } from "@/lib/claudeAgent/loader.js";
import { resolveProxyUrl, proxyIntended, normalizeString } from "../utils/proxyFetch.js";
import { recordingIterator } from "../services/usage/claudeLive.js";
import { acquireRunSlot, runningCounts } from "./claudeAgent/runSlots.js";
import {
  authResponse,
  buildOptions,
  buildToolServer,
  classifySdkMessage,
  closeSession,
  hasOurToolUse,
  isOurToolUseEvent,
  launchKey,
  limitResponse,
  maskProxyUrl,
  normalizeResetsAt,
  notInstalledResponse,
  promptFor,
  rewriteAssistantMessage,
  rewriteEventNames,
  sseFrame,
} from "./claudeAgent/shared.js";
import { resolveConversationId, runConversation, __test__ as sessionsTest } from "./claudeAgent/sessions.js";
import { captureClaudeInit } from "./claudeAgent/probe.js";

export class ClaudeAgentExecutor extends BaseExecutor {
  constructor() {
    super("claude", PROVIDERS.claude);
  }

  async execute({ model, body, stream, credentials, signal, log, proxyOptions }) {
    const info = getInstallInfo();
    if (!info.installed) {
      ensureClaudeAgentInstalled();
      return { response: notInstalledResponse() };
    }
    let sdk;
    try {
      sdk = await loadClaudeAgentSdk();
    } catch (error) {
      if (error?.code === "NOT_INSTALLED") {
        ensureClaudeAgentInstalled();
        return { response: notInstalledResponse() };
      }
      throw error;
    }
    if (normalizeString(proxyOptions?.vercelRelayUrl)) {
      return { response: errorResponse(HTTP_STATUS.BAD_GATEWAY, "vercel relay is not supported for Claude Code OAuth connections", null, FORMATS.CLAUDE) };
    }
    const proxyUrl = resolveProxyUrl(this.config.baseUrl, proxyOptions);
    if (!proxyUrl && proxyOptions?.strictProxy === true && proxyIntended(proxyOptions)) {
      return { response: errorResponse(HTTP_STATUS.BAD_GATEWAY, "Proxy required but none resolved (strictProxy=true)", null, FORMATS.CLAUDE) };
    }
    if (proxyUrl) {
      log?.info?.("PROXY", `CLAUDE-AGENT | ${model} | url=${maskProxyUrl(proxyUrl)}`);
    }
    const profile = await import("@/lib/claudeAgent/profile.js");
    const { ensureClaudeProfile, syncProfileCredentials, markClaudeProfileBusy } = profile;
    const profileDir = await ensureClaudeProfile(credentials);
    const connectionId = credentials?.connectionId || credentials?.id || null;
    const conversationId = resolveConversationId(credentials, body, connectionId);
    if (conversationId) {
      return runConversation({
        key: `${connectionId}\u0000${conversationId}`,
        connectionId,
        credentials,
        body,
        model,
        stream,
        signal,
        sdk,
        info,
        profileDir,
        proxyOptions,
        proxyUrl,
        launch: launchKey(body, model),
        profile,
      });
    }

    let session = null;
    let cwd = null;
    let releaseRunSlot = null;
    let markedBusy = false;
    let finished = false;
    const finish = async () => {
      if (finished) return;
      finished = true;
      if (session) await closeSession(session);
      if (cwd) fs.rmSync(cwd, { recursive: true, force: true });
      if (markedBusy) {
        markClaudeProfileBusy(connectionId, -1);
        markedBusy = false;
        if (releaseRunSlot) { releaseRunSlot(); releaseRunSlot = null; }
        await syncProfileCredentials(credentials).catch(() => {});
      }
    };
    try {
      releaseRunSlot = await acquireRunSlot(connectionId, signal);
      markClaudeProfileBusy(connectionId, 1);
      markedBusy = true;
      const workRoot = path.join(CLAUDE_AGENT_DIR, "runs");
      fs.mkdirSync(workRoot, { recursive: true });
      cwd = fs.mkdtempSync(path.join(workRoot, "run-"));
      const tools = Array.isArray(body.tools) ? body.tools : [];
      const toolServer = tools.length > 0 ? buildToolServer(sdk, tools) : null;
      const nameMap = toolServer?.nameMap ?? new Map();
      const options = buildOptions({ info, profileDir, body, model, toolServer, cwd, signal, proxyOptions, proxyUrl, credentials });
      session = sdk.query({ prompt: promptFor(body), options });
      captureClaudeInit(session, connectionId).catch(() => {});
      const iterator = recordingIterator(session[Symbol.asyncIterator](), connectionId);

      if (!stream) {
        let lastAssistant = null;
        let failure = null;
        for (;;) {
          throwIfAborted(signal);
          const { value: message, done } = await iterator.next();
          if (done) break;
          if (message.type === "assistant" && message.parent_tool_use_id === null) {
            if (message.error) { failure = classifySdkMessage(message); break; }
            lastAssistant = message;
            if (hasOurToolUse(message, nameMap)) break;
          } else if (message.type === "result") {
            const classified = classifySdkMessage(message);
            if (classified && classified.kind !== "end") failure = classified;
            break;
          } else if (message.type === "rate_limit_event" && message.rate_limit_info?.status === "rejected") {
            failure = { kind: "limit", resetsAtMs: normalizeResetsAt(message.rate_limit_info.resetsAt) };
            break;
          }
        }
        await finish();
        if (failure) {
          if (failure.kind === "limit") return { response: limitResponse(failure.resetsAtMs) };
          if (failure.kind === "auth") return { response: authResponse() };
          throw new Error(failure.message || "Claude Code run failed");
        }
        if (!lastAssistant) throw new Error("Claude Code ended the turn without producing a response");
        const message = rewriteAssistantMessage(lastAssistant.message, nameMap);
        return {
          response: new Response(JSON.stringify(message), { headers: { "Content-Type": "application/json" } }),
          url: `claude-agent://${model}`,
          headers: { "content-type": "application/json", "x-claude-agent-entrypoint": "literouter" },
          transformedBody: body,
        };
      }

      const primed = [];
      let verdict = null;
      for (;;) {
        throwIfAborted(signal);
        const { value: message, done } = await iterator.next();
        if (done) break;
        const classified = classifySdkMessage(message);
        if (classified) { primed.push(message); verdict = classified; break; }
      }
      if (!verdict) verdict = { kind: "end" };

      if (verdict.kind === "limit") { await finish(); return { response: limitResponse(verdict.resetsAtMs) }; }
      if (verdict.kind === "auth") { await finish(); return { response: authResponse() }; }
      if (verdict.kind !== "stream") {
        await finish();
        throw new Error(verdict.kind === "error" ? (verdict.message || "Claude Code run failed") : "Claude Code ended the turn without producing a response");
      }

      const encoder = new TextEncoder();
      const bodyStream = new ReadableStream({
        async start(controller) {
          let sawOurToolUse = false;
          const emit = (message) => {
            const raw = message.event;
            if (isOurToolUseEvent(raw, nameMap)) sawOurToolUse = true;
            controller.enqueue(encoder.encode(sseFrame(rewriteEventNames(raw, nameMap))));
          };
          try {
            for (const message of primed) {
              if (message.type === "stream_event" && message.parent_tool_use_id === null) emit(message);
            }
            for (;;) {
              throwIfAborted(signal);
              const { value: message, done } = await iterator.next();
              if (done) break;
              if (message.type === "stream_event" && message.parent_tool_use_id === null) {
                emit(message);
                if (message.event?.type === "message_stop" && sawOurToolUse) break;
              } else if (message.type === "result") break;
              else if (message.type === "rate_limit_event" && message.rate_limit_info?.status === "rejected") break;
              else if (message.type === "assistant" && message.error) break;
            }
          } catch (error) {
            controller.error(error);
            return;
          } finally {
            try { controller.close(); } catch {}
            await finish();
          }
        },
        cancel() { finish(); },
      });
      return {
        response: new Response(bodyStream, { headers: { "Content-Type": "text/event-stream" } }),
        url: `claude-agent://${model}`,
        headers: { "content-type": "text/event-stream", "x-claude-agent-entrypoint": "literouter" },
        transformedBody: body,
      };
    } catch (error) {
      await finish();
      throw error;
    }
  }
}

export class ClaudeDispatchExecutor extends BaseExecutor {
  constructor() {
    super("claude", PROVIDERS.claude);
    this.agent = new ClaudeAgentExecutor();
    this.direct = new DefaultExecutor("claude");
  }

  getProvider() {
    return this.direct.getProvider();
  }

  getBaseUrls() {
    return this.direct.getBaseUrls();
  }

  buildUrl(...args) {
    return this.direct.buildUrl(...args);
  }

  buildHeaders(...args) {
    return this.direct.buildHeaders(...args);
  }

  async execute(args) {
    const usesAgent = isClaudeOAuthConnection({ ...args.credentials, provider: "claude" });
    return (usesAgent ? this.agent : this.direct).execute(args);
  }

  needsRefresh(credentials) {
    return this.direct.needsRefresh(credentials);
  }

  refreshCredentials(credentials, log, proxyOptions = null) {
    return this.direct.refreshCredentials(credentials, log, proxyOptions);
  }

  parseError(response, bodyText) {
    let message = bodyText || `HTTP ${response.status}`;
    try {
      const parsed = JSON.parse(bodyText);
      message = parsed.error?.message || parsed.message || message;
    } catch {}
    return { status: response.status, message };
  }
}

export const __test__ = {
  runningCounts,
  sessionCount: sessionsTest.sessionCount,
  stopAllSessions: sessionsTest.stopAll,
};
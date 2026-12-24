import { detectFormat, getTargetFormat, resolveTransport } from "../services/provider.js";
import { translateRequest } from "../translator/index.js";
import { AntigravityInlineDataError } from "../translator/errors.js";
import { extractThinking, stripThinkingSuffix } from "../translator/concerns/thinkingUnified.js";
import { FORMATS } from "../translator/formats.js";
import { normalizeClaudePassthrough, anchorClaudeCache } from "../translator/formats/claude.js";
import { createStreamController } from "../utils/streamHandler.js";
import { refreshWithRetry, isUnrecoverableRefreshError } from "../services/tokenRefresh.js";
import { withCredentialRefreshLock, mergeRefreshedCredentials, markRefreshPersisted } from "../services/oauthCredentialManager.js";
import { createRequestLogger } from "../utils/requestLogger.js";
import { getModelTargetFormat, getModelSupportedFormats, getModelForceStream, getModelStrip, getModelUpstreamId, getModelType, getModelSamplingQuirk, PROVIDER_ID_TO_ALIAS } from "../config/providerModels.js";
import { PROVIDERS } from "../config/providers.js";
import { upstreamResponseHeaders } from "../utils/upstreamHeaders.js";
import { createErrorResult, parseUpstreamError, formatProviderError } from "../utils/error.js";
import { RequestParamError } from "../translator/concerns/requestParams.js";
import { HTTP_STATUS, isTokenSaverEnabled } from "../config/runtimeConfig.js";
import { handleBypassRequest } from "../utils/bypassHandler.js";
import { isAbortError, isGatewayTimeout, readBodyBounded, throwIfAborted } from "../utils/requestTimeouts.js";
import { trackPendingRequest, saveRequestDetail } from "@/lib/usageDb.js";
import { getProviderConnectionById } from "@/lib/localDb";
import { getExecutor } from "../executors/index.js";
import { discardResponse } from "../executors/base.js";
import { takeRenamedToolNames } from "../utils/opencodeFingerprint.js";
import { supportsGrokCliReasoningEffort } from "../config/grokCli.js";
import { buildRequestDetail, extractRequestConfig } from "./chatCore/requestDetail.js";
import { handleForcedSSEToJson } from "./chatCore/sseToJsonHandler.js";
import { handleNonStreamingResponse } from "./chatCore/nonStreamingHandler.js";
import { handleStreamingResponse, buildOnStreamComplete } from "./chatCore/streamingHandler.js";
import { detectClientTool, isNativePassthrough } from "../utils/clientDetector.js";
import { adaptClaudeRequestAfterRejection } from "../utils/claudeRequestFallback.js";
import { dedupeTools } from "../utils/toolDeduper.js";
import { injectCaveman } from "../rtk/caveman.js";
import { injectPonytail } from "../rtk/ponytail.js";
import { applyReaAllow } from "../rtk/reaAllow.js";
import { compressMessages, formatRtkLog } from "../rtk/index.js";
import { compressWithHeadroom, formatHeadroomLog, formatHeadroomSizeLog, isHeadroomPhantomSavings } from "../rtk/headroom.js";
import { compressWithPxpipe } from "../rtk/pxpipe.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { stripUnsupportedModalities } from "../translator/concerns/modality.js";
import { prefetchRemoteImages } from "../translator/concerns/prefetch.js";
import { defaultClaudeToolType, shouldDefaultClaudeToolType } from "../translator/concerns/toolCall.js";
import { applyResponsesFunctionToolsQuirk } from "../translator/concerns/responsesFunctionTools.js";
import { resolveSessionId } from "../utils/sessionManager.js";
import { parseTenantLabel, tenantFromHeaders, withoutTenantHeader } from "@/shared/utils/tenant.js";

export function stripContinuityFields(body) {
  if (!body || !Array.isArray(body.messages)) return body;
  for (const msg of body.messages) {
    if (msg && typeof msg === "object") {
      delete msg.encrypted_content;
      delete msg.reasoning_encrypted_content;
    }
  }
  return body;
}

function redactUrl(value) {
  if (!value) return "";
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return String(value).split(/[?#]/)[0].replace(/\/\/[^/@]*@/, "//");
  }
}

export async function handleChatCore(opts) {
  const state = { release: null };
  try {
    return await handleChatCoreInner(opts, state);
  } catch (error) {
    state.release?.(true);
    if (isAbortError(error) || opts.clientRawRequest?.signal?.aborted) {
      opts.log?.debug?.("ABORT", `client aborted ${opts.modelInfo?.provider}/${opts.modelInfo?.model}`);
      return createErrorResult(499, "Request aborted");
    }
    if (isGatewayTimeout(error)) {
      opts.log?.warn?.("TIMEOUT", `${opts.modelInfo?.provider}/${opts.modelInfo?.model}: ${error.message}`);
      return createErrorResult(HTTP_STATUS.GATEWAY_TIMEOUT, `Upstream timeout: ${error.message}`);
    }
    throw error;
  } finally {
    if (!state.streamOwnsLogger) {
      state.release?.();
      void state.logger?.close?.();
    }
  }
}

async function handleChatCoreInner({ body, modelInfo, credentials, log, onCredentialsRefreshed, onRequestSuccess, onDisconnect, clientRawRequest, connectionId, userAgent, apiKey, accountingAttempt = null, ccFilterNaming, rtkEnabled, headroomEnabled, headroomUrl, headroomCompressUserMessages, headroomTimeoutMs, cavemanEnabled, cavemanLevel, ponytailEnabled, ponytailLevel, reaAllowEnabled, pxpipeEnabled, pxpipeMinChars, pxpipeTimeoutMs, pxpipeTransform, onPxpipeEvent, sourceFormatOverride, providerThinking, allowPreContentFailover = false }, state) {
  const { provider, model } = modelInfo;
  const clientTenant = parseTenantLabel(clientRawRequest?.tenant) || tenantFromHeaders(clientRawRequest?.headers);
  if (accountingAttempt && accountingAttempt.tenant == null) accountingAttempt.tenant = clientTenant;
  const clientSignal = clientRawRequest?.signal || null;
  const requestStartTime = Date.now();
  const sessionSeed = (() => {
    try {
      return resolveSessionId({ headers: clientRawRequest?.headers, body, connectionId, scope: provider });
    } catch {
      return connectionId || "";
    }
  })();
  const reqTag = log?.tagForSession ? log.tagForSession(sessionSeed) : (log?.nextTag ? log.nextTag() : "");

  const sourceFormat = sourceFormatOverride || detectFormat(body);
  const bypassResponse = handleBypassRequest(body, model, userAgent, ccFilterNaming);
  if (bypassResponse) return bypassResponse;

  const alias = PROVIDER_ID_TO_ALIAS[provider] || provider;
  const modelTargetFormat = getModelTargetFormat(alias, model);
  const modelSupportedFormats = getModelSupportedFormats(alias, model);
  const runtimeTransport = resolveTransport(provider, sourceFormat, credentials);
  const modelTargetTransport = modelTargetFormat ? resolveTransport(provider, modelTargetFormat) : null;
  let useTransport = (!modelSupportedFormats || modelSupportedFormats.includes(sourceFormat))
    ? runtimeTransport
    : modelTargetTransport;
  const targetFormat = useTransport?.format || modelTargetFormat || getTargetFormat(provider, credentials);
  if (!useTransport && modelSupportedFormats?.includes(targetFormat)) {
    useTransport = resolveTransport(provider, targetFormat, credentials);
  }
  if (useTransport && credentials) credentials.runtimeTransport = useTransport;
  const stripList = getModelStrip(alias, model);
  const upstreamModel = getModelUpstreamId(alias, model);

  if (providerThinking?.mode && providerThinking.mode !== "auto") {
    const mode = providerThinking.mode;
    if (mode === "on" || mode === "off") {
      if (!body.thinking) {
        if (mode === "on") {
          log?.debug?.("THINKING", "Injecting provider-level thinking config override: on");
          body = { ...body, thinking: { type: "enabled", budget_tokens: 10000 } };
        } else {
          body = { ...body, thinking: { type: "disabled" } };
        }
      }
    } else if (!body.reasoning_effort) {
      body = { ...body, reasoning_effort: mode };
    }
  }

  const clientRequestedStreaming = body.stream === true || sourceFormat === FORMATS.ANTIGRAVITY || sourceFormat === FORMATS.GEMINI || sourceFormat === FORMATS.GEMINI_CLI;
  const preTranslateRtk = provider === "cursor"
    ? compressMessages(body, isTokenSaverEnabled(clientRawRequest?.headers) && rtkEnabled)
    : null;
  const providerRequiresStreaming = PROVIDERS[provider]?.forceStream === true || getModelForceStream(alias, model);
  let stream = providerRequiresStreaming ? true : (sourceFormat === FORMATS.CLAUDE ? body.stream === true : body.stream !== false);

  const modelType = getModelType(alias, model);
  const isImageGenModel = modelType === "imageGen" || /image/i.test(model);
  if (isImageGenModel && (provider === "antigravity" || provider === "gemini-cli")) {
    stream = false;
  }

  const detectedTool = detectClientTool(clientRawRequest?.headers || {}, body);
  if (detectedTool === "deepseek-tui" && body.stream !== true) stream = false;

  const acceptHeader = clientRawRequest?.headers?.accept || "";
  const clientPrefersJson = acceptHeader.includes("application/json");
  const clientPrefersSSE = acceptHeader.includes("text/event-stream");
  if (clientPrefersJson && !clientPrefersSSE && body.stream !== true && !providerRequiresStreaming) {
    stream = false;
  }

  const reqLogger = await createRequestLogger(sourceFormat, targetFormat, model);
  state.logger = reqLogger;
  if (clientRawRequest) reqLogger.logClientRawRequest(clientRawRequest.endpoint, clientRawRequest.body, clientRawRequest.headers);
  reqLogger.logRawRequest(body);
  log?.debug?.("FORMAT", `${sourceFormat} → ${targetFormat} | stream=${stream}`);

  const clientTool = detectedTool;
  const passthrough = isNativePassthrough(clientTool, provider);

  if (credentials) credentials.rawHeaders = withoutTenantHeader(clientRawRequest?.headers || {});

  if (!passthrough) {
    const caps = getCapabilitiesForModel(provider, model);
    if (stripUnsupportedModalities(body, sourceFormat, caps)) {
      log?.debug?.("MODALITY", `stripped unsupported media for ${provider}/${model}`);
    }
    try {
      const n = await prefetchRemoteImages(body, sourceFormat, targetFormat, { signal: clientRawRequest?.signal });
      if (n > 0) log?.debug?.("MODALITY", `prefetched ${n} remote image(s) for ${targetFormat}`);
    } catch (e) {
      if (e?.code === "IMAGE_LIMIT_EXCEEDED") return createErrorResult(HTTP_STATUS.BAD_REQUEST, e.message);
      log?.warn?.("MODALITY", `image prefetch failed: ${e.message}`);
    }
  }

  let translatedBody;
  let toolNameMap;
  let customToolNames;
  if (passthrough) {
    log?.debug?.("PASSTHROUGH", `${clientTool} → ${provider} | native lossless`);
    translatedBody = { ...body, model: stripThinkingSuffix(upstreamModel) };
    if (clientTool === "claude") normalizeClaudePassthrough(translatedBody, translatedBody.model, provider, connectionId);
  } else {
    try {
      translatedBody = translateRequest(sourceFormat, targetFormat, upstreamModel, body, stream, credentials, provider, reqLogger, stripList, connectionId, clientTool);
    } catch (error) {
      if (error instanceof AntigravityInlineDataError) return createErrorResult(HTTP_STATUS.BAD_REQUEST, error.message);
      if (!(error instanceof RequestParamError)) throw error;
      return createErrorResult(error.status, error.message);
    }
    if (!translatedBody) {
      return createErrorResult(HTTP_STATUS.BAD_REQUEST, `Failed to translate request for ${sourceFormat} → ${targetFormat}`);
    }
    toolNameMap = translatedBody._toolNameMap;
    delete translatedBody._toolNameMap;
    customToolNames = translatedBody._customToolNames;
    delete translatedBody._customToolNames;
    translatedBody.model = stripThinkingSuffix(upstreamModel);
    stripContinuityFields(translatedBody);
  }

  if (PROVIDERS[provider]?.quirks?.responsesFunctionToolsOnly && targetFormat === FORMATS.OPENAI_RESPONSES) {
    const before = customToolNames;
    translatedBody = applyResponsesFunctionToolsQuirk(translatedBody);
    const names = translatedBody._customToolNames;
    delete translatedBody._customToolNames;
    customToolNames = new Set([...(names || []), ...(before || [])]);
  }

  if (Array.isArray(translatedBody.tools)) {
    const { tools: deduped, stripped } = dedupeTools(translatedBody.tools, { clientTool, model, messages: translatedBody.messages });
    if (stripped.length > 0) {
      translatedBody.tools = deduped;
      log?.debug?.("TOOLDEDUP", `stripped ${stripped.length}: ${stripped.slice(0, 3).join(", ")}${stripped.length > 3 ? "..." : ""}`);
    }
  }

  const finalFormat = passthrough ? sourceFormat : targetFormat;

  if (log?.line) {
    const clientModel = clientRawRequest?.body?.model || `${provider}/${model}`;
    const msgN = translatedBody.messages?.length || translatedBody.input?.length || translatedBody.contents?.length || body.messages?.length || body.input?.length || 0;
    const toolN = translatedBody.tools?.length || body.tools?.length || 0;
    const fmtStr = passthrough ? `FMT: ${sourceFormat} (passthrough)` : `FMT: ${sourceFormat}→${targetFormat}`;
    const showThinking = provider !== "grok-cli" || supportsGrokCliReasoningEffort(model);
    const think = showThinking ? log.fmtThink?.(extractThinking(translatedBody)) : null;
    const acc = credentials?.connectionName || credentials?.connectionId?.slice(0, 8) || "-";
    const parts = [
      `POST ${clientModel} → ${provider}/${model}`,
      fmtStr,
      stream ? "STREAM" : "JSON",
      `${msgN} MSG`,
    ];
    if (toolN) parts.push(`${toolN} TOOL`);
    if (think) parts.push(`THINK:${think}`);
    parts.push(`ACC:${acc}`);
    log.line(reqTag, "▶", parts.join(" · "));
  }

  if (modelType === "tts" && translatedBody.messages) {
    translatedBody.messages = translatedBody.messages.filter(msg => msg.role !== "tool");
    delete translatedBody.tools;
  }

  if (shouldDefaultClaudeToolType(provider, finalFormat, translatedBody.tools, PROVIDERS)) {
    translatedBody.tools = defaultClaudeToolType(translatedBody.tools);
  }

  const tokenSaverEnabled = isTokenSaverEnabled(clientRawRequest?.headers);

  const rtkStats = preTranslateRtk || compressMessages(translatedBody, tokenSaverEnabled && rtkEnabled);
  const rtkLine = formatRtkLog(rtkStats);
  if (rtkLine) log?.info?.("RTK", rtkLine);

  const headroomDiagnostics = {};
  const headroomStats = await compressWithHeadroom(translatedBody, { enabled: tokenSaverEnabled && headroomEnabled, url: headroomUrl, model: upstreamModel, format: finalFormat, compressUserMessages: headroomCompressUserMessages, timeoutMs: headroomTimeoutMs, diagnostics: headroomDiagnostics });
  const headroomLine = formatHeadroomLog(headroomStats);
  const headroomSizeLine = formatHeadroomSizeLog(headroomDiagnostics);
  if (headroomLine) {
    log?.info?.("HEADROOM", `${headroomLine}${headroomSizeLine ? ` | ${headroomSizeLine}` : ""}`);
    if (isHeadroomPhantomSavings(headroomStats, headroomDiagnostics)) {
      log?.warn?.("HEADROOM", `reported token delta, but outbound JSON shrank <5%; provider may bill near-original payload | ${formatHeadroomSizeLog(headroomDiagnostics)}`);
    }
  } else if (tokenSaverEnabled && headroomEnabled) log?.warn?.("HEADROOM", `skipped: ${headroomDiagnostics.reason || "compression unavailable"}${headroomDiagnostics.endpoint ? ` (${headroomDiagnostics.endpoint})` : ""}`);

  const xf = [];

  if (reaAllowEnabled && applyReaAllow(translatedBody, finalFormat)) {
    xf.push("REAALLOW");
  }

  if (tokenSaverEnabled && cavemanEnabled && cavemanLevel) {
    injectCaveman(translatedBody, finalFormat, cavemanLevel);
    xf.push(`CAVEMAN:${cavemanLevel}`);
  }

  if (tokenSaverEnabled && ponytailEnabled && ponytailLevel) {
    injectPonytail(translatedBody, finalFormat, ponytailLevel);
    xf.push(`PONYTAIL:${ponytailLevel}`);
  }
  if (rtkStats?.hits?.length) xf.push(`RTK:${rtkStats.hits.length}`);

  let pxpipeSummary = null;
  if (pxpipeEnabled) {
    const pxpipeResult = await compressWithPxpipe(translatedBody, {
      enabled: true, format: finalFormat, model: upstreamModel,
      minChars: pxpipeMinChars, timeoutMs: pxpipeTimeoutMs, transform: pxpipeTransform,
    });
    pxpipeSummary = pxpipeResult.summary;
    if (pxpipeResult.body) translatedBody = pxpipeResult.body;
    if (pxpipeSummary?.applied) xf.push(`PXPIPE:${pxpipeSummary.imageCount}img`);
    try { onPxpipeEvent?.({ provider, model, ...pxpipeSummary }); } catch (e) { log?.debug?.("PXPIPE", `event hook failed: ${e?.message}`); }
  }

  if (xf.length && log?.line) log.line(reqTag, "⚙", xf.join(" · "));

  if (passthrough && clientTool === "claude") anchorClaudeCache(translatedBody);

  const executor = getExecutor(provider);
  const releasePending = trackPendingRequest(model, provider, connectionId, clientSignal);
  state.release = releasePending;
  const disposers = [];
  let retryBudget = null;
  let retryDeadline = null;
  const trackResult = (r) => {
    if (r?.budget) retryBudget = r.budget;
    if (r?.deadline != null) retryDeadline = r.deadline;
    if (typeof r?.dispose === "function") disposers.push(r.dispose);
    return r;
  };
  const disposeUpstreamSignals = () => { for (const d of disposers.splice(0)) { try { d(); } catch {} } };

  const msgCount = translatedBody.messages?.length || translatedBody.input?.length || translatedBody.contents?.length || translatedBody.request?.contents?.length || 0;
  log?.debug?.("REQUEST", `${provider.toUpperCase()} | ${model} | ${msgCount} msgs`);

  const streamController = createStreamController({
    onDisconnect: (reason) => {
      releasePending();
      if (onDisconnect) onDisconnect(reason);
    },
    onError: () => releasePending(),
    log, provider, model, reqTag
  });

  const upstreamSignal = clientSignal ? AbortSignal.any([clientSignal, streamController.signal]) : streamController.signal;

  const proxyOptions = {
    proxyPoolId: credentials?.providerSpecificData?.connectionProxyPoolId || null,
    strictProxy: credentials?.providerSpecificData?.strictProxy === true,
    connectionProxyEnabled: credentials?.providerSpecificData?.connectionProxyEnabled === true,
    connectionProxyUrl: credentials?.providerSpecificData?.connectionProxyUrl || "",
    connectionNoProxy: credentials?.providerSpecificData?.connectionNoProxy || "",
    vercelRelayUrl: credentials?.providerSpecificData?.vercelRelayUrl || "",
  };

  if (proxyOptions.vercelRelayUrl) {
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    const poolId = credentials?.providerSpecificData?.connectionProxyPoolId || "none";
    log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | pool=${poolId} | vercel-relay=${proxyOptions.vercelRelayUrl}`);
  } else if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionProxyUrl) {
    let maskedProxyUrl = proxyOptions.connectionProxyUrl;
    try {
      const parsed = new URL(proxyOptions.connectionProxyUrl);
      const host = parsed.hostname || "";
      const port = parsed.port ? `:${parsed.port}` : "";
      const protocol = parsed.protocol || "http:";
      maskedProxyUrl = `${protocol}//${host}${port}`;
    } catch {
      log?.debug?.("PROXY", `${provider.toUpperCase()} | ${model} | proxy url not parseable`);
    }

    const poolId = credentials?.providerSpecificData?.connectionProxyPoolId || "none";
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | pool=${poolId} | url=${maskedProxyUrl}`);
  }

  if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionNoProxy) {
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    log?.debug?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | no_proxy=${proxyOptions.connectionNoProxy}`);
  }

  const samplingQuirk = getModelSamplingQuirk(alias, model);
  if (samplingQuirk.noSamplingControls) {
    delete translatedBody.temperature;
    delete translatedBody.top_p;
  }
  if (samplingQuirk.minOutputTokens) {
    const min = samplingQuirk.minOutputTokens;
    if (translatedBody.max_output_tokens !== undefined) {
      translatedBody.max_output_tokens = Math.max(min, Number(translatedBody.max_output_tokens) || min);
    }
    if (translatedBody.max_tokens !== undefined) {
      translatedBody.max_tokens = Math.max(min, Number(translatedBody.max_tokens) || min);
    }
  }

  let providerResponse, providerUrl, providerHeaders, finalBody;
  let providerResponseFormat = targetFormat;
  try {
    const result = trackResult(await executor.execute({
      model,
      body: translatedBody,
      stream,
      credentials,
      providerSessionId: sessionSeed,
      clientTool,
      signal: upstreamSignal,
      log,
      proxyOptions,
      budget: retryBudget,
      deadline: retryDeadline,
    }));
    providerResponse = result.response;
    providerUrl = result.url;
    providerHeaders = result.headers;
    finalBody = result.transformedBody;
    providerResponseFormat = result.responseFormat || targetFormat;
    const renamedToolNames = takeRenamedToolNames(translatedBody);
    if (renamedToolNames?.size) {
      toolNameMap = new Map([...(toolNameMap || []), ...renamedToolNames]);
    }
    reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
  } catch (error) {
    releasePending(true);
    const timedOut = isGatewayTimeout(error);
    const clientGone = isAbortError(error) || clientSignal?.aborted;
    saveRequestDetail(buildRequestDetail({
      provider, model, connectionId,
      latency: { ttft: 0, total: Date.now() - requestStartTime },
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
      request: extractRequestConfig(body, stream),
      providerRequest: translatedBody || null,
      response: { error: error.message || String(error), status: clientGone ? 499 : (timedOut ? 504 : 502), thinking: null },
      pxpipe: pxpipeSummary,
      status: "error"
    })).catch(() => { });

    if (clientGone) {
      streamController.handleError(error.name === "AbortError" ? error : Object.assign(new Error("aborted"), { name: "AbortError" }));
      return createErrorResult(499, "Request aborted");
    }
    if (timedOut) {
      log?.errorLine?.(reqTag, "⏱", `TIMEOUT 504 · ${provider}/${model} · ${Date.now() - requestStartTime}ms · ${error.message}`);
      return createErrorResult(HTTP_STATUS.GATEWAY_TIMEOUT, `Upstream timeout: ${error.message}`);
    }
    if (error.code === "IMAGE_LIMIT_EXCEEDED" || error.code === "INVALID_TOOLS") return createErrorResult(HTTP_STATUS.BAD_REQUEST, error.message);
    const errMsg = formatProviderError(error, provider, model, HTTP_STATUS.BAD_GATEWAY);
    if (log?.errorLine) {
      log.errorLine(reqTag, "✗", `ERROR 502 · ${provider}/${model} · ${Date.now() - requestStartTime}ms\n    ${errMsg}${error.stack ? `\n    ${error.stack}` : ""}`);
    }
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, errMsg);
  }

  throwIfAborted(clientSignal);

  if (!executor.noAuth && (providerResponse.status === HTTP_STATUS.UNAUTHORIZED || providerResponse.status === HTTP_STATUS.FORBIDDEN)) {
    try {
      const newCredentials = await withCredentialRefreshLock(executor.provider || provider, credentials, async () => {
        const connectionKey = connectionId || credentials.connectionId;
        let refreshInput = credentials;
        if (connectionKey) {
          const latest = await getProviderConnectionById(connectionKey);
          if (!latest) {
            log?.warn?.("TOKEN", `${provider.toUpperCase()} | connection not found`);
            return null;
          }
          refreshInput = {
            ...credentials,
            accessToken: latest.accessToken,
            refreshToken: latest.refreshToken,
            idToken: latest.idToken,
            apiKey: latest.apiKey,
            expiresAt: latest.expiresAt || latest.tokenExpiresAt,
            lastRefreshAt: latest.lastRefreshAt,
            providerSpecificData: { ...(credentials.providerSpecificData || {}), ...(latest.providerSpecificData || {}) },
            copilotToken: latest.providerSpecificData?.copilotToken ?? latest.copilotToken,
            copilotTokenExpiresAt: latest.providerSpecificData?.copilotTokenExpiresAt ?? latest.copilotTokenExpiresAt,
          };
          const latestGeneration = [latest.accessToken, latest.refreshToken, latest.idToken, latest.apiKey, latest.providerSpecificData?.copilotToken ?? latest.copilotToken];
          const currentGeneration = [credentials.accessToken, credentials.refreshToken, credentials.idToken, credentials.apiKey, credentials.copilotToken ?? credentials.providerSpecificData?.copilotToken];
          const rotatedInDb = latestGeneration.some((value, index) => (value ?? null) !== (currentGeneration[index] ?? null));
          if (rotatedInDb) return markRefreshPersisted(refreshInput);
        }
        const refreshExpected = {
          accessToken: refreshInput.accessToken,
          refreshToken: refreshInput.refreshToken,
          idToken: refreshInput.idToken,
          apiKey: refreshInput.apiKey,
          copilotToken: refreshInput.copilotToken ?? refreshInput.providerSpecificData?.copilotToken,
          providerSpecificData: refreshInput.providerSpecificData ? { ...refreshInput.providerSpecificData } : undefined,
        };
        const result = await refreshWithRetry(async () => {
          const refreshed = await executor.refreshCredentials(refreshInput, log, proxyOptions);
          if (refreshed?.refreshToken && refreshed.refreshToken !== refreshInput.refreshToken) {
            if (refreshed.accessToken) refreshInput.accessToken = refreshed.accessToken;
            refreshInput.refreshToken = refreshed.refreshToken;
          }
          return refreshed;
        }, 3, log);
        if (!result || isUnrecoverableRefreshError(result) || result.error) return result;
        const merged = mergeRefreshedCredentials(provider, refreshInput, result) || result;
        if (onCredentialsRefreshed) {
          try {
            const persisted = await onCredentialsRefreshed(merged, refreshExpected);
            if (persisted === true) markRefreshPersisted(merged);
            else if (persisted && typeof persisted === "object") return markRefreshPersisted(persisted);
            else if (persisted === false) return null;
          } catch (e) {
            log?.warn?.("TOKEN", `onCredentialsRefreshed failed: ${e.message}`);
            return null;
          }
        }
        return merged;
      }, { signal: clientSignal, cache: !onCredentialsRefreshed });
      if (newCredentials?.accessToken || newCredentials?.copilotToken) {
        if (log?.line) log.line(reqTag, "🔑", `TOKEN REFRESHED · ${provider}/${model}`);
        Object.assign(credentials, newCredentials);
        try {
          const retryResult = trackResult(await executor.execute({
            model,
            body: translatedBody,
            stream,
            credentials,
            providerSessionId: sessionSeed,
            clientTool,
            signal: upstreamSignal,
            log,
            proxyOptions,
            budget: retryBudget,
            deadline: retryDeadline,
          }));
          discardResponse(providerResponse);
          providerResponse = retryResult.response;
          providerUrl = retryResult.url;
          providerHeaders = retryResult.headers;
          finalBody = retryResult.transformedBody;
          providerResponseFormat = retryResult.responseFormat || targetFormat;
        } catch (e) {
          if (isAbortError(e) || isGatewayTimeout(e) || clientSignal?.aborted) throw e;
          log?.warn?.("TOKEN", `${provider.toUpperCase()} | retry after refresh failed`);
        }
      } else {
        log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh failed`);
      }
    } catch (e) {
      if (isAbortError(e) || isGatewayTimeout(e) || clientSignal?.aborted) throw e;
      log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh threw: ${e.message}`);
    }
  }

  if (!providerResponse.ok && providerResponse.status === HTTP_STATUS.BAD_REQUEST && targetFormat === FORMATS.CLAUDE) {
    try {
      const rejection = await readBodyBounded(providerResponse.clone(), { signal: upstreamSignal, maxBytes: 65536, totalMs: 10000 });
      const adapted = adaptClaudeRequestAfterRejection(translatedBody, rejection);
      if (adapted) {
        const retryResult = trackResult(await executor.execute({
          model,
          body: adapted,
          stream,
          credentials,
          providerSessionId: sessionSeed,
          clientTool,
          signal: upstreamSignal,
          log,
          proxyOptions,
          budget: retryBudget,
          deadline: retryDeadline,
        }));
        if (retryResult.response.ok) {
          discardResponse(providerResponse);
          translatedBody = adapted;
          providerResponse = retryResult.response;
          providerUrl = retryResult.url;
          providerHeaders = retryResult.headers;
          finalBody = retryResult.transformedBody;
          providerResponseFormat = retryResult.responseFormat || targetFormat;
        } else {
          discardResponse(retryResult.response);
        }
      }
    } catch (e) {
      if (isAbortError(e) || isGatewayTimeout(e) || clientSignal?.aborted) throw e;
      log?.warn?.("CLAUDE", `${provider.toUpperCase()} | request adaptation skipped`);
    }
  }

  throwIfAborted(clientSignal);

  if (!providerResponse.ok) {
    releasePending(true);
    let parsedError;
    try { parsedError = await parseUpstreamError(providerResponse, executor); } finally { disposeUpstreamSignals(); }
    const { statusCode, message, resetsAtMs } = parsedError;
    saveRequestDetail(buildRequestDetail({
      provider, model, connectionId,
      latency: { ttft: 0, total: Date.now() - requestStartTime },
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
      request: extractRequestConfig(body, stream),
      providerRequest: finalBody || translatedBody || null,
      response: { error: message, status: statusCode, thinking: null },
      pxpipe: pxpipeSummary,
      status: "error"
    })).catch(() => { });

    const errMsg = formatProviderError(new Error(message), provider, model, statusCode);
    if (log?.errorLine) {
      const urlStr = providerUrl ? `\n    URL: ${redactUrl(providerUrl)}` : "";
      log.errorLine(reqTag, "✗", `ERROR ${statusCode} · ${provider}/${model} · ${Date.now() - requestStartTime}ms${urlStr}\n    ${errMsg}`);
    }
    reqLogger.logError(new Error(message), finalBody || translatedBody);
    return createErrorResult(statusCode, errMsg, resetsAtMs, upstreamResponseHeaders(providerResponse.headers));
  }

  const sharedCtx = { provider, model, body, stream, translatedBody, finalBody, requestStartTime, connectionId, apiKey, accountingAttempt, clientRawRequest, onRequestSuccess, pxpipe: pxpipeSummary, reqTag, log };

  if (!clientRequestedStreaming && (providerRequiresStreaming || providerResponseFormat === FORMATS.OPENAI_RESPONSES)) {
    let result;
    try { result = await handleForcedSSEToJson({ ...sharedCtx, signal: upstreamSignal, providerResponse, sourceFormat, targetFormat: providerResponseFormat, customToolNames, toolNameMap }); } finally { disposeUpstreamSignals(); }
    if (result) { streamController.handleComplete(); return result; }
  }

  if (!stream) {
    let result;
    try { result = await handleNonStreamingResponse({ ...sharedCtx, signal: upstreamSignal, providerResponse, sourceFormat, targetFormat: providerResponseFormat, reqLogger, toolNameMap, customToolNames }); } finally { disposeUpstreamSignals(); }
    streamController.handleComplete();
    return result;
  }

  const disposeStream = () => {
    releasePending();
    disposeUpstreamSignals();
  };
  const { onStreamComplete, onStreamAbort, streamDetailId } = buildOnStreamComplete({ ...sharedCtx });
  const result = await handleStreamingResponse({ ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat, userAgent, reqLogger, toolNameMap, customToolNames, streamController, onStreamComplete, onStreamAbort, streamDetailId, credentials, allowPreContentFailover, clientSignal, disposeUpstreamSignals: disposeStream });
  state.streamOwnsLogger = result.success;
  return result;
}

export function isTokenExpiringSoon(expiresAt, bufferMs = 5 * 60 * 1000) {
  if (!expiresAt) return false;
  return new Date(expiresAt).getTime() - Date.now() < bufferMs;
}

import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "#test/vi";

const {
  executeMock,
  translateRequestMock,
  handleNonStreamingResponseMock,
} = vi.hoisted(() => ({
  executeMock: vi.fn(),
  translateRequestMock: vi.fn((sourceFormat, targetFormat, model, body) => ({
    ...body,
    model,
    _translatedFrom: sourceFormat,
    _translatedTo: targetFormat,
  })),
  handleNonStreamingResponseMock: vi.fn(async () => ({ success: true })),
}));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: vi.fn(() => ({
    execute: executeMock,
    refreshCredentials: vi.fn().mockResolvedValue(null),
  })),
}));

const actualTranslator = await import("../../open-sse/translator/index.js");
vi.mock("../../open-sse/translator/index.js", () => ({
  ...actualTranslator,
  translateRequest: translateRequestMock,
}));

vi.mock("../../open-sse/handlers/chatCore/nonStreamingHandler.js", () => ({
  handleNonStreamingResponse: handleNonStreamingResponseMock,
}));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: vi.fn(async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logError: vi.fn(),
  })),
}));

vi.mock("../../open-sse/utils/clientDetector.js", () => ({
  detectClientTool: vi.fn(() => null),
  isNativePassthrough: vi.fn(() => false),
}));

vi.mock("../../open-sse/utils/bypassHandler.js", () => ({
  handleBypassRequest: vi.fn(() => null),
}));

vi.mock("../../open-sse/utils/streamHandler.js", async () => ({
  ...(await import("../../open-sse/utils/streamHandler.js?actual")),
  createStreamController: vi.fn(() => ({
    signal: undefined,
    handleComplete: vi.fn(),
    handleError: vi.fn(),
  })),
}));

vi.mock("../../open-sse/services/tokenRefresh.js", async () => ({
  ...(await import("../../open-sse/services/tokenRefresh.js?actual")),
  refreshWithRetry: vi.fn(),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  resolveProxyUrl: () => null,
  proxyIntended: () => false,
  normalizeString: (value) => (value === undefined || value === null ? "" : String(value).trim()),
  default: vi.fn(),
  proxyAwareFetch: vi.fn(),
}));

vi.mock("../../open-sse/translator/formats/claude.js", () => ({
  normalizeClaudePassthrough: vi.fn(),
  anchorClaudeCache: vi.fn(),
}));

vi.mock("../../open-sse/utils/toolDeduper.js", () => ({
  dedupeTools: vi.fn((tools) => ({ tools, stripped: [] })),
}));

vi.mock("../../open-sse/rtk/caveman.js", () => ({ injectCaveman: vi.fn() }));
vi.mock("../../open-sse/rtk/ponytail.js", () => ({ injectPonytail: vi.fn() }));
vi.mock("../../open-sse/rtk/index.js", () => ({
  compressMessages: vi.fn(() => null),
  formatRtkLog: vi.fn(() => ""),
}));
vi.mock("../../open-sse/rtk/headroom.js", () => ({
  compressWithHeadroom: vi.fn(async () => null),
  formatHeadroomLog: vi.fn(() => ""),
  formatHeadroomSizeLog: vi.fn(() => ""),
  isHeadroomPhantomSavings: vi.fn(() => false),
}));
vi.mock("../../open-sse/rtk/pxpipe.js", () => ({
  compressWithPxpipe: vi.fn(async () => ({ body: null, summary: null })),
}));

vi.mock("../../open-sse/translator/concerns/prefetch.js", () => ({
  prefetchRemoteImages: vi.fn(async () => 0),
}));

vi.mock("../../open-sse/handlers/chatCore/requestDetail.js", async () => ({
  ...(await import("../../open-sse/handlers/chatCore/requestDetail.js?actual")),
  buildRequestDetail: vi.fn((detail) => detail),
  extractRequestConfig: vi.fn((body, stream) => ({ body, stream })),
}));

vi.mock("../../open-sse/utils/error.js", async () => ({
  ...(await import("../../open-sse/utils/error.js?actual")),
  createErrorResult: vi.fn((status, message) => ({ success: false, status, error: message })),
  formatProviderError: vi.fn((error) => error.message),
  parseUpstreamError: vi.fn(),
}));

vi.mock("@/lib/usageDb.js", async () => ({
  ...(await import("@/lib/usageDb.js?actual")),
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(() => Promise.resolve()),
  saveRequestDetail: vi.fn(() => Promise.resolve()),
}));

function makeOptions(body) {
  return {
    body,
    modelInfo: { provider: "minimax-cn", model: "MiniMax-M3" },
    credentials: { apiKey: "test-api-key", providerSpecificData: {} },
    clientRawRequest: {
      endpoint: "/v1/chat/completions",
      body,
      headers: { accept: "application/json" },
    },
    connectionId: "test-connection",
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
}

describe("MiniMax-M3 multi-transport routing", () => {
  beforeEach(() => {
    executeMock.mockReset();
    translateRequestMock.mockClear();
    handleNonStreamingResponseMock.mockClear();
    executeMock.mockResolvedValue({
      response: new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      url: "https://api.minimaxi.com/v1/chat/completions",
      headers: {},
      transformedBody: {},
    });
  });

  it("keeps OpenAI image blocks on the matching OpenAI transport", async () => {
    const imageBlock = {
      type: "image_url",
      image_url: { url: "data:image/png;base64,AAAB" },
    };
    const body = {
      model: "minimax-cn/MiniMax-M3",
      stream: false,
      messages: [{
        role: "user",
        content: [{ type: "text", text: "Describe this image" }, imageBlock],
      }],
    };

    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    await handleChatCore(makeOptions(body));

    expect(translateRequestMock).toHaveBeenCalledWith(
      "openai",
      "openai",
      "MiniMax-M3",
      expect.any(Object),
      false,
      expect.any(Object),
      "minimax-cn",
      expect.any(Object),
      expect.anything(),
      "test-connection",
      null,
    );
    expect(executeMock).toHaveBeenCalledTimes(1);
    const requestBody = executeMock.mock.calls[0][0].body;
    expect(requestBody.messages[0].content).toContainEqual(imageBlock);
    expect(requestBody._translatedTo).toBe("openai");
    expect(requestBody).not.toHaveProperty("system");
    expect(executeMock.mock.calls[0][0].credentials.runtimeTransport.format).toBe("openai");
  });
});

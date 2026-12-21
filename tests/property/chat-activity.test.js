import { expect, it } from "bun:test";
import { pendingRequests, trackPendingRequest } from "../../src/lib/db/repos/usageLive.js";
import { handleStreamingResponse } from "../../open-sse/handlers/chatCore/streamingHandler.js";
import { createStreamController } from "../../open-sse/utils/streamHandler.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const model = "activity-fixture";
const provider = "openai";
const connectionId = "activity-seat";
const key = `${model} (${provider})`;
const start = () => trackPendingRequest(model, provider, connectionId);

async function stream(body, gate = false) {
  const release = start();
  return handleStreamingResponse({
    providerResponse: new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
    provider, model, connectionId,
    body: { stream: true },
    sourceFormat: FORMATS.OPENAI,
    targetFormat: FORMATS.OPENAI,
    requestStartTime: Date.now(),
    streamController: createStreamController({ onDisconnect: () => release(), onError: () => release() }),
    disposeUpstreamSignals: release,
    allowPreContentFailover: gate,
    preContentTimeoutMs: 500,
  });
}

it("keeps sibling requests visible through cancellation, fallback and completion", async () => {
  const sibling = start();
  const other = trackPendingRequest(model, provider, "activity-other");
  try {
    const pending = await stream(new ReadableStream({}));
    expect(pendingRequests.byModel[key]).toBe(3);
    await pending.response.body.cancel();
    expect(pendingRequests.byAccount[connectionId][key]).toBe(1);

    const failed = await stream('data: {"error":{"message":"busy"}}\n\n', true);
    expect(failed.preContentStall).toBe(true);
    expect(pendingRequests.byModel[key]).toBe(2);

    const success = await stream('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', true);
    expect(await success.response.text()).toContain("ok");
    expect(pendingRequests.byAccount[connectionId][key]).toBe(1);
    sibling();
    sibling();
    expect(pendingRequests.byAccount[connectionId]).toBeUndefined();
    expect(pendingRequests.byModel[key]).toBe(1);
  } finally {
    sibling();
    other();
  }
  expect(pendingRequests.byModel[key]).toBeUndefined();
});

it("releases aborted work once even when the handler settles later", () => {
  const ac = new AbortController();
  const sibling = start();
  try {
    const finish = trackPendingRequest(model, provider, connectionId, ac.signal);
    ac.abort();
    expect(pendingRequests.byModel[key]).toBe(1);
    finish();
    trackPendingRequest(model, provider, connectionId, ac.signal)();
    expect(pendingRequests.byModel[key]).toBe(1);
  } finally {
    sibling();
  }
});

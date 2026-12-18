import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  acquireChatAdmission,
  createAccountingAttempt,
  isMeteredKeyAccess,
  wrapAdmittedResponse,
  _resetChatAdmissions,
} from "../../src/sse/services/chatAdmission.js";

const encoder = new TextEncoder();

function meteredKey(keyId = `admit-${randomUUID()}`) {
  return {
    keyId,
    keyName: keyId,
    budget: { period: "day", maxTokens: 100, maxCost: null },
    limit: null,
  };
}

function streamResponse(chunks = ["ok"]) {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

async function consume(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

afterEach(() => {
  _resetChatAdmissions();
});

describe("chat admission", () => {
  it("gates only metered keys and keeps non-metered concurrency", async () => {
    expect(isMeteredKeyAccess(null)).toBe(false);
    expect(isMeteredKeyAccess({ keyId: "k", budget: null, limit: null })).toBe(false);
    expect(isMeteredKeyAccess({ keyId: 7, budget: { period: "day" } })).toBe(false);
    expect(isMeteredKeyAccess(meteredKey())).toBe(true);

    expect(acquireChatAdmission({ keyId: "plain", budget: null, limit: null }, {})).toEqual({ ok: true, lease: null });
    expect(acquireChatAdmission({ keyId: "plain", budget: null, limit: null }, {})).toEqual({ ok: true, lease: null });

    const a = meteredKey();
    const b = meteredKey();
    const first = acquireChatAdmission(a, {});
    const second = acquireChatAdmission(b, {});
    const denied = acquireChatAdmission(a, {});
    try {
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      expect(denied.ok).toBe(false);
      expect(denied.response.status).toBe(429);
      expect(denied.response.headers.get("retry-after")).toBe("1");
      expect((await denied.response.json()).error.code).toBe("key_concurrency_limit");
    } finally {
      await first.lease?.finish({ waitAccounting: false });
      await second.lease?.finish({ waitAccounting: false });
    }
  });

  it("waits for the explicit saveUsageStats acknowledgement without polling", async () => {
    const access = meteredKey();
    const admission = acquireChatAdmission(access, {});
    const lease = admission.lease;
    const attempt = lease.createAttempt();
    expect(attempt.keyId).toBe(access.keyId);
    expect(typeof attempt.eventId).toBe("string");
    attempt.start();
    const consumed = consume(wrapAdmittedResponse(lease, streamResponse(["first", "second"])));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(acquireChatAdmission(access, {}).ok).toBe(false);
    attempt.acknowledge({ ok: true });
    expect(await consumed).toBe("firstsecond");
    await lease.released;
    const next = acquireChatAdmission(access, {});
    expect(next.ok).toBe(true);
    await next.lease.finish({ waitAccounting: false });
  });

  it("releases immediately when accounting already acknowledged", async () => {
    const access = meteredKey();
    const lease = acquireChatAdmission(access, {}).lease;
    const attempt = lease.createAttempt();
    attempt.start();
    attempt.acknowledge({ ok: true });
    expect(await consume(wrapAdmittedResponse(lease, streamResponse(["x"])))).toBe("x");
    await lease.released;
    const next = acquireChatAdmission(access, {});
    expect(next.ok).toBe(true);
    await next.lease.finish({ waitAccounting: false });
  });

  it("waits for started accounting on cancellation and failed responses", async () => {
    const access = meteredKey();
    const lease = acquireChatAdmission(access, {}).lease;
    const attempt = lease.createAttempt();
    attempt.start();
    const wrapped = wrapAdmittedResponse(
      lease,
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode("partial"));
          },
        }),
        { status: 200 },
      ),
    );
    const reader = wrapped.body.getReader();
    await reader.read();
    const canceled = reader.cancel("client gone");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(acquireChatAdmission(access, {}).ok).toBe(false);
    attempt.acknowledge({ ok: true });
    await canceled;
    await lease.released;
    const next = acquireChatAdmission(access, {});
    expect(next.ok).toBe(true);
    await next.lease.finish({ waitAccounting: false });

    const errorAccess = meteredKey();
    const errored = acquireChatAdmission(errorAccess, {});
    const failedAttempt = errored.lease.createAttempt();
    failedAttempt.start();
    const response = new Response("upstream failed", { status: 502 });
    expect(wrapAdmittedResponse(errored.lease, response)).toBe(response);
    expect(acquireChatAdmission(errorAccess, {}).ok).toBe(false);
    failedAttempt.acknowledge({ ok: true });
    await errored.lease.released;
    const afterError = acquireChatAdmission(errorAccess, {});
    expect(afterError.ok).toBe(true);
    await afterError.lease.finish({ waitAccounting: false });
  });

  it("holds admission through request abort until cancellation accounting completes", async () => {
    const access = meteredKey();
    const controller = new AbortController();
    const { lease } = acquireChatAdmission(access, { signal: controller.signal });
    const attempt = lease.createAttempt();
    wrapAdmittedResponse(lease, new Response(new ReadableStream({
      cancel() { attempt.start(); },
    })));
    controller.abort();
    await Promise.resolve();
    expect(attempt.started).toBe(true);
    expect(acquireChatAdmission(access, {}).ok).toBe(false);
    attempt.acknowledge({ ok: true });
    await lease.released;
  });

  it("denies metered traffic after failed registration", async () => {
    const access = meteredKey();
    const buffer = globalThis._usageWriteBuffer;
    const previousDegraded = buffer.degraded;
    try {
      const { lease } = acquireChatAdmission(access, {});
      lease.createAttempt().acknowledge({ ok: false });
      await lease.finish();
      const denied = acquireChatAdmission(access, {});
      expect(denied.ok).toBe(false);
      expect(denied.response.status).toBe(503);
      expect((await denied.response.json()).error.code).toBe("usage_accounting_degraded");
    } finally {
      buffer.degraded = previousDegraded;
      buffer.degradedCounts.delete(access.keyId);
    }
  });

  it("creates standalone attempts for non-metered accounting", () => {
    const attempt = createAccountingAttempt("key-1");
    expect(attempt.keyId).toBe("key-1");
    expect(typeof attempt.eventId).toBe("string");
    attempt.start();
    attempt.acknowledge({ ok: true });
  });
});

import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { convertResponsesStreamToJson } from "../../open-sse/transformer/streamToJsonConverter.js";
import { GatewayTimeoutError } from "../../open-sse/utils/requestTimeouts.js";

const encoder = new TextEncoder();
const created = 'event: response.created\ndata: {"response":{"id":"resp_idle","created_at":1}}\n\n';
const completed = (usage) => `event: response.completed\ndata: ${JSON.stringify({ response: { id: "resp_idle", usage } })}\n\n`;

function buffered(events, { onCancel, close = false } = {}) {
  return new ReadableStream({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(event));
      if (close) controller.close();
    },
    cancel(reason) {
      return onCancel?.(reason);
    },
  });
}

describe("buffered Responses SSE idle timeout", () => {
  propTest(
    "a stalled body becomes a 504-class error and cancels upstream",
    property(gen.constant("stall"), async () => {
      let cancelled = null;
      const body = buffered([created], { onCancel: (reason) => {
        cancelled = reason;
        return new Promise(() => {});
      } });

      const error = await convertResponsesStreamToJson(body, { idleMs: 0 }).then(() => null, (reason) => reason);

      expect(error, "error").toBeInstanceOf(GatewayTimeoutError);
      expect(error.status, "routable-status").toBe(504);
      expect(error.phase, "idle-phase").toBe("idle");
      expect(cancelled, "cancel-reason").toBe(error);
      expect(body.locked, "reader-released").toBe(false);
    }),
  );

  propTest(
    "a completed body keeps usage details and is never cancelled",
    property(gen.constant("complete"), async () => {
      let cancelled = false;
      const usage = {
        input_tokens: 3,
        input_tokens_details: { cached_tokens: 2 },
        output_tokens: 2,
        output_tokens_details: { reasoning_tokens: 1 },
        total_tokens: 5,
      };
      const body = buffered([created, completed(usage)], { onCancel: () => { cancelled = true; }, close: true });

      const json = await convertResponsesStreamToJson(body);

      expect(json.status, "status").toBe("completed");
      expect(json.usage, "usage").toEqual(usage);
      expect(cancelled, "not-cancelled").toBe(false);
    }),
  );
});

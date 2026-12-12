import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { convertResponsesStreamToJson } from "../../open-sse/transformer/streamToJsonConverter.js";
import { responsesUsageCounts } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";

const N = gen.int({ min: 0, max: 50_000 });

function sseStream(events) {
  const text = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
  return new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(text)); controller.close(); } });
}

describe("Responses stream to JSON keeps usage details", () => {
  propTest(
    "cached and reasoning token details survive the conversion and reach the usage counts",
    property(N, N, N, N, async (input, cachedRaw, output, reasoningRaw) => {
      const cached = Math.min(input, cachedRaw);
      const reasoning = Math.min(output, reasoningRaw);
      const usage = {
        input_tokens: input,
        input_tokens_details: { cached_tokens: cached },
        output_tokens: output,
        output_tokens_details: { reasoning_tokens: reasoning },
        total_tokens: input + output,
      };
      const json = await convertResponsesStreamToJson(sseStream([
        ["response.created", { response: { id: "resp_1", created_at: 1 } }],
        ["response.completed", { response: { id: "resp_1", usage } }],
      ]));
      expect(json.usage).toEqual(usage);
      expect(responsesUsageCounts(json.usage).cacheRead).toBe(cached);
      expect(responsesUsageCounts(json.usage).inTokens).toBe(input);
    }),
  );

  propTest(
    "usage without details keeps the plain counts and invents no details",
    property(N, N, async (input, output) => {
      const json = await convertResponsesStreamToJson(sseStream([
        ["response.completed", { response: { usage: { input_tokens: input, output_tokens: output, total_tokens: input + output } } }],
      ]));
      expect(json.usage).toEqual({ input_tokens: input, output_tokens: output, total_tokens: input + output });
    }),
  );
});

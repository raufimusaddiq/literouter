import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { normalizeCodeBuddyStream } from "../../open-sse/utils/codebuddyStream.js";

const encode = (text) => new TextEncoder().encode(text);

const frame = (delta, finish = "") => `data: ${JSON.stringify({
  id: "chatcmpl-t", model: "glm-5.2", created: 1,
  choices: [{ index: 0, delta, finish_reason: finish }],
})}\n\n`;

const TRANSCRIPT = frame({ content: "hello" }) + frame({ content: " world" }) + "data: [DONE]\n\n";
const INPUT_EVENTS = 3;

async function pipe(chunks) {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encode(chunk));
      controller.close();
    },
  });
  return new Response(normalizeCodeBuddyStream(body)).text();
}

function events(text) {
  return text.split("\n\n").map((event) => event.trim()).filter(Boolean);
}

function cutAt(text, points) {
  const cuts = [...new Set(points.filter((p) => p > 0 && p < text.length))].sort((a, b) => a - b);
  const chunks = [];
  let previous = 0;
  for (const cut of cuts) {
    chunks.push(text.slice(previous, cut));
    previous = cut;
  }
  chunks.push(text.slice(previous));
  return chunks;
}

const CUT = gen.int({ min: 1, max: TRANSCRIPT.length - 1 });

describe("codebuddy SSE normalization keeps the SSE framing", () => {
  propTest(
    "one blank-line-delimited event per upstream data frame, whatever the chunking",
    property(gen.array(CUT, { maxLength: 8 }), async (points, cx) => {
      const output = await pipe(cutAt(TRANSCRIPT, points));
      const parsed = events(output);
      cx.collect(parsed.length === INPUT_EVENTS + 1 ? "well-framed" : "merged");
      expect(parsed.length, "event-count").toBe(INPUT_EVENTS + 1);
      expect(parsed.at(-1), "done-sentinel").toBe("data: [DONE]");
    }),
  );

  propTest(
    "every output event is a data event",
    property(gen.array(CUT, { maxLength: 8 }), async (points) => {
      const parsed = events(await pipe(cutAt(TRANSCRIPT, points)));
      expect(parsed.every((event) => event.startsWith("data: ")), "data-prefix").toBe(true);
    }),
  );
});

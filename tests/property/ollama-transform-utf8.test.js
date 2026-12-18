import { describe, expect, it } from "bun:test";

import { transformToOllama } from "../../open-sse/utils/ollamaTransform.js";

const encoder = new TextEncoder();

function chunkedResponse(chunks) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

async function readAll(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function contentOf(ndjson) {
  return ndjson
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .map((frame) => frame.message?.content || "")
    .join("");
}

describe("transformToOllama: multi-byte characters split across chunks", () => {
  it("emits the final data line without a trailing newline", async () => {
    const bytes = encoder.encode('data: {"choices":[{"delta":{"content":"終"}}]}');
    const out = await transformToOllama(chunkedResponse([bytes]), "llama3.2").text();
    expect(contentOf(out)).toBe("終");
  });

  it("keeps a CJK character that straddles the chunk boundary intact", async () => {
    const payload = `data: ${JSON.stringify({ choices: [{ delta: { content: "\u4f60\u597d\u4e16\u754c" } }] })}\n`
      + "data: [DONE]\n";
    const bytes = encoder.encode(payload);
    const cut = bytes.indexOf(0xe4) + 1;
    expect(bytes[cut - 1]).toBe(0xe4);

    const out = await readAll(transformToOllama(
      chunkedResponse([bytes.slice(0, cut), bytes.slice(cut)]),
      "llama3.2",
    ));

    expect(contentOf(out)).toBe("\u4f60\u597d\u4e16\u754c");
  });

  it("keeps an emoji that straddles the chunk boundary intact", async () => {
    const payload = `data: ${JSON.stringify({ choices: [{ delta: { content: "\ud83d\ude80 go" } }] })}\n`
      + "data: [DONE]\n";
    const bytes = encoder.encode(payload);
    const cut = bytes.indexOf(0xf0) + 2;
    expect(bytes[cut - 2]).toBe(0xf0);

    const out = await readAll(transformToOllama(
      chunkedResponse([bytes.slice(0, cut), bytes.slice(cut)]),
      "llama3.2",
    ));

    expect(contentOf(out)).toBe("\ud83d\ude80 go");
  });
});

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  createRequestLogStore,
  redactReasoning,
  redactReasoningText,
} from "../../open-sse/utils/requestLogger.js";
import { __test__ } from "../../src/lib/db/repos/requestDetailsRepo.js";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const TOKEN = gen.array(gen.constantFrom(...ALPHABET.split("")), { minLength: 1, maxLength: 24 });

function reasoningBody(secret) {
  return {
    messages: [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "plan", signature: secret },
          { type: "redacted_thinking", data: "opaque", signature: secret },
        ],
      },
      { role: "user", content: "hello" },
    ],
    thoughtSignature: secret,
    encrypted_content: secret,
    reasoning_encrypted_content: secret,
    nested: { signature: secret, thoughtSignature: secret, encrypted_content: secret },
  };
}

describe("reasoning redaction", () => {
  propTest(
    "JSON replacer redacts reasoning fields",
    property(TOKEN, (chars) => {
      const secret = `sig_${chars.join("")}`;
      const text = JSON.stringify(reasoningBody(secret), redactReasoning);
      expect(text).not.toContain(secret);
      expect(text).toContain("[redacted]");
      const parsed = JSON.parse(text);
      expect(parsed.messages[0].content[0].signature).toBe("[redacted]");
      expect(parsed.thoughtSignature).toBe("[redacted]");
      expect(parsed.encrypted_content).toBe("[redacted]");
      expect(parsed.reasoning_encrypted_content).toBe("[redacted]");
      expect(parsed.nested.signature).toBe("[redacted]");
      expect(parsed.nested.thoughtSignature).toBe("[redacted]");
      expect(parsed.nested.encrypted_content).toBe("[redacted]");
      expect(parsed.messages[0].content[0].thinking).toBe("plan");
    }),
  );

  propTest(
    "text redaction removes serialized signature values",
    property(TOKEN, (chars) => {
      const secret = `sig_${chars.join("")}`;
      const safe = redactReasoningText(JSON.stringify(reasoningBody(secret)));
      expect(safe).not.toContain(secret);
      expect(safe).toContain("[redacted]");
    }),
  );

  propTest(
    "request details redact reasoning fields in objects and strings",
    property(TOKEN, (chars) => {
      const secret = `sig_${chars.join("")}`;
      const body = reasoningBody(secret);
      const bounded = __test__.boundField(body, 100000);
      expect(JSON.stringify(bounded)).not.toContain(secret);
      expect(bounded.messages[0].content[0].signature).toBe("[redacted]");
      expect(bounded.thoughtSignature).toBe("[redacted]");
      expect(bounded.encrypted_content).toBe("[redacted]");
      expect(bounded.messages[1].content).toBe("hello");
      const fromString = __test__.boundField(JSON.stringify(body), 100000);
      expect(fromString).not.toContain(secret);
      const oversized = __test__.boundField({ ...body, blob: "x".repeat(200000) }, 512);
      expect(JSON.stringify(oversized)).not.toContain(secret);
    }),
  );

  it("redacts reasoning values in request log files and provider chunks", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lr-redact-log-"));
    const secret = "sig_log_secret_123";
    const body = reasoningBody(secret);
    try {
      const mod = createRequestLogStore({
        ENABLE_REQUEST_LOGS: "true",
        REQUEST_LOG_PAYLOADS: "true",
        REQUEST_LOG_DIR: dir,
        REQUEST_LOG_MAX_SESSIONS: "50",
      });
      const logger = await mod.createRequestLogger("openai", "claude", "model-x");
      logger.logClientRawRequest("/v1/chat/completions", body, {});
      logger.logRawRequest(body, {});
      logger.logOpenAIRequest(body);
      logger.logTargetRequest("https://up.example/v1/messages", {}, body);
      logger.logProviderResponse(200, "OK", {}, body);
      logger.logConvertedResponse(body);
      logger.logError(new Error("boom"), body);
      const sseChunk = `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: secret },
      })}\n\n`;
      logger.appendProviderChunk(sseChunk.slice(0, 30));
      logger.appendProviderChunk(sseChunk.slice(30));
      logger.appendOpenAIChunk(JSON.stringify({ signature: secret }));
      logger.appendConvertedChunk(`data: ${JSON.stringify({ thoughtSignature: secret, encrypted_content: secret })}\n\n`);
      await logger.close();
      const files = fs.readdirSync(logger.sessionPath);
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) {
        const text = fs.readFileSync(path.join(logger.sessionPath, file), "utf8");
        expect(text).not.toContain(secret);
        if (file !== ".literouter-owner") expect(text).toContain("[redacted]");
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps thinking text while redacting signatures", () => {
    const secret = "sig_detail_secret_456";
    const bounded = __test__.boundField(reasoningBody(secret), 100000);
    expect(bounded.messages[0].content[0]).toEqual({
      type: "thinking",
      thinking: "plan",
      signature: "[redacted]",
    });
    expect(bounded.reasoning_encrypted_content).toBe("[redacted]");
  });
});

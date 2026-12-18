import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  REDACTED,
  fingerprintKey,
  isKeyFingerprint,
  redactClientHeaders,
  redactUpstreamHeaders
} from "../../open-sse/utils/keyFingerprint.js";

const LOG_ENV_KEYS = [
  "ENABLE_REQUEST_LOGS",
  "REQUEST_LOG_PAYLOADS",
  "REQUEST_LOG_DIR",
  "REQUEST_LOG_MAX_SESSIONS",
  "REQUEST_LOG_PRUNE_INTERVAL_MS",
  "REQUEST_LOG_MAX_FILE_KB",
  "REQUEST_LOG_MAX_SESSION_KB",
  "REQUEST_LOG_MAX_QUEUE_KB",
  "REQUEST_LOG_MAX_QUEUE_ENTRIES",
  "REQUEST_LOG_MAX_SIZE_MB"
];

let moduleSeq = 0;

async function withLogModule(env, fn) {
  const previous = Object.fromEntries(LOG_ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of LOG_ENV_KEYS) delete process.env[key];
  Object.assign(process.env, { ENABLE_REQUEST_LOGS: "true", ...env });
  const url = new URL("../../open-sse/utils/requestLogger.js", import.meta.url);
  url.searchParams.set("audit", String(++moduleSeq));
  try {
    const mod = await import(url.href);
    return await fn(mod);
  } finally {
    for (const key of LOG_ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "lr-audit-log-"));
}

const SECRET_TOKEN = gen.string({ minLength: 1, maxLength: 32 });
const SENSITIVE_HEADER = gen.constantFrom(
  "Cookie",
  "Set-Cookie",
  "Authorization",
  "X-Api-Key",
  "Proxy-Authorization",
  "X-Auth-Token",
  "X-Secret-Header"
);

describe("audit logging redaction and bounds", () => {
  propTest(
    "sensitive headers never retain their raw value",
    property(SENSITIVE_HEADER, SECRET_TOKEN, (name, token) => {
      const raw = `sk-live-${token}`;
      const client = redactClientHeaders({ [name]: raw });
      const upstream = redactUpstreamHeaders({ [name]: raw });
      expect(JSON.stringify(client)).not.toContain(raw);
      expect(JSON.stringify(upstream)).not.toContain(raw);
      const lower = name.toLowerCase();
      if (lower === "authorization" || lower === "x-api-key") {
        expect(isKeyFingerprint(client[name])).toBe(true);
        expect(client[name]).toBe(fingerprintKey(raw));
      } else {
        expect(client[name]).toBe(REDACTED);
      }
      expect(upstream[name]).toBe(REDACTED);
    })
  );

  it("redacts Headers instances and preserves allowlisted upstream diagnostics", () => {
    const upstream = redactUpstreamHeaders(new Headers({
      "Content-Type": "application/json",
      "X-Request-Id": "req_123",
      "Set-Cookie": "sid=upstream-secret; HttpOnly",
      "X-Custom-Secret": "hidden"
    }));
    expect(upstream["content-type"]).toBe("application/json");
    expect(upstream["x-request-id"]).toBe("req_123");
    expect(upstream["set-cookie"]).toBe(REDACTED);
    expect(upstream["x-custom-secret"]).toBe(REDACTED);
    const client = redactClientHeaders(new Headers({
      Authorization: "Bearer sk-client-secret",
      Cookie: "session=client-secret"
    }));
    expect(isKeyFingerprint(client.authorization)).toBe(true);
    expect(client.cookie).toBe(REDACTED);
  });

  it("redacts tuple-array headers instead of treating arrays as entry iterators", () => {
    const client = redactClientHeaders([
      ["Authorization", "Bearer sk-tuple-secret"],
      ["Cookie", "sid=tuple-cookie"],
      ["X-Custom", "visible"]
    ]);
    expect(JSON.stringify(client)).not.toContain("sk-tuple-secret");
    expect(JSON.stringify(client)).not.toContain("tuple-cookie");
    expect(isKeyFingerprint(client.Authorization)).toBe(true);
    expect(client.Cookie).toBe(REDACTED);
    expect(client["X-Custom"]).toBe("visible");
    const upstream = redactUpstreamHeaders([["Authorization", "Bearer upstream-tuple"], ["Content-Type", "application/json"]]);
    expect(JSON.stringify(upstream)).not.toContain("upstream-tuple");
    expect(upstream.Authorization).toBe(REDACTED);
    expect(upstream["Content-Type"]).toBe("application/json");
  });

  it("logs metadata only by default without creating payload files", async () => {
    const dir = tempDir();
    try {
      await withLogModule({ REQUEST_LOG_DIR: dir, REQUEST_LOG_MAX_SESSIONS: "50" }, async (mod) => {
        const logger = await mod.createRequestLogger("openai", "openai", "metadata-model");
        expect(logger.getStats().payloadsEnabled).toBe(false);
        logger.logClientRawRequest(
          "/v1/chat/completions",
          { api_key: "sk-default-body-secret", prompt: "hello" },
          [["Authorization", "Bearer sk-default-header-secret"]]
        );
        logger.logTargetRequest("https://up.example/v1?key=default-url-secret", [["Authorization", "Bearer upstream-secret"]], { prompt: "hello" });
        logger.logProviderResponse(200, "OK", [["Set-Cookie", "sid=default-cookie"]], { text: "raw-response" });
        logger.appendProviderChunk("raw-stream-secret");
        await logger.close();
        const files = fs.readdirSync(logger.sessionPath);
        expect(files).not.toContain("5_res_provider.txt");
        const clientText = fs.readFileSync(path.join(logger.sessionPath, "1_req_client.json"), "utf8");
        const client = JSON.parse(clientText);
        expect(client.metadata).toBe(true);
        expect(client.endpoint).toBe("/v1/chat/completions");
        expect(client.body).toBeUndefined();
        expect(client.headers).toBeUndefined();
        expect(clientText).not.toContain("sk-default-body-secret");
        expect(clientText).not.toContain("sk-default-header-secret");
        const providerText = fs.readFileSync(path.join(logger.sessionPath, "5_res_provider.json"), "utf8");
        expect(providerText).not.toContain("raw-response");
        expect(providerText).not.toContain("default-cookie");
        const targetText = fs.readFileSync(path.join(logger.sessionPath, "4_req_target.json"), "utf8");
        expect(targetText).not.toContain("default-url-secret");
        expect(targetText).not.toContain("upstream-secret");
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives same-millisecond loggers unique directories", async () => {
    const dir = tempDir();
    try {
      await withLogModule({ REQUEST_LOG_DIR: dir, REQUEST_LOG_MAX_SESSIONS: "100" }, async (mod) => {
        const loggers = await Promise.all(
          Array.from({ length: 6 }, () => mod.createRequestLogger("openai", "claude", "model-x"))
        );
        const paths = loggers.map((logger) => logger.sessionPath);
        expect(paths.every(Boolean)).toBe(true);
        expect(new Set(paths).size).toBe(paths.length);
        for (const sessionPath of paths) expect(fs.existsSync(sessionPath)).toBe(true);
        await Promise.all(loggers.map((logger) => logger.close()));
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts headers and bodies and bounds serialized payloads", async () => {
    const dir = tempDir();
    try {
      await withLogModule({
        REQUEST_LOG_DIR: dir,
        REQUEST_LOG_PAYLOADS: "true",
        REQUEST_LOG_MAX_FILE_KB: "1",
        REQUEST_LOG_MAX_SESSION_KB: "2",
        REQUEST_LOG_MAX_SESSIONS: "50"
      }, async (mod) => {
        const logger = await mod.createRequestLogger("openai", "openai", "model-x");
        logger.logClientRawRequest(
          "/v1/chat/completions",
          { api_key: "sk-body-client-secret", messages: [{ role: "user", content: "hello" }] },
          new Headers({ Authorization: "Bearer sk-client-header-secret", Cookie: "session=client-cookie" })
        );
        logger.logTargetRequest(
          "https://up.example/v1/chat?key=url-secret",
          new Headers({ Authorization: "Bearer upstream-secret", "Content-Type": "application/json" }),
          { api_key: "sk-body-target-secret", prompt: "hi" }
        );
        logger.logProviderResponse(
          200,
          "OK",
          new Headers({
            "Set-Cookie": "sid=upstream-cookie",
            "Content-Type": "application/json",
            "X-Request-Id": "req-123",
            "X-Custom-Token": "hidden-upstream-token"
          }),
          { big: "x".repeat(20_000) }
        );
        await logger.flush();

        const clientText = fs.readFileSync(path.join(logger.sessionPath, "1_req_client.json"), "utf8");
        const client = JSON.parse(clientText);
        expect(clientText).not.toContain("sk-client-header-secret");
        expect(clientText).not.toContain("sk-body-client-secret");
        expect(clientText).not.toContain("client-cookie");
        expect(isKeyFingerprint(client.headers.authorization)).toBe(true);
        expect(client.headers.cookie).toBe(REDACTED);
        expect(client.body.api_key).toBe(REDACTED);
        expect(client.body.messages).toEqual([{ role: "user", content: "hello" }]);

        const targetText = fs.readFileSync(path.join(logger.sessionPath, "4_req_target.json"), "utf8");
        const target = JSON.parse(targetText);
        expect(targetText).not.toContain("upstream-secret");
        expect(targetText).not.toContain("url-secret");
        expect(targetText).not.toContain("sk-body-target-secret");
        expect(target.url).toBe("https://up.example/v1/chat");
        expect(target.headers["content-type"]).toBe("application/json");
        expect(target.headers.authorization).toBe(REDACTED);
        expect(target.body.api_key).toBe(REDACTED);
        expect(target.body.prompt).toBe("hi");

        const providerPath = path.join(logger.sessionPath, "5_res_provider.json");
        const providerText = fs.readFileSync(providerPath, "utf8");
        const provider = JSON.parse(providerText);
        expect(Buffer.byteLength(providerText)).toBeLessThanOrEqual(1024);
        expect(provider.log_truncated).toBe(true);
        expect(providerText).not.toContain("upstream-cookie");
        expect(providerText).not.toContain("hidden-upstream-token");
        expect(provider.headers["content-type"]).toBe("application/json");
        expect(provider.headers["x-request-id"]).toBe("req-123");
        expect(provider.headers["set-cookie"]).toBe(REDACTED);
        expect(provider.body.big).toContain("[TRUNCATED]");
        await logger.close();
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bounds stream bytes and queued chunks while reporting drops", async () => {
    const dir = tempDir();
    try {
      await withLogModule({
        REQUEST_LOG_DIR: dir,
        REQUEST_LOG_PAYLOADS: "true",
        REQUEST_LOG_MAX_FILE_KB: "128",
        REQUEST_LOG_MAX_SESSION_KB: "256",
        REQUEST_LOG_MAX_QUEUE_KB: "32",
        REQUEST_LOG_MAX_SESSIONS: "50"
      }, async (mod) => {
        const logger = await mod.createRequestLogger("openai", "openai", "stream-model");
        for (let i = 0; i < 8; i += 1) logger.appendProviderChunk("a".repeat(8192));
        await logger.flush();
        const stats = logger.getStats();
        expect(stats.droppedEntries).toBeGreaterThanOrEqual(4);
        expect(stats.droppedBytes).toBeGreaterThan(0);
        const text = fs.readFileSync(path.join(logger.sessionPath, "5_res_provider.txt"), "utf8");
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(32 * 1024);
        expect(text.length).toBeGreaterThan(0);
        await logger.close();
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("truncates oversized stream chunks and ignores appends after close", async () => {
    const dir = tempDir();
    try {
      await withLogModule({
        REQUEST_LOG_DIR: dir,
        REQUEST_LOG_PAYLOADS: "true",
        REQUEST_LOG_MAX_FILE_KB: "1",
        REQUEST_LOG_MAX_SESSION_KB: "2",
        REQUEST_LOG_MAX_SESSIONS: "50"
      }, async (mod) => {
        const logger = await mod.createRequestLogger("openai", "openai", "stream-model");
        logger.appendProviderChunk("a".repeat(5000));
        logger.appendProviderChunk("b".repeat(5000));
        await logger.close();
        logger.appendProviderChunk("after-close");
        const text = fs.readFileSync(path.join(logger.sessionPath, "5_res_provider.txt"), "utf8");
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1024);
        expect(text).toContain("[TRUNCATED]");
        expect(text).not.toContain("after-close");
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bounds queued chunk entries even for tiny writes", async () => {
    const dir = tempDir();
    try {
      await withLogModule({
        REQUEST_LOG_DIR: dir,
        REQUEST_LOG_PAYLOADS: "true",
        REQUEST_LOG_MAX_QUEUE_ENTRIES: "4",
        REQUEST_LOG_MAX_SESSIONS: "50"
      }, async (mod) => {
        const logger = await mod.createRequestLogger("openai", "openai", "queue-model");
        for (let i = 0; i < 40; i += 1) logger.appendProviderChunk("a");
        await logger.close();
        const stats = logger.getStats();
        expect(stats.droppedEntries).toBeGreaterThanOrEqual(36);
        expect(stats.queuedEntries).toBe(0);
        const text = fs.readFileSync(path.join(logger.sessionPath, "5_res_provider.txt"), "utf8");
        expect(text.length).toBeLessThanOrEqual(4);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prunes only owned sessions in the dedicated directory and preserves sentinels", async () => {
    const dir = tempDir();
    const blocker = path.join(dir, "not-a-directory");
    fs.writeFileSync(blocker, "x");
    const rootSentinel = path.join(dir, "customer-data");
    fs.mkdirSync(rootSentinel, { recursive: true });
    fs.writeFileSync(path.join(rootSentinel, "keep.txt"), "keep");
    const dedicated = path.join(dir, "request-logs");
    const unrelated = path.join(dedicated, "unrelated-session");
    fs.mkdirSync(unrelated, { recursive: true });
    fs.writeFileSync(path.join(unrelated, "keep.txt"), "keep");
    try {
      await withLogModule({
        REQUEST_LOG_DIR: dir,
        REQUEST_LOG_MAX_SESSIONS: "10",
        REQUEST_LOG_PRUNE_INTERVAL_MS: "3600000"
      }, async (mod) => {
        const first = await mod.createRequestLogger("openai", "openai", "prune-model");
        expect(path.dirname(path.dirname(first.sessionPath))).toBe(dir);
        expect(path.basename(path.dirname(first.sessionPath))).toBe("request-logs");
        await first.close();
        await new Promise((resolve) => setTimeout(resolve, 20));
        const second = await mod.createRequestLogger("openai", "openai", "prune-model");
        await second.close();
        const owned = fs.readdirSync(dedicated, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name !== "unrelated-session");
        expect(owned.length).toBe(2);
      });
      await withLogModule({
        REQUEST_LOG_DIR: dir,
        REQUEST_LOG_MAX_SESSIONS: "1",
        REQUEST_LOG_PRUNE_INTERVAL_MS: "3600000"
      }, async (mod) => {
        for (let i = 0; i < 3; i += 1) {
          const logger = await mod.createRequestLogger("openai", "openai", "pressure-model");
          await logger.close();
          if (i === 0) await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
        const owned = fs.readdirSync(dedicated, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name !== "unrelated-session");
        expect(owned.length).toBeLessThanOrEqual(1);
        expect(fs.existsSync(path.join(rootSentinel, "keep.txt"))).toBe(true);
        expect(fs.existsSync(path.join(unrelated, "keep.txt"))).toBe(true);
      });
      await withLogModule({
        REQUEST_LOG_DIR: path.join(blocker, "logs"),
        REQUEST_LOG_MAX_SESSIONS: "10"
      }, async (mod) => {
        const logger = await mod.createRequestLogger("openai", "openai", "broken");
        expect(logger.sessionPath).toBeNull();
        logger.logError(new Error("boom"), { api_key: "sk-secret" });
        await logger.flush();
        await logger.close();
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

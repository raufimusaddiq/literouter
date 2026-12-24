import { afterEach, describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { error, errorLine, request, warn } from "../../src/sse/utils/logger.js";

const original = {
  stdout: Object.getOwnPropertyDescriptor(process.stdout, "isTTY"),
  stderr: Object.getOwnPropertyDescriptor(process.stderr, "isTTY"),
  noColor: Object.prototype.hasOwnProperty.call(process.env, "NO_COLOR") ? process.env.NO_COLOR : undefined,
};

function setTTY(stream, value) {
  Object.defineProperty(stream, "isTTY", { value, configurable: true, writable: true });
}

function restoreTTY(stream, descriptor) {
  if (descriptor) Object.defineProperty(stream, descriptor);
  else delete stream.isTTY;
}

function setNoColor(value) {
  if (value === undefined) delete process.env.NO_COLOR;
  else process.env.NO_COLOR = value;
}

function capture({ stdout, stderr, noColor }) {
  setTTY(process.stdout, stdout);
  setTTY(process.stderr, stderr);
  setNoColor(noColor);
  const calls = { log: [], warn: [], error: [], debug: [] };
  const saved = {};
  for (const level of Object.keys(calls)) {
    saved[level] = console[level];
    console[level] = (...args) => calls[level].push(args.join(" "));
  }
  try {
    request("POST", "/v1/test");
    warn("TAG", "warn message");
    error("TAG", "error message");
    errorLine("TAG", "!", "error line");
  } finally {
    for (const level of Object.keys(saved)) console[level] = saved[level];
  }
  return {
    request: calls.log[0],
    warn: calls.warn[0],
    error: calls.error[0],
    errorLine: calls.error[1],
  };
}

afterEach(() => {
  restoreTTY(process.stdout, original.stdout);
  restoreTTY(process.stderr, original.stderr);
  setNoColor(original.noColor);
});

describe("logger ANSI colors", () => {
  it("colors each line on a terminal", () => {
    const out = capture({ stdout: true, stderr: true, noColor: undefined });
    expect(out.request).toMatch(/^\x1b\[36m.*\x1b\[0m$/);
    expect(out.warn).toMatch(/^\x1b\[33m.*\x1b\[0m$/);
    expect(out.error).toMatch(/^\x1b\[31m.*\x1b\[0m$/);
    expect(out.errorLine).not.toContain("\x1b");
  });

  it("emits plain text when output is piped", () => {
    const out = capture({ stdout: undefined, stderr: undefined, noColor: undefined });
    for (const text of Object.values(out)) expect(text).not.toContain("\x1b");
  });

  it("checks the stream each line is written to", () => {
    const out = capture({ stdout: true, stderr: undefined, noColor: undefined });
    expect(out.request).toContain("\x1b[36m");
    expect(out.warn).not.toContain("\x1b");
    expect(out.error).not.toContain("\x1b");
  });

  it("respects NO_COLOR only when non-empty", () => {
    const off = capture({ stdout: true, stderr: true, noColor: "1" });
    for (const text of Object.values(off)) expect(text).not.toContain("\x1b");
    const on = capture({ stdout: true, stderr: true, noColor: "" });
    expect(on.request).toContain("\x1b[36m");
    expect(on.warn).toContain("\x1b[33m");
    expect(on.error).toContain("\x1b[31m");
  });

  it("routes error and debug logs through matching console methods", async () => {
    const previousLevel = process.env.LOG_LEVEL;
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.LOG_LEVEL = "DEBUG";
    process.env.NODE_ENV = "test";
    const seen = [];
    const saved = { log: console.log, debug: console.debug };
    console.log = (...args) => seen.push(["log", args.join(" ")]);
    console.debug = (...args) => seen.push(["debug", args.join(" ")]);
    try {
      const { debug } = await import("../../src/sse/utils/logger.js?debug-level");
      debug("TAG", "debug message");
      const { dbg } = await import("../../open-sse/utils/debugLog.js?debug-method");
      dbg("TAG", "dbg message");
    } finally {
      console.log = saved.log;
      console.debug = saved.debug;
      if (previousLevel === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = previousLevel;
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
    expect(seen).toHaveLength(2);
    expect(seen[0][0]).toBe("debug");
    expect(seen[0][1]).toContain("debug message");
    expect(seen[1][0]).toBe("debug");
    expect(seen[1][1]).toContain("dbg message");
  });
});

const CHARS = "abcdefghijklmnopqrstuvwxyz0123456789 ";
const MESSAGE = gen.array(gen.constantFrom(...CHARS.split("")), { minLength: 1, maxLength: 24 });

describe("logger color property", () => {
  propTest(
    "terminal output is colored and NO_COLOR output is plain",
    property(MESSAGE, (chars) => {
      const message = chars.join("");
      setTTY(process.stderr, true);
      setNoColor(undefined);
      const calls = [];
      const saved = console.warn;
      console.warn = (...args) => calls.push(args.join(" "));
      try {
        warn("TAG", message);
      } finally {
        console.warn = saved;
      }
      expect(calls[0]).toContain("\x1b[33m");
      expect(calls[0]).toContain(message);
      expect(calls[0]).toMatch(/\x1b\[0m$/);
      setNoColor("1");
      const plain = [];
      console.warn = (...args) => plain.push(args.join(" "));
      try {
        warn("TAG", message);
      } finally {
        console.warn = saved;
      }
      expect(plain[0]).not.toContain("\x1b");
      expect(plain[0]).toContain(message);
    }),
  );
});

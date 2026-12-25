import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  clearConsoleLogs,
  getConsoleEmitter,
  getConsoleLogs,
  initConsoleLogCapture,
} from "../../src/lib/consoleLogBuffer.js";

const LEVELS = ["log", "info", "warn", "error", "debug"];
const originals = {};
for (const level of LEVELS) originals[level] = console[level];

initConsoleLogCapture();
const state = global._consoleLogBufferState;
const savedOriginals = { ...state.originals };
for (const level of LEVELS) state.originals[level] = () => {};

function resetBuffer() {
  clearConsoleLogs();
  state.pendingLines.length = 0;
  if (state.flushTimer) {
    clearTimeout(state.flushTimer);
    state.flushTimer = null;
  }
}

beforeEach(resetBuffer);

afterAll(() => {
  resetBuffer();
  clearConsoleLogs();
  for (const level of LEVELS) console[level] = originals[level];
  Object.assign(state.originals, savedOriginals);
  state.patched = false;
});

const CHARS = "abcdefghijklmnopqrstuvwxyz0123456789 ";
const MESSAGE = gen.array(gen.constantFrom(...CHARS.split("")), { minLength: 1, maxLength: 24 });
const LEVEL = gen.constantFrom(...LEVELS);

describe("console log buffer levels", () => {
  it("stores the console method level with each line", () => {
    console.warn("warned");
    console.error("errored");
    console.debug("debugged");
    console.log("logged");
    console.info("informed");
    const logs = getConsoleLogs();
    expect(logs.find((entry) => entry.line === "warned")).toEqual({ line: "warned", level: "warn" });
    expect(logs.find((entry) => entry.line === "errored")).toEqual({ line: "errored", level: "error" });
    expect(logs.find((entry) => entry.line === "debugged")).toEqual({ line: "debugged", level: "debug" });
    expect(logs.find((entry) => entry.line === "logged")).toEqual({ line: "logged", level: "log" });
    expect(logs.find((entry) => entry.line === "informed")).toEqual({ line: "informed", level: "info" });
  });

  it("emits the level on the batched lines event", () => {
    const received = [];
    const emitter = getConsoleEmitter();
    const onLines = (lines) => received.push(...lines);
    emitter.on("lines", onLines);
    try {
      for (let i = 0; i < 50; i += 1) console.warn(`batch-${i}`);
    } finally {
      emitter.off("lines", onLines);
    }
    expect(received.find((entry) => entry.line === "batch-0")).toEqual({ line: "batch-0", level: "warn" });
    expect(received).toHaveLength(50);
  });

  propTest(
    "every console method keeps its level and line",
    property(LEVEL, MESSAGE, (level, chars) => {
      const message = chars.join("");
      resetBuffer();
      console[level](message);
      const logs = getConsoleLogs();
      expect(logs).toHaveLength(1);
      expect(logs[0]).toEqual({ line: message, level });
    }),
  );
});

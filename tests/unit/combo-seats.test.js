import { describe, expect, it } from "bun:test";
import { fanOutSeats } from "../../src/sse/services/comboSeats.js";

const AVAILABLE = ["kn/hy4-flash", "ocg/hy4-flash", "oc/hy4-flash-free", "kn/glm-5-4"];

describe("fanOutSeats", () => {
  it("expands a bare model name to every provider serving it", () => {
    expect(fanOutSeats(["hy4-flash"], AVAILABLE)).toEqual(["kn/hy4-flash", "ocg/hy4-flash"]);
  });

  it("keeps prefixed seats and nested combo names untouched", () => {
    expect(fanOutSeats(["kn/glm-5-4", "researcher"], AVAILABLE, new Set(["researcher"]))).toEqual(["kn/glm-5-4", "researcher"]);
  });

  it("keeps a bare seat that no provider serves so aliases still resolve", () => {
    expect(fanOutSeats(["grok-build"], AVAILABLE)).toEqual(["grok-build"]);
  });

  it("keeps a bare seat that is a model alias", () => {
    expect(fanOutSeats(["hy4-flash"], AVAILABLE, new Set(), { "hy4-flash": "kn/hy4-flash" })).toEqual(["hy4-flash"]);
  });

  it("drops duplicate seats produced by overlapping entries", () => {
    expect(fanOutSeats(["hy4-flash", "kn/hy4-flash"], AVAILABLE)).toEqual(["kn/hy4-flash", "ocg/hy4-flash"]);
  });

  it("does not match a model id that merely starts with the bare seat", () => {
    expect(fanOutSeats(["hy4-flash"], AVAILABLE)).not.toContain("oc/hy4-flash-free");
  });
});

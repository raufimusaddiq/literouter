import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");
const ENTRY_POINTS = ["open-sse/index.js", "src/sse/handlers/chat.js"];

function firstImport(file) {
  const source = fs.readFileSync(path.join(ROOT, file), "utf8");
  return source.split("\n").find((line) => line.startsWith("import ")) ?? "";
}

describe("outbound proxy patch order", () => {
  it("imports proxyFetch first in every entry point that patches global fetch", () => {
    const offenders = ENTRY_POINTS.filter((file) => !/proxyFetch\.js/.test(firstImport(file)));
    expect(offenders).toEqual([]);
  });
});

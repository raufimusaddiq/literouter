import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");
const REGISTRY_DIR = path.join(ROOT, "open-sse/providers/registry");
const INDEX = path.join(REGISTRY_DIR, "index.js");

const INTENTIONALLY_UNREGISTERED = new Map([
  ["devin-cli.js", "spawns a local agent with shell and filesystem access, so it stays out of the registry"],
]);

function indexSource() {
  return fs.readFileSync(INDEX, "utf8");
}

function entryFiles() {
  return fs.readdirSync(REGISTRY_DIR).filter((file) => file.endsWith(".js") && file !== "index.js").sort();
}

function importedPairs(source) {
  return [...source.matchAll(/^import\s+(\w+)\s+from\s+["']\.\/([^"']+)["'];/gm)].map((m) => ({
    identifier: m[1],
    file: m[2],
  }));
}

function exportedIdentifiers(source) {
  const body = source.slice(source.indexOf("export default ["));
  return [...body.matchAll(/^\s*(\w+),/gm)].map((m) => m[1]);
}

describe("provider registry index", () => {
  it("imports every registry entry file that is not deliberately unregistered", () => {
    const imported = new Set(importedPairs(indexSource()).map((pair) => pair.file));
    const missing = entryFiles().filter((file) => !imported.has(file) && !INTENTIONALLY_UNREGISTERED.has(file));
    expect(missing).toEqual([]);
  });

  it("keeps the unregistered list free of entries that are registered again", () => {
    const imported = new Set(importedPairs(indexSource()).map((pair) => pair.file));
    const stale = [...INTENTIONALLY_UNREGISTERED.keys()].filter((file) => imported.has(file));
    expect(stale).toEqual([]);
  });

  it("exports exactly the identifiers it imports", () => {
    const source = indexSource();
    expect(exportedIdentifiers(source).sort()).toEqual(importedPairs(source).map((pair) => pair.identifier).sort());
  });

  it("exports no identifier twice", () => {
    const exported = exportedIdentifiers(indexSource());
    expect(exported.length).toBe(new Set(exported).size);
  });
});

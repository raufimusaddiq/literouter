import fs from "node:fs";
import path from "node:path";
import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";

const REGISTRY = path.resolve(import.meta.dir, "../../open-sse/providers/registry");
const INDEX_SOURCE = fs.readFileSync(path.join(REGISTRY, "index.js"), "utf8");
const UNREGISTERED = new Set(["devin-cli.js"]);
const IMPORTS = [...INDEX_SOURCE.matchAll(/^import\s+(\w+)\s+from\s+["']\.\/([^"']+)["'];/gm)]
  .map(([, identifier, file]) => ({ identifier, file }));
const EXPORTED = [...INDEX_SOURCE.slice(INDEX_SOURCE.indexOf("export default [")).matchAll(/^\s*(\w+),/gm)]
  .map(([, identifier]) => identifier);
const FILES = fs.readdirSync(REGISTRY).filter((file) => file.endsWith(".js") && file !== "index.js").sort();

describe("provider registry index", () => {
  propTest(
    "every entry file is imported by the index",
    property(gen.constantFrom(...FILES), (file, cx) => {
      cx.collect(UNREGISTERED.has(file) ? "deliberately-unregistered" : "registered");
      if (UNREGISTERED.has(file)) return;
      expect(IMPORTS.some((pair) => pair.file === file), `registered:${file}`).toBe(true);
    }),
  );

  propTest(
    "every entry file is actually used by the export list",
    property(gen.constantFrom(...IMPORTS), ({ identifier, file }, cx) => {
      cx.collect(EXPORTED.includes(identifier) ? "exported" : "imported-only");
      expect(EXPORTED.includes(identifier), `used:${file}`).toBe(true);
    }),
  );

  propTest(
    "the registry exports no provider twice",
    property(gen.constantFrom(...EXPORTED), (identifier) => {
      expect(EXPORTED.filter((name) => name === identifier).length, `unique:${identifier}`).toBe(1);
    }),
  );

  propTest(
    "the deliberate exceptions stay unregistered",
    property(gen.constantFrom(...UNREGISTERED), (file) => {
      expect(IMPORTS.some((pair) => pair.file === file), `unregistered:${file}`).toBe(false);
    }),
  );
});

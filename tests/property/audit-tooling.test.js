import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { fileSizes } from "../../scripts/bench/mock-suite.mjs";
import { isDirectiveText } from "../../scripts/comments/directives.mjs";

const ROOT = path.resolve(import.meta.dir, "../..");
const suiteSource = fs.readFileSync(path.join(ROOT, "scripts/bench/mock-suite.mjs"), "utf8");
const ruleSource = fs.readFileSync(path.join(ROOT, "eslint-rules/no-comments.mjs"), "utf8");

describe("audit tooling boundaries", () => {
  propTest(
    "mock-suite scans only its supplied data dir",
    property(gen.constantFrom("parent", "child"), (side) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "lr-audit-tooling-"));
      try {
        const parent = path.join(root, "parent");
        const child = path.join(root, "child");
        fs.mkdirSync(parent);
        fs.mkdirSync(child);
        fs.writeFileSync(path.join(parent, "parent-sentinel"), "parent");
        fs.writeFileSync(path.join(child, "child-sentinel"), "child");
        const files = Object.fromEntries(fileSizes(child));
        expect(files["child-sentinel"], side).toBe(5);
        expect(files["parent-sentinel"], side).toBeUndefined();
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  propTest(
    "mock-suite uses temp dataDir without the parent resolver",
    property(gen.constantFrom("import", "resolver", "usage", "db"), (check) => {
      expect(suiteSource.includes("cli/hooks/dataDir"), check).toBe(false);
      expect(suiteSource.includes("resolveDataDir"), check).toBe(false);
      expect(suiteSource.includes("usageOf = () => fileSizes(dataDir)"), check).toBe(true);
      expect(suiteSource.includes('fileSizes(path.join(dataDir, "db"), /^data.sqlite/)'), check).toBe(true);
    }),
  );

  propTest(
    "eslint rule avoids the espree-backed comment library",
    property(gen.constantFrom("lib", "directives"), (check) => {
      expect(ruleSource.includes("scripts/comments/lib.mjs"), check).toBe(false);
      expect(ruleSource.includes("scripts/comments/directives.mjs"), check).toBe(true);
    }),
  );

  propTest(
    "directive helper keeps directives and flags ordinary comments",
    property(gen.constantFrom("eslint-disable-next-line x", "/* @ts-ignore */", "// webpackChunkName"), (text) => {
      expect(isDirectiveText(text), text).toBe(true);
    }),
  );

  propTest(
    "directive helper rejects ordinary prose",
    property(gen.constantFrom("plain note", "todo fix", "react hook"), (text) => {
      expect(isDirectiveText(text), text).toBe(false);
    }),
  );
});

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");
const TESTS_DIR = path.join(ROOT, "tests");
const SUITE_LIVE_FILE = /(?:\.real|\.e2e)\.test\.(?:js|mjs)$/;
const CONFIG_EXCLUDED_FILE = /\.live\.test\.(?:js|mjs)$/;
const OPT_IN_FLAG = /process\.env\.(?:RUN_REAL|RUN_E2E)\b/;
const SKIP_GUARD = /skipIf|describe\.skip|test\.skip|it\.skip/;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "fixtures") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out.sort();
}

function rel(file) {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

describe("live provider tests", () => {
  it("gates every live test that the suite runs behind an opt-in environment flag", () => {
    const offenders = [];
    for (const file of walk(TESTS_DIR).filter((f) => SUITE_LIVE_FILE.test(f))) {
      const source = fs.readFileSync(file, "utf8");
      if (!OPT_IN_FLAG.test(source) || !SKIP_GUARD.test(source)) offenders.push(rel(file));
    }
    expect(offenders).toEqual([]);
  });

  it("keeps .live test files out of the suite through the runner config", () => {
    const bunfig = fs.readFileSync(path.join(TESTS_DIR, "bunfig.toml"), "utf8");
    const live = walk(TESTS_DIR).filter((file) => CONFIG_EXCLUDED_FILE.test(file)).map(rel);
    expect({ live, excluded: bunfig.includes("**/*.live.test.js") }).toEqual({ live, excluded: true });
  });
});

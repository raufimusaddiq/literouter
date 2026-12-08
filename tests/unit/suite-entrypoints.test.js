import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");
const MANIFESTS = ["package.json", "tests/package.json"];
const WORKFLOW_DIR = path.join(ROOT, ".github/workflows");
const SEQUENTIAL_PACKAGES = new Set(["cli"]);

function manifestCommands() {
  const found = [];
  for (const manifest of MANIFESTS) {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, manifest), "utf8"));
    for (const [name, command] of Object.entries(pkg.scripts ?? {})) {
      found.push({ source: `${manifest}#${name}`, command, workdir: null });
    }
  }
  return found;
}

function workflowCommands() {
  const found = [];
  for (const file of fs.readdirSync(WORKFLOW_DIR).sort()) {
    const lines = fs.readFileSync(path.join(WORKFLOW_DIR, file), "utf8").split("\n");
    let workdir = null;
    lines.forEach((line, index) => {
      const declared = /^\s*working-directory:\s*(\S+)/.exec(line);
      if (declared) {
        workdir = declared[1];
        return;
      }
      if (/^\s*-\s+(?:name|run|uses):/.test(line)) workdir = null;
      if (line.includes("bun test")) {
        found.push({ source: `.github/workflows/${file}:${index + 1}`, command: line.trim(), workdir });
      }
    });
  }
  return found;
}

function runsWholeSuiteWithoutParallel(command) {
  const match = /\bbun test\b([^\n]*)/.exec(command);
  if (!match) return false;
  const args = match[1].trim().split(/\s+/).filter(Boolean);
  if (args.some((arg) => arg === "--parallel" || arg.startsWith("--parallel="))) return false;
  return !args.some((arg) => !arg.startsWith("-") && (arg.includes("/") || arg.endsWith(".test.js")));
}

describe("suite entry points", () => {
  it("runs the whole suite with --parallel from every declared entry point", () => {
    const offenders = [...manifestCommands(), ...workflowCommands()]
      .filter((entry) => !SEQUENTIAL_PACKAGES.has(entry.workdir))
      .filter((entry) => runsWholeSuiteWithoutParallel(entry.command))
      .map((entry) => `${entry.source}: ${entry.command}`);
    expect(offenders).toEqual([]);
  });
});

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");
const ADR_DIR = path.join(ROOT, "docs/adr");
const SKIP_PREFIXES = ["dist/", "cli/app/", ".next-perf-current/"];
const REPO_ROOTS = [
  "src", "open-sse", "tests", "scripts", "cli", "docs", "public",
  "registry", "executors", "translator", "services", "utils", "config",
  "lib", "shared", "app", "web", "server", "sse",
];
const REPO_PATH = new RegExp(`^(?:${REPO_ROOTS.join("|")})/`);
const PATH_TOKEN = /`([^`\s]+\.(?:js|mjs|cjs|json|md|sh|yml|yaml))`/g;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    const relative = path.relative(ROOT, full).split(path.sep).join("/");
    if (SKIP_PREFIXES.some((prefix) => relative.startsWith(prefix))) continue;
    if (entry.isDirectory()) walk(full, out);
    else out.push(relative);
  }
  return out;
}

function decisionFiles() {
  if (!fs.existsSync(ADR_DIR)) return [];
  return fs.readdirSync(ADR_DIR).filter((file) => file.endsWith(".md") && file !== "README.md").sort();
}

function globToRegExp(token) {
  return new RegExp(`^${token.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);
}

function resolves(token, files) {
  if (files.some((file) => globToRegExp(token).test(file))) return true;
  const base = globToRegExp(path.posix.basename(token));
  return files.some((file) => base.test(path.posix.basename(file)));
}

describe("architecture decision records", () => {
  it("links every decision file from the index", () => {
    if (decisionFiles().length === 0) return;
    const index = fs.readFileSync(path.join(ADR_DIR, "README.md"), "utf8");
    expect(decisionFiles().filter((file) => !index.includes(`](${file})`))).toEqual([]);
  });

  it("keeps decision files unnumbered", () => {
    expect(decisionFiles().filter((file) => /^\d/.test(file))).toEqual([]);
  });

  it("points every Where reference at a file that exists", () => {
    const files = walk(ROOT);
    const dangling = [];
    for (const name of decisionFiles()) {
      const source = fs.readFileSync(path.join(ADR_DIR, name), "utf8");
      for (const match of source.matchAll(PATH_TOKEN)) {
        const token = match[1];
        if (!REPO_PATH.test(token)) continue;
        if (!resolves(token, files)) dangling.push(`${name}: ${token}`);
      }
    }
    expect(dangling).toEqual([]);
  });
});

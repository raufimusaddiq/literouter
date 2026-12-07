import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");
const PAGES_DIR = path.join(ROOT, "src/web/pages");
const ROUTES = path.join(ROOT, "src/web/routes.js");

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name === "page.js") out.push(path.relative(PAGES_DIR, full).split(path.sep).join("/"));
  }
  return out.sort();
}

function routedPages() {
  const source = fs.readFileSync(ROUTES, "utf8");
  return [...source.matchAll(/import\("\.\/pages\/([^"]+)"\)/g)].map((m) => m[1]).sort();
}

describe("dashboard router", () => {
  it("routes every page that exists", () => {
    const routed = new Set(routedPages());
    expect(walk(PAGES_DIR).filter((page) => !routed.has(page))).toEqual([]);
  });

  it("loads no page that is missing", () => {
    const existing = new Set(walk(PAGES_DIR));
    expect(routedPages().filter((page) => !existing.has(page))).toEqual([]);
  });
});

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");
const APP_TREES = ["src", "open-sse", "cli/src"];
const ENV_EXAMPLE = path.join(ROOT, ".env.example");
const PLATFORM_VARS = new Set(["TZ"]);
const SECRET_SHAPED = /(SECRET|TOKEN|PASSWORD|KEY|SALT)/;

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(js|jsx|mjs|cjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function appSource() {
  return APP_TREES.flatMap((tree) => walk(path.join(ROOT, tree)))
    .map((file) => fs.readFileSync(file, "utf8"))
    .join("\n");
}

function documentedVars() {
  const source = fs.readFileSync(ENV_EXAMPLE, "utf8");
  return new Set([...source.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]));
}

function readVars(source) {
  return new Set([...source.matchAll(/(?:process\.env|Bun\.env)\.([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]));
}

describe("environment contract", () => {
  it("documents no variable that app code never references", () => {
    const source = appSource();
    const dead = [...documentedVars()].filter((name) => !PLATFORM_VARS.has(name) && !source.includes(name));
    expect(dead).toEqual([]);
  });

  it("documents every secret-shaped variable that app code reads", () => {
    const documented = documentedVars();
    const undocumented = [...readVars(appSource())]
      .filter((name) => SECRET_SHAPED.test(name) && !documented.has(name))
      .sort();
    expect(undocumented).toEqual([]);
  });
});

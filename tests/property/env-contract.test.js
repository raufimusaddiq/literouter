import fs from "node:fs";
import path from "node:path";
import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";

const ROOT = path.resolve(import.meta.dir, "../..");
const TREES = ["src", "open-sse", "cli/src"];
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

const SOURCE = TREES.flatMap((tree) => walk(path.join(ROOT, tree)))
  .map((file) => fs.readFileSync(file, "utf8"))
  .join("\n");
const DOCUMENTED = new Set(
  [...fs.readFileSync(path.join(ROOT, ".env.example"), "utf8").matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]),
);
const READ = [...new Set([...SOURCE.matchAll(/(?:process\.env|Bun\.env)\.([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]))];

describe("environment contract", () => {
  propTest(
    "every documented variable is referenced by app code",
    property(gen.constantFrom(...DOCUMENTED), (name) => {
      if (PLATFORM_VARS.has(name)) return;
      expect(SOURCE.includes(name), `dead-doc:${name}`).toBe(true);
    }),
  );

  propTest(
    "every secret-shaped variable the code reads is documented",
    property(gen.constantFrom(...READ), (name) => {
      if (!SECRET_SHAPED.test(name)) return;
      expect(DOCUMENTED.has(name), `undocumented:${name}`).toBe(true);
    }),
  );
});

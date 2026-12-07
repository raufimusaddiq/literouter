import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");
const SCANNED = ["src", "open-sse", "cli/src", "cli/test", "scripts", "tests"];
const BANNED_PACKAGES = ["undici", "better-sqlite3", "node:sqlite", "sql.js", "open", "vitest"];
const TUNNEL_PACKAGES = ["tailscale", "cloudflared", "ngrok", "localtunnel", "node-mitm"];
const BANNED_LOCKFILES = ["package-lock.json", "yarn.lock", "pnpm-lock.yaml"];
const TYPESCRIPT = /\.(ts|tsx|mts|cts)$/;
const NPM_COMMAND = /\bnpm\s+(?:install|ci|run|publish)\b|\bnpx\b/;
const SCRIPT_TREES = ["Dockerfile", "package.json", "cli/package.json", ".github/workflows", "scripts"];
const MANIFESTS = ["package.json", "cli/package.json", "tests/package.json"];

function walk(target, out = []) {
  if (!fs.existsSync(target)) return out;
  const stat = fs.statSync(target);
  if (stat.isFile()) {
    out.push(target);
    return out;
  }
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    walk(path.join(target, entry.name), out);
  }
  return out;
}

function rel(file) {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

function escapeRe(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function declaredPackages(manifest) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, manifest), "utf8"));
  return Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies });
}

describe("banned dependencies", () => {
  it("no source file imports a retired package", () => {
    const banned = BANNED_PACKAGES.map(escapeRe).join("|");
    const pattern = new RegExp(`(?:from\\s*|import\\s*\\(\\s*|require\\s*\\(\\s*)["'](?:${banned})["']`);
    const offenders = [];
    for (const tree of SCANNED) {
      for (const file of walk(path.join(ROOT, tree))) {
        if (!/\.(js|jsx|mjs|cjs)$/.test(file)) continue;
        if (pattern.test(fs.readFileSync(file, "utf8"))) offenders.push(rel(file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("no package declares a tunnel or remote-access dependency", () => {
    const offenders = [];
    for (const manifest of MANIFESTS) {
      for (const name of declaredPackages(manifest)) {
        if (TUNNEL_PACKAGES.includes(name)) offenders.push(`${manifest}: ${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("no foreign lockfile is committed", () => {
    const offenders = [];
    for (const tree of ["", "cli", "tests"]) {
      for (const name of BANNED_LOCKFILES) {
        if (fs.existsSync(path.join(ROOT, tree, name))) offenders.push(path.posix.join(tree, name));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("no TypeScript source is committed", () => {
    const offenders = [];
    for (const tree of SCANNED) {
      for (const file of walk(path.join(ROOT, tree))) {
        if (TYPESCRIPT.test(file)) offenders.push(rel(file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("no build or CI script shells out to npm", () => {
    const offenders = [];
    for (const tree of SCRIPT_TREES) {
      for (const file of walk(path.join(ROOT, tree))) {
        if (!/\.(js|mjs|cjs|json|yml|yaml|sh)$/.test(file) && path.basename(file) !== "Dockerfile") continue;
        if (NPM_COMMAND.test(fs.readFileSync(file, "utf8"))) offenders.push(rel(file));
      }
    }
    expect(offenders).toEqual([]);
  });
});

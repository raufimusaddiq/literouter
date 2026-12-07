import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");
const SCANNED = ["src", "open-sse", "cli/src", "scripts"];
const BANNED_TOKENS = ["x-forwarded-for", "x-real-ip", "x-9r-real-ip", "x-9r-peer-token", "ninerouter_peer_token"];
const ALLOWED = new Map([
  ["src/server/trust.js", "derives the client IP from the socket and only trusts proxy headers from a loopback peer"],
  ["src/server/index.js", "strips the retired and spoofable headers before the guard runs"],
  ["src/lib/auth/proxyMarkers.js", "declares the marker names that reveal a proxy hop, never reads a client IP"],
  ["scripts/cutover/gates/trust-gates.mjs", "sends the headers on purpose to prove they are ignored"],
]);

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

describe("client IP sources", () => {
  it("only the sanctioned files touch proxy or retired client-IP headers", () => {
    const offenders = [];
    for (const tree of SCANNED) {
      for (const file of walk(path.join(ROOT, tree))) {
        const relative = path.relative(ROOT, file).split(path.sep).join("/");
        if (ALLOWED.has(relative)) continue;
        const source = fs.readFileSync(file, "utf8").toLowerCase();
        const hit = BANNED_TOKENS.find((token) => source.includes(token));
        if (hit) offenders.push(`${relative}: ${hit}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps the sanctioned list free of files that no longer read a header", () => {
    const stale = [];
    for (const relative of ALLOWED.keys()) {
      const source = fs.readFileSync(path.join(ROOT, relative), "utf8").toLowerCase();
      if (!BANNED_TOKENS.some((token) => source.includes(token))) stale.push(relative);
    }
    expect(stale).toEqual([]);
  });
});

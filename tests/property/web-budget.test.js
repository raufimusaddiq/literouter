import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";

const { buildWeb } = await import("../../src/web/build.js");

const BUDGET_BYTES = 650 * 1024;
const HEAVY = ["node_modules/recharts", "node_modules/@xyflow", "node_modules/@dnd-kit"];
let outdir;
let metafile;

const norm = (key) => key.split("\\").join("/");

function initialKeys() {
  const entries = Object.entries(metafile.outputs)
    .filter(([, output]) => output.entryPoint && norm(output.entryPoint).endsWith("web/index.html"))
    .map(([key]) => key);
  const reached = new Set();
  const queue = [...entries];
  while (queue.length) {
    const key = queue.pop();
    if (reached.has(key)) continue;
    reached.add(key);
    for (const edge of metafile.outputs[key]?.imports ?? []) {
      if (edge.kind === "import-statement" || edge.kind === "script-tag") queue.push(edge.path);
    }
  }
  return reached;
}

function assetFiles(dir) {
  return fs.readdirSync(path.join(dir, "assets")).filter((name) => name.endsWith(".js"));
}

beforeAll(async () => {
  outdir = fs.mkdtempSync(path.join(os.tmpdir(), "lr-web-budget-"));
  metafile = (await buildWeb({ production: true, outdir })).metafile;
}, 120_000);

afterAll(() => {
  if (outdir) fs.rmSync(outdir, { recursive: true, force: true });
});

describe("web build intent", () => {
  it("initial JavaScript stays inside the budget", () => {
    const bytes = [...initialKeys()]
      .filter((key) => key.endsWith(".js"))
      .reduce((sum, key) => sum + fs.statSync(path.join(outdir, key)).size, 0);
    expect(bytes).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  it("no production asset references process.env", () => {
    const offenders = assetFiles(outdir).filter((name) => fs.readFileSync(path.join(outdir, "assets", name), "utf8").includes("process.env"));
    expect(offenders).toEqual([]);
  });

  it("ships no React development build", () => {
    for (const key of [...initialKeys()].filter((name) => name.endsWith(".js"))) {
      expect(fs.readFileSync(path.join(outdir, key), "utf8"), key).not.toContain("react.development");
    }
  });

  it("index.html loads assets by absolute URL", () => {
    const html = fs.readFileSync(path.join(outdir, "index.html"), "utf8");
    expect(html).toMatch(/src="\/assets\/index-[^"]+\.js"/);
    expect(html).not.toContain('"./assets');
  });

  it("keeps the chart, flow and drag libraries out of the initial chunk", () => {
    const inputs = [...initialKeys()].flatMap((key) => Object.keys(metafile.outputs[key]?.inputs ?? {}).map(norm))
      .filter((file) => file.endsWith(".js"));
    expect(inputs.filter((file) => HEAVY.some((heavy) => file.includes(heavy)))).toEqual([]);
  });
});

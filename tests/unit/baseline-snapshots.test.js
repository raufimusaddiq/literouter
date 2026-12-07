import { describe, expect, it } from "bun:test";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");
const VERIFIERS = ["verify-providers.mjs", "verify-alias.mjs", "verify-oauth-urls.mjs"];

describe("committed baselines match runtime state", () => {
  it.each(VERIFIERS)("%s passes against its committed baseline", (file) => {
    const proc = Bun.spawnSync([process.execPath, path.join(ROOT, "tests/__baseline__", file)], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = `${proc.stdout.toString()}${proc.stderr.toString()}`.trim();
    expect(proc.exitCode === 0 ? "ok" : `exit ${proc.exitCode}: ${output}`).toBe("ok");
  });
});

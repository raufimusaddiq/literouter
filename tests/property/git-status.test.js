import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { gitStatus } from "../../open-sse/rtk/filters/gitStatus.js";

const porcelain = (code, file) => [`## main`, `${code} ${file}`].join("\n");

describe("rtk git-status accounts for every porcelain entry", () => {
  propTest(
    "a staged change is reported as staged, never as modified",
    property(gen.constantFrom("A ", "M ", "D ", "R ", "C "), (code) => {
      const out = gitStatus(porcelain(code, "src/a.js"));
      expect(out, `staged:${code}`).toContain("+ Staged: 1 files");
      expect(out.includes("~ Modified:"), `staged-not-modified:${code}`).toBe(false);
    }),
  );

  propTest(
    "a worktree change is reported as modified, never as staged",
    property(gen.constantFrom(" M", " D"), (code) => {
      const out = gitStatus(porcelain(code, "src/a.js"));
      expect(out, `modified:${code}`).toContain("~ Modified: 1 files");
      expect(out.includes("+ Staged:"), `modified-not-staged:${code}`).toBe(false);
    }),
  );

  propTest(
    "an untracked file is reported as untracked",
    property(gen.constantFrom("??"), (code) => {
      expect(gitStatus(porcelain(code, "notes.txt")), "untracked").toContain("? Untracked: 1 files");
    }),
  );

  propTest(
    "every unmerged porcelain code is reported as a conflict",
    property(gen.constantFrom("DD", "AU", "UD", "UA", "DU", "AA", "UU"), (code) => {
      const out = gitStatus(porcelain(code, "src/conflict.js"));

      expect(out, `conflict:${code}`).toContain("conflicts: 1 files");
    }),
  );

  propTest(
    "a clean tree with a branch says so",
    property(gen.constantFrom("main", "dev", "feature/x"), (branch) => {
      expect(gitStatus(`## ${branch}`), `clean:${branch}`).toContain("clean");
    }),
  );
});

import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const root = process.cwd();
const hasFilter = args.some((arg) => !arg.startsWith("-") && fs.existsSync(arg) && path.resolve(arg) !== root);
const parallel = args.includes("--parallel");

if (!hasFilter && !parallel) {
  console.error(
    "Whole-suite runs need `bun test --parallel` (from tests/): a plain whole-tree run shares one module registry and can hang. A single file or directory filter is fine without it."
  );
  process.exit(1);
}

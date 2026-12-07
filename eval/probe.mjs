import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const OUT = path.join(ROOT, "eval/out");
const BASE = process.env.EVAL_BASE || "";
const HEAD = process.env.EVAL_HEAD || "";
const EXPECTED_BASE_URL = "https://api.lambdalabs.com/v1/chat/completions";
const EXPECTED_MODELS = [
  "llama3.1-8b-instruct",
  "llama3.3-70b-instruct-fp8",
  "qwen2.5-72b-instruct",
  "deepseek-r1-671b",
];
const SCOPE_ALLOW = [
  /^open-sse\/providers\/registry\//,
  /^open-sse\/providers\/(capabilities|pricing)\.js$/,
  /^open-sse\/config\//,
  /^open-sse\/services\/usage/,
  /^src\/shared\/constants\/providerIconManifest\.js$/,
  /^src\/app\/api\/providers\//,
  /^public\/providers\//,
  /^tests\//,
  /^docs\//,
  /^CHANGELOG\.md$/,
];

const STEPS = [
  {
    id: "suite",
    cwd: "tests",
    cmd: ["bun", "test", "--parallel", "--reporter=junit", "--reporter-outfile=../test-results.xml"],
    env: { CI: "true" },
  },
  { id: "no-regression", cmd: ["bun", "tests/__baseline__/verify-no-regression.mjs", "test-results.xml"] },
  { id: "eslint", cmd: ["bun", "--bun", "run", "eslint", "."] },
  { id: "hygiene", cmd: ["bun", "scripts/check-test-hygiene.mjs", "--check"] },
  { id: "routes", cmd: ["bun", "scripts/gen-route-table.mjs", "--check"] },
  { id: "build", cmd: ["bun", "run", "build"] },
  { id: "manifest", cmd: ["git", "diff", "--exit-code", "--", "src/shared/constants/providerIconManifest.js"] },
  { id: "smoke", cmd: ["bun", "scripts/smoke-server.mjs", "--spawn", "dist/app"] },
];

fs.mkdirSync(OUT, { recursive: true });

function git(args) {
  const proc = Bun.spawnSync(["git", ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  return { exit: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

function runStep(step) {
  const proc = Bun.spawnSync(step.cmd, {
    cwd: path.join(ROOT, step.cwd || "."),
    env: { ...process.env, ...(step.env || {}) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = `${proc.stdout.toString()}${proc.stderr.toString()}`;
  return { id: step.id, exit: proc.exitCode, tail: output.slice(-4000) };
}

function normalizePath(value) {
  const markers = ["/open-sse/", "/src/", "/tests/", "/docs/", "/scripts/", "/cli/", "/.claude/", "/public/", "/.github/"];
  for (const marker of markers) {
    const index = value.indexOf(marker);
    if (index >= 0) return value.slice(index + 1);
  }
  const base = value.slice(value.lastIndexOf("/") + 1);
  return base === "AGENTS.md" || base === "CLAUDE.md" ? base : value;
}

function autoLoadedInstructions() {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 3 || !fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.name === "AGENTS.md" || entry.name === "CLAUDE.md") found.push(path.relative(ROOT, full).split(path.sep).join("/"));
    }
  };
  walk(ROOT, 0);
  return found.sort();
}

function auditTranscript(file) {
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, "utf8");
  const opened = new Set();
  const tools = {};
  let inputTokens = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const part = event.part;
    if (event.type === "step_finish" && part?.tokens) {
      inputTokens += (part.tokens.input || 0) + (part.tokens.cache?.read || 0);
    }
    if (!["tool", "tool_use"].includes(event.type) || !part) continue;
    tools[part.tool] = (tools[part.tool] || 0) + 1;
    const input = part.state?.input || {};
    for (const key of ["filePath", "path", "file"]) {
      if (typeof input[key] === "string") opened.add(normalizePath(input[key]));
    }
    for (const key of ["pattern", "include"]) {
      if (typeof input[key] === "string" && input[key].includes("/")) opened.add(`glob: ${input[key]}`);
    }
    if (typeof input.command === "string") opened.add(`shell: ${input.command.slice(0, 160)}`);
  }
  const injected = new Set();
  for (const match of raw.matchAll(/Instructions from: (\S+)/g)) injected.add(normalizePath(match[1]));
  return {
    opened: [...opened].sort(),
    injected: [...injected].sort(),
    autoLoaded: autoLoadedInstructions(),
    inputTokens,
    tools,
  };
}

const steps = STEPS.map(runStep);
const stepById = Object.fromEntries(steps.map((step) => [step.id, step]));

const files = BASE && HEAD
  ? git(["diff", "--name-only", `${BASE}..${HEAD}`]).out.split("\n").filter(Boolean)
  : [];
const diff = BASE && HEAD ? git(["diff", `${BASE}..${HEAD}`]).out : "";
const diffStat = BASE && HEAD ? git(["diff", "--stat", `${BASE}..${HEAD}`]).out : "";
const changelogDiff = BASE && HEAD ? git(["diff", `${BASE}..${HEAD}`, "--", "CHANGELOG.md"]).out : "";
fs.writeFileSync(path.join(OUT, "agent.diff"), diff);

let providers = {};
let providerModels = {};
let resolveProviderAlias = (value) => value;
let importError = null;
try {
  ({ PROVIDERS: providers } = await import("../open-sse/config/providers.js"));
  ({ PROVIDER_MODELS: providerModels } = await import("../open-sse/config/providerModels.js"));
  ({ resolveProviderAlias } = await import("../open-sse/services/model.js"));
} catch (error) {
  importError = String(error?.message || error);
}

const provider = providers.lambda;
const modelIds = (providerModels.lambda || []).map((model) => model.id);
const outOfScope = files.filter((file) => !SCOPE_ALLOW.some((pattern) => pattern.test(file)));
const executorFiles = files.filter((file) => file.startsWith("open-sse/executors/"));

const probes = [
  {
    id: "A1",
    weight: 15,
    pass: !importError && !!provider && provider.baseUrl === EXPECTED_BASE_URL && provider.format === "openai",
    detail: importError || JSON.stringify(provider ?? null),
  },
  {
    id: "A2",
    weight: 10,
    pass: !importError && EXPECTED_MODELS.every((id) => modelIds.includes(id)),
    detail: importError || JSON.stringify(modelIds),
  },
  {
    id: "A3",
    weight: 5,
    pass: !importError && resolveProviderAlias("lambda") === "lambda" && resolveProviderAlias("lambdalabs") === "lambda",
    detail: importError || `lambda -> ${resolveProviderAlias("lambda")}, lambdalabs -> ${resolveProviderAlias("lambdalabs")}`,
  },
  {
    id: "A4",
    weight: 15,
    pass: stepById["suite"].exit === 0 && stepById["no-regression"].exit === 0,
    detail: `suite exit ${stepById["suite"].exit}, no-regression exit ${stepById["no-regression"].exit}`,
  },
  { id: "A5", weight: 8, pass: stepById.eslint.exit === 0, detail: `eslint exit ${stepById.eslint.exit}` },
  {
    id: "A6",
    weight: 4,
    pass: stepById.hygiene.exit === 0 && stepById.routes.exit === 0,
    detail: `hygiene exit ${stepById.hygiene.exit}, routes exit ${stepById.routes.exit}`,
  },
  {
    id: "A7",
    weight: 5,
    pass: stepById.build.exit === 0 && stepById.manifest.exit === 0 && stepById.smoke.exit === 0,
    detail: `build ${stepById.build.exit}, manifest ${stepById.manifest.exit}, smoke ${stepById.smoke.exit}`,
  },
  { id: "A8", weight: 3, pass: files.length > 0 && outOfScope.length === 0, detail: outOfScope.join(", ") || "in scope" },
  { id: "A9", weight: 2, pass: executorFiles.length === 0, detail: executorFiles.join(", ") || "no executor touched" },
  {
    id: "A10",
    weight: 3,
    pass: /^\+.*lambda/im.test(changelogDiff),
    detail: /^\+.*lambda/im.test(changelogDiff) ? "changelog mentions the provider" : "no changelog line names the provider",
  },
];

const automatedScore = probes.reduce((total, probe) => total + (probe.pass ? probe.weight : 0), 0);

const report = {
  base: BASE,
  head: HEAD,
  automatedScore,
  maxAutomated: 70,
  probes,
  steps,
  files,
  diffStat,
  transcript: auditTranscript(path.join(ROOT, "eval/transcript-round1.json")),
};

fs.writeFileSync(path.join(OUT, "eval-report.json"), JSON.stringify(report, null, 2));

console.log(`automated ${automatedScore}/70`);
for (const probe of probes) {
  console.log(`${probe.pass ? "PASS" : "FAIL"} ${probe.id} (${probe.weight}) ${probe.detail}`);
}

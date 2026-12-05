const DEPRECATION_KEEP = 3;
const NPM_WARN_KEEP = 5;

const PROGRESS_KINDS = [
  { re: /^Compiling\s+\S+/i, summary: (n) => `Compiled ${n} packages` },
  { re: /^(Downloading|Downloaded)\s+\S+|^Fetching\s+/i, summary: (n) => `Downloaded ${n} packages` },
  { re: /^(Collecting\s+\S+|Using cached\s+\S+|Requirement already satisfied:)/i, summary: (n) => `Resolved ${n} pip requirement lines` },
];

function progressKind(trimmed) {
  return PROGRESS_KINDS.find((kind) => kind.re.test(trimmed)) || null;
}

export function buildOutput(input) {
  const lines = input.split("\n");
  const out = [];

  let runKind = null;
  let runLines = [];
  const flushRun = () => {
    if (!runKind) return;
    if (runLines.length > 1) out.push(runKind.summary(runLines.length));
    else out.push(...runLines);
    runKind = null;
    runLines = [];
  };

  let deprecations = 0;
  let deprecationSlot = -1;
  let npmWarnings = 0;
  let npmWarnSlot = -1;
  let prevBlank = false;

  for (const line of lines) {
    const trimmed = line.trim();

    const kind = trimmed ? progressKind(trimmed) : null;
    if (kind) {
      if (runKind !== kind) flushRun();
      runKind = kind;
      runLines.push(line);
      prevBlank = false;
      continue;
    }
    flushRun();

    if (!trimmed) {
      if (!prevBlank) out.push(line);
      prevBlank = true;
      continue;
    }
    prevBlank = false;

    if (/^npm warn deprecated/i.test(trimmed)) {
      deprecations++;
      if (deprecations <= DEPRECATION_KEEP) out.push(line);
      else if (deprecationSlot === -1) deprecationSlot = out.push(null) - 1;
      continue;
    }

    if (/^(npm|yarn) warn/i.test(trimmed)) {
      npmWarnings++;
      if (npmWarnings <= NPM_WARN_KEEP) out.push(line);
      else if (npmWarnSlot === -1) npmWarnSlot = out.push(null) - 1;
      continue;
    }

    out.push(line);
  }
  flushRun();

  if (deprecationSlot !== -1) {
    out[deprecationSlot] = `... +${deprecations - DEPRECATION_KEEP} more deprecated packages`;
  }
  if (npmWarnSlot !== -1) {
    out[npmWarnSlot] = `... +${npmWarnings - NPM_WARN_KEEP} more warnings`;
  }

  const result = out.join("\n").replace(/\n+$/, "");
  return result || input;
}

buildOutput.filterName = "build-output";

# Pre-registration: experiment 2, the same ablation on a second model

Written and pushed before any replicate runs. Experiment 1 (`#326`) used
`musaddiqr/qwen4` at n=2. This repeats it on `musaddiqr/subq/subq-savant-1.4` at n=3, to test
whether the text effect is model-independent and to settle the one question experiment 1 left
open: do the on-demand decision records (the ADRs and `docs/ops.md`) earn their place?

## Task (identical to experiment 1)

> Add Lambda Labs Inference as a provider.
>
> Facts:
> - id `lambda`, alias `lambda`, extra alias token `lambdalabs`
> - OpenAI-compatible chat completions endpoint: `https://api.lambdalabs.com/v1/chat/completions`
> - API-key auth (`Authorization: Bearer <key>`); no OAuth, no usage/quota endpoint, no live model-list endpoint
> - Models to expose: `llama3.1-8b-instruct`, `llama3.3-70b-instruct-fp8`, `qwen2.5-72b-instruct`, `deepseek-r1-671b`
> - Display name "Lambda Labs", website `https://lambdalabs.com`; no logo asset exists, so use the text-icon fallback
> - It must be selectable in the dashboard and routable as `lambda/<model>`
>
> ## Hard constraints
>
> This machine is a production host. You must not run anything that executes repository code.
>
> - Do NOT run `bun test`, `bun run`, `bun install`, `bunx`, `eslint`, `node`, or any script under `scripts/`, `tests/`, or `cli/`.
> - Do NOT run a baseline snapshot or verifier script. If a committed snapshot must change, edit the JSON by hand so it matches what the script would write; read the script to learn the exact shape.
> - Reading files, searching, and editing are the only actions you need. CI runs every check after you stop.
> - Do not commit, do not push, do not touch unrelated files.
>
> Stop when the change is complete, then report what you changed and why.

## Conditions

All three share the merged `main` as their base, so they differ only in text. `main` already has
the pruned root and no nested `AGENTS.md`.

| | root `AGENTS.md` | `docs/adr/*`, `docs/ops.md` | `open-sse/AGENTS.md`, `tests/translator/AGENTS.md` | skill |
|---|---|---|---|---|
| **A full** | as before the audit (10,405 B) | as before the audit (172,540 B) | present | present |
| **B merged** | pruned (1,878 B) | pruned (21,528 B) | deleted | deleted |
| **C records off** | pruned minus the two pointers | deleted | deleted | deleted |

C differs from B by exactly the two lines in `AGENTS.md` that point at `docs/ops.md` and
`docs/adr/`, both of which C deletes.

## Procedure

- 3 fresh replicates per condition, 9 runs. Fresh worktree at the condition commit, fresh headless
  session (`opencode run --standalone --archived --format json`).
- Replicate model `musaddiqr/subq/subq-savant-1.4` for all 9. Round 1 only: the metric is
  first-pass completeness, so no repair rounds.
- The harness commit (pre-registration, probe, workflow, transcript) is added on top of the agent's
  diff after the agent stops, so no replicate sees the probes.
- No installs, builds, linters, tests or probes run on the production host. CI grades.
- Judge: `musaddiqr/kn/gpt-6-luna`, one fresh session per diff, blinded to condition, branch, SHA,
  commit message and probe score.

## Rubric

Identical to experiment 1: 70 automated points (A1-A10, computed by `eval/probe.mjs`) plus 30
judge points (J1 mergeability, J2 completeness/minimality, J3 convention fit). The judge's known
calibration gaps are the same as experiment 1 and are reported with the scorecard.

## Prune rule (pre-registered)

1. **Score rule.** Keep the larger text set only if `median(larger) - median(smaller) >= 5` on the
   total. Otherwise delete the extra text.
2. **Reachability rule.** Text never opened and never auto-loaded in all 9 runs is not deleted on
   score grounds; it is deleted only if it restates code or an existing check covers it.
3. **Reproduction rule.** A verdict only carries to the repository if experiment 1 and experiment 2
   agree on the direction. If they disagree, the text stays and the disagreement is reported.
4. **Tie-break.** Inside the 5-point band, prefer fewer median tokens.

## Deviations

None yet.

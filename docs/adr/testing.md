# Testing

- **Two layers only**: a property test (`tests/property/*.test.js`, `@anomaly/tear/pbt/bun`) when the right answer for one input needs no history, a model test (`tests/model/*.tear.ts`, `@anomaly/tear/mbt`) when it depends on what happened before. Where: `tests/`
- **Model tests must be `.tear.ts`** because the `tear` CLI discovers no other extension; the rest of the repo stays plain JS and the files hold no type annotations. Where: `package.json` (`test:model`)
- **Assertions are named** (`expect(x, "name")`, `assert(cond, "name")`) because the name is the failure identity tear shrinks and pins. Where: every test file
- **A found bug keeps its failing test** rather than a comment: replay the printed `PBT_REPLAY`/`--replay` token, then fix the code, never the assertion.
- **A test run may not write the real data dir**; CI fails if `$HOME/.9router` or `$HOME/.literouter` appears. Where: `.github/workflows/test.yml`
- **`.tear-failures/` is not committed**; it holds saved counterexamples and replay data. Where: `.gitignore`

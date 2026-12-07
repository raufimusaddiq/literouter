# Testing

- **A whole-suite run shares one module registry and can hang**; `--parallel` isolates each file, which is a Bun runtime property rather than something a test can assert. Where: `tests/bunfig.toml`
- **`DATA_DIR` must be set before anything that touches the database is imported**, so use a dynamic `import()` after setting it: static imports are hoisted. Where: `tests/helpers/tempDataDir.js`
- **Wrapping `vi.mock` changes the caller file and breaks relative specifiers**, which is why the helper re-exports Bun's own primitives instead of wrapping them. Where: `tests/helpers/vi.js`
- **Bun links ESM strictly**: a missing named export fails at load and the file reports 0 tests, and a mocked `translator/index.js` with an async factory deadlocks. Where: `tests/helpers/vi.js`
- **Fake timers freeze `Date.now`, `performance.now`, `Bun.nanoseconds` and `process.hrtime`**, so bound a wait loop by iteration count, never by a clock, and `expect(p).rejects` deadlocks when `p` settles from a fake timer. Where: `tests/helpers/vi.js`
- **`toMatchObject` with `expect.any` mutates the received object.** Where: `tests/helpers/vi.js`
- **`it.each` placeholders are Bun's**: `%s` strings, `%d`/`%i`/`%f` numbers, `%o` a literal `O`. Where: `tests/helpers/vi.js`
- **A test that needs the real module after a mock goes last**, because there is no `doUnmock`. Where: `tests/helpers/vi.js`
- **A confirmed but unfixed bug is an `it.fails` case**: it passes while the bug exists and turns red once it is fixed, which is the signal to switch it to a plain `it`. Where: `tests/translator/bugs-openai-bridge.test.js`

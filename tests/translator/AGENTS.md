# Translation layer tests

- **A confirmed but unfixed bug is an `it.fails` case**: it passes while the bug exists and turns red once it is fixed, which is the signal to switch it to a plain `it` and assert the correct behaviour. Where: `tests/translator/bugs-openai-bridge.test.js`

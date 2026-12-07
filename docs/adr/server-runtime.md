# Server runtime, packaging and deploy

- **The shutdown handler is installed before `startServer` and runs synchronously on purpose**: with the reverse order about one run in three exited before flushing. Where: `src/shared/services/initializeApp.js`
- **`idleTimeout` is 255 s because that is Bun's maximum**, and long-lived paths opt out with `server.timeout(req, 0)`. The opt-out runs after the guard, so a slow-loris request is not caught by the timeout; a new silent route has to join the long-lived list. Where: `src/server/adapter.js`
- **The body ceiling is 128 MB** because LLM clients send long context and base64 images (issues #1529 and #1572). Where: `src/server/index.js`
- **The system CA store is opt-in and fails closed**: Bun verifies against its bundled roots rather than the OS store, `setDefaultCACertificates` is ignored by Bun 1.4.4 `fetch`, `NODE_EXTRA_CA_CERTS` is additive and `--use-system-ca` did nothing, and Bun treats `ca: []` as unset. Where: `src/server/ca.js`
- **The runner runs as uid/gid 1000** so an existing volume keeps its ownership after the migration. `--max-old-space-size` does nothing on JavaScriptCore, so memory is capped with `mem_limit` instead. Where: `Dockerfile`
- **The Dockerfile copies least- to most-changed files first** so a docs or tests edit misses the compile layer. Where: `Dockerfile`
- **A subprocess runs the executable as Bun with `BUN_BE_BUN`**: without it `execPath` is the compiled app itself, so the child starts a second server. Where: `src/lib/runtimeBun.js`
- **Assets are compressed once per process at brotli quality 11**: quality 11 saved 2% over the default for three times the CPU. Where: `src/server/static.js`

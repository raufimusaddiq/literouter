# Outbound requests

- **Qoder's `strictProxy` means "do not replay a signed request directly"**, not "require a proxy": the flag is overloaded and the code shows only the assignment. Where: `open-sse/executors/qoder.js`
- **Bun's `fetch` has no keep-alive TTL**, so a stale socket can hang a request; one request was observed hanging ~249 s before the fresh-socket replay was added. Where: `open-sse/utils/proxyFetch.js`

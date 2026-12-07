# open-sse

Provider-agnostic engine: one OpenAI-style request in, any configured provider's stream out, translated back to the client's format.

- **The OpenAI bridge is lossy** (thinking blocks, non-base64 images, tool ids, `is_error`). A translator registered on the exact `source:target` pair is a direct route that skips the double hop, so prefer one for a fragile pair. Where: `open-sse/translator/index.js`
- **Binary upstreams do not round-trip through OpenAI** (kiro EventStream, cursor protobuf, commandcode NDJSON), so each is handled in its own executor rather than in the translator. Where: `open-sse/executors/kiro.js`
- **The `rtk/` pre-translate hooks are fail-open**: they mutate the body in place, and any error returns null and leaves the body untouched, so never throw out of them. Where: `open-sse/rtk/index.js`

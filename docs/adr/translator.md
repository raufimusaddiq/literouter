# Translator (`open-sse/translator/`)

Rules here fix one upstream 400 before the combo fallback takes over.

- **The translator registries are `var`, not `let`**, so a circular import between a translator and the index reads an initialised `undefined` instead of hitting the temporal dead zone. Where: `open-sse/translator/index.js`
- **Every streamed tool call gets an id, minted once per index**: strict OpenAI-compatible clients such as `@ai-sdk/openai-compatible` abort the stream on a missing id, and that behaviour is not visible from this repo. Where: `open-sse/translator/concerns/toolCall.js`
- **A tool call's answers are collected from the whole following run of tool-result messages**, not just the next one: clients emit one `role: "tool"` message per call, so checking only the next message fabricated a placeholder for a call answered one message later and sent Anthropic two `tool_result` blocks for one `tool_use`. Where: `open-sse/translator/concerns/toolCall.js`
- **OpenCode's DeepSeek lane failed 12 of 12 requests on 2026-10-13** with the params this file rejects, which is why they are config rules rather than code. Where: `open-sse/translator/concerns/paramSupport.js`
- **Suffix cloaking, decoy tools and the identity fallback are deleted, not bypassed**: their absence is the record, so nothing should reintroduce them. Where: `open-sse/utils/claudeCloaking.js`
- **Binary upstreams do not round-trip through OpenAI** (kiro EventStream, cursor protobuf, commandcode NDJSON), so each is handled in its own executor rather than in a translator. Where: `open-sse/executors/kiro.js`
- **The `rtk/` pre-translate hooks are fail-open**: they mutate the body in place, and any error returns null and leaves the body untouched, so never throw out of them. Where: `open-sse/rtk/index.js`
- **`minify-json` only compacts when the re-serialised form is shorter and the text has no integer of 16+ digits, no non-finite or negative-zero number and no duplicate key**: `JSON.parse` rounds big integers, turns `1e400` into `null` and keeps the last duplicate key, so each guard keeps a lossy transform off the path; upstream `rtk-ai/rtk` labels the method lossy for the same reason. Its `web-md`, `cap`, `shape`, `toon` and `lockfile` methods stay out because they are lossy or need a converter this repo does not ship. Where: `open-sse/rtk/filters/minifyJson.js`
- **Cache-diagnosis is sampled, not always on**, and the reason is logged rather than stored, because the beta adds per-request cost. Where: `open-sse/utils/claudeCloaking.js`

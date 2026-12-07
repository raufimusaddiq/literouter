# Translator (`open-sse/translator/`)

Rules here fix one upstream 400 before the combo fallback takes over.

- **The translator registries are `var`, not `let`**, so a circular import between a translator and the index reads an initialised `undefined` instead of hitting the temporal dead zone. Where: `open-sse/translator/index.js`
- **Every streamed tool call gets an id, minted once per index**: strict OpenAI-compatible clients such as `@ai-sdk/openai-compatible` abort the stream on a missing id, and that behaviour is not visible from this repo. Where: `open-sse/translator/concerns/toolCall.js`
- **OpenCode's DeepSeek lane failed 12 of 12 requests on 2026-10-13** with the params this file rejects, which is why they are config rules rather than code. Where: `open-sse/translator/concerns/paramSupport.js`
- **Suffix cloaking, decoy tools and the identity fallback are deleted, not bypassed**: their absence is the record, so nothing should reintroduce them. Where: `open-sse/utils/claudeCloaking.js`
- **Binary upstreams do not round-trip through OpenAI** (kiro EventStream, cursor protobuf, commandcode NDJSON), so each is handled in its own executor rather than in a translator. Where: `open-sse/executors/kiro.js`
- **The `rtk/` pre-translate hooks are fail-open**: they mutate the body in place, and any error returns null and leaves the body untouched, so never throw out of them. Where: `open-sse/rtk/index.js`
- **Claude cache breakpoints go on the last message block shared with the previous request in the session**, not the last assistant turn, so a per-request image early in the prompt stops forcing a full-prefix cache write; a cold session keeps the translator's mark instead of shipping none, and OAuth Claude Code skips the pass because it places its own. Where: `open-sse/utils/cacheAnchor.js`
- **Only top-level message media is relocated, never media nested in a `tool_result`**, because moving it out of the result would break the `tool_use` pairing. Where: `open-sse/utils/cacheAnchor.js`
- **Relocating changed media to the last user turn is on by default**, because a new image early in the prompt otherwise re-writes the whole cache prefix; it reorders blocks, so the Token Saver page keeps a kill switch (`cacheRelocateMedia`). Where: `src/lib/db/repos/settingsRepo.js`
- **Cache-diagnosis is sampled, not always on**, and the reason is logged rather than stored, because the beta adds per-request cost. Where: `open-sse/utils/claudeCloaking.js`

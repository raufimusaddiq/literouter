# Streaming, timeouts and SSE framing

- **Persistent Claude turns share one first-response deadline across queueing and startup.** Reuse requires a fresh prompt or resolved tool result. Close a failed or cancelled child so a subsequent request cannot wait on an idle SDK iterator. Where: `open-sse/executors/claudeAgent/sessions.js`

- **Stall detection measures raw upstream bytes, not the translated output**: a translator that buffers would otherwise look healthy while the client sees nothing. Where: `open-sse/utils/stream.js`
- **The Claude Agent stream ends at `message_stop` after one of our tool calls**, because the in-process MCP handler would otherwise hang waiting for a result only the client can supply. Where: `open-sse/executors/claudeAgent/shared.js`
- **Base executor fallbacks, retries and proxy/socket replays share a send budget and deadline.** ChatCore reuses both after refresh or Claude adaptation to bound total upstream attempts and elapsed send time. A slow refresh can consume all remaining time and leave none for the retry. Where: `open-sse/executors/base.js`, `open-sse/handlers/chatCore.js`

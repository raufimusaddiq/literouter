# Streaming, timeouts and SSE framing

- **Stall detection measures raw upstream bytes, not the translated output**: a translator that buffers would otherwise look healthy while the client sees nothing. Where: `open-sse/utils/stream.js`
- **The Claude Agent stream ends at `message_stop` after one of our tool calls**, because the in-process MCP handler would otherwise hang waiting for a result only the client can supply. Where: `open-sse/executors/claudeAgent/shared.js`

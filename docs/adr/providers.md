# Providers and OAuth

Upstream quirks that look wrong but are required. Most were found from live failures.

## OpenAI-compatible and gateway quirks

- **Alibaba and SenseNova key types are per host**, so each host is its own provider: `alicode-intl` takes `sk-sp-`, `alims-intl` takes `sk-`, `alitp-intl` is the Token Plan. The prefixes appear nowhere in code, so a new host has to be told which key it takes. Where: `open-sse/providers/registry/alicode-intl.js`
- **GitHub Copilot routes Claude models by name pattern at request time**, not by a registry `targetFormat`: the live catalog lists new `claude-*` models first, and a static field would double-translate them. Where: `open-sse/executors/github.js`
- **Grok CLI needs a current `@xai-official/grok` release** (426 below the floor, minimum 1.0.13) and must keep `role:"system"` instead of converting it to `developer`. Neither is enforced in code. Where: `open-sse/config/grokCli.js`
- **CodeBuddy's catalog mirrors the server's list**: removed models stay removed, and `-x` marks the paid tier. Nothing in code records that, so a refresh that re-adds a removed model is wrong. Where: `open-sse/providers/registry/codebuddy-cn.js`
- **Cursor's protobuf field names are upstream vocabulary** (`custom_system_prompt`, `selected_context`, `ModelDetails`) and are absent from the code's field map. Where: `open-sse/executors/cursor.js`
- **Kiro's deprecated kiro.dev path answers 400 `REQUEST_BODY_INVALID`, and that 400 is terminal**, so it is never retried on another host. Where: `open-sse/executors/kiro.js`
- **Devin CLI must never see `WINDSURF_API_KEY`** in its inherited environment: it answers -32000 "invalid api key". Where: `open-sse/executors/devin-cli.js`
- **A bare Antigravity 429 without `details` is a refusal of the request body, not quota.** Upstream's `quotaResetTimeStamp`/`retryDelay` parsing is deliberately not taken: it would replace the backoff lock with the upstream delay on every such 429. Where: `open-sse/executors/antigravity.js`

## Claude Agent SDK

- **Sign-in runs `claude` in a pseudo-terminal and renders the screen**: `setup-token` prints nothing on pipes, draws words with cursor moves, and takes an Enter sent together with the code as part of a paste. Where: `src/lib/claudeAgent/login.js`

- **The pinned SDK version is bumped deliberately, never `@latest`**: a new release can change the bundled `claude` binary's behaviour under a live OAuth account. Where: `src/lib/claudeAgent/install.js`
- **Anthropic rotates refresh tokens on every use**, so LiteRouter and Claude Code refreshing the same connection invalidate each other; the profile marker decides which side wins. Where: `src/lib/claudeAgent/profile.js`
- **The app reaches the SDK only through `loadClaudeAgentSdk()`**, the one conscious app-module boundary from open-sse. Accepted trade-off: temperature, top_p, top_k and stop sequences are ignored. Where: `open-sse/executors/claude-agent.js`
- **The pinned SDK reads the projects root from the parent's `process.env.CLAUDE_CONFIG_DIR` synchronously** inside `deleteSession`, and Bun stores the string `"undefined"` for an `undefined` assignment, so the env is set and restored around the call. Where: `open-sse/executors/claudeAgent/sessions.js`
- **Claude Code's environment block embeds the working directory**, so the Agent SDK work dir is stable per connection instead of a fresh `mkdtemp` per request; a changing path at the top of the user message made the cached prefix end at the system-and-tools boundary and re-billed the whole transcript on every turn. Where: `open-sse/executors/claudeAgent/shared.js`
- **Anthropic reuses a cached entry at a block boundary, not inside a changed block**: a request whose only marked block changed reads nothing past the system-and-tools prefix, even when the new block is a strict extension. The checkpoint therefore goes out as one block per message with `cache_control` on its last block, so the next turn reads the unchanged blocks and writes only the new exchange. Where: `open-sse/executors/claudeAgent/shared.js`
- **Claude Code's own truncation exempts binaries**: text-block lengths are summed, an image counts as a flat 1600 tokens, and images are kept at a flat 6400-char cost, so only text can reach the tool-output limit. Where: `open-sse/executors/claudeAgent/shared.js`

## OAuth

- **Trae and Windsurf were removed, not ported**: both lacked tool calling, so their executors, OAuth providers and reverse-engineered protocols were deleted rather than hidden. Where: `src/web/pages/dashboard/providers/[id]/page.js`
- **Zed login is RSA-OAEP SHA-256 only and fails closed**, because PKCS#1 v1.5 has no integrity check. Where: `open-sse/shared/zedAuth.js`
- **Grok CLI's device flow has no PKCE and its token lasts ~40-45 minutes**, so the absolute expiry is surfaced for proactive refresh; Kimi answers 200 with an `error` field while pending; CodeBuddy polls with GET and code 11217 means pending. Where: `src/lib/oauth/providers/grok-cli.js`

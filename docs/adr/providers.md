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

- **Only providers with `format: "systemone"`, `systemOneTransport`, `systemoneConfig` or custom `systemone-*` nodes accept `/v1/systemone`**; chat blocks static `systemone` models on dual-kind providers while allowing their `llm` models. Where: `src/sse/handlers/systemOne.js`, `src/sse/handlers/chat.js`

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

- **ChatGPT Plan quota needs a separate optional Codex usage link**: `wham/usage` answers 401 to a token-sharing token, so the connection may carry a second, hidden `chatgpt-usage` OAuth sign-in used only for that GET; it is bound to the existing ChatGPT connection by the server-side attempt and refused when the account email differs, because inference must never use it and a mismatch would show another account's quota. Without the link the documented 429 code is still recorded as `planLimitHitAt`. Where: `src/lib/oauth/providers/chatgpt-usage.js`

- **ChatGPT reset credits ride the usage link, never the inference token**: the consume call spends a real plan credit, so it is gated on the linked sign-in, asks for confirmation first, and reuses the link's refresh path so a rotated token is written back over the token it replaced. Where: `open-sse/services/usage/chatgpt.js`

- **ChatGPT plan usage is its own provider**: it registers a user-defined agent with `client_id=dynamic_agent_client`, keeps the issued per-account `client_id` on the connection, and must never borrow another app's client identity. Where: `open-sse/providers/registry/chatgpt.js`
- **Bare OpenAI access-token import is legacy-only**: the generic OAuth exchange keeps it for `openai` connections that already rely on it, refuses it for `chatgpt`, and there is one helper instead of a second endpoint. Where: `src/lib/oauth/accessTokenConnection.js`
- **The ChatGPT agent host ID is persisted once per host and validated on read**: an operator override that is not a `urn:uuid:` v4, JWK thumbprint URI or `did:key:` fails sign-in closed instead of minting a new identity. Where: `src/lib/oauth/utils/chatgptAgentHost.js`
- **ChatGPT Fast mode is a LiteRouter model, not an upstream model**: any `<model>-fast` is stripped before the request and sent as `<model>` with `service_tier:"priority"`; the picker adds a `-fast` entry only for catalog models whose `service_tiers` include `priority`. Where: `open-sse/executors/chatgpt.js`
- **ChatGPT Plan cache affinity rides on the Codex session headers, not `prompt_cache_key`**: the route caches only when `session-id` (with `thread-id` and `x-client-request-id`) is sent, as OpenCode does; measured live, the same 3.8k-token request cached 98.6% with the headers and 0% without, with or without `prompt_cache_key`. The value is the request's cache key, stripped to printable ASCII. Where: `open-sse/executors/chatgpt.js`
- **ChatGPT Plan sends `instructions` as the leading developer message**: the route reuses the `instructions` field only for a byte-identical repeat, so every growing turn re-billed about as many tokens as the system prompt (a 10k-token prompt held long sessions at 85% cached). Live test: a one-tool-call extension reused 57% of the previous request with `instructions` and 99% with the same text as a developer message; the route accepts a request with no `instructions`. Where: `open-sse/executors/chatgpt.js`
- **ChatGPT Plan anchors OpenAI prompt caching like the removed Codex executor did**: when the client sends no `prompt_cache_key`, the session resolver supplies one (client session header or body, else a stable per-connection id), so clients without their own key still reuse the cache across turns. A client key is never replaced. Where: `open-sse/executors/chatgpt.js`
- **The ChatGPT plan route only accepts an issued client ID at exchange and requires the `chatgpt.tokens.use.direct` scope**: a connection that cannot use the plan is never created. Where: `src/lib/oauth/providers/chatgpt.js`
- **The legacy `codex` provider is removed, not hidden**: ChatGPT Plan (`chatgpt`, alias `cg`) is the only OpenAI plan provider; its connections were deleted before the provider was dropped, so no alias shim or migration remains. Where: `open-sse/providers/registry/chatgpt.js`
- **ChatGPT plan sign-in keeps the PKCE verifier and a fresh nonce in a server-side single-use attempt**: the attempt expires in 10 minutes and binds provider, state, exact redirect URI, verifier, reconnect target and expected subject; the verifier is never returned to the browser or placed in a URL. Where: `src/lib/oauth/authorizationAttempts.js`
- **A ChatGPT reconnect reuses the selected connection's issued client ID and refuses a conflicting callback or a different verified subject**: tokens are written only after the `sub` matches the stored connection. Where: `src/lib/oauth/providers/chatgpt.js`
- **ChatGPT connections are identified by email plus issued client ID and verified subject**: two registrations for the same email are separate rows, including connections created by the loopback proxy. Where: `src/lib/db/repos/connectionsRepo.js`
- **Publish the ChatGPT host ID with a hard link after writing it** so concurrent sign-ins only read complete IDs and never overwrite an existing registration. Malformed IDs fail closed. Where: `src/lib/oauth/utils/chatgptAgentHost.js`

- **Trae and Windsurf were removed, not ported**: both lacked tool calling, so their executors, OAuth providers and reverse-engineered protocols were deleted rather than hidden. Where: `src/web/pages/dashboard/providers/[id]/page.js`
- **Zed login is RSA-OAEP SHA-256 only and fails closed**, because PKCS#1 v1.5 has no integrity check. Where: `open-sse/shared/zedAuth.js`
- **Grok CLI's device flow has no PKCE and its token lasts ~40-45 minutes**, so the absolute expiry is surfaced for proactive refresh; Kimi answers 200 with an `error` field while pending; CodeBuddy polls with GET and code 11217 means pending. Where: `src/lib/oauth/providers/grok-cli.js`
- **Antigravity keeps onboarding after a 403 from `loadCodeAssist` and does not request the `aicode` scope**: failing closed there would block first-time accounts, and the scope is unverified for this OAuth client. Where: `src/lib/oauth/providers/antigravity.js`

- Vercel Token Pass pins Gateway routing to `token-pass`. Derive monthly credit only when Vercel reports a five-hour cap (20% of the grant); otherwise show the reported balance without estimating a total.

- **Adaption sends the Anthropic wire as Bearer, not `x-api-key`**, and its Chat Completions/Messages wires serve hosted models only: inference stacks (`stack/<slug>`) exist only on the Responses transport, which is why all three transports are declared. Where: `open-sse/providers/registry/adaption.js`

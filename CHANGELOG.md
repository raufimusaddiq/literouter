# Unreleased
- **Adaption**: hosted Adaption models join the registry with the Adaption logo. Adaption rejects the `thinking` field on its OpenAI-compatible endpoints, so reasoning levels now go out as `reasoning_effort` on Chat Completions and Messages and as `reasoning.effort` on Responses. Output limits come from Adaption's `GET /api/v1/models` metadata (for example `deepseek-v4.1-flash-1017` allows 1,048,576 output tokens, not the 32,768 example value). `pt_live_*` keys route over OpenAI Chat Completions, Anthropic Messages and Responses wires (`api.prod.adaptionlabs.ai`), with `stack/<slug>` inference stacks reachable through the Responses transport, `GET /api/v1/models` validation, and the nine published hosted models seeded with their credit rates, context windows and modalities. Alias `adp`.
- **Vercel Token Pass**: use `token-pass/zai/glm-5.4` or eight other featured models with Token Pass routing. Both Vercel providers show monthly credit and applicable five-hour usage and reset times.
- **Dashboard**: the provider page shows System One models (such as TypeSafe Jev) in Available Models instead of leaving the section empty.
- **System One**: `/v1/systemone` accepts `model` in the query string or body (they must match), accepts `multipart/form-data` with a `request` part for image assets, and defaults a missing model to `jev-latest` for TypeSafe. Provider aliases such as `cf/` resolve, only real System One providers pass the gate, and key access is checked before validation and again after model resolution. `Idempotency-Key` is forwarded, client aborts return 499 without locking accounts, duplicate CORS headers are fixed, wrapper usage is recorded correctly, and non-identity `Content-Encoding` returns 415.
- **Models**: add Jev `jev-1.16.0`, `jev-preview`, `jev-1.14.0` and `jev-1.13.0` with pricing (1.16 input 0.021 through 2026-12-31 UTC, then 0.042; output free), OpenCode Go `jev-1.14`/`jev-1.16` and OpenCode `jev-1.13-free`. Cloudflare adds `clef-2` and `clairic-flash` plus vision flags on its clef and clairic rows; SubQ Snap reports a 384K context window. `/v1/models?kind=systemone` includes custom typed models and advertises their limits.
- **Providers**: System One validation probes send a valid question and treat only a 2xx, 429 or 529 response as valid, so a rejected key is no longer reported as valid.
- **OpenKodo**: context and output limits now come from OpenKodo's own model list, refreshed hourly, as Kenari's do. Built-in limits are corrected and used only when the list is unavailable. Set `OPENKODO_CATALOG_SYNC=off` to disable the refresh.
- **Models**: add Claude Opus 5.6 and Sonnet 5.6, Gemini Helium, Muse Ember 1.1 and current models across existing providers, each with a price. Models that support only some effort levels receive a supported one. MiniMax CN M4 uses its regional price.
- **Tools**: namespaced Responses tools keep their names through provider translation. OpenCode keeps tool names consistent across choices, history and replies. ChatGPT Plan drops unsupported tools instead of failing the request and answers 400 for malformed ones.
- **Combos**: nested combos are ranked by what their members support before auto-switching. Trimming history for a smaller model keeps each tool call with its result.
- **Sign-in**: Antigravity uses PKCE with single-use sign-ins and refuses to reconnect a different Google account. Google AI Ultra accepts a pasted callback URL or code and lets you retry.
- **Dashboard**: OpenRouter shows credits, budget and free daily requests. Ready providers sort first in each section, and console logs are coloured by level.
- **Relays**: newly deployed Netlify relays no longer pass the gateway’s address headers to providers. Redeploy existing relays to apply this.
- **Diagnostics**: thinking signatures are redacted from request logs and details, and interrupted Claude streams no longer store thinking for replay.
- **Combos**: the editor shows each nested combo’s advertised context and output limits and capability badges, even when its name matches a model family.
- **Dashboard**: request preview recording has one switch. `ENABLE_REQUEST_LOGS`, when set, alone decides and the Observability toggle shows its value disabled; otherwise the dashboard setting applies. The unused `OBSERVABILITY_ENABLED` variable is removed.
- **Usage**: calls may carry an optional `x-tenant` label (lowercase letters, digits, `_` and `-`, up to 64 chars), stored on each usage row and stripped from upstream requests. `GET /v1/usage?since=...` lets an active API key read its own per-tenant, per-day usage totals and costs (local days, or UTC with `dayBoundary=utc`); invalid labels are ignored and invalid query values return 400.
- **Claude Code**: identical conversation retries start a fresh session. Cancelled requests leave the queue, and a stalled session times out before the Cloudflare gateway does under default settings.
- **Diagnostics**: file logs default to metadata. Set `REQUEST_LOG_PAYLOADS=true` only for controlled debugging; bodies and raw chunks may contain sensitive data. File and queue sizes are bounded separately from dashboard details.
- **Usage**: distinguish simultaneous completions by event ID, persist daily totals with spend and reuse rolling dashboard aggregates. Journaled charges retry automatically after write failures. Disconnecting one Claude quota reader no longer cancels other readers. Keys with usage limits or budgets allow one chat at a time; overlapping requests receive 429. A single admitted request can still cross its threshold.
- **Reliability**: login and locale requests have a 10-second body deadline. Handle multiline SSE, keepalives and valid Responses JSON without a status. Detect interrupted Responses streams, preserve streaming fields, coordinate provider retries and credential refreshes, and release idle dashboard and sign-in work.
- **Google AI Ultra**: quota lookups now bound parallel requests and apply the timeout through the response body. Cancelling a lookup stops outstanding work.
- **Providers**: Google AI Ultra shows per-model quota and binds a fresh nonce to each sign-in. Antigravity requests a missing Cloud Code project during sign-in and discovery. Kiro translates OpenAI reasoning effort into Claude thinking budgets. Command Code sends CLI version 1.96.1.
- **Streaming**: Ollama preserves split UTF-8 characters and the final unterminated event.
- **Model tests**: skip expired, exhausted or busy API keys when selecting credentials. Chat admission still checks the selected key before routing.
- **Dashboard**: Usage groups sort by displayed totals and costs, topology nodes retain their measurements, dual-auth provider cards include OAuth connections, and model tests prefer a key with access to the requested model.
- **Live usage**: long chat streams remain visible after one minute. Finishing or cancelling a request keeps other requests on the same account visible.
- **Pricing**: OpenKodo `deepseek-v4.1-flash` and `deepseek-v4.1-flash-1214` are priced at the published $0.15 / $0.60 / $0.003 per 1M tokens instead of the generic DeepSeek fallback.
- **Pricing**: SubQ Savant 1.4/1.5/current use the published $0.10 / $0.50 / $0.01 per 1M tokens instead of zero, and Muse Ember uses Meta's $0.07 / $0.35 / $0.002 for 1.1 and $0.10 / $0.50 / $0.004 with a $0.30 / $1.50 / $0.012 tier above 200K for 1.0. OpenCode's free Muse Ember 1.1 and SubQ Savant 1.4 variants resolve as zero.
- **Pricing**: synced models.dev prices now replace zero static placeholders in both the pricing API and cost calculation, runtime overlays appear in the pricing API, and provider aliases, digit separators, reasoning suffixes and `-free` ids resolve consistently. Catalog entries no longer seed a paid base key from a `:free`-only model.
- **Claude**: Update, Reinstall and Roll back for the Claude Code runtime work from a remote dashboard with a password session, instead of failing with `Local only: CLI token required`. Remote installs are limited to the tested or latest SDK version.

# v1.0.4
- **API keys**: edit names and notes, set expiry dates and cap usage by tokens or USD (daily, weekly, monthly or lifetime). Existing keys keep their access and budgets. Usage limits apply to subsequent requests; requests already in flight can finish. Unpriced targets are unavailable to cost-limited keys, and the unmetered native Gemini forwarding route rejects metered keys.
- **Sign-in**: OpenCode Go supports Console sign-in alongside API keys. Google AI Ultra uses Gemini Interactions and requires server-side Google OAuth configuration.
- **Routing**: MiniMax and MiniMax CN discover models live. Fresh Claude and linked ChatGPT usage can release matching 429 locks. Direct Claude API connections retain signed thinking across tool turns.
- **Pricing**: a model id ending in `:free` is now always zero, even when the catalog only lists its paid base model. `getCatalogPricing` used to fall back from `muse-ember-1-1:free` to `muse-ember-1-1` and `calculateCost` billed the paid rate; the static resolver now returns zero for `:free` and the catalog refuses the base fallback for it. A reasoning suffix such as `:max` still resolves to the base model's price.
- **Providers**: direct MiniMax and MiniMax CN now list M4 with effort controls and pricing. GLM-5.4 accepts images, video and documents. Custom LLMs honor enabled capabilities after a short cache refresh. Kiro catalog requests identify API-key and external identity credentials, OpenDesign Go exposes streamed reasoning, and OpenCode Go omits unsupported stop sequences for Muse Ember 1.1 Free.
- **Routing**: recognize more provider quota errors, retry replayable requests on a stale proxy connection through the same proxy, and return a 504 when buffered Responses streams stall for 120 seconds (`RESPONSES_JSON_IDLE_TIMEOUT_MS`).
- **Pricing**: models.dev catalog prices reach the pricing page and stop losing to a `:free` sibling. `getPricing()` now merges the synced catalog prices, the catalog sync keeps the paid rate when `:free` is listed first (it used to win the `baseId` dedupe and write 0/0 for the paid id, e.g. `kenari:muse-ember-1-1`), and a `:free` model resolves its own price before the base model's. A stale pre-v3 `model-catalog.json` has no `prices` at all, so the page stayed empty until the next sync; restart to refresh.
- **ChatGPT Plan**: quota rows are named by each window's actual length (`limit_window_seconds`) instead of by position. A weekly-only plan such as Pro Lite showed its weekly window as "5h limit"; it now shows "Weekly limit". `prolite` is labelled "ChatGPT Pro Lite".
- **Usage**: non-streaming requests to Responses-format providers (ChatGPT Plan) now record and return cached tokens; the stream-to-JSON converter also kept only the plain token counts and dropped `input_tokens_details`/`output_tokens_details`. The forced-stream-to-JSON path read only Anthropic-style cache fields, so a cache hit from OpenAI showed as 0 on the dashboard and in the response's `prompt_tokens_details`.
- **ChatGPT Plan**: requests send the Codex session headers (`session-id`, `thread-id`, `x-client-request-id`) that this route uses for prompt-cache affinity, as OpenCode does. Without them OpenAI cached nothing on this route; with them a repeated prompt was served 98.6% from cache.
- **ChatGPT Plan**: requests without a `prompt_cache_key` get one from the client session (as the removed Codex provider did), so Claude Code and other clients that send no key keep hitting OpenAI's prompt cache across turns.
- **ChatGPT Plan**: every catalog model that offers OpenAI's Fast (`priority`) tier gets a `cg/<model>-fast` entry in the model picker, sent as the base model with `service_tier: "priority"`. Before, Fast existed only for `gpt-6.3-astra` and disappeared once the live catalog replaced the static list.
- **ChatGPT Plan**: the quota card offers the plan's reset credits while the optional usage link is active, showing the available count, each credit's expiry, and a confirmation before one credit ends the 5-hour and weekly windows early through the same unofficial `wham` endpoints; spending a credit is irreversible and a successful reset also clears LiteRouter's own model locks and plan-limit marker for that connection. The caption under live quota is gone.
- **ChatGPT Plan**: the quota card and the connection row can read real plan quota through an optional usage link. A second, legacy Codex CLI sign-in is stored on the existing ChatGPT Plan connection as a top-level `usageLink` field and is used only for `GET chatgpt.com/backend-api/wham/usage`, so the card shows the 5-hour and weekly windows and the plan. The link refuses a different account email, can be removed with Unlink usage, and never changes inference or adds a provider. The endpoint is documented only for the Codex CLI and may break; when it fails the old message returns with "Usage link expired or rejected; relink." See [setup and limits](docs/siwc-chatgpt.md).
- **ChatGPT Plan**: the provider card shows the OpenAI logo again; it was lost with the Codex provider's icon.
- **ChatGPT Plan**: the model picker lists the account's own catalog from `GET /v1/models` (documented for this flow), with the static Astra entries as fallback. The dashboard quota card names the plan, links to ChatGPT's usage settings and adds LiteRouter's own request and token totals, because OpenAI publishes no plan-quota endpoint. A `subscription_sharing_usage_limit_exceeded` error marks the card "Plan limit reached" with the time, cleared by the next successful request.
- **RTK**: a pretty-printed JSON tool result is compacted before it is sent upstream, losslessly for everything except integers above 2^53, non-finite numbers and duplicate keys, which keep the original text. Ported from `rtk-ai/rtk`'s `minify-json`; its `web-md`, `cap`, `shape`, `toon` and `lockfile` methods stay out because they drop content or need a converter this repo does not ship.
- **ChatGPT Plan**: Sign in with ChatGPT to use `cg/gpt-6.3-astra` or `cg/gpt-6.3-astra-fast` (priority tier) through the Responses API. See [setup and limits](docs/siwc-chatgpt.md).
- **Providers**: the legacy `codex` provider is removed; ChatGPT Plan (`chatgpt`, alias `cg`) is the only OpenAI plan provider. Its registry entry, executor, OAuth flow, fixed-port proxy, bulk import, quota and reset-credit panels, auto-ping setting, CLI setup and tests are deleted. The inbound `/codex` HTTP route still maps to `/v1/responses`, and bare access-token exchange remains for the `openai` provider.
- **Translator**: a tool call's missing answers are repaired against the whole run of following tool-result messages, not only the next one. A client that emits one `role: "tool"` message per call had a placeholder inserted for a call it answered one message later, so Anthropic received two `tool_result` blocks for one `tool_use` and rejected the request; a partially answered parallel tool turn was left with a dangling `tool_use`.
- **Tests**: testing is property and model tests through tear. `bun run test` runs the property tests (`tests/property`) and `bun run test:model` runs the model tests (`tests/model`, seeded sequences with shrinking and replay tokens). The example-based suite, its baselines, its fixtures and `scripts/check-test-hygiene.mjs` are gone, so CI no longer needs the JUnit regression verifier or a second package install.
- **RTK**: `git-status` reports every unmerged porcelain code (`DD`, `AU`, `UD`, `UA`, `DU`, `AA`, `UU`) as a conflict; before, only `UU` was, and `DD` was counted as both staged and modified.
- **Providers**: a CodeBuddy stream keeps one blank-line-delimited SSE event per upstream frame; the pass-through lines were emitted with a single newline, so a standard SSE client received every chunk as one event.
- **ChatGPT Plan**: the request's `instructions` go upstream as the leading developer message, so a growing conversation reuses its whole previous prompt from cache instead of re-billing a system-prompt-sized slice every turn (live test: 57% to 99% reuse on the next turn).
- **Dashboard**: the cache hero adds a GPT Cache meter next to the Claude one: the share of ChatGPT Plan and OpenAI input tokens served from cache in the selected period, with cached and fresh input in the legend.
- **Dashboard**: the Overview fits a 1440×900 desktop screen without scrolling: the shared cache hero replaces the totals row, the hourly request chart stays on Usage, and the recent-request and provider lists show four rows. The extra `/api/usage/chart` call leaves the Overview, which now reads one usage response.
- **Dashboard**: the Overview and Usage heroes lead with the cache story instead of a flat totals row: the input split into read, written and fresh tokens, a Claude-only cache meter, and the five most used models with each one's share of requests. Every figure comes from the same per-period usage response as the rest of the screen.
- **Dashboard**: the usage summary also shows a Claude-only cache-efficiency figure next to the all-provider one, so a cache-hostile Claude lane is not hidden by heavy cached traffic from other providers. Computed from Claude usage rows for the selected period, with reads and writes split in the tooltip.
- **Claude**: Claude Code connections keep one working directory per connection and send the prior conversation as one checkpoint block per message with a cache breakpoint on the last stable block. Claude Code writes the working directory into the environment block and marks only the final user block, so before this change a fresh temporary path plus a rewritten single checkpoint block limited every cache read to the system-and-tools prefix: production traffic re-wrote up to 100k tokens per turn at about 45% cache efficiency. With a stable path and per-message checkpoint blocks, the next turn reads the previous prefix and writes only the last exchange.
- **Claude**: Claude Code sign-in works from a remote dashboard that is signed in with a password; with login turned off it stays local-only. `claude` now runs in a terminal, so Setup token shows its link and accepts the code, a rejected code reports why, a successful sign-in clears the connection's error state, and a blanked credentials file is rewritten from newer stored tokens.
- **Claude**: `anchorClaudeCache` no longer deletes client-supplied message breakpoints before re-anchoring; a request that already carries message-level `cache_control` keeps them, capped at Anthropic's four.
- **Claude**: `openai-to-claude` marks the first and last system blocks (matching the last tool) instead of only the last system block, exposing the base-agent and project prompts as separate cached prefixes.
- **Claude**: cache-diagnosis is requested for a sampled share of first-party Anthropic calls (`CACHE_DIAGNOSIS_SAMPLE_RATE`, default 0.05) and the returned diagnostics are logged.
- **Dashboard**: the usage summary adds a cache-efficiency figure (cache reads over reads plus writes) so a cache-hostile workload is visible without reading per-request rows.

# v1.0.3
- **Models**: production turns the daily models.dev catalog sync back on, so provider limits, modalities and prices refresh from models.dev instead of staying at the build-time catalog.
- **Models**: `/v1/models` no longer injects OpenCode Free's live free catalog. Those ids were listed without appearing in the provider page, so they could not be disabled or removed; the registry models plus any models added from the suggestions are what the endpoint returns.
- **Dashboard**: a provider that serves both chat and decisions shows the model Test button again; it was hidden for every model because the page keyed off the provider's System One kind. The System One card on those pages now says it also serves decisions instead of claiming chat is unavailable.
- **Models**: the catalog only knows chat (`llm`) and decision (`systemone`) models. Image, video, TTS, STT and embedding kinds, the `/v1/models/{kind}` listing, and the model-ID guessing that classified unknown ids are gone, so `/v1/models` no longer advertises models the router cannot serve; Gemini TTS still forwards through `/v1beta` when the request asks for audio. Snap stays a decision model because its native provider declares it, not because of its id.
- **Providers**: SubQ is a native provider (`subq/…`). Savant 1.4 is served over Chat Completions and the Responses API with its 4M window, always-on low/high/max reasoning and temperature pinned by the API; Snap 1.3 and its alias answer `/v1/systemone` decisions from the same key. `GET /v1/models` validates the key, unknown models pass through, and the dashboard shows the SubQ mark.
- **Models**: SubQ models carry their real windows instead of the generic 200K/64K fallback: Savant 1.4 (and its `-latest`, `-free` and gateway variants) reports its 4M context window with vision, PDF and always-on reasoning, where output and reasoning share the same window instead of a separate 4M cap, while the native SubQ provider marks its Snap entries as decision models instead of chat. Removing a model from an OpenAI- or Anthropic-compatible provider's list now also disables it, so the next `/v1/models` call no longer re-lists it from the upstream catalog; adding or importing it again re-enables it.
- **Auth**: login throttling keys on the socket-derived client IP only. The `TRUST_PROXY` fallback that read `X-Real-IP` / `X-Forwarded-For` when no request context existed is removed, so a spoofed header can no longer rotate the lockout bucket; a request without a context shares the `unknown` bucket. `TRUST_PROXY` is no longer read anywhere and is dropped from `.env.example`; a test now pins that only `src/server/trust.js`, `src/server/index.js` and `src/lib/auth/proxyMarkers.js` may touch proxy or retired client-IP headers.
- **Providers**: OpenKodo joins the registry with its logo: `ok_live_*` keys route DeepSeek, GLM, Hunyuan, Claude Haiku and MiniMax chat models over the OpenAI, Anthropic and Responses wires (`api.openkodo.dev`), `GET /v1/models` validates keys and refreshes the catalog, and `GET /api/plugin/usage` feeds the plan, 5-hour and 7-day quota rows. Aliases `ok` and `openkodo`; published OpenKodo rates and catalog limits seed pricing and capabilities; video, image and embedding endpoints stay reachable through passthrough models.
- **Claude**: LiteRouter learns from Claude Code which models each Claude account can use. Every Claude Code process reports its initialization result (models, account, version) and a cheap prompt-less probe per connection captures the same list on demand; the catalog persists per connection with `fetchedAt` and is re-probed at most once per 10 minutes unless the provider page's new Refresh button forces it. `/v1/models` and the provider page show the union of the accounts' models with reported context sizes; models no account lists (including every id ever listed) stay usable but are marked deprecated, and aliases resolve to one canonical entry via `resolvedModel`. A request for a model an account does not list skips that account without locking or cooling it down; when no account lists the model, selection is unchanged.
- **Claude**: plan-usage windows stay live while Claude Code works. Every rate-limit report Claude Code emits (5-hour, weekly and per-model weekly windows: share used, reset time, status) is stored per connection and merged over the usage poll result — the newer data wins, the poll remains the fallback — and the quota page marks each live window with its source and time. A rejected window still rotates accounts until its reset; `allowed_warning` is shown, not acted on.
- **Upstream intake (v0.5.123 to v0.5.128)**: 30 upstream fixes and features ported from decolua/9router, listed in `intake-report.md`. Providers: Antigravity strips agent fingerprints and mirrors the native request identity with bounded 429 re-sends, restores persisted Gemini tool signatures and keeps inline text attachments; Claude OAuth sends the current CLI fingerprint (2.1.337) and keeps native tool names unsuffixed when cloaking; Codex fails over on startup overload and recovers usage locks reset elsewhere; Kiro `auto` is vision-capable and a token refresh that fails on network or parse errors no longer throws. Models: `glm-5.4` (1M context, thinking always on), NVIDIA `minimax-m3.1-flash`, Command Code seeds `zai-org/GLM-5.4` and reports its real 200K output cap, and custom catalog gateways publish their limits. Pricing: Claude bills at its published models.dev rates with the long-context tier. RTK token saver: the lossy filters that dropped content are disabled, pytest and go test failures are kept verbatim, and `Read` results are never compressed. Dashboard: OAuth connections have a Reconnect action that refreshes them in place, Azure connections route through configured deployment pools, unreported Ollama Cloud limits are shown, and the dashboard language persists. Token saver compression of git diff and build output is weaker than before: that is the point of the change, and tool output will be larger.
- **Providers**: Kenari's model catalog is refreshed hourly instead of daily, so a model it adds appears with its real limits within the hour. `qwen4-35b-a3b-uncensored` also keeps its 1M context and vision/video flags without waiting for that refresh, instead of falling back to the generic Qwen 256K window.
- **Combos**: a seat can be a bare model name. It fans out to every active provider serving that model id, so one combo combines the same model across providers without repeating the prefix. A bare name that is a model alias or that no provider serves is left alone, so existing aliases keep working. `/v1/models` keeps aggregating a combo's capabilities and limits across its resolved seats and adds the first seat's thinking levels, and the combo editor shows each seat's context, output and capability flags.
- **Routing**: combo requests with remaining fallbacks hold streaming headers until the upstream emits meaningful content (ignoring keepalives and empty framing chunks, resetting the idle wait on heartbeats) and fail over transparently on pre-content stalls or pre-content stream errors without replaying `504` timeouts. Stalls and persistently slow TTFT demote unhealthy `provider/model` seats behind healthy siblings within each capability tier, recovering automatically on a measured healthy completion.
- **Endpoint**: an API key can carry a token and/or cost budget per UTC day or month. A key that used up its window is refused with `429` and `Retry-After` until the window resets, while the request that crossed the limit still finishes; keys without a budget behave exactly as before. Set or clear it next to the key's access controls, which show the current window's spend and reset time. Spend is kept in its own counter table, so it survives restarts and does not depend on usage-history retention. A key whose stored budget no longer parses is refused with 403 until its budget is saved again, instead of silently becoming unlimited. Upgrading takes a one-time database backup before the migration runs, and a backup carrying an unreadable budget is refused on import rather than restoring the key as unlimited.
- **Dashboard**: first loads are about 3.9 MB lighter. The icon font was the full 3.96 MB Material Symbols file; it is now a 20 KB subset with only the icons LiteRouter uses (`bun run gen:icons` regenerates it), so icons no longer stay hidden while it downloads.
- **Dashboard**: JavaScript and CSS assets are compressed once with brotli (gzip for older clients) and reused, instead of gzip-streamed on every request. A provider's live model list is cached for five minutes (the import buttons still fetch fresh), `/api/models` revalidates with an ETag instead of resending 216 KB, and the usage chart groups hours in SQL. Reading 7/30/60-day and all-time stats no longer writes to the database first or re-parses unchanged days. Every API response carries a `Server-Timing` header.
- **Dashboard**: the Claude provider page shows a Claude Code runtime card: installed / installing / missing with the SDK and claude versions, the tail of `install.log`, and an Install / Reinstall button that force-reinstalls the pinned SDK; the card polls while an install is in flight.
- **Dashboard**: the Claude Code runtime card updates the SDK from npm instead of only by code pin: it shows the newest published version beside the installed one, an Update button (labelled "untested" when the newest is above the tested range) and a Roll back button to the tested version. The chosen version persists across restarts, so reinstalls and connection-triggered installs keep it. The newest check reads the npm registry at most once every 6 hours and stays silent when the registry does not answer.
- **CLI**: the provider menu's model lookup gives up after three seconds, so an unresponsive server shows "Models: Unavailable (server not running)" quickly instead of waiting out the 30-second request timeout.
- **Claude**: OAuth claude connections are served by the real Claude Code through the Claude Agent SDK instead of forged API requests, fixing Anthropic's "Third-party apps now draw from your extra usage" 400. Every request runs statelessly — the full history is replayed as one checkpointed user message — client tools are exposed to Claude Code as an in-process MCP server and tool calls stream back under their original names, and plan-limit rejections rotate accounts with a 429 and a reset time. Claude Code runs are capped at 4 per connection (8 overall) on this memory-limited host. API-key claude connections keep the direct HTTP path unchanged. The spawned Claude Code egresses through the connection's or the environment's proxy — strict-proxy connections fail closed instead of going direct silently, and the Vercel relay is refused for them. Ignored on OAuth for now: temperature, top_p and stop sequences.
- **Claude**: Claude OAuth conversations now keep one long-lived Claude Code session per conversation. A client conversation (Claude Code session id, a session header, or `session_id`/`conversation_id`) reuses a single SDK `query()` across turns, so Claude keeps real tool history and the prompt cache instead of replaying the whole history each turn. Client tool calls are held open: the response ends at `tool_use`, the process stays alive, and the next request's tool results resolve the held calls and continue the stream; `is_error` and image results are preserved. Sessions stop after 5 minutes idle, yield their slot under pressure (LRU), and restart when the system prompt, tool set, model or max output changes; an edited or unknown history falls back to the old checkpoint replay — an edited history now forks the session instead (below) — and requests without a conversation id (the quota auto-ping) stay stateless.
- **Claude**: images and PDFs in client tool results reach Claude. On held-call sessions, base64 images stay in the MCP tool result while URL images and document (PDF) blocks are delivered through the PostToolUse hook's `updatedMCPToolOutput` — plain MCP results cannot carry documents — with `is_error` preserved and oversized results bounded by Claude Code's `maxResultSizeChars` limit instead of crashing the turn. On the stateless path, checkpointed tool results contribute their documents as document blocks next to images. An oversized base64 image (over 5 MB) or document (over 32 MB — Anthropic's per-file limits) is replaced by a short `[image omitted: N MB exceeds the M MB limit]` notice instead of being sent, in both paths, so the turn never crashes on a huge attachment.
- **Claude**: an edited or undone conversation history forks the live Claude Code session instead of restarting it. The session records the transcript uuid beside every message fingerprint (only where the uuid names exactly that message's transcript entry); a request whose history diverges finds the longest matching prefix and, when it is non-empty, resumes a new `query()` at that message (`resumeSessionAt` + `forkSession`) and feeds only the delta, so the prompt cache survives the edit. A failed fork — including one that errors during boot — no match or a pure undo still falls back to the checkpoint restart with the client's message intact, and the forked transcripts are deleted with the conversation.
- **Claude**: the dead OAuth request-forging code is deleted. Billing header, cch signing, identity prompt, rebuilt user_id, account-identity lookup, tool cloaking with decoy tools and the fingerprint headers are gone from `claudeCloaking.js`, and the Claude registry no longer sends `X-Stainless-*`, `X-App`, the `claude-cli` User-Agent or the browser-access flag. Beta selection, rate-limit parsing and error classification remain for API-key claude and anthropic-compatible providers; those requests are unchanged apart from the dropped spoof headers.
- **Claude**: the quota auto-ping runs a real Claude Code request (`getExecutor("claude")`, non-stream, 60 s abort) instead of a forged `/v1/messages` call, and the CLI-spoofing machinery — `CLAUDE_CLI_SPOOF_HEADERS`, the `claudeCliVersion` npm lookup and proxyFetch's claude-cli User-Agent hook — is deleted. The only remaining `api.anthropic.com` traffic with an OAuth token is the read-only usage/settings GETs and the Claude Code runtime itself.
- **Claude**: connections can be signed in through Claude Code itself instead of LiteRouter's OAuth flow. The Claude provider page gains an "Add with Claude Code" action and a per-connection "Sign in again with Claude Code" action; a dialog runs `claude auth login --claudeai` or `claude setup-token` in the connection's profile folder, shows the sign-in URL as a link, takes the pasted code, and reports progress, errors and cancel. A setup-token sign-in stores the long-lived `sk-ant-oat01-…` token on the connection (no refresh token) and the runtime passes it as `CLAUDE_CODE_OAUTH_TOKEN`; an auth-login sign-in syncs the profile's `.credentials.json` into the connection. Existing OAuth connections are unaffected. The login job's output stays in memory and its tokens are never logged.

# v1.0.2
- **Translator**: a Claude history crossing the OpenAI bridge keeps what the model needs. `thinking` and `redacted_thinking` blocks ride the assistant turn as `reasoning_content` (the encrypted `data` included) instead of being dropped, a remote image (`source.type: "url"`) maps to an `image_url` on both the message and `tool_result` paths instead of disappearing, and a failed `tool_result` keeps `is_error: true` so the upstream model can see the tool call failed (it already reached a Claude target that way).
- **Auth**: a request to a provider with no credential no longer carries `Authorization: Bearer undefined` (or a raw `x-api-key: undefined`). When the connection has neither an API key nor an access token the auth header is left off, and the upstream returns its own 401 instead of a confusing auth failure.
- **Translator**: Codex CLI sessions replay without a rejected request. A Responses `function_call` with no tool name no longer leaves an empty `tool_calls` array on the assistant turn, which upstreams refused, and an `input_image` that carries only a `file_id` is dropped instead of sending the file id to the model as if it were an image URL (#231, #232). A tool result for a call the translator dropped travels no further as an orphan tool turn, and reasoning pending on a message that ends up empty is kept for the next assistant turn.
- **Translators**: the [OI] → Claude translator no longer prepends the [CC] identity prompt to every Anthropic-shaped provider. Only the official Claude OAuth provider (`claude`) gets it, so API-key Anthropic, DeepSeek's Claude lane and other compatible upstreams receive just the client's own system text.
- **Translators**: an [OI] `input_audio` part sent to a Claude target becomes "[audio omitted: model has no audio support]" instead of vanishing, matching the existing modality placeholder.
- **Translators**: Kiro and Cursor honour the client's `max_tokens` instead of always sending 32000; 32000 stays the default and the ceiling, and a request carrying tools still gets at least that. A CommandCode history turn whose tool arguments are not valid JSON keeps them as `{_raw: "<string>"}` instead of an empty `{}`. Kiro's remote images reach it as images through the existing prefetch (the `[Image: url]` text remains the fallback when that fetch fails), and Cursor now says `[image omitted: not supported by Cursor]` where its protobuf cannot carry an image, instead of dropping it silently. Closes #235 #236 #237 #234.
- **Dashboard**: a failed model-availability lookup now says so instead of reporting "All models are responding normally", and clearing a cooldown reports why it failed.
- **OAuth**: errors from the login modal's session registration, Codex proxy, status polling and stored callback are logged rather than dropped.
- **CLI**: autostart failures are reported instead of swallowed, and tests close the SQLite handle before removing their temp dir so cleanup failures surface.
- **Translator**: [OI] → Gemini keeps every system message. A request with more than one `system` message had its `systemInstruction` replaced on each one, so only the last rule reached Gemini, the Gemini CLI envelope and Antigravity; the parts are now appended in order.
- **Dashboard**: tapping a form field on iPhone or iPad no longer zooms the page. iOS Safari zooms on any field under 16px and stays zoomed, which made drawers and modals opened afterwards look enlarged and cut off; 31 fields across System One, providers, combos and the auth and model modals used 14px or smaller text. An iOS-only rule now keeps text inputs, selects and textareas at 16px or larger there.
- **Dashboard**: drawers fit on phones. The panel had a fixed width (600px for request details) anchored to the right, so on a phone its left side was cut off; it now caps at the screen width, pads for the notch and home indicator, and its close button is a 44px target.
- **Dashboard**: Usage → Details filters fit on phones. The From/To date fields no longer overflow the card on iOS (its native date input ignored `min-width: 0`), say "Any time" when empty instead of showing a blank box, open the picker from anywhere in the field on iOS, and use 16px text so iOS does not zoom on focus. The provider dropdown uses the same chevron as the shared Select, the filters are a flat strip with a Clear link instead of a raised card, and phone rows read latency as `TTFT / total` in the drawer's format.
- **Thinking**: an adaptive request (`reasoning_effort: "auto"`, Claude adaptive thinking) no longer sends the literal `auto` to an OpenAI-shaped lane, which strict lanes reject with a 400; it goes out as `high`, as Kimi and Gemini already did. Ollama Cloud models carry Ollama's native top-level `think` field (`true`/`false` or `low`/`medium`/`high`) instead of DeepSeek's `thinking` + `reasoning_effort`, which Ollama ignored.

# v1.0.1
- **Dashboard**: topology packets are easier to follow: outbound comets are larger with longer tails and a soft yellow halo around each head, and idle comets are brighter. Provider cards now react to the stream: a bump and yellow burst when a request starts hitting the provider, a border flash on every packet arrival while it streams, and a green ring when it completes. Reduced motion turns all of it off.
- **Dashboard**: the provider topology on the Usage page has new motion. Idle edges carry a steady faint stream toward each provider and the router mark breathes. A live request draws its edge in, sends a train of comets out and a lighter stream back, and ripples the router and the provider card; when it ends the edge burns down toward the provider over 2.5 seconds, and an error sends one red pulse. The old flicker, shaking router and electric turbulence are gone, the animation pauses while the tab is hidden or the graph is off-screen, and reduced motion shows static highlights only.
- **Dashboard**: refresh and loading icons spin again, and icons render at their intended sizes. The icon-font rules (the `material-symbols` stylesheet and our own fade-in and sizing rules) were unlayered CSS, which beats every Tailwind utility, so `animate-spin` and `text-[Npx]` never applied to an icon. They now live in the `base` layer.
- **Dashboard**: the Usage request details drawer uses the Route Sheet layout: model, provider and status up top, token and latency figures as stat tiles, a flat metadata list, and stored payloads as numbered disclosure rows. Bodies redacted by the server (all of them today, since the request-details API redacts every payload) show one plain note instead of four sections printing `{"redacted": true}` and `[No content]`.
- **Antigravity**: a bare 429 `RESOURCE_EXHAUSTED` with no quota details (Antigravity refusing the system prompt) is retried once with the system text moved into the first user turn, and otherwise reported as a 400 instead of locking the account. Other 429s are handled as before.
- **Pricing**: Alibaba Token Plan ids and Kimi `k3.1-pro-highspeed` bill at their model family's public list price as a stand-in (no per-token plan rate is published) instead of $0.
- **Gemini 4 Hydrogen**: a `max_tokens` above 64K now runs Gemini long decode (continuation hops, up to 1M output in one turn) on the Gemini API and Antigravity.
- **Antigravity**: Gemini 4 Argon (low/medium/high, bare id defaults to high), Gemini 4 Neon (low to xhigh, bare id defaults to high) and Claude Sonnet/Opus 5.5 (low/medium/high/max, bare ids default to medium) join the catalog, priced at the vendors' list rates. Claude 5.5 effort reaches Antigravity as a Gemini thinking level. Gemini 4 models no longer advertise or send `minimal` (they reject it): "none" clamps to low, and `max` maps to xhigh on Neon and Hydrogen.
- **Providers**: new OpenDesign Go (`odg`) and DeepRelay (`dr`) gateways on the OpenAI, Anthropic and Responses lanes, with quota tracking (OpenDesign reads its separate control key from the connection's provider data, which API responses never return). Synthetic quota now shows the subscription, hourly search and weekly pool. Alibaba Token Plan gains its Anthropic endpoint and ten catalog ids.
- **Models**: Codex GPT 6.2 Sol and Astra; Kimi Code `k3.1-pro` and `k3.1-pro-highspeed` with the 1M window; Antigravity Gemini 4 Hydrogen in low/medium/high/xhigh tiers (bare Hydrogen and Carbon now default to high); Cloudflare System One Clef Omni and Clairic, plus current Workers AI chat models in place of the ones Cloudflare retired on 2026-11-20; NVIDIA-hosted Nemotron 3 Ultra advertises tools and 1M; native Mistral Large 4 advertises 1M; ten OpenCode free models with their published windows, and `/v1/models` reads OpenCode's live free catalog (cached 10 min).
- **Pricing**: every new model has a pricing and capability row (vendor-published rates; an explicit zero where the vendor publishes none). Cloudflare Clef Flash is corrected to $0.038 per million input tokens.
- **Kiro**: every call, token refresh included, identifies as Kiro IDE 1.4.154 (the old `kiro-ide/1.0.0` identity is now rejected), and a 429 `USER_REQUEST_RATE_EXCEEDED` replays the turn on the `/v1/responses` lane (`LITEROUTER_KIRO_CREATE_RESPONSE=auto|always|off`).
- **Antigravity**: identifies as Hub 2.33.0, leads generation requests with the official identity prompt, rewrites OpenClaw and Hermes prompt lines that drew a fake 429, sends `Accept: text/event-stream` on streams, and the dashboard lists each account's live model catalog.
- **System One**: Cloudflare answers are unwrapped from their `{ result }` envelope (usage is recorded again), the request body carries Cloudflare's short model selector, and Clairic requests are validated on `fields`.
- **Fixes**: Claude Code's per-turn billing header no longer splits the cached Claude system prompt; Mistral array content streams as text to Claude clients; Qoder image uploads sign the multipart length; the opencode-go key check sends a session id, so wrong keys no longer pass; combo seats with a `(level)` suffix publish the right context limit; Alibaba-style cache usage is counted once; usage chart labels scale to billions and trillions.
- **Token saver**: optional "REA allow" toggle (off by default) replaces the client's built-in security-policy paragraph with REA reverse-engineering guidance.
- **CLI**: `literouter setup pi` points the Pi coding agent at a LiteRouter server, local or remote. It reads the models your API key can use from `/v1/models` and adds a `literouter` provider to `~/.pi/agent/models.json` with each model's image input, reasoning, context and output limits and thinking levels. Other providers and settings are kept, the previous file is saved as a timestamped `.bak`, the file is written with mode 0600, and `--dry-run` shows the result with the key masked.
- **CLI**: `literouter setup claude-code` sets `ANTHROPIC_BASE_URL` (the server root) and `ANTHROPIC_AUTH_TOKEN` in Claude Code's `settings.json` (`$CLAUDE_CONFIG_DIR` is honoured) and maps the opus, sonnet, haiku and fable tiers to LiteRouter models with `--opus`, `--sonnet`, `--haiku` and `--fable`. Other settings are kept.
- **CLI**: `literouter setup codex --model <id>` adds a `literouter` model provider (Responses API, key sent as a static `Authorization` header) and a `literouter` profile to Codex's `config.toml` (`$CODEX_HOME` is honoured); `--default` makes it the default profile. Only those tables change, and the file is re-parsed before writing so another table is never altered.
- **CLI**: `literouter setup opencode` adds a `literouter` OpenAI-compatible provider to `opencode.json` (`$XDG_CONFIG_HOME` and `$OPENCODE_CONFIG` are honoured) with each model's limits, image input and reasoning variants, and makes the first model the default when none is set (`--default` forces it).
- **CLI**: the provider menu reads each provider's models from the running server (`/api/models`) instead of a hand-copied list, so it shows what that server actually serves and says the server is not running when the request fails.
- **Dashboard**: the phone tab bar clears the iPhone home indicator. The viewport now sets `viewport-fit=cover`, without which iOS reports every `env(safe-area-inset-*)` as 0, so the tab bar's bottom padding never applied.
- **Dashboard**: adding LiteRouter to a home screen shows the logo. iOS ignores SVG touch icons, so there is now a 180px PNG `apple-touch-icon`, and the web manifest lists 192/512 PNG icons plus a maskable one in the Route Sheet design (the old indigo SVGs are redrawn to match). The browser tab icon (`favicon.svg`, plus 32/96px PNG fallbacks) is redrawn as the same mark, with its cache-buster bumped to `v=3`. Shared links get Open Graph and Twitter card tags with a 1200×630 `og.png`; the image URL is absolute, built from the request host (`https` behind a proxy that sends `X-Forwarded-Proto: https`) and dropped to a relative path when the host is not a plain hostname. Push notifications use the PNG icon.

# v1.0.0
- **Rewrite**: LiteRouter now runs on the Bun runtime with no Next.js. The server is one `Bun.serve` process, the dashboard is a React SPA built with `Bun.build`, and the Docker image is a compiled musl executable on Alpine (116.3 MB for amd64, 117.8 MB for arm64). The CLI is renamed `literouter` and is now a Bun package (Bun 1.4.4 or newer); its npm release follows later. To migrate, remove the old package with `npm rm -g 9router`, then run the Docker image or run from source. **No config, database or environment changes:** the same `DATA_DIR`, the same SQLite file and the same Docker volume keep working. Measured against the Node build under the same load: idle RSS 115.8 to 57.4 MiB, p50 latency 7.6 to 3.5 ms, p95 latency 20.2 to 11.2 ms.
- **Data dir**: the default data directory is now `~/.literouter` (`%APPDATA%\literouter` on Windows). An existing `~/.9router` is still used when the new directory is absent, and nothing is moved or copied; `DATA_DIR` still wins. The server logs which directory it chose at startup, and the CLI removes the old `9router` autostart entries.
- **Dashboard**: new design ("Route Sheet"). A top bar names every page on desktop. On phones there is a bottom tab bar and a swipeable "More" sheet. Overview shows each recent request wired through /v1 to the provider that served it.
- **Dashboard**: open dashboards now tell you when a new version is deployed. The signal is an X-LiteRouter-Build header on /api responses, so there is no polling and no extra requests. If a page's files have changed after a deploy, the page reloads once automatically.
- **Dashboard**: labels now say LiteRouter. Settings names the data dir (DATA_DIR) instead of a hard-coded home path.
- **Dashboard**: smaller, cleaner front end. The main CSS dropped from 107 KB to 16 KB gzip, with fonts now served as separate cached files. The IBM Plex dependency, dead components and dead CSS are gone.
- **Compatibility**: JSON responses send `content-type: application/json` without `;charset=utf-8`, as the Node image did.
- **Compatibility**: outbound upstream requests send Node's default headers when the caller did not set them: `accept-encoding: gzip, deflate`, `user-agent: node`, `accept-language: *`, `sec-fetch-mode: cors`, and `cache-control`/`pragma: no-cache` for `cache: "no-store"`. Upstream-visible requests are therefore unchanged from production. gzip/deflate decoding is tested for JSON and SSE.
- **Compatibility**: the unknown-`/api` 404 page title matches the Node image.
- **CLI**: the old-server takeover works without a pidfile. It identifies the old server by the port's live listener plus a positive 9router marker, which also covers Linux's `next-server` process name.
- **CLI**: when the listener cannot be identified, `literouter` refuses with exit 1 and a "stop it yourself, or run with `--port <n>`" message. It never kills an unidentified process and never starts a second server on the same data dir.
- **CLI**: `literouter stop` works without `lsof`, falling back to `ss` and then `/proc/net/tcp{,6}`.
- **Tooling**: remove the vitest-to-bun codemod and `port-next-routes.mjs` (its leftover-Next checks now live in `tests/web/no-next-imports.test.js`), the per-file test-count guard and the Node fixture generators.
- **Tests**: remove duplicate cases and collapse same-shape cases (including the Gemini 3.x per-version families) into `describe.each`/`it.each` tables, with no assertion weakened. Add a "Tests stay lean" rule (`AGENTS.md`, `docs/adr/testing.md`) and the CI check `scripts/check-test-hygiene.mjs --check`, which fails on unreferenced fixtures or helpers, assertion-free test files, and duplicate titles in a scope.
- **Repo**: old plans, baseline evidence and reports are deleted, the ADRs are folded into short topic files under `docs/adr/`, the Node-vs-Bun parity corpus is removed, and duplicate tests are cut, with test coverage unchanged. Operations live in `docs/ops.md`.

- **Runtime**: run on Bun end to end. `bun run build` bundles the server and dashboard into `dist/app`, `bun run compile` builds one musl executable, and the Docker image is Alpine plus that executable (116.3 MB for amd64, limit 150 MB). Next.js, Node, npm, `package-lock.json`, `better-sqlite3`, `sql.js`, `undici` and `open` are gone from the repo; `bun:sqlite` is the only database driver.
- **Lint**: the `@next/*` rules left with `eslint-config-next`; `jsx-a11y` and `import` rules are kept, now configured directly in `eslint.config.mjs`.
- **CLI**: the package is renamed `literouter` (Bun 1.4.4 or newer; its npm release follows later; remove the old package with `npm rm -g 9router`), adds a `literouter stop` command, and checks for updates by default (`--skip-update` turns it off).
- **CI**: add the staging image workflow, which publishes only `ghcr.io/<repo>-staging:staging-<sha>`; the deploy scripts accept only `-production:production-<full-sha>` images.
- **Ops**: the compose `NODE_OPTIONS` heap ceiling is replaced by `mem_limit`, since V8's `--max-old-space-size` does not apply on Bun; `BUN_OPTIONS=--smol` is the opt-in knob.
- **Server**: serve the app from `Bun.serve` (`bun src/server/index.js`, `bun --hot` in development) instead of Next's server. Next's `custom-server.js`, `src/proxy.js` and `src/instrumentation.js` are deleted; the route table, guard, trust rules, compression, h2c handling, body limit, timeouts, SIGTERM drain and the optional system CA store now live in `src/server/`. `bun run dev` and `bun run start` run the Bun server, and `dev:bun`, `start:bun` and `dev:webpack` are gone. `next.config.mjs` is deleted.
- **Security**: the per-process peer token is retired. The Bun server reads the peer address from the socket and hands it to the guard through a request context, strips `x-9r-real-ip`, `x-9r-peer-token`, `x-9r-via-proxy` and `x-forwarded-for` from incoming requests, and no source may read `NINEROUTER_PEER_TOKEN` or trust `x-9r-real-ip` (a test enforces it). Behaviour change: a direct loopback request with no proxy marker is now local, which Next never allowed because it added `x-forwarded-*` to every request; Cloudflare to Caddy to loopback stays remote and `TRUST_LOOPBACK_AS_LOCAL=false` still works. `bun --hot` therefore reaches the localhost-only routes in development.
- **Tests**: run `gen-route-table.mjs --check` in CI. The old `custom-server` tests are replaced by `tests/server/peer-headers.test.js`, `h2c.test.js` and `ca.test.js`; `tests/server/no-next-server.test.js` and `tests/web/no-next-imports.test.js` keep Next's pieces from coming back.
- **Removed**: the inert outbound-fetch settings `FETCH_KEEPALIVE_TIMEOUT_MS` and `PROXY_DISPATCHERS_MAX_SIZE` (Bun's `fetch` has no keep-alive TTL or dispatcher cache); the stale-socket replay (`FETCH_FRESH_RETRY`) remains. `scripts/copy-standalone-assets.mjs` is deleted.
- **Kenari**: show the live Kenari catalog in the dashboard and take thinking levels from it. `/api/providers/[id]/models` serves the cached catalog for `kenari` (chat models with server-resolved `caps` and `thinkingLevels`; image/tts/stt/video/music keep their kind and stay out of the LLM pickers; empty cache falls back to the static list), the model picker and provider page use it like cursor/cline, and `/api/models` carries the live-only models so the picker gets correct limits. The sync now keeps `reasoning`, `reasoningToggle` and `reasoningLevels` (known levels only; older files still read). `getThinkingLevels` for `kenari`/`kn` returns Kenari's `supported_reasoning_levels` (with `none` only when `reasoning_toggle` is true; none for non-reasoning models), reasoning turns on and `thinkingCanDisable` follows the toggle. On the wire, Kenari models now use the shape of the transport (chat `reasoning_effort`, responses `reasoning.effort`, claude `output_config.effort`) with advertised levels passed through unchanged (no xhigh/max clamp, no responses minimal-to-low clamp), and `none` on a model that cannot disable thinking becomes its lowest advertised level. Regression test: `tests/unit/kenari-thinking.test.js`.
- **Kenari**: sync Kenari's own model list daily (`https://kenari.id/v1/models`, public) into `DATA_DIR/kenari-catalog.json` and treat it as authoritative for the `kenari` provider (and its `kn` alias). `getCapabilitiesForModel` now takes context/output limits from it over every table and the models.dev overlay (limits when > 0, modalities only turned on), through a new optional `getProviderLive` hook on the catalog source, so `/v1/models`, `max_tokens` handling, translators and combos all agree (e.g. `muse-ember-1-0` 1048576/524288 instead of 200000/64000). `/v1/models` also lists Kenari's live models from the cached file (no request-path fetch; image/tts/stt/video/music stay out of the LLM list; the `:free` variants are separate entries and match exactly). Fails open on network errors, corrupt or missing files. 60s startup delay, 24h interval, 30min retry; `KENARI_CATALOG_SYNC=off` disables it. Pricing is unchanged. Regression tests: `tests/unit/kenari-catalog.test.js`, `tests/unit/v1-models-kenari-live.test.js`.
- **Security**: every streamed response carries `Cache-Control: no-cache, no-transform` and `X-Accel-Buffering: no` (shared `SSE_NO_COMPRESS_HEADERS` in `open-sse/utils/sseConstants.js`, used by the open-sse executors, `/api/usage/stream`, `/api/console-logs/stream`, the Gemini native route and System One passthrough), and re-streamed upstream bodies no longer forward stale `Content-Encoding`/`Content-Length` (commandcode), so SSE is never gzipped or buffered. Regression test: `tests/unit/sse-no-compression.test.js`.

- **Security**: close four audit gaps. Dashboard routes that spawn processes or read host secrets (`/api/pxpipe/install`, `/api/pxpipe/start`, `/api/headroom/{start,stop,proxy,restart}` and `extras` POST/DELETE) now return 403 to remote callers even when `requireLogin=false`, and the `extras` GET the dashboard renders stays available. The h2c downgrade path caps bodies at `NINEROUTER_PROXY_CLIENT_MAX_BODY_SIZE` (413 above it), times out stalled senders, and answers chunked/`Transfer-Encoding` upgrades with 411 instead of silently dropping the body. Login lockout reserves the attempt before the bcrypt compare, so parallel guesses cannot all pass `checkLock`, and a loopback proxy's client IP now comes from `X-Real-IP` or the rightmost `X-Forwarded-For` hop rather than the client-controlled leftmost entry. The one-time legacy JSON import now fingerprints the usage data it brings over (`usageHistory.apiKey` and the `usageDaily` per-key buckets) instead of storing raw client keys; `apiKeys.key` stays as-is because it is the live credential, so imported legacy keys keep authenticating. The rightmost-`X-Forwarded-For` rule assumes exactly one trusted loopback proxy hop.
- **Removed**: `/api/usage/history` and `/api/usage/logs` (removed in #168). Use `/api/usage/stats?period=all` and `/api/usage/request-logs` instead.
- **Dashboard**: turn `/dashboard/systemone` into a form-based System One Lab. State is edited as text, key/value fields, or validated JSON; questions are built with type-specific cards (yes/no criteria, choice options, ordered score levels, box), images are uploaded or pasted into base64 assets with an insertable placeholder, and four official templates load in one click. Answers render as verdicts, probability bars, score distributions and box overlays, 422 `loc` errors highlight the matching question, and the raw JSON stays available in an advanced two-way-synced editor plus "Copy as curl" with a placeholder key. The form persists in localStorage. `POST /v1/systemone` now forwards only the `TypeSafe-Danger-Zone-Images` and `TypeSafe-Danger-Zone-Long-Context` client headers so image and long-context requests reach the provider; the body stays pass-through. Regression test: `tests/property/systemone.test.js`.

- **Ops**: point the deploy health gates (`scripts/deploy.sh`, `scripts/post-deploy.sh`) at `https://ai.musaddiqr.com/api/health` and move the dashboard same-origin fixture to the same hostname, so no repo script or test depends on the unredirected `ai.investdx.biz.id` name. Docs updated where they describe current state. Refs #143.
- **Security**: stop the production image trusting a bundled CA store. The image sets `LITEROUTER_SYSTEM_CA=1` and the server installs the system CA store once before it starts serving (`src/server/ca.js`), so patching `ca-certificates` in the image removes a distrusted root such as the eMudhra chain. It refuses to start if the system store is empty. The runner stage installs `ca-certificates` explicitly. Installs without the env var are unchanged. Regression tests: `tests/unit/system-ca-trust.test.js`, `tests/server/ca.test.js`. Refs #123.
- **Security**: stop storing client API keys in plaintext. Request-log files (`1_req_client.json`, `2_req_source.json`, `4_req_target.json`), `usageHistory.apiKey`, the `usageDaily` per-key buckets, the history export and the debug auth line now carry `fp_<16 hex>`, a keyed HMAC-SHA256 (`API_KEY_SECRET`) fingerprint: stable per key, so clients stay distinguishable, and not reversible. Upstream provider credentials in `4_req_target.json` are redacted; route, provider, URL and status are kept. Migration 003 rewrites existing `usageHistory` and `usageDaily` rows on next boot. **Rotate client keys anyway**: it cannot scrub existing `logs/` files, earlier DB backups, or freed SQLite pages/WAL; delete old `logs/` and treat pre-change backups as exposed. Changing `API_KEY_SECRET` re-labels fingerprints (history splits); stats keys shown in the dashboard are now `fp_...` instead of `sk-xxxxxxx***xxxx`. Refs #136.
- **Upstream intake** (upstream `3a978a63..1fe586bb`): return the upstream error status for an SSE error frame on a non-streaming request instead of a 200 success; normalize NVIDIA NIM assistant `reasoning` to `reasoning_content`; send the CodeBuddy plugin request/conversation id headers on CN and intl so the gateway's channel check stops rejecting every call with `400 / 11128`.
- **Ops**: retire the automated Codex upstream-intake controller. Remove `scripts/upstream-intake.sh`, its model broker (`upstream-intake-proxy.cjs`), Codex config, env file, systemd service/timer, the clone-retention library and their unit tests, and the runbook's intake-retention section. Upstream intake is now a manual reviewed PR (see AGENTS.md and the promotion plan). No gateway, dashboard or deploy behaviour changes; installed host units are not touched by this change.
- **Usage**: count Claude prompt cache once when an OpenAI-format client streams from a Claude upstream (the stored prompt, cost and cache-hit ratio counted cache read + write twice), and report the cache split to clients: `prompt_tokens_details` on streamed and non-stream Claude → OpenAI responses, `cache_read_input_tokens` / `cache_creation_input_tokens` on non-stream OpenAI/Responses → Claude responses. Reporting and cost accounting only; upstream consumption and cache hits are unchanged, Claude Code passthrough is unaffected, and rows stored before this change keep their inflated values. LiteRouter equivalent of upstream #5213. Refs #130.
- **Upstream intake** (upstream `87a74e1b..3a978a63`, refs #126): advance a combo past "insufficient credit" / "credit balance is too low"; fill missing ids on streamed tool-call fragments and restore fingerprint-renamed tool names on the passthrough stream; strip NUL bytes from every bound SQLite string; convert OpenAI `image_url` parts inside tool messages to Claude images; keep adaptive thinking for Haiku 5+ on the Claude passthrough; rename `max_tokens` to `max_completion_tokens` for the OpenAI provider; keep effort `max` for GPT-5.6 / GPT-6 on OpenAI-compatible nodes; send DeepSeek V4.1 Flash as `deepseek-flash` upstream; OpenCode Free reasoning fixes (MiMo alias lift, DeepSeek low|high|max, GLM-5.3-flash-free `reasoning_effort`, 330k DeepSeek window). Bind the optional dev Headroom port to loopback.
- **Ops**: mount intake instructions in the sandbox's temporary Codex home so failed runs leave no `AGENTS.md` artifact in disposable clones. Keep retention's local-work guards unchanged. Refs #121.
- **Upstream intake**: resolve Cursor Auto from the account catalog; fail closed before AgentService HTTP/2 when strict proxy or relay intent cannot be honored; retain empty-turn rejection and add KV metadata regression coverage.
- **Protocol**: correct OpenCode session timestamps and missing reasoning history; preserve OpenCode Free reasoning capabilities; drop unsupported DeepSeek response formats and Gemini 4 sampling parameters; order Gemini 4 tool responses last; honor Vertex API-key project/location. Retire Codex GPT-5.5 catalog entries and auto-ping defaults without restoring media code.
- **Database**: expose no-auth free models while honoring disabled models; atomically prune deleted-node custom models with exact prefixes and invalidate the cache; count input/output-token usage rows while retaining masked API-key buckets. Isolate Zed auth tests from the real database; preserve the requested model in forced-SSE Claude JSON and extend regressions without replacing the fork's converter.
- **Ops**: add `scripts/deploy.sh <full-main-sha>` — the manual deploy, unchanged in behaviour, which now removes the `production-<full-sha>` tag it replaced. It verifies the container reports `healthy` and that `https://ai.investdx.biz.id/api/health` answers **before** removing anything, so a failed deploy stays rollback-able; it aborts rather than guess if the running tag cannot be determined, and never builds locally or deploys `latest`. This replaces the hourly image-retention timer, which was over-built and never pruned anything: one file at the moment the replaced tag becomes known is enough. `scripts/post-deploy.sh` stays as a manual manifest/reconcile tool. Refs #117.
- **Ops**: add a pre-deploy reclaim step to the runbook — the host tree must be on the merged main SHA and merged worktrees/branches are reclaimed before deploy, with the merge proof, the never-reclaim list, and the cleanup evidence recorded. Refs #113.
- **Providers**: record each model test outcome — pass or fail — against its own model, so a passing test leaves a visible timestamped trace on that row (a pass emits no server log line at `LOG_LEVEL=WARN`, so only failures used to appear anywhere) and one model's failure is no longer displayed while a different model's row is being tested.
- **Dashboard**: make the model test a first-token probe — it now streams, resolves on the first token and cancels the rest of the generation instead of waiting for a full response under a hardcoded 15 s abort, which reported healthy-but-slow models as broken while the upstream call still completed and was billed. The budget moves to `MODEL_TEST_TIMEOUT_MS` (default 200 s, the router's own first-chunk budget), latency is time-to-first-token, and a timeout returns a 504 "may be slow, not unreachable" instead of a bare 500 carrying a raw abort message.
- **Providers**: validate the Kenari connection against its auth-gated quota endpoint, so the connection test stops answering "Provider test not supported" for a first-class provider. `/v1/models` is auth-blind (it answers 200 for any key) and cannot distinguish a valid key from a revoked one.
- **Ops**: document both required retention tag variables; explicit previous tag `none` safely skips all cleanup when no rollback release is known, while unset inputs still fail closed. Refs #104.
- **Ops**: add a dry-run-first, documented host-side post-deploy image retention step: N=2 (running and previous release), with all container-referenced tags/IDs protected and fail-closed health/inventory checks. No automatic deployment changes or historical cleanup. Refs #104.
- **Ops**: bound upstream-intake clone retention. Failed runs now remove clones that hold nothing unpublished, and a startup GC removes only idle (`UPSTREAM_INTAKE_RETAIN_DAYS`, default 14) clones whose work is merged/published to `origin-literouter` or upstream-only; unpushed, dirty, unknown or unverifiable clones are kept. Tags, remote-tracking refs and reflog-only commits must already exist in the host repo, and `retention_manifest` lists candidates read-only (no fetch, no removal) before any deletion. Refs #103.
- **Claude**: when Opus rejects `thinking: disabled` and asks for adaptive thinking, retry once with `thinking: adaptive` and low `output_config.effort` so `reasoning_effort: "none"` no longer fails.
- **Claude**: map `tool_choice: "none"` to Claude's `none`; rewrite MCP-style tool names (dots) the upstream rejects and restore them in responses; complete streamed no-argument tool calls with `{}`; and retry once without forced `tool_choice` or with `thinking: between_tools` when Sonnet/Opus reject them.
- **Tool calls**: forward `tool_choice` (`required`, `none`, named function) and `parallel_tool_calls` from Chat Completions to Responses upstreams such as Codex, and rewrite tool names outside `[a-zA-Z0-9_-]` (for example MCP `server.tool`) for the upstream while restoring the original name in responses.
- **Streaming**: send the `data: [DONE]` sentinel to Chat Completions clients served by Responses, Claude, and other translated upstreams, which never emit one themselves.
- **Responses**: return a Responses-shaped body (`output` items, `function_call` for tools) for non-streaming `/v1/responses` requests served by Claude, Gemini, and other non-OpenAI upstreams, instead of a raw `chat.completion`.
- **Codex**: map `reasoning_effort: "none"` to the lowest supported level for `gpt-6.1-sol` (which rejects it upstream), and return the upstream error for non-streaming requests whose Responses stream fails or ends without a result instead of an empty 200 with `finish_reason: "in_progress"`.
- **System One**: reject chat requests to System One-only providers with HTTP 400 directing clients to `POST /v1/systemone`, before credential lookup or upstream fetch. Classify Jev as System One and exclude System One-only providers from the default chat catalog, retaining explicit System One discovery.
- **Cursor**: forward reasoning effort to AgentService; reject empty turns and avoid successful completion on transport failures.
- **Capabilities**: recognize the hyphenated DeepSeek V4.1 Flash vision alias without changing the GA model limits.
- **Performance**: stop O(n²) re-splitting of partial SSE lines in the stream translator, Responses stream-to-JSON converter, and GitHub/CommandCode executors; reuse the stall timer per chunk; cache compiled pricing/capability glob regexes; bound the token-refresh dedup map; count RTK lines without splitting large tool results.
- **Performance**: skip per-row deep clones of the connection pool on read-only paths (`/api/providers`, `/api/models/availability`, `/v1/models`, usage stats, account cooldown); aggregate usage "last used" overlays in SQL; release usage SSE listeners on client abort; invalidate the custom-model cache after raw SQL upserts.
- **Dashboard**: lazy-load recharts (usage chart) and @dnd-kit (combo editor); pause request-log and model-availability polling while the tab is hidden; fix duplicate quota-poll timers after background refreshes; skip the i18n DOM pass while the locale stays English and cache loaded literals.
- **Cleanup**: remove unreachable modules (broken legacy OAuth service classes, unused barrels, Grok Build config, Qoder shims, provider-limit cards, RTK registry, compact/combo duplicates), ~60 unused exports, and the unused `confbox`, `express`, `http-proxy-middleware`, `selfsigned`, `socks-proxy-agent`, and `chalk` root dependencies.
- **Models**: include explicitly enabled non-LLM models when filtering kind catalogs by provider service kind.
- **Tests**: invoke the single-model catch-all handler directly so key-access coverage does not depend on Next.js route precedence.
- **Models**: keep single-model `/v1/models/{provider}/{model}` lookups while removed capability-list paths return 404.
- **Models**: restore `/v1/models/{kind}` key-access-filtered catalog lookups.
- **Tests**: pin key-access model-kind fixtures to explicit static models, avoiding environment-dependent catalog behavior.
- **Chat routing**: restore the missing upstream-error header helper import.
- **Tests**: pin key-access model-kind fixtures to explicit static models, avoiding environment-dependent catalog behavior.
- **Key access**: include the System One test model in the restricted-key allow-list fixture.
- **System One**: enforce resolved provider/model access after request normalization.
- **Tests**: isolate provider priority tests from the real user database.
- **Models**: resolve nested combo capabilities through provider-aware seat lookups before default fallbacks.
- **Thinking**: keep Codex GPT-5.6 reasoning effort in Chat Completions wire form for Responses requests, with Responses-only minimal clamping for Codex Luna.
- **System One**: import the API-key model-access enforcement helper used by request validation.
- **Models**: preserve provider aliases in combo seat capability lookup and carry Grok CLI proxy-pool policy through model discovery.
- **Muse**: keep the shared Muse Spark thinking wire on OpenAI Chat while preserving the Responses transport.
- **OpenCode**: keep translated conversation sessions valid for recent inverted timestamps and stable within the bounded translation cache.
- **Cursor**: distinguish auto-default selection from first-agent fallback in diagnostic logs.
- **Dashboard**: correct Codex auto-ping model documentation.
- **Auth**: remove duplicate strict proxy metadata assignments.
- **System One**: resolve API-key model access before request validation so restricted keys cannot probe catalog behavior.
- **Database**: preserve restricted-key access settings in cached API-key lookups.
- **Errors**: forward upstream rate-limit headers from provider error responses.
- **Intake fixes**: restore OpenAI-Responses thinking wire format, GLM 5.2/5.3 1M context windows, nested combo seat limits, `/v1/models?kind=`, System One auth ordering, tool-name mapping, and the Combos page nested lookup prop.
- **Chat routing**: restore Cursor pre-translate RTK, Codex compaction validation, cross-provider tool dedupe, and proxy-aware credential refresh.
- **Models**: resolve provider aliases before capability lookup so provider-specific catalog limits apply consistently.
- **Models**: fix combo capability aggregation, restore Claude Sonnet 5.5 and GLM 5.3 limits, and filter `/v1/models/{kind}` lookups by API-key access.
- **Providers**: restore Muse Spark Responses routing and Netlify relay pool resolution.
- **Models**: resolve nested combo seat limits through the same resolver as combo capabilities, preserving provider-scoped context limits.
- **Thinking**: keep transport-specific `openai-responses` thinking overrides while preserving provider-specific GLM and Muse formats.
- **Security**: enforce API-key model access on System One before credential lookup.
- **Proxy pools**: stop Netlify relays from advertising compressed bodies after buffering them and fail deploy polling immediately on status errors.
- **Database**: create the `kv` table before versioned migration cleanup on legacy databases.
- **Models**: import the missing combo capability aggregator used by `/v1/models`.
- **Models**: expose `/v1/models/{kind}` as a kind lookup while preserving single-model 404 behavior, and normalize UI-alias combo seats to provider IDs.
- **Models**: restore Sonnet 5.5 pattern matching, OpenCode Go Luna/GPM overrides, and catalog-backed combo capabilities.
- **Providers**: declare the Muse Responses transport so Responses-only models route to the matching endpoint.
- **Migrations**: create `kv` before legacy-data cleanup, and preserve relay header filtering for compressed responses.
- **Models**: import the provider registry so capability lookups resolve aliases without a startup error.

## Model Metadata (2026-10-10)
- **Registry**: add missing static catalog entries — Anthropic (Opus/Sonnet/Haiku 5.5, Fable 5), OpenAI (GPT-6 family, 5.5/5.4-pro/5.2-pro, 5.3-codex(+spark)), xAI (Grok 4.7/4.3, Grok Build 0.1), DeepSeek GA deepseek-flash, MiniMax M2/M2.7/M2.5-highspeed, Perplexity Sonar Reasoning Pro / Deep Research, Poolside Laguna M.1, Cerebras Qwen3.8 27B.
- **Capabilities**: correct windows for Grok 4.7 (500k) and 4.3 (1M), DeepSeek GA flash (1M/384k), Laguna M.1 (262k), Sonar reasoning variants; add vision for gpt-5.3-codex and Qwen3.8 27B; adaptive thinking for Claude 5.5 tier.

## Upstream Core Fixes (2026-10-07)
- **Claude**: cache final tool results within the existing four-breakpoint budget.
- **Models**: correct provider-scoped context/output limits and publish nested combo minima without restoring broad capability aggregation or UI features.

## Features
- **Codex**: add native `gpt-6.1-sol` catalog support using the existing Codex Responses transport and Standard token pricing for usage estimates
- **System One**: add `/v1/systemone` TypeSafe pass-through with a dedicated provider catalog, model-aware request workspace, connection testing, API-key setup, registry validation, and upstream header pass-through
- **System One**: route custom node prefixes and Cloudflare Clef/Clef-Flash model IDs through `/v1/systemone`, validate System One node keys with an auth-only probe, reject duplicate or reserved node prefixes, and scope `/v1/models?kind=` to the requested kind
- **System One**: apply the SSRF guard to custom node base URLs at creation, derive reserved prefixes from the provider registry, serve `/v1/models/{id}` for the requested kind, and use the correct Cloudflare Clef run URL template
- **System One**: add custom System One provider nodes (name, prefix, base URL, optional model catalog) with dashboard creation, model listing, request handling, and connection validation, plus built-in Cloudflare Clef and Clef-Flash System One support

## Security
- **Provider connections**: require explicit `allowOverwrite: true` before replacing same-name API-key credentials, including direct repository callers; OAuth identity refresh remains unchanged
- **Usage**: mask API keys in live and daily statistics object keys, including the daily last-used overlay, without exposing stored credentials
- **Provider validation**: `/api/provider-nodes/validate` and the Azure/Cloudflare branches of `/api/providers/validate` now fetch through the SSRF-guarded `fetchPublic` instead of a raw `fetch`, so a caller-supplied base URL can no longer 30x its way to an internal target (metadata endpoints included). Remote callers are pre-rejected with 400; the trusted local operator keeps LAN nodes (LM Studio, vLLM, ollama-compat), including LAN targets reached through a redirect hop — `allowPrivate` is now a per-hop decision rather than a one-shot gate
- **Local-operator trust**: the spoofable `Host` fallback no longer exists in any environment. Local-operator access is decided from the socket peer address (see the peer-token entry above), so a request that arrives through a proxy does not inherit LAN-node validation or the localhost-only routes.

## Fixes
- Restore `/v1/models/{kind}` lists while keeping per-key access filtering
- **Claude**: bump the Claude Code CLI fingerprint to 2.1.295 so Opus 5.5 passes the version gate (upstream requires >= 2.1.280).
- **Combo fallback**: treat upstream context-length 400s as model-scoped and try the next combo model immediately without cooling the account down; other request-scoped 4xx still return directly.
- **Codex native compaction**: preserve the client's remote-compaction beta header on `/responses`; retry upstream response-protection outages before streaming, then return a real 503 instead of an empty successful stream.
- **Codex compaction**: route compact requests using request-local state, keep the compact endpoint JSON-only, preserve encrypted compact output, and reject malformed compact responses instead of recording empty SSE success.
- **Antigravity OAuth**: allow a validated `ANTIGRAVITY_REDIRECT_URI` runtime override, reuse the server-selected URL during exchange, enable automatic same-origin hosted callbacks, ignore callbacks from other login attempts, and prevent duplicate code exchanges. Public callbacks still require Google OAuth client approval; localhost/manual paste remains the default.
- **Responses completion**: allow `PENDING_COMPLETION_FLUSH_MS` to configure the deferred-completion watchdog through the existing positive timeout parser; retain the 3000 ms default for missing or invalid values. Add configuration regression coverage.
- **Responses usage**: preserve integer upstream token totals at least as large as input plus output; derive totals only when absent, malformed, or below the component sum. Cover larger provider totals and invalid totals without changing completion timing or placeholder handling.
- **CodeBuddy**: share frequency-limit error parsing across CN and international executors; preserve reset timezones and HTTP-error fallback with regression coverage for both providers.
- **Proxy pools**: return a controlled 503 when chat credential/proxy lookup fails; atomically reject deletion of pools referenced by connections or provider strategies with 409. Distinguish missing pools from unconfigured proxies without permitting direct-IP fallback when the deleted pool's policy is unknown.
- **Strict proxy / Codex**: carry resolved strict-pool policy through credential selection, inference, refresh retries, quota checks, and Grok model discovery so unusable pools cannot silently route directly; refresh the Codex provider baseline for the 0.159.0 CLI identity.
- **Codex / Kiro**: restore the Codex CLI version header; map OpenAI `max` effort to Claude `high` while preserving explicit native Kiro `max` and GPT `xhigh`. Cover both Codex stream modes and effort-source precedence; retain real Claude trailing-turn normalization in force-stream tests and align Grok golden headers with the configured 1.0.44 identity.
- **Core upstream intake (2026-10-01)**: preserve Claude file uploads and terminal conversation roles, normalize DeepSeek tools/thinking and Gemini schemas, retain late Responses usage with a bounded 3-second completion wait, refresh Grok/Codex protocol identities, avoid stale Codex refresh-token reuse, preserve strict proxy routing even when a pool is unusable, deleted, or unreadable, and map CodeBuddy frequency limits to account fallback. Isolate provider-priority DB regressions without removing LiteRouter coverage; no new providers, UI, CLI, tunnel, MITM, or cloud-sync features.
- **Upstream intake**: wait for host capacity instead of abandoning repairs, resume pending intake PRs after controller failures, and check deployment health inside the container's network.
- **Request logs**: lower the production debug-log size limit from 1024 MB to 500 MB.
- **Upstream intake**: fix scheduled startup and merge-SHA deployment; isolate ephemeral `--yolo` agents from host networking and credentials behind a model-only Unix-socket broker; delegate all installs/builds/tests to CI, wait for current-head CI/Hermes, repair completed blockers, retain failures, dispose after successful deployment
- **Upstream intake**: make the repair-attempt ceiling configurable via `UPSTREAM_INTAKE_MAX_REPAIRS` (default 3) so unattended runs keep resolving reviewer blockers instead of stopping
- **OAuth**: keep same-identity credential refresh independent of the API-key name-collision overwrite flag, including callers passing `false`
- **OpenCode**: reconcile Free Muse tool-choice and reasoning regression checks with the required cloaked fingerprint quartet; retain caller tools, input, and the 1.3 Free auto-only policy
- **Usage**: distribute view and period controls across the toolbar on desktop and keep the provider topology aligned with the Recent Requests panel height
- **Usage**: keep Total requests as the hero metric while stretching the supporting token/cost cards to the same desktop height
- **Branding**: replace the legacy indigo tab icon with a neutral theme-aware LiteRouter favicon and retire the stale file-based ICO override
- **Usage**: align the Overview/Details switch with the period selector after the observability header refresh
- **System One**: include TypeSafe in live usage topology and animate active provider requests
- **System One**: record TypeSafe Jev input/output usage and cost in dashboard usage history
- **System One**: dashboard requests now forward an active LiteRouter API key; TypeSafe credentials remain upstream-only and public endpoint authentication stays required
- **Endpoint**: stop advertising Cloudflare Tunnel and Tailscale in the minimal profile; the page no longer polls `/api/tunnel/status`, which is not served there
- **Console Log**: retain the page in the minimal profile and move its API to `/api/console-logs`; it previously sat under the hidden `/api/translator` prefix, so pruning the translator playground silently took the log stream down with it. Its sidebar group was also blanked wholesale, which discarded the retained entry regardless of its own flag
- **Sidebar**: hide the external 9English link in the minimal profile so the sidebar carries only product navigation
- **Round-robin**: persist the account cursor off the request path and invalidate the connection cache before the first await, so a selection can never read a stale cursor

# v0.5.81 (2026-09-18)

## Features
- **Xiaomi MiMo**: MiMo Desktop support merged into `xiaomi-mimo` with API-key and Desktop/OAuth dual auth.
- **Claude Code**: a 1M-context toggle and a dashboard-driven auto-compact window.
- **Models**: DeepSeek-V4.1-Flash added to DeepSeek, CodeBuddy-Intl and Ollama, and Persian (fa) translations.

## Fixes
- **OpenCode**: free-tier 403 and 429 errors resolved with a canonical session format and stable session reuse.
- **Stream**: aborts after HTTP 200 are now reported in-band as per-format error frames.

# v0.5.75 (2026-09-10)

## Features
- **Video**: OpenRouter and Vertex AI (Veo) video generation on `/v1/videos/*`.
- **Antigravity**: weekly quota tracking and free-tier handling.
- **Codex**: GPT Image 2.5, Flare and Sunburst image models.
- **OpenCode Go**: newly published models added across the chat, messages and Responses transports.

## Fixes
- **Claude**: cache breakpoints capped at the 4-marker budget, which stops a spent budget from triggering a full combo failover.

# v0.5.69 (2026-09-05)

## Features
- **Codex**: GPT 6.0 Astra added with vision, thinking and search capabilities.
- **Usage**: Claude Fable quota tracking with weekly window normalization.
- **Gemini**: `thoughtSignature` persisted and replayed per session namespace.

## Fixes
- **Security**: the cowork MCP tools probe is guarded against SSRF.
- **Antigravity**: Google anti-abuse rate limits are avoided during multi-account token refresh.

# v0.5.65 (2026-09-03)

## Features
- **Claude**: Claude Fable 5.1 support with adaptive thinking and `output_config.effort`.
- **Gemini / Antigravity**: Gemini 3.8 Flash support.
- **Quota**: Groq usage and rate-limit tracking from `x-ratelimit-*` headers.

## Fixes
- **Security**: SSRF guard bypasses closed for alternate IPv6 encodings, trailing-dot hostnames and wildcard DNS.
- **Chat**: a 503 is returned when every credential is rate-limited.

# v0.5.59 (2026-08-29)

## Features
- **Search**: Antigravity and Xquik web search providers on `POST /v1/search`.
- **Models**: a daily, strictly additive model-capability sync from models.dev.
- **Antigravity**: quota-aware routing that skips only the exhausted account and model pair.

## Fixes
- **Stream**: usage is recorded when a client closes on the terminal event, and the trailing NDJSON line of an Ollama stream is parsed.
- **Usage**: nested `cached_tokens` are preserved, so cache hits are no longer billed at the full input rate.

# v0.5.55 (2026-08-14)

## Features
- **Auth**: native SAML 2.0 SSO alongside OIDC.
- **OpenCode-Go**: requests route by declared transport instead of being forced through `/messages`.
- **Usage**: Claude quota calls are deduplicated and cached to stop 429s from multiple tabs.

## Fixes
- **Claude**: passthrough cache breakpoints are re-anchored so the conversation tail is no longer re-cached on every request.
- **Kiro**: chat is intercepted via `x-amz-target` for Kiro IDE 1.0.228 and later.

# v0.5.50 (2026-08-05)

## Features
- **Providers**: TokenRouter and self-hosted STT, TTS and embedding providers added.
- **Combos**: the vision and audio capacity adapter is enabled by default.
- **Qoder**: Personal Access Token connections supported end to end.

## Fixes
- **Claude**: a global header cache that leaked one client's identity was removed.
- **Usage**: cached prompt tokens are no longer lost in the forced SSE-to-JSON path.

# v0.5.45 (2026-07-30)

## Features
- **Providers**: Poolside and nine more OpenAI-compatible providers added.
- **OAuth**: Zed, Trae and Windsurf providers added.
- **Claude**: the default Opus is now `claude-opus-5`.

## Fixes
- **Refresh**: `refresh_token` is rotated between retry attempts.
- **Kiro**: tool history is canonicalized and API keys route correctly.

# v0.5.40 (2026-07-20)

## Features
- **Kimi**: OAuth merged into a dual-auth provider with K3 and K2.7 models.
- **Dashboard**: an animated provider topology flow.

## Fixes
- **DB**: a `better-sqlite3` parameter binding crash was resolved.
- **Cursor**: HTTP/2 AgentService support added.

# v0.5.35 (2026-07-16)

## Features
- **xAI**: Grok Imagine video generation on `/v1/videos`.
- **GitHub Copilot**: Claude models route through Copilot's native `/v1/messages`.
- **RTK**: an `X-LiteRouter-Token-Saver` header bypasses token savers per request.

## Fixes
- **Providers**: bulk-added API keys no longer overwrite existing keys.
- **Thinking**: an explicit adaptive `thinking` block is sent alongside `output_config.effort`.

# v0.5.30 (2026-07-10)

## Features
- **Providers**: Perplexity Agent API, Grok CLI and Featherless presets added.
- **PXPipe**: multimodal prompt compression added as a token saver.
- **Proxy pools**: an auto-rotate strategy for no-auth providers.

## Fixes
- **DB**: a backup is taken on schema change.
- **Codex**: bare-email OAuth deduplication is avoided.

# v0.5.20 (2026-07-07)

## Features
- **Thinking**: a per-model thinking level picker on the provider page.
- **RTK**: a JS-native git-log filter.

## Fixes
- **Thinking**: the `(level)` suffix is stripped from the upstream model name so providers stop rejecting requests.
- **Claude**: `max_tokens` is reconciled against the thinking budget.

# v0.5.18 (2026-07-03)

## Features
- **Usage**: cached tokens are tracked and cost is corrected for input, output and cache.
- **Providers**: ClinePass added, with new NVIDIA models.

## Fixes
- **Kiro**: IdC auth routes to the regional CodeWhisperer surface.
- **Translator**: strict Anthropic content block compliance.

# v0.5.15 (2026-06-29)

## Features
- **Providers**: Kimchi OAuth provider added.
- **Codex**: an opt-in quota keep-alive auto-ping.

## Fixes
- **Responses**: `response.done` terminal events are handled.
- **Gemini**: contents are normalized to prevent 400 invalid-argument errors.

# v0.5.12 (2026-06-26)

## Features
- **Dashboard**: a token-saver page and bulk delete for provider connections.
- **Providers**: Venice AI added, and Kiro external IdP import for Microsoft SSO.

## Fixes
- **Usage**: streaming usage is no longer double-counted.
- **Stream**: non-JSON SSE lines and duplicate `[DONE]` markers no longer break clients.

# v0.5.8 (2026-06-21)

## Features
- **Antigravity**: native image generation support.
- **CodeBuddy CN**: API key auth and a credit quota tracker.

## Fixes
- **Headroom**: Docker sidecar proxy supported.
- **Translator**: tools are normalized to the Anthropic-native shape for non-Anthropic providers.

# v0.5.6 (2026-06-20)

## Features
- **Headroom**: proxy lifecycle management with a dashboard UI.
- **CodeBuddy CN**: a new OAuth provider with a 15-model catalog.

## Fixes
- **CLI tools**: JSONC configs are tolerated in all settings routes.
- **Combo / Fusion**: tool messages are flattened in panel calls to prevent 503s.

# v0.5.4 (2026-06-18)

## Fixes
- **Kiro**: thinking effort budgets are honored.
- **Combo / Fusion**: tool history is flattened in panel calls to prevent 503s.

# v0.5.2 (2026-06-17)

## Features
- **Combos**: a Fusion strategy that fans the prompt out and has a judge model synthesize, plus a per-combo strategy selector.
- **Kiro**: headless API-key auth and a direct `claude` to `kiro` route.

## Fixes
- **Claude**: the OAuth usage endpoint is no longer hammered, so 429s stop.
- **Security**: reverse-proxy local-access trust hardened, and SSRF hardening on web fetch.

# v0.4.80 (2026-06-13)

## Features
- **Providers**: Vercel AI Gateway embeddings, images and credit usage, and the MiMo Free no-auth provider.
- **Codex**: bulk account import via JSON.

## Fixes
- **Security**: re-authentication on database export and import, and an SSRF guard on web fetch.
- **Auth**: rate limiting uses the real client IP and a remote default-password guard was added.

# v0.4.71 (2026-06-06)

## Features
- **Providers**: MiniMax-M3 and Qoder model discovery.
- **Antigravity**: the `gemini-3.5-flash-extra-low` model.

## Fixes
- **Codex**: streaming timeouts hardened and the OAuth refresh lifecycle made durable.
- **Claude**: a forced `tool_choice` 400 on the `cc/` OAuth route was fixed.

# v0.4.66 (2026-05-29)

## Features
- **Providers**: Qoder added with device-flow OAuth and a live model catalog.
- **Models**: Claude Opus 4.8 and GPT 5.4 Mini added.

## Fixes
- **DeepSeek**: `reasoning_content` is echoed back on follow-up and tool-call turns.

# v0.4.63 (2026-05-26)

## Fixes
- **GitHub Copilot**: Gemini and Claude models are no longer routed to the `/responses` endpoint.
- **Stream**: the stall timeout was lowered to 35s for faster hang detection.

# v0.4.62 (2026-05-26)

## Features
- **Proxy pools**: Cloudflare Workers and Deno Deploy relays added.

## Fixes
- **Codex**: upstream drops mid-stream are retried automatically, and random 400 and 404 errors were fixed.
- **MITM**: Antigravity 2.x supported.

# v0.4.59 (2026-05-21)

## Fixes
- **OAuth**: the login flow on Windows was fixed.

# v0.4.58 (2026-05-21)

## Features
- **Providers**: xAI Grok added with OAuth, API key and image support.

## Fixes
- **Tailscale**: connection status on Windows was fixed.
- **Stream**: pipe errors on client disconnect or abort were fixed.

# v0.4.55 (2026-05-18)

## Features
- **Xiaomi MiMo Token Plan**: a region selector for Singapore, China and Europe.
- **Antigravity**: a risk confirmation dialog before the first connection.

## Fixes
- **Stream**: false-positive stall timeouts on Claude reasoning and Kiro responses were fixed.
- **Tunnel**: a tunnel that could not be re-enabled after disable was fixed.

# v0.4.52 (2026-05-17)

## Features
- **Providers**: Vercel AI Gateway support added.
- **RTK**: Kiro format tool-result compression added.

## Fixes
- **OpenClaw**: the `{primary, fallbacks}` agent model form is normalized.

# v0.4.50 (2026-05-16)

## Fixes
- **Tray**: the duplicate tray icon on macOS and the broken hide-to-tray on Windows and Linux were fixed.
- **Dashboard**: the Shutdown button now works.

# v0.4.49 (2026-05-16)

## Features
- **Kiro**: full provider support with request and response translation and live model listing.
- **RTK**: a `buildOutput` filter for npm, yarn and cargo build logs.

## Fixes
- **Dashboard**: the model check is no longer blocked by the dashboard guard.

# v0.4.46 (2026-05-15)

## Breaking Changes
- The tunnel public URL changed, so old tunnel links stop working and must be reconnected.

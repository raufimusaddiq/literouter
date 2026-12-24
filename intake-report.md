# Upstream intake — 2026-12-25

[PR #PRNUM](https://github.com/raufimusaddiq/literouter/pull/PRNUM)

LiteRouter `b24023f9` · decolua/9router `44e0aa4f..e6214d74` · 33 reviewed, 19 ported in full or part, 14 omitted. All ports are manual adaptations. No Codex executor or identity changes.

### Operational impact and validation

- Antigravity sign-in uses PKCE. A sign-in started before the upgrade must be restarted. A reconnect with a different Google account is refused; existing tokens keep working. Requested scopes are unchanged.
- MiniMax CN M4 is priced at its own regional rate instead of the global one. New prices were compared with models.dev on 2026-12-25; BazaarLink, LLM7, DeepRelay and Featherless are not listed there and use upstream’s rates.
- Muse Ember on OpenCode and OpenCode Go moves from Chat Completions to `/responses`, matching the endpoint models.dev lists.
- Warnings, errors and debug lines go to their matching console methods, so errors now reach stderr.
- Redeploy existing Netlify relays to stop them forwarding client-address headers.
- No schema or dependency changes. Bun and Tear property tests cover the ported behaviour; validation runs in PR CI. No live provider requests, sign-ins or dashboard visual QA.

### Ported

| Commit | Decision |
|---|---|
| `58ca4bf5` | ChatGPT Plan drops tool types its endpoint rejects and flattens namespaces. Adds `tool_choice` cleanup and a 400 for malformed tools. |
| `491df7cd` | OpenCode tool names are restored before translation and kept consistent in choices and history; static model kinds survive live listings. Skip the fingerprint schema rewrite, whose definitions the fork lacks. |
| `a7b31e52` | DeepSeek V4.1 vision aliases; adapter history trimming keeps tool calls with their results. |
| `a2d0ba6b` | Gemini display name. |
| `131e4476` | Antigravity PKCE, single-use sign-ins, bounded Google calls, redacted errors and account check on reconnect. Skip the `aicode` scope and eligibility mode, unverified for this client; keep onboarding after a 403. |
| `037ca8f9` | Strip forwarded, client-address and hop-by-hop headers in the Netlify relay; the Cloudflare worker was removed. |
| `4f40dfc4` | Namespaced Responses tools survive translation in streaming and buffered replies. Also handles upstreams that repeat the tool name across chunks. |
| `6845ed99` | Manual callback URL or code entry for Google AI Ultra in `OAuthModal`. The server flow already binds state and PKCE. |
| `0f4689cd` | OpenRouter credits, budget and free-request quota with proxy and cancellation support. |
| `7ee6e021` | Muse Ember limits, OpenCode Go entry and Responses routing. |
| `7c6e4c5a` | Five-second catalog stat throttle only; pattern caching exists and OpenCode live listing was removed. |
| `bbeb1c13` | Nested combos are ranked by their members’ capabilities before auto-switching. Skip sticky and empty-reply changes. |
| `1e690018` | Nemotron 3.5 Lightning non-empty content flag and request cloning. DeepSeek V4 Pro price already present. |
| `7ca3bc7e` | Console log levels with existing dashboard colours. |
| `a5d7cf85` | Claude-to-OpenAI output limit follows the model; Muse Ember effort levels. |
| `da8c5668` | Corrected limits and effort levels for CodeBuddy models already listed. Skip added models and the live catalog under `docs/adr/providers.md`. |
| `bf14ea92` | Ready providers sort first within the fork’s existing sections. |
| `2156c989` | Ignore incomplete Claude thinking streams and redact signatures from stored logs. Skip encrypted persistence and Codex storage. |
| `5d2e921c` | Claude 5.6, Gemini Helium, sparse effort levels, long-decode sizing and priced models for existing providers. Skip absent providers and models without a verified price. |

### Omitted

| Commit | Reason |
|---|---|
| `d7e1bdab` | Image generation pipeline removed. |
| `0e31eea2` | Node.js, Next.js and Vitest dependency graph; the fork is Bun-only. |
| `1424248d` | Codex effort mapping. |
| `f19abe47` | Live stats already release listeners on disconnect. |
| `98cf9df5` | Glass theme absent from the SPA. |
| `ea8c3e41` | Ignore-file change without runtime effect. |
| `ba1e8cad` | Tier fallback feature absent. |
| `5c916b69` | `/api/usage/keys` already reports per-key usage in a different shape; upstream adds no screen for the scoped statistics. |
| `dbc1ac83` | Vitest fixture absent. |
| `132c3b41` | Jina and the search API were removed. |
| `128e7a34` | Replaces the replay stores for every format; the existing connection-bound store and signature fallback cover current behaviour. |
| `3d81a6f6` | Repairs signatures that `128e7a34` stops supplying; the fork still supplies them. |
| `36f6bdfd` | Shares one account’s catalog across a provider, which can list models another account cannot use. Keep per-connection discovery. |
| `e6214d74` | Upstream v0.6.5 release metadata. |

---

# Upstream intake — 2026-12-18

[PR #365](https://github.com/raufimusaddiq/literouter/pull/365)

LiteRouter `86a98140` · decolua/9router `17427458..44e0aa4f` · 28 reviewed, 10 ported in full or part, 18 omitted. Preserve the fork’s ChatGPT Plan implementation. No Codex changes.

### Operational impact and validation

- Google AI Ultra usage makes one request per registered model through the connection transport. Quotas can be shared; rows are separate. Start a fresh OAuth attempt if sign-in crosses an upgrade.
- Antigravity may provision a missing project during OAuth and runtime discovery. Defaults: five onboarding attempts, 15 seconds per attempt, two seconds between polls and five minutes of runtime backoff after failure. A missing project can increase sign-in latency. Project discovery uses connection proxy options. No schema or dependency changes.
- Model probes retain downstream admission checks. Selection prioritizes unrestricted keys then matching restricted keys; an expired or exhausted key can still cause a probe to fail.
- `git diff --check` passed. Bun regression coverage in `tests/property` for provider usage, nonce validation, onboarding, Kiro effort, Ollama UTF-8, key selection and usage sorting. Full validation via PR CI. No live provider validation or dashboard visual QA.

### Ported

| Commit | Decision |
|---|---|
| `61d3e1b3` | Google AI Ultra quota registry, `open-sse/services/usage` handler and dispatch. |
| `39dbe3ac` | Random state-bound nonce in `src/lib/oauth/providers`; retain JOSE and PKCE. Skip loopback and global consent state. |
| `1b08e9ad` | Antigravity onboarding in OAuth and `open-sse/services/projectId.js`, proxy forwarding from `src/sse`, cancellation and backoff. |
| `82131224` | Cherry-picked Ollama decoder, adapted tests to Bun and flushed final buffered data. |
| `3e57bfc2` | Claude effort budgets in `open-sse/config/kiroConstants.js`; keep native GPT and explicit tiers. |
| `de47e14a` | Command Code registry version header only. |
| `34fffdc3` | Dual-auth counts, filters, ordering and toggles in the SPA providers page. |
| `16693f0d` | `src/app/api/models/test` checks model and combo permissions via the shared access service. Skip Next.js UI. |
| `5adf7123` | Retain React Flow dimensions and remeasure missing handles in the usage topology. |
| `28512125` | Sort grouped totals and use cost fields in `UsageStats` and `UsageTable`. |

### Omitted

| Commit | Reason |
|---|---|
| `91c02d64` | ChatGPT Plan already implemented; WorkBuddy removed upstream. |
| `d64241e6` | Defer OpenDesign device flow pending separation of runtime credentials and quota control keys. |
| `7320a4b0` | Depends on omitted provider sign-in changes. |
| `dd217541` | CLI tools and Next.js layout diverged from SPA. |
| `d414fd57` | Upstream snapshot harness absent. |
| `d762f71a` | WorkBuddy absent. |
| `07f4f3ac` | Skip Codex identity; 6.3 already available. Defer 6.2 price changes pending independent verification. |
| `2ea6de0d` | Codex queue executor absent. |
| `107ee2be` | Defer Kimi routing: ambiguous keys could go to a different origin and upstream accepts failed probes. |
| `c3c10f05` | MiniMax CN Flash already registered. |
| `0518d09c` | Defer Cursor transport and session changes pending strict proxy, relay and Bun HTTP/2 verification. |
| `467e8ed7` | Upstream v0.6.2 release metadata. |
| `0856cacc` | Defer per-request activity tracking until abort, fallback and stream completion can be verified together. |
| `ad5ba898` | Separate compaction routing needs authorization and budget checks for both targets. |
| `a7a2848f` | Custom prompt preset infrastructure absent. |
| `a6efec5f` | Next.js performance changes diverge; defer SPA batching and observer changes pending profiling. |
| `44296e78` | Editor redesign needs integration with local expiry, spend controls and modal handling. |
| `44e0aa4f` | Upstream v0.6.3 release metadata. |

---

# Upstream intake — 2026-12-13

LiteRouter base `d5dfa54a` · decolua/9router `1f3117cd..17427458` · 51 commits reviewed: 19 ported in full or in part, 32 dropped. Branch `intake/20261213-17427458`.

## Intent and impact

Manual ports to `open-sse`, the Bun API, DB and dashboard SPA. No upstream scripts run. `RESPONSES_JSON_IDLE_TIMEOUT_MS` defaults to 120000; a stalled buffered response ends with 504. Custom capability declarations refresh on demand after five seconds. Replayable stale proxy requests can make one additional attempt through the same proxy.

- DB migration 007 adds key notes, expiry and limits and initializes spend from retained history. Old keys stay unlimited unless configured. Limits apply at admission; concurrent requests may finish over the threshold. USD limits require a known price. Unmetered native Gemini forwarding rejects metered keys.
- Google AI Ultra needs server-only `GOOGLE_AI_PLAN_CLIENT_ID` and `GOOGLE_AI_PLAN_CLIENT_SECRET`, a registered dashboard `/callback` redirect and the Google per-user quota scope. OpenCode Go also accepts Console sign-in. No live OAuth grants or paid calls used for validation.
- Recovery requires fresh plan usage and a matching recorded 429 expiry. Older locks without provenance expire normally. No credits are spent automatically.

## Validation

`git diff --check` locally. Production host: Bun property and model tests delegated to PR CI. Coverage added for provider requests, catalog capabilities, custom model lifecycle, fallback, proxy retries and stalled Responses conversion.

## Ported (19)

| Commit | LiteRouter implementation |
|---|---|
| `9fe7ccb0` | OpenDesign Go: opt into existing stream reasoning alias handling. |
| `1c6051a9` | GLM-5.4: image, video and PDF flags, keeping local model limits. |
| `ba2bbd68` | Kiro catalog: identify API keys and external IdP tokens; omit API-key profile ARN. |
| `0a7a433e` | Custom LLM capabilities: cached server reader injected into engine, positive boolean overrides only. |
| `efd3da32` | Proxy: reuse Bun stale socket guard, not Undici dispatcher settings. |
| `89cc5698` | Quota backoff for Groq TPM/RPM and nested quota errors; keep empty 403 permission failures distinct. |
| `7bf4dac6` | MiniMax direct and CN M4 model, limits, prices and effort. |
| `0ebbb1b9` | OpenCode Go: omit stop only for Muse Ember 1.1 Free and variants. |
| `dbbb5c57` | Buffering Responses: dedicated idle deadline, existing total deadline and terminal 504; skip removed Codex hooks. |
| `f62c8c04` | Direct Claude signed thinking: bounded capture tied to connection and model, preserving Claude Code dispatch. |
| `c93b9db3` | Typed model selection: merge custom System One registrations into the dashboard selector. |
| `3fd1242c` | OpenCode Console device flow for Go. No separate Zen registry in LiteRouter; free lane remains separate. |
| `33d105a4`, `d70dace4` | Quota recovery: Claude and linked ChatGPT Plan only, using fresh observations and atomic lock checks. |
| `bf0ad380` | MiniMax discovery with per-connection proxy support, regional endpoints and catalog limits. |
| `a8dada61`, `d661a58a` | Google AI Plan and Flash-Lite: PKCE, DPoP, verified Google identity and Gemini Interactions executor. |
| `7dc92335`, `8c6fb55a` | Key metadata, expiry, usage limits and dashboard controls alongside existing access restrictions and budgets. |

## Dropped (32)

| Commits | Reason |
|---|---|
| `e1dbbd82` | Mistral Vibe: do not attribute every key's calls to a different billing client. |
| `e7b88b3e`, `2328ec94` | Claude OAuth uses Claude Code runtime instead of direct TLS and identity injection. |
| `9e44d6cc`, `c430752d`, `33b7b0e7`, `1eca47b4` | Legacy Codex executor, image and tool-schema paths removed. |
| `733afbf8`, `4973acbe`, `b0b0a4ac` | Muse Web browser, Tailscale daemon and Headroom pipx helpers outside retained stack. |
| `688441c9`, `34a51924`, `3155c4da`, `ca0a1345`, `99cbcc8a`, `daba1e00`, `0e7592cb`, `689b2138` | No matching speech, transcription, image, web search or media card pipeline. |
| `4dc4d3d2`, `2fb8f56f`, `63fffba8` | Upstream release metadata and dependency overrides belong to a different package graph. |
| `ea51fca8`, `baba4917`, `db7fe8b1`, `5559125a`, `ec3120ce`, `ae326ab0`, `954fe525`, `103531bc`, `2e06cddc`, `c5c80439`, `17427458` | Next dashboard styling, localization, form defaults and topology animations outside this gateway intake. |

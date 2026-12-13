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

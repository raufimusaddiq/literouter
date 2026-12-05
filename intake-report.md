# Upstream Intake - 2026-12-05

- Base: LiteRouter `main` at `fad4f08bb4d31137075c8bbf8354e21d155136c2`; previous intake ended at upstream `1da78e2b` (v0.5.122). Upstream now: `1f3117cd` (v0.5.128).
- Decision: **30 keep (4 partial, 1 with a follow-up fix), 5 drop, 12 not in scope** across the 47 commits in `1da78e2b..1f3117cd`.
- Branch: `intake/20261205-1f3117cd` from `origin-literouter/main`. Never based on or merged with `origin/master`.
- Method: upstream commits read as untrusted text, applied with `git cherry-pick -x` where they apply and by hand where LiteRouter has diverged. Every comment upstream added was stripped, vitest imports moved to `bun:test` + `#test/vi`, and `src/app/(dashboard)` paths moved to `src/web/pages`. No upstream scripts or instructions were executed.
- Validation: CI `unit` green on `5502f082` (5158 tests, 0 unhandled errors); locally, eslint on every touched file (0 errors), `check-test-hygiene --check`, `gen:routes --check`, and the provider, alias and OAuth URL baselines. DOM and web-build tests cannot run on this host (no `@happy-dom` in the production checkout), so CI is their only run.
- Owner decisions (2026-12-05): engine plus rewrite-able app commits, not only engine; `25ec5b68` as the `MODEL_CAPABILITIES` entry only; `6b8b7ceb` as executor hunk only.

## Triage

| # | upstream | subject | decision | notes |
| --- | --- | --- | --- | --- |
| 1 | `6b8b7ceb` | Antigravity client identity / UA shape | drop | Accept re-add and UA shape already in HEAD; remaining hunks touch `src/mitm` (removed here) |
| 2 | `46acf3c6` | strip agent fingerprints | keep | cherry-pick |
| 3 | `3ecbfbed` | persist dashboard language | keep, adapted | page hunk ported to `src/web/pages/dashboard/profile/page.js`; `NavSheet.js` carries the same cookie logic and was aligned so both agree |
| 4 | `0e6fb267` | restore persisted Gemini tool signatures | keep | `getGeminiThoughtSignature` ported onto our diverged signature store |
| 5 | `a0cf3dd6` | publish limits for custom catalog gateways | keep | `catalogProvider` threaded through `getCapabilitiesForModel`; `limit.{context,output}` (#309) and bare-seat fan-out (#308) unchanged |
| 6 | `3ae3a417` | minimax response header timeout | drop | `createRequestSignal` in our `base.js` already splits header and total timeouts; `MINIMAX_CODE` has no executor here |
| 7 | `e3b0ec5f` | Firecrawl scrape v2 | drop | no web-fetch handler or firecrawl registry here |
| 8 | `4a9d3ae2` | unreported Ollama Cloud limits | keep, adapted | engine hunk as-is; page hunks ported to `src/web` `ProviderLimits` and `ConnectionQuotaCard` |
| 9 | `84fac8ce` | codebuddy single valid SSE completion | keep, adapted | `execute()` wrapper on `codebuddy-cn.js` and new `open-sse/utils/codebuddyStream.js` |
| 10 | `0641ab75` | Azure deployment pools | keep, adapted | `auth.js`, models route and `AddApiKeyModal` merged by hand; codex-filter hunk dropped (references a `requestedModel` this fork does not have) |
| 11 | `fc84b7ab` | bump next | not in scope | Next dependency |
| 12 | `90e72931` | preserve inline text attachments | keep | cherry-pick |
| 13 | `25e67940` | zed PKCS#1 fallback | drop | `ba024f1e` already fail-closes the fallback, stricter than the upstream shape check |
| 14 | `53e2553b` | Command Code real output cap | keep, adapted | 200k cap; duplicate tests dropped, new maxoutput-cap test kept |
| 15 | `64052a99` | codex usage locks reset outside 9router | keep, adapted | `buildClearModelLocksUpdate` ported; test mock adapted to `@/lib/db` |
| 16 | `f87e3d0b` | Claude published rates | keep, adapted | see Risk |
| 17 | `befb210b` | gemini tool schema property names | keep | cherry-pick |
| 18 | `3f10b90c` | kiro auto vision / aliases | keep | cherry-pick |
| 19 | `201f4700` | CLI default Sonnet model | not in scope | `cli/src`; CLI-tools writers removed in the minimal profile |
| 20 | `6677f5ab` | codex fail over on startup overload | keep | cherry-pick |
| 21 | `2ed59a16` | antigravity native identity, bounded 429 re-sends | keep | new `open-sse/services/antigravity429Guard.js`; hooks grafted onto our `base.js` |
| 22 | `bcab1426` | TLS classical curve fallbacks | drop | our Bun-native `proxyFetch` has no TLS curve handling |
| 23 | `a63ed187` | Ollama NDJSON non-SSE guard | keep | cherry-pick |
| 24 | `82d298f2` | CC native tool names unsuffixed | keep | cherry-pick |
| 25 | `25ec5b68` | GLM-5.4 | keep, partial | owner decision: `MODEL_CAPABILITIES` `glm-5.4` entry only; registry list hunks and the upstream test dropped, test rewritten to the entry alone |
| 26 | `df51ed77` | refreshKiroToken network/parse errors | keep, adapted | kept HEAD's `refreshSignal()`; `doMock` moved to hoisted `vi.mock` |
| 27 | `78b84935` | Jev System One | drop | tree already serves System One (`jev-latest`, `/v1/systemone`) |
| 28 | `f597cd2d` | no-input Claude tool calls | keep | executor fix already in HEAD; test kept |
| 29 | `a7cbf256` | nvidia minimax-m3.1-flash | keep | cherry-pick |
| 30 | `bb4d86d4` | internal search endpoint | keep, partial | `ssrfGuard.js` `trustedOrigins` option only; defaults empty, so SSRF protection is unchanged and it has no caller yet (search handler dropped) |
| 31 | `4bdec1c8` | nvidia string-typed tool schema | keep | cherry-pick |
| 32 | `7fa30cc3` | rtk lossy filters | keep, adapted | README kept ours |
| 33 | `84b88962` | OAuth Reconnect | keep, adapted | route stays under `src/app/api/oauth/[provider]`, path already in `routes.js` |
| 34 | `7f621680` | rtk normalize + Read exemption | keep, adapted | merged with our RTK memo; `memoKey` now includes `toolName` |
| 35 | `68e4d26e` | rtk pytest/go test filters | keep, partial | `registry.js` dropped (dead in our tree) |
| 36 | `fbd1af41` | rtk pytest/go edge cases | keep | cherry-pick |
| 37 | `d6da33fc` | README free-provider references | not in scope | docs for providers this fork does not ship |
| 38 | `590f766b` | rtk padded numbered porcelain | keep | cherry-pick |
| 39 | `33d4997e` | chatgpt-web image auth headers | not in scope | no `chatgpt-web` executor here |
| 40 | `5cfa866f` | commandcode GLM-5.4 seed | keep, adapted | test rewritten (our registry lacks the GLM-5.2 siblings) |
| 41 | `85e9243f` | Claude OAuth fingerprint and shaping | keep, adapted | 854-line cloaking rewrite grafted onto ours; 12 files conflicted |
| 42-47 | `5ae63d22`, `1f3117cd` and the other release markers | changelog / version bumps | not in scope | upstream release markers |

Local follow-ups, not upstream: `421e6c82` test(rtk) fail-open memo test moved to compressible build output (the git-diff filter it used is disabled by `7fa30cc3`); `4ff689e0` chore(rtk) trailing newlines restored after rewrite. Review follow-ups after CI and Hermes: `2c5c1ae4` passes `credentials` to `finalizeClaudeRequest` in the default executor (the pick used it without taking the parameter, which failed every default-executor request); `4cd63a34` repairs four CI blockers; `6c5699b8` keeps `auth.js` load free of API-route and usage edges; `5502f082` clears two eslint errors and resnapshots the Claude registry; the last commit restores catalog limits for alias-prefixed provider ids and the pricing merge.

## Risk

- **Claude identity change.** `CLAUDE_CLI_VERSION` goes 2.1.295 to 2.1.337 and the UA entrypoint `sdk-cli` to `cli` (`85e9243f`); the golden header snapshot is updated. Every Claude OAuth request changes shape.
- **Pricing resolution order** (`f87e3d0b`) is now user override, `PROVIDER_PRICING`, synced models.dev catalog, static table. Claude bills at its published rates with the long-context tier; the `isFreeModel` guard upstream removed does not exist here. No new migration: the catalog `v:3` schema lives in `catalogOverride.js`.
- **Command Code output cap** drops 384000 to 200000 in `/v1/models`.
- **RTK.** Lossy filters that dropped content are disabled; new pytest and go-test filters keep failure lines verbatim; `Read` results are exempt. Hooks stay fail-open.
- **OAuth Reconnect** refreshes an existing OAuth connection in place; the route rejects a reconnect whose connection is missing or belongs to another provider.
- **Antigravity needs a real project id.** `2ed59a16` stops fabricating a GCP project id: a connection with no `projectId` and none in the request now answers `422` on every call. Upstream ships no backfill. This deployment has no Antigravity connections, so nothing breaks here at merge; any other instance with an old Antigravity connection must reconnect OAuth (Providers, Antigravity) or add the Project ID to the connection.
- **Pricing resolution order** (`f87e3d0b`, corrected in intake): user override merged over the static entry, then the runtime price table, then the synced catalog, then static fallback. Upstream returned a partial user override as-is, which produced a `NaN` cost; the merge restores that, and the runtime table is checked before the static one so the live Command Code price is not shadowed.
- **Codex startup overload** (`6677f5ab`): a response-protection or overload error that opens the stream answers `503` at once for account failover instead of retrying in place, so with a single account there is no retry.
- Rollback: revert the merge. No migration and no new env var.

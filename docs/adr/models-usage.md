# Model catalog, capabilities, pricing and quota

- **Nested combo limits**: `/api/combos?caps=1` uses the model list’s advertised limits with `localOnly` so opening the editor never contacts upstream providers. The dashboard refreshes the snapshot after every combo mutation.

- **`RISK_NOTICE` resolves at display time** rather than at import, to avoid an import cycle between the registry and the display constants. Where: `src/shared/constants/providersDisplay.js`
- **Kenari and OpenKodo limits come from their own public model lists**, refreshed hourly and ahead of every table and models.dev; a failed or empty refresh keeps the last good list. OpenKodo effort levels are not taken from it, because live levels also switch the thinking wire format and that is unverified there. Where: `open-sse/providers/liveCatalog.js`, `src/lib/modelCatalog/liveSync.js`
- **The models.dev catalog stores deltas only and is etag-guarded**: a full re-download is ~4.3 MB and a parse costs ~23 ms, so the etag is what keeps a sync cheap. Where: `src/lib/modelCatalog/sync.js`
- **Some upstreams cannot discriminate a bad key**: Synthetic answers 200 for any Bearer token, so a provider whose endpoint cannot tell a bad key from a good one needs a `validateUrl` that can. Where: `src/app/api/providers/[id]/test/testUtils.js`
- **Name-based vision detection only ever turns vision on**, and a `<digit>v` suffix needs a dot (`glm-4.6v`), so an unknown id keeps the table's answer. Where: `open-sse/providers/visionPatterns.js`
- **A quota row never forwards an absolute `remaining`**: expose `remainingPercentage` (0-100) so a reseller's plan size does not leak. Where: `src/web/pages/dashboard/usage/components/ProviderLimits/utils.js`
- **`/v1/usage` cannot tell a known-free model from an unpriced one in stored rows**: it treats a zero-cost call with tokens as `unpricedCalls` except when the model id ends in `:free`. Where: `src/app/api/v1/usage/route.js`
- **System One routing accepts versioned `jev-*` ids that are not in the static list**, and a missing model defaults to `jev-latest` for TypeSafe; unlisted `jev-*` ids use the standard 0.042/M input rate. Where: `src/sse/handlers/systemOne.js`, `open-sse/providers/pricing.js`
- **System One validation rebuilds multipart requests and rejects non-identity `Content-Encoding` with 415**; key access is checked before validation and again after model resolution. Where: `src/sse/handlers/systemOne.js`
- **`/v1/usage` groups by the app's local day unless the caller asks for `dayBoundary=utc`**: rows are read in quarter-hour slots and mapped with `getLocalDateKey`, because SQLite's `localtime` depends on zone files the image may lack and every current offset is a multiple of 15 minutes. Where: `src/app/api/v1/usage/route.js`

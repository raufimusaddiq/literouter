# Revisiting upstream changes after #365

Reviewed against LiteRouter `2af8e513` on 2026-12-22. The original decisions remain in [PR #365](https://github.com/raufimusaddiq/literouter/pull/365).

## Live activity (`0856cacc`) — adapt

- `src/lib/db/repos/usageLive.js` already publishes pending changes separately. Give each chat attempt a release function shared by abort, fallback and completion. A timer keyed by account and model can erase parallel requests and a live stream can exceed 60 seconds. The lifecycle tests in `tests/property/chat-activity.test.js` exercise overlapping requests, cancellation, fallback and completion.

## OpenDesign device sign-in (`d64241e6`) — defer

- `AddApiKeyModal.js` already accepts a separate quota control key, `open-sse/services/usage/opendesign.js` checks the workspace and `src/lib/providerConnectionResponse.js` strips the secret from responses. Before adding device sign-in, test pending, denied and expired grants, missing runtime keys and multiple workspaces. Verify that only the runtime key reaches inference and the control key stays confined to quota requests.

## Claude compaction (`ad5ba898`) — defer

- The upstream settings route and ClaudeToolCard have no counterparts here. `src/sse/handlers/chat.js` checks access and budget for the selected model. A second target needs tests for authorization and pricing on both models, attribution of spend to the actual target, removal of routing headers and unchanged handling of ordinary requests.

## Cursor (`0518d09c`) — defer

- `open-sse/executors/cursor.js` uses HTTP/2 for direct connections and selects a different transport for proxy or relay traffic. Preserve the strict refusal in `cursorAgentProtocol.js` until Bun fixtures cover tunnel acceptance, proxy refusal, unresolved pools, relay routing, cancellation and deadlines with no direct fallback. Review session refresh separately with tests for expired credentials and secret redaction.

## Dashboard performance (`a6efec5f`) — defer pending measurements

- `src/shared/components/UsageStats.js` already shares a visibility-aware clock and debounces refetches. `src/i18n/runtime.js` skips the initial English scan but still registers an observer. Compare render counts and main-thread time for the same SSE replay, quota countdown and locale changes before adopting batching or observer changes. Check that the newest activity and locale remain visible after a hidden tab resumes.

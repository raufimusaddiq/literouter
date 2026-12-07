# Routing: accounts, combos, chatCore, token refresh

- **A request-scoped failure never locks or cools down an account**: locking on a request-caused 400 would remove a healthy account because of the client's payload. Where: `open-sse/config/errorConfig.js`
- **A client abort (499) or a gateway timeout (504) is never re-generated and never treated as a member failure to fall past.** Where: `src/sse/handlers/chat.js`
- **Codex and grok-cli rotate their refresh token on every use**, so a stale snapshot revokes the whole token family; always refresh from the latest stored tokens and stop on reuse or invalid. Where: `open-sse/services/tokenRefresh.js`
- **`retry-after` in the unavailable response is lower-case on purpose** (clients read it through the case-insensitive `Headers` API), so the key literal must stay lower-case. Where: `open-sse/utils/error.js`

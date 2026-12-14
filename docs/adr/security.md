# Security

## Client IP and local trust

- **Forwarding headers count only from a loopback peer, and the rightmost `X-Forwarded-For` hop wins**: this assumes exactly one trusted proxy hop in front of the app, so a second untrusted hop would let the client choose its own bucket. Where: `src/server/trust.js`
- **Spawn and host-secret routes stay local-only even with `requireLogin=false`**: turning login off must not hand a remote host a shell-adjacent surface. Where: `src/server/guard.js`
- **Client-side remote detection is a UI hint only**: enforcement is the guard, never the dashboard's own flag. Where: `src/web/pages/dashboard/endpoint/EndpointPageClient.js`

## Auth

- **The default password `123456` never yields a JWT for a remote client**: a fresh remote install must set `INITIAL_PASSWORD` or change the password locally, because a valid session would let a remote caller `PATCH /api/settings` and disable auth. Where: `src/app/api/auth/login/route.js`
- **`apiKeys.key` stays plaintext** because it is the live credential, while usage rows store only a keyed HMAC fingerprint (`fp_` + 16 hex) under `API_KEY_SECRET`. Where: `src/lib/db/repos/apiKeysRepo.js`
- **Key spend lives in its own counter table** so it is independent of `usageHistory` retention and the three-day usage rollup. Where: `src/lib/db/repos/keyBudgetRepo.js`

## API keys

- **A Gemini-native TTS passthrough is budget-checked but writes no usage row**: counting it would mean parsing the upstream body, so the budget there is a floor. Where: `src/app/api/v1beta/models/[...path]/route.js`
- **`resolveProxyUrl` and `proxyIntended` are exported from `proxyFetch.js` and never re-implemented**, so the Claude Code child's proxy environment and `proxyAwareFetch` cannot drift apart. Where: `open-sse/utils/proxyFetch.js`

- **Claude Code sign-in and runtime install are the only spawn routes a remote dashboard may reach**, and only with a password session while `requireLogin` is on, from the dashboard's own origin (`Sec-Fetch-Site: same-origin`): a containerised install has no local browser or shell for the operator, so local-only made both unusable. A remote install is limited to the tested or latest SDK version, so a stolen password cannot pin an arbitrary release. Every other spawn route stays local-only. Where: `src/server/guard.js`, `src/app/api/claude-agent/install/route.js`

## SSRF and outbound URLs

- **A DNS failure is not an SSRF signal**: a host that fails to resolve is not classified internal, because treating it as internal would turn a resolver outage into a block or a bypass depending on the caller. Where: `src/shared/utils/ssrfGuard.js`
- **A remote image fetch pins the validated IP and fetches `//<ip>/path` with an explicit `Host` and `tls.serverName`**, which only works because Bun's `fetch` honours `tls`; `NO_PROXY` therefore has to match the pinned IP, not the hostname. Where: `open-sse/translator/concerns/image.js`

## Sessions

- **Session-id hashes never mix in connection data**: the connection and scope namespace the store key instead of the digest input, so identical assistant text on two connections still gets separate ids. Where: `open-sse/utils/sessionManager.js`
- **The fingerprint scheme exists because CodeQL flags `js/insufficient-password-hash`** on the stored client key. Where: `open-sse/utils/keyFingerprint.js`
- **Every provider URL validation goes through `fetchPublic`**, with private addresses allowed only for the local operator (`allowPrivate: !isLocalRequest`): a bare `fetch` on that path would let any request reach any URL with no literal check at all, and the local operator still needs to reach a LAN node. Where: `src/app/api/providers/validate/route.js`

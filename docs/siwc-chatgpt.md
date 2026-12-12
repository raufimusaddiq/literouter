# ChatGPT plan usage (Sign in with ChatGPT)

LiteRouter can serve Responses API inference from a user's ChatGPT plan through
OpenAI's official [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source)
flow for open-source and locally hosted apps. This is the only
OpenAI plan provider (`chatgpt`, alias `cg`).

## What it uses

- Authorization: `https://auth.openai.com/api/accounts/authorize`
- Token: `https://auth.openai.com/api/accounts/oauth/token`
- ID-token JWKS: `https://auth.openai.com/.well-known/jwks.json`
- Inference: `POST https://api.openai.com/v1/responses`
- Scopes: `openid profile email offline_access resource.invoke chatgpt.tokens.use.direct`
- Resource: `https://api.openai.com/v1`

LiteRouter registers as a **user-defined agent** with
`client_id=dynamic_agent_client`, `agent_name_hint=LiteRouter` and a stable
`ext_agent_host_id`. OpenAI returns an issued `client_id` on the first callback;
that ID is stored on the connection (`providerSpecificData.chatgptClientId`) and
reused for later sign-ins. No client secret is involved.

The ChatGPT Plan provider uses its own registration and credentials.

## Models

| Model | Upstream | Tier |
| --- | --- | --- |
| `cg/gpt-6.3-astra` | `gpt-6.3-astra` | Standard |
| `cg/gpt-6.3-astra-fast` | `gpt-6.3-astra` | `service_tier: "priority"` (Fast mode) |
| `cg/<model>-fast` | `<model>` | `service_tier: "priority"`, listed for every catalog model that offers the `priority` tier |

LiteRouter estimates every Fast model at twice its base model's rate, derived in the pricing lookup rather than per-model rows. A request
that sets `service_tier: "fast"` on the Standard model is also sent as
`priority`.

## Prerequisites

1. The ChatGPT account must be eligible for plan usage; OpenAI may restrict
   users, workspaces or regions (`subscription_sharing_user_not_eligible`).
2. Sign in from a browser that can reach `127.0.0.1` on the gateway host, or use
   the callback-URL paste field. The callback listener and the dashboard must
   reach the same LiteRouter process. The redirect URI must be exactly
   `http://127.0.0.1:<port>/auth/callback`; `localhost` and other paths are
   rejected.
3. The data directory must be writable. LiteRouter stores one stable host ID at
   `$DATA_DIR/chatgpt-agent-host-id` (mode `0600`).
4. A self-hosted VM that should look like its own host can set
   `LITEROUTER_CHATGPT_AGENT_HOST_ID` instead. Accepted formats:
   `urn:uuid:<v4>`, `urn:ietf:params:oauth:jwk-thumbprint:<alg>:<thumbprint>`,
   `did:key:<key>`. Any other value fails closed.

## Security boundaries

- The first callback must include an issued `client_id`; `dynamic_agent_client` is
  rejected at token exchange.
- Every ChatGPT callback, including an `error` callback or a pasted URL, must
  carry the nonempty `state` of a live server-side authorization attempt.
- The attempt is single-use and expires after 10 minutes. It binds the provider,
  state, exact redirect URI, PKCE verifier, independent nonce, reconnect target
  and expected subject. A mismatch rejects the exchange before the token call.
- The PKCE verifier stays server-side. It is never returned to the browser for
  this provider and never appears in the authorization or proxy URL.
- A reconnect reuses the selected connection's issued client ID and ID-token
  hint; a callback client ID that differs is rejected. The verified `sub` must
  match the connection's stored subject before tokens are written.
- Connections are deduplicated by email plus issued client ID and verified
  subject, so two ChatGPT registrations for the same email stay separate.
- The ID token is verified with `jose` against OpenAI's JWKS, with issuer,
  audience (issued client ID), expiry and nonce checks.
- The exchange fails if the granted scopes do not include
  `chatgpt.tokens.use.direct`; a connection that cannot use the plan is not
  created.
- Refresh uses the stored issued client ID. A connection without one returns an
  unrecoverable refresh error instead of guessing. A token response without a
  refresh token is rejected at sign-in.
- Requests always set `store: false` and `stream: true`, and drop fields this
  route rejects (`temperature`, `top_p`, `max_output_tokens`, `metadata`,
  `previous_response_id`, `prompt_cache_retention`, and the rest of OpenAI's
  documented unsupported list).

## Model list

The provider reads the account's catalog from `GET https://api.openai.com/v1/models`
with the same access token, keeps entries whose `visibility` is `list`, and shows
`display_name` while sending `slug` upstream. The picker falls back to the two
registry models when OpenAI answers empty or fails.

Plan limits are not exposed by this flow: OpenAI publishes no quota endpoint and
says not to infer a reset time from the limit error. The dashboard quota card for
this connection therefore names the plan, links to `https://chatgpt.com/settings/usage`,
and adds LiteRouter's own request and token totals for the last 24 hours. With
an active usage link the card shows the live 5h and weekly bars instead and
drops that text block, totals included.
When a request fails with `subscription_sharing_usage_limit_exceeded` (or the
workspace variant), the connection records the time and the card shows "Plan limit
reached at <time> UTC" in red until a later request succeeds. It never shows a
reset time, because OpenAI documents none.

## Usage link (optional)

The ChatGPT Plan connection can show real plan quota without changing how
requests are served. The quota card and the connection row offer **Link usage
(Codex sign-in)**: a separate, legacy Codex CLI sign-in using the Codex OAuth
client (`app_EMoamEEZ73f0CkXaXp7hrann`) that is stored on the existing ChatGPT
Plan connection as `the connection's top-level `usageLink` field (outside `providerSpecificData`, which the ChatGPT Plan refresh rewrites)`. Nothing else changes: no
second provider appears in any list, no second connection is created, and
inference never uses the linked token.

The link is also the only path to the plan's reset credits: the quota card
shows the available count next to a **reset** button and a **schedule** button
that lists each credit's status, grant time and expiry. Spending one credit
sends `POST https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume`
to end the current 5-hour and weekly windows early; the list comes from
`GET .../rate-limit-reset-credits`. Both are the same unofficial endpoints as
`wham/usage`, so they may break at any time. **Spending a credit is
irreversible** and the card asks for confirmation first; the reset buttons only
appear while the link is active, and a successful reset clears LiteRouter's own
model locks and plan-limit marker on that connection. Without the link the card
looks exactly as before.

The link reads
`GET https://chatgpt.com/backend-api/wham/usage`, an endpoint OpenAI documents
only for the Codex CLI, not for apps. It is unofficial and may break at any
time. The dashboard reads the 5-hour and weekly windows from it and names the
plan from `plan_type`. If the link is missing, the card behaves exactly as
before. If the link is rejected, expired or the refresh fails, the card keeps
the old message and adds "Usage link expired or rejected; relink.", and the
linked token is only erased when the refresh answer is unrecoverable
(`invalid_grant`). Rotated tokens are written back to the same connection.

The link is refused when the Codex sign-in account email differs from the
ChatGPT Plan connection email, because a different account would show the wrong
quota. **Unlink usage** removes only the stored link.

The usage link uses the Codex app's registered callback `http://localhost:1455/auth/callback`, so paste that callback URL when the browser is not on the gateway host. Port 1455 is shared with the ChatGPT Plan sign-in proxy. A concurrent sign-in
that cannot bind the port falls back to the pasted callback URL, exactly like
ChatGPT Plan sign-in does.

## Limitations

- Only `POST /v1/responses` is used. Chat Completions requests are translated.
- Hosted tools such as image generation, file search, Code Interpreter and
  hosted MCP are not available on this route. LiteRouter sends local function
  and custom tools as `additional_tools` developer input.
- Codes expire quickly. If the exchange returns `invalid_grant`, start a new
  sign-in.
- The authorization attempt lives for 10 minutes and is single-use; an expired
  attempt requires a fresh sign-in. The attempt store is in process, so a
  multi-replica deployment must route the callback to the replica that started
  the sign-in.
- The ChatGPT backend (`chatgpt.com/backend-api`) is never used for model
  traffic. The optional usage link reads `wham/usage` and the
  `wham/rate-limit-reset-credits` endpoints from it, and nothing else.

## Verifying a deployment

1. Add a ChatGPT Plan connection and confirm the callback returns
   `client_id=oaiapp_…`.
2. `GET /v1/models` should list `cg/gpt-6.3-astra` and `cg/gpt-6.3-astra-fast`.
3. Send a streamed Responses request and confirm it ends with
   `response.completed`.
4. Send the Fast model and confirm the upstream response reports
   `service_tier: "priority"`.
5. Reconnect the same account and check that the saved registration is reused.

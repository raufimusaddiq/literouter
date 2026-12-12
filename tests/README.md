# tests

Two layers: `property/` runs in `bun test` (`@anomaly/tear/pbt`), `model/` runs in `tear test` (`*.tear.ts`). `bun run test` and `bun run test:model`.

Assertions are named; a failure shrinks to a minimal case and prints a replay token.

## Intent map

The example suite is gone. Its areas map onto these layers, not onto one-for-one files.

| old area | intent | layer | status |
|---|---|---|---|
| `tests/unit/ssrf*`, `provider-validate-ssrf` | no request reaches an internal host | property, generated addresses + encodings | `property/ssrf-guard` |
| `tests/unit/pricing*`, `usage*` | cost math holds for every entry and token mix | property over the real tables | `property/pricing` |
| `tests/unit/env-contract` | `.env.example` matches what code reads | property over the parsed vars | `property/env-contract` |
| `tests/unit/registry-completeness` | registry index imports every entry | property over entry files | `property/registry` |
| `tests/server/route-table`, `tests/server/*` (wiring half) | every route exists and exports its verbs | property over `routeTable` + `import()` | `property/routes` |
| `tests/server/*` (request half: auth, peer trust, timeouts, SPA) | a request is answered with the right status | **model over a local host that calls `startServer`** | not yet |
| `tests/unit/rtk*`, `buildOutputFilter*` | compression never grows output or loses content | model over a growing conversation | `model/rtk-compression` |
| `tests/unit/antigravity-*429*` | one refusal per key, capped blocks | model with a virtual clock | `model/antigravity-429-guard` |
| `tests/translator/*`, goldens | tool/image/text survive translation | property round trip + model over a conversation | `property/translator-roundtrip`, `model/translator-conversation` |
| `tests/unit/*executor*`, `codebuddy-*` | an upstream frame becomes one client event | property over arbitrary chunk splits | `property/codebuddy-stream` |
| `tests/unit/db-*` | a repo write reads back, migrations converge | **model over a local host with a temp `DATA_DIR`** | not yet |
| `tests/web/*` (components, router, shell) | a screen renders and reacts to actions | **`@anomaly/tear-browser` host** (`*.tear.tsx`) | not installed |
| `tests/web/build` (JS budget) | initial JS stays under budget | plain `bun test` assertion on the build output | not yet |
| `tests/__baseline__/*` (provider, alias, OAuth URLs) | an unintended provider change is visible | reviewed diff, not a test | dropped |
| `tests/translator/__snapshots__` | exact translated bytes | property of the contract, not the bytes | dropped |

## Next ports, in order

1. `tests/model/server-requests.tear.ts` — local host starts `startServer({ port: 0 })`, actions are `GET /api/health`, `GET /v1/models` without a key, `POST /v1/chat/completions`; invariants: health 200, unauthenticated `/v1` 401, localhost is trusted. Replace the old server suite's request half.
2. `tests/model/db-repos.tear.ts` — temp `DATA_DIR`, actions create/update/delete a connection, combo and usage row; invariants: read-back equals what was written, no orphan rows.
3. `tests/property/executors.test.js` — for every executor case table entry, the built request carries the documented URL, headers and body shape.
4. `tests/web/budget.test.js` — assert the `Bun.build` initial-JS budget after `bun run build:web`.

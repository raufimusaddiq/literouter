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
| `tests/server/*` (request half: auth, peer trust, timeouts, SPA) | a request is answered with the right status | model over a local host that calls `startServer` | `model/server-requests` |
| `tests/unit/rtk*`, `buildOutputFilter*` | compression never grows output or loses content | model over a growing conversation | `model/rtk-compression` |
| `tests/unit/antigravity-*429*` | one refusal per key, capped blocks | model with a virtual clock | `model/antigravity-429-guard` |
| `tests/translator/*`, goldens | tool/image/text survive translation | property round trip + model over a conversation | `property/translator-roundtrip`, `model/translator-conversation` |
| `tests/unit/*executor*`, `codebuddy-*` | an upstream frame becomes one client event | property over arbitrary chunk splits | `property/codebuddy-stream` |
| `tests/unit/db-*` | a repo write reads back, migrations converge | model over a local host with a temp `DATA_DIR` | `model/db-repos` |
| `tests/web/*` (components, router, shell) | a screen renders and reacts to actions | **`@anomaly/tear-browser` host** (`*.tear.tsx`) | not installed |
| `tests/web/build` (JS budget) | initial JS stays under budget | plain `bun test` assertion on the build output | `property/web-budget` |
| `tests/__baseline__/*` (provider, alias, OAuth URLs) | an unintended provider change is visible | reviewed diff, not a test | dropped |
| `tests/translator/__snapshots__` | exact translated bytes | property of the contract, not the bytes | dropped |

## Covered

1. `tests/model/server-requests.tear.ts` — local host starts `startServer({ port: 0 })`; actions are `/api/health`, unauthenticated `/v1/models`, an unknown path, and both redirects; invariants: status and `Location` exactly as wired.
2. `tests/model/db-repos.tear.ts` — temp `DATA_DIR`; create/rename/remove a connection and create a combo; invariants: the store reads back exactly the ledger, no lost write.
3. `tests/property/executors.test.js` — every registry entry declares an id, a name and a transport, no id is declared twice, and every alias and id resolves back to its provider.
4. `tests/property/web-budget.test.js` — `Bun.build` initial JS under 650 KB, no `process.env` in assets, no React development build, absolute asset URLs, and recharts/@xyflow/@dnd-kit kept out of the initial chunk.

## What a full migration still cannot cover

- Executor request bytes per provider: the old `executor-cases` table asserted exact URLs, headers and bodies against a mock upstream. A property can hold the documented shape, but the exact bytes were the intent, so that table needs a local host per executor rather than a registry sweep.
- Golden translated snapshots and the provider/alias/OAuth-URL baselines: reviewed diffs, not tests.

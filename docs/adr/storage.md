# Storage and usage

- **Every schema change bumps `SCHEMA_VERSION` by 1**, which is what arms the one-time pre-change backup. Where: `src/lib/db/migrate.js`
- **The Redis version bump happens after the SQLite commit**: bumping inside the transaction lets a replica cache the old snapshot. Where: `src/lib/db/repos/connectionsRepo.js`
- **Cached statements are finalized before `close(true)`**, otherwise Windows keeps the database file locked (EBUSY). Where: `src/lib/db/adapters/bunSqliteAdapter.js`
- **Singletons are anchored on `globalThis`**, or `bun --hot` initialises them twice. Where: `src/lib/db/index.js`
- **OAuth refresh tokens are single-use and rotate**, so a refresh has to be merged inside the write transaction. Where: `src/lib/db/repos/connectionsRepo.js`
- **Request details are capped at 15,000 rows**: about 33 hours at 11k requests a day and ~315 MB in the worst case (issue #147). Where: `src/lib/db/repos/requestDetailsRepo.js`
- **Day arithmetic uses `julianday`, not `unixepoch(..., 'subsec')`**: older system SQLite builds lack the sub-second modifier. Where: `src/lib/db/repos/usageRepo.js`
- **Tenant usage is stored on `usageHistory.tenant` and indexed by `(apiKey, tenant, timestamp)`**: buffered writes and the `usageRetry` journal must carry the label, and `/v1/usage` always scopes reads by the calling key's fingerprint. Where: `src/lib/db/migrations/009-usage-tenant.js`, `src/app/api/v1/usage/route.js`

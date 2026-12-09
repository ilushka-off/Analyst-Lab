# Archived Node.js / SQLite implementation

Retained for compatibility tests and migration reference. The active backend is Python/FastAPI with PostgreSQL and Redis under `backend/app`.

- `server/`: previous Fetch handlers and assessor-data builders.
- `backend/`: previous Node HTTP / SQLite adapter and import/bootstrap helpers.
- `drizzle/`, `db/`: original SQLite schema and migration history.
- `app/`, `worker/`, `lib/`, Vite configuration and scripts: previous Worker/Next deployment reference.
- `public` is a relative symlink to `frontend/src`, preserving original relative imports used by old contract tests.

`npm test` runs frontend and legacy contract regressions against this reference. These are separate from real PostgreSQL Python tests run by `npm run test:backend`. Passing an archived Node test does not prove a Python endpoint works.

Worker commands were removed from active npm scripts. The archived Worker deployment is not claimed to be a working deployment of the new PostgreSQL backend. Do not start the archived SQLite server as the production API or point it at migrated working data.

## Current dependency boundary

The active npm graph contains only browser runtime sources, the XML/test helpers and esbuild for vendor synchronization. Next/React/Vinext/Vite/Cloudflare/Drizzle tooling is no longer installed. The archived Worker/framework sources remain historical reference and are excluded from stage runtime images and the stage deployment bundle; their old CLI/build instructions are unsupported. `scripts/bootstrap-admin.mjs` is retained for its imported `buildBootstrapSql` contract tests, not as the active account bootstrap command. Use the Python tools and current root README for deployment.

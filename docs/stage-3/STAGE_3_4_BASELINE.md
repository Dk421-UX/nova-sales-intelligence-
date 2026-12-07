# Stage 3.4 baseline

Date: 2026-12-07. Branch: `stage-2-foundation-stabilization`. No staged changes were present. Existing Stage 3.3 work was uncommitted: modified environment examples, `package.json`, `server/config.ts`, `server/utils/envValidator.ts`, plus untracked Stage 3 docs, PostgreSQL infrastructure, scripts and tests. All were preserved.

## Existing implementation

`server/db/postgres/` contains an explicit `pg` pool, health check, transaction wrapper, migration runner, infrastructure-only `0001` migration and commented local role template. Existing runtime still initializes SQLite and Supabase hydration in `server/index.ts`; PostgreSQL pool creation occurs only when `POSTGRES_ENABLED=true` and a `DATABASE_URL` is supplied. Migration scripts are `postgres:migrate`, `postgres:status`, and `postgres:verify`; integration test script is `test:postgres`.

## Environment and prerequisites

`pg` and types are installed. `DATABASE_URL` and `POSTGRES_TEST_DATABASE_URL` were not configured. Docker CLI is installed but its daemon is unavailable; `psql` is unavailable. The Windows service query could not run with available privileges. Therefore no disposable PostgreSQL environment was available.

## Risks at baseline

The current app has divergent SQLite, Supabase schema snapshots and asynchronous sync. The Stage 3.3 migration is not a domain baseline. Existing Supabase URL/key variables are configured, but no safe direct PostgreSQL read-only connection/management API was available to inspect catalog/RLS/roles/policies. Credentials are not reproduced in this report.

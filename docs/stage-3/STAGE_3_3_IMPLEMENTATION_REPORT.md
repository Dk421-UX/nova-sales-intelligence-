# Stage 3.3 implementation report

## Implemented

An explicitly opt-in PostgreSQL infrastructure foundation now exists under `server/db/postgres/`. It provides a typed `pg` pool, safe acquire/release and shutdown functions, optional signal-handler registration, pool statistics, health probe, transaction wrapper with commit/rollback/retry rules, a future trusted tenant-context extension point, and a versioned migration runner. It is independent of `database.ts`, does not start automatically, and does not alter the current SQLite/Supabase application path.

The migration runner loads deterministically named SQL files, records version/name/SHA-256 checksum in `app_schema_migrations`, verifies historical checksums, uses a PostgreSQL advisory lock to serialize runners, and runs each migration transactionally. `0001_postgres_infrastructure_only.sql` intentionally creates no business/domain schema and is not a production baseline.

Scripts: `npm run postgres:migrate`, `postgres:status`, `postgres:verify`, and `test:postgres`. No dependencies were added; existing `pg` and `@types/pg` are used.

## Safety boundaries

No production connection is enabled by default (`POSTGRES_ENABLED=false`). No production database, Supabase schema/policy, SQLite data, NOVA data, RLS policy, role credential, or existing sync mechanism was changed. The current application continues to use SQLite/Supabase synchronization.

## Verification status

Build and regression results are recorded in `TESTING_AND_VERIFICATION.md`. PostgreSQL integration tests are intentionally skipped unless an explicitly isolated test URL is supplied; no local PostgreSQL database was contacted in this implementation environment.

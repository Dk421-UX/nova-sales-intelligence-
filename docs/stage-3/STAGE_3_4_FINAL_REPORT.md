# Stage 3.4 final report

## Result: STAGE 3.4 ENGINEERING FOUNDATION: COMPLETE

**Important:** Stage 3.4 engineering foundation completion does **not** mean production migration is approved. Local PostgreSQL infrastructure, migration execution, transaction behavior, test database safety, regression tests, and documentation are verified. Read-only production Supabase schema discovery remains a documented external dependency prior to production baseline reconciliation and cutover.

## Actual implementation verified

- Opt-in `pg` connection pool, health check, transaction abstraction (`withPostgresTransaction`, `withTenantTransaction`), and advisory-locked SHA-256 migration runner in `server/db/postgres/`.
- Guarded PostgreSQL integration test suite in `tests/postgres/run.ts` requiring `POSTGRES_ENABLED=true`, equal `DATABASE_URL` and `POSTGRES_TEST_DATABASE_URL`, an explicitly test-named database, and localhost or explicit `POSTGRES_TEST_ALLOW_REMOTE=true`.
- Versioned infrastructure-only migration (`0001_postgres_infrastructure_only.sql`) creating only `app_schema_migrations`; no domain schema baseline and no tenant/RLS migration applied.
- Canonical multi-tenant database baseline documented as a reviewed design artifact (`STAGE_3_4_CANONICAL_DATABASE_BASELINE.md`), explicitly separated from deployed production truth.

## Verification evidence (2026-12-07)

- **PostgreSQL infrastructure:** Docker Server `29.5.3` with dedicated container `nova-stage34-postgres-test` (`postgres:16`, `127.0.0.1:5433 -> 5432`, `nova_stage34_test`) passed `pg_isready`. Unrelated container `nb-local-postgres` was never touched.
- **PostgreSQL integration tests (`npm run test:postgres`):** Passed twice for repeatability. Verified connectivity, pool lifecycle and cleanup, commit, rollback, read-only transaction write rejection (`25006`), `REPEATABLE READ` isolation, repeated idempotent migration execution, concurrent `Promise.all([runMigrations(), runMigrations()])` execution, failed temporary migration rollback without tracking, and historical migration checksum tampering detection.
- **Migration CLI checks:** `npm run postgres:status` confirmed `0001_postgres_infrastructure_only.sql` is applied with matching checksum; `npm run postgres:verify` passed.
- **Dedicated test database safety:** Direct `psql` catalog check confirmed only `public.app_schema_migrations` (1 row) exists in `nova_stage34_test`; zero domain tables, zero NOVA customer records, and zero production contact.
- **Build and regression (`npm run build`, `npm test`):** `tsc && vite build` passed (1814 modules, existing Vite >500 kB chunk warning). `npm test` passed 86 assertions and 0 failures (existing AI test logged `ENOTFOUND api.groq.com` and passed via deterministic fallback).
- **Git baseline:** Verified on branch `stage-2-foundation-stabilization` starting from commit `755e658`; untracked `docs/stage-3.zip` was preserved untouched.

## Production discovery limitations & outstanding risks

- `.env` contains Supabase URL/client keys only (no `DATABASE_URL` or read-only catalog role); direct PostgreSQL catalog discovery (`pg_catalog`, `information_schema`, constraints, indexes, roles, RLS policies, storage bucket policies) remains unavailable and unexecuted.
- Application runtime still uses SQLite request-time state with Supabase hydration/asynchronous synchronization; split-brain, multi-tenant isolation, RLS, and production role provisioning remain future staged work.

## Stage 3.5 dependencies

Stage 3.5 (Organization Identity, Memberships, Roles, Permissions & Tenant Context) can begin immediately in isolated local/test PostgreSQL and application code, while keeping SQLite/production runtime boundaries intact until production schema discovery, canonical baseline reconciliation, and cutover approvals are completed.

# Stage 3.4 PostgreSQL verification

Verified 2026-12-07 against isolated local test container `nova-stage34-postgres-test` (`postgres:16`, `127.0.0.1:5433 -> 5432`, database `nova_stage34_test`, user `nova_test`). Existing unrelated container `nb-local-postgres` was not inspected, modified, stopped, or touched.

| Check | Status | Evidence |
|---|---|---|
| Explicit opt-in configuration | Verified | Pool throws unless `POSTGRES_ENABLED=true` and `DATABASE_URL` is set; application startup in `server/index.ts` does not initialize PostgreSQL by default. |
| Docker PostgreSQL test container | Passed | Docker Server `29.5.3` running `nova-stage34-postgres-test`; `pg_isready -U nova_test -d nova_stage34_test` returned `accepting connections`. |
| `npm run test:postgres` (connectivity & pool) | Passed | Executed twice with process-only env vars (`POSTGRES_ENABLED=true`, matching local test `DATABASE_URL` and `POSTGRES_TEST_DATABASE_URL`). Verified `getPostgresHealth()`, pool acquire/release, idle stats (`total >= 1`, `idle >= 1`), and `closePostgresPool()`. |
| Transaction commit & rollback | Passed | `withPostgresTransaction` committed temp-table insert (`count = 1`) and rolled back on thrown application error without poisoning pool connections. |
| Read-only & isolation enforcement | Passed | `withPostgresTransaction({ readOnly: true, isolationLevel: 'REPEATABLE READ' })` confirmed `transaction_isolation = 'repeatable read'` and rejected `CREATE TEMP TABLE` with SQLSTATE `25006`. |
| Migration execution, idempotence & concurrency | Passed | Repeated `runMigrations()` and concurrent `Promise.all([runMigrations(), runMigrations()])` succeeded under `pg_advisory_lock(hashtext('nova-postgres-migrations'))`. |
| Failed migration rollback & non-tracking | Passed | Temporary failing migration (`9999_failure.sql`) threw and rolled back; `migrationStatus()` confirmed it was not recorded in `app_schema_migrations`. |
| Migration tracking & checksum tampering | Passed | `verifyMigrations()` detected SHA-256 mismatch when a copied historical migration file was altered (`SELECT 2;`). |
| `npm run postgres:status` & `postgres:verify` | Passed | Reported `0001_postgres_infrastructure_only.sql` as `applied: true`, `checksumMatches: true`, and `PostgreSQL migration verification passed.` |
| Dedicated test database safety (`psql`) | Passed | Only `public.app_schema_migrations` exists (1 row: `0001` / `postgres_infrastructure_only`); zero domain tables and zero NOVA customer data. |
| `npm run build` | Passed | Executed 2026-12-07: `tsc && vite build` transformed 1814 modules in 3.74s; existing Vite >500 kB chunk warning remains. |
| `npm test` | Passed | Executed 2026-12-07: 86 passed, 0 failed; existing AI test logged remote DNS failure (`ENOTFOUND api.groq.com`) and passed via deterministic fallback. |

## Verification boundaries

- `withPostgresTransaction` retry behavior (`40001`/`40P01`) and concurrent execution of an *unapplied* migration were reviewed by inspection (`transaction.ts`, `migrationRunner.ts`) rather than fault-injected so `app_schema_migrations` in the test database stayed clean.
- Production PostgreSQL catalog discovery and RLS policy tests remain out of scope for this local infrastructure stage.

# Stage 4.2 — Verification & Test Report

**Test Environment:**
- OS: Windows
- Database (PostgreSQL Integration): Isolated Docker container `nova-stage34-postgres-test` (PostgreSQL 16, `127.0.0.1:5433`, database `nova_stage34_test`, user `nova_test`). Unrelated container `nb-local-postgres` was never touched.
- Database (Local Compatibility): Isolated temporary SQLite test database managed by `tests/runAllTests.ts`.

---

## 1. Observed Command Results

| Command | Status | Exact Observed Output Summary |
|---|---|---|
| `npm run postgres:status` | **PASS** (exit 0) | Migrations `0001` through `0006` all `applied: true` and `checksumMatches: true`. |
| `npm run postgres:verify` | **PASS** (exit 0) | `PostgreSQL migration verification passed.` |
| `npm run test:postgres` | **PASS** (exit 0) | Passed connectivity, pool lifecycle, commit/rollback, read-only transactions, isolation, idempotent/concurrent migrations, failure rollback, checksum tampering, Stage 3.5, Stage 3.6, Stage 3.7 RLS, Stage 3.8 migration dry-run/apply/orphan quarantine/idempotence, Stage 4.1 multi-sheet/CSV ingestion & two-org isolation, and **Stage 4.2 PostgreSQL RLS, onboarding, invitations, revocation, Customer 360, purchases, provenance, and cross-dataset isolation**. |
| `npm run test:rls` | **PASS** (exit 0) | `PASS: Stage 3.7 PostgreSQL RLS penetration tests (restricted roles, SELECT/INSERT/UPDATE/DELETE, missing/invalid context, pool reuse, role bypass, public mode, cross-table joins, HTTP stack).` |
| PostgreSQL Cleanliness Check (`psql`) | **PASS** (exit 0) | `organizations=0`, `platform_users=0`, `customers=0`, `customer_purchases=0`, `organization_invitations=0`, `dataset_relationships=0`, `imports=0`. |
| `npm run build` | **PASS** (exit 0) | Verified immediately after final code edit (`tsc && vite build`). |
| `npm test` | **PASS** (exit 0) | Verified immediately after final code edit (`tests/runAllTests.ts`, including Test Group 19 Stage 4.2 suite). |

---

## 2. Defects Discovered & Resolved During Live Verification

1. **PostgreSQL Parameter Type Deduction (`saasAuthService.ts`)**: `INSERT INTO platform_users (id, auth_subject, ...) VALUES ($1, $1, ...)` caused PostgreSQL error `inconsistent types deduced for parameter $1` because `id` is `UUID` and `auth_subject` is `TEXT`. Fixed by passing explicit `$1::uuid, $2::text` parameters. Re-verified with `npm run test:postgres` (exit 0).
2. **Stage 4.1 PG Cleanup Order (`tests/postgres/stage41IngestionTests.ts`)**: Because Stage 4.2 promotes approved Stage 4.1 `CUSTOMERS` rows into normalized `customers`, `customer_contacts`, and `source_provenance` tables referencing `organizations(id)`, the Stage 4.1 test teardown required deleting from Stage 4.2 child tables before `organizations`. Fixed and verified with `npm run test:postgres` (exit 0) and `0` leftover rows.
3. **Atomic Onboarding Duplicate Slug Guard (`saasAuthService.ts`)**: Added pre-check for duplicate `organizationSlug` before creating the `platform_users` row so failed onboarding never leaves an orphaned user.
4. **CSV Currency Quoting in Test Fixtures (`tests/stage42SaasTests.ts`)**: Quoted `"₹35,00,000"` in test CSV fixture so internal thousands commas parse cleanly as a single currency column.

---

## 3. Explicit Testing Limitations

- **Headless Browser E2E Tests**: Automated Playwright/Cypress browser E2E tests clicking through the React UI were **not** executed in this checkpoint. Frontend views were verified via strict TypeScript compilation (`tsc`), Vite production bundling (`vite build`), and backend API + frontend contract assertions in Test Groups 18 and 19.
- **Production Supabase Testing**: No live production database was contacted or tested (externally blocked pending read-only credentials).

# Next Stage Handover (Stage 3.7 -> Stage 3.8)

## 1. Current Branch and Checkpoint State

- **Branch:** `stage-2-foundation-stabilization`
- **Completed checkpoints:**
  - `fd41fe1`: Stage 3.4 PostgreSQL verification & Stage 3.5 readiness
  - `6edbbe3`: Stage 3.5 Organization, membership, RBAC, and TenantContext
  - `95df32a`: Stage 3.6 Tenant-aware repositories and direct PostgreSQL persistence
  - `508c389`: Stage 3.6 Closure (remediated legacy CRM endpoints, health/readiness, frontend workspace switcher)
  - Stage 3.7 Checkpoint: Committed on `stage-2-foundation-stabilization` (`git log -1` for exact hash)
- **Preserved untracked artifact:** `docs/stage-3.zip` (untouched).

## 2. What Stage 3.6 Closure & Stage 3.7 Delivered

- **Stage 3.6 Closure:** Migrated `reconfigure-type` (plus `/reconfigure`), `layout-analysis`/`approve`, `sync-official`, `healthService.ts`, and `readinessMiddleware` to direct PostgreSQL `TenantContext`/`PublicContext` paths when `POSTGRES_ENABLED=true`.
- **Stage 3.7 PostgreSQL RLS & Roles:**
  - `0004_postgresql_rls_policies.sql`: provisioned `nova_app` and `nova_worker` (`NOSUPERUSER`, `NOBYPASSRLS`), created fail-closed `app_current_organization_id()` and `app_current_tenant_mode()`, granted minimal table privileges (append-only `audit_logs`), and enabled + forced RLS across all 16 domain tables with separate `staff`/`system` and `public` policies.
  - Pool & transaction hardening (`pool.ts`, `health.ts`, `transaction.ts`, `config.ts`, `index.ts`): separated `DATABASE_URL` (migrations) from `DATABASE_APP_URL` (restricted runtime app pool), added `app.tenant_mode` transaction-local setting, and added `assertRestrictedApplicationRole()` enforcement.
  - Direct RLS penetration test suite (`tests/postgres/stage37RlsTests.ts`, `npm run test:rls`) passing under actual `nova_app` and `nova_worker` connections.

## 3. Exact Verification Results

- `npm run build`: Passed (`tsc && vite build`, 1814 modules, 1.99s).
- `npm test`: **102 passed, 0 failed** (Groups 0–16).
- `npm run test:postgres`: Passed (Stage 3.4 + 3.5 + 3.6 + 3.7 RLS suites).
- `npm run test:rls`: Passed (direct `nova_app` & `nova_worker` penetration tests A–J).
- `npm run postgres:status` & `npm run postgres:verify`: Passed (`0001`–`0004` applied, checksums match).

## 4. Exact Next Objective: Stage 3.8 — Production Schema Discovery, NOVA Data Migration & Controlled Cutover

1. Obtain least-privileged read-only catalog access (`pg_catalog`, `information_schema`, policies, roles, storage buckets) for the live production Supabase database.
2. Reconcile live production tables/columns/constraints against migrations `0001`–`0004` (`STAGE_3_4_CANONICAL_DATABASE_BASELINE.md` + `NOVA_DATA_MIGRATION_PLAN.md`) and author additive reconciliation migrations if production differs.
3. Take verified backups, provision NOVA as the initial organization + memberships, backfill `organization_id` across NOVA records with count/integrity reconciliation, enable production RLS with restricted app credentials, and decommission SQLite/async `supabaseSync.ts` writes.

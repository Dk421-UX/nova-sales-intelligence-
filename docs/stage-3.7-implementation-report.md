# Stage 3.7 — PostgreSQL RLS, Tenant Isolation and Security Verification Report

## Classification Key

- **IMPLEMENTED**: Schema, role, policy, or runtime code written and integrated.
- **TESTED**: Verified via automated tests against `nova-stage34-postgres-test` using restricted roles (`nova_app` / `nova_worker`).
- **DEFERRED**: Scoped to Stage 3.8 or later phases.
- **BLOCKED**: External production dependency unavailable.

---

## 1. PostgreSQL Role Architecture — IMPLEMENTED & TESTED

- Migration/operator role (`nova_test` in local test): owns all 25 tables in schema `public`, applies `0001`–`0004` via `acquireMigrationClient()` (`DATABASE_URL`).
- Restricted application role (`nova_app`): `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`, owns zero tables, granted minimal table privileges (`SELECT, INSERT, UPDATE, DELETE` on mutable tenant tables; `SELECT, INSERT` append-only on `audit_logs`, `project_versions`, `import_rows`; no access to `app_schema_migrations`).
- Restricted worker role (`nova_worker`): `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`, owns zero tables, granted scoped privileges on worker/import/inventory/audit tables.
- Application connection pool (`server/db/postgres/pool.ts`): prefers `DATABASE_APP_URL`, provides `verifyApplicationDatabaseRole()` and `assertRestrictedApplicationRole()`, and enforces restricted roles in `getPostgresHealth()` / `server/index.ts` when `POSTGRES_ENFORCE_RESTRICTED_ROLE=true` or `DATABASE_APP_URL` is configured.

## 2. Migration `0004_postgresql_rls_policies.sql` — IMPLEMENTED & TESTED

- Historical migrations `0001`, `0002`, and `0003` remain untouched with matching SHA-256 checksums.
- Fail-closed context helpers:
  - `app_current_organization_id()` validates UUID format and returns `NULL` when missing, empty, or malformed.
  - `app_current_tenant_mode()` validates `'staff' | 'public' | 'system'` and returns `NULL` otherwise.
- `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` enabled on all 16 organization-owned domain tables:
  `projects`, `project_versions`, `project_media`, `project_sources`, `layouts`, `buildings`, `floors`, `properties`, `property_geometry`, `data_conflicts`, `imports`, `import_rows`, `draft_changes`, `audit_logs`, `enquiries`, `official_content_cache`.
- Policy matrix:
  - **Staff/system isolation (`FOR ALL` / `SELECT`+`INSERT` on `audit_logs`):** requires `app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id()` in both `USING` and `WITH CHECK`.
  - **Public workspace isolation:** `SELECT` only for `app_current_tenant_mode() = 'public' AND organization_id = app_current_organization_id()` on published projects (`is_published = true`), published active layouts (`status = 'PUBLISHED' AND is_active = true`), published non-archived non-superseded properties, buildings, floors, geometry, published media, sources, and active official content cache; `INSERT`-only on `enquiries` (no public `SELECT`); zero public policies on `project_versions`, `data_conflicts`, `imports`, `import_rows`, `draft_changes`, and `audit_logs`.

## 3. Transaction & Connection Pool Integration — IMPLEMENTED & TESTED

- `server/db/postgres/transaction.ts` sets `app.organization_id`, `app.tenant_mode`, `app.request_id`, `app.user_id`, and `app.membership_id` via parameterized `SELECT set_config($1, $2, true)` (`is_local = true`).
- `COMMIT` and `ROLLBACK` reset all transaction-local settings automatically; pooled connections reused without setting context see `app.organization_id = NULL` and 0 domain rows.

## 4. Direct RLS Penetration Test Results (`tests/postgres/stage37RlsTests.ts`) — TESTED

Executed under actual restricted roles (`nova_app` and `nova_worker`):

- **Test A (`SELECT` isolation without `WHERE organization_id`):** Passed for Org A and Org B.
- **Test B (`INSERT` isolation):** Passed (cross-org `INSERT` rejected with SQLSTATE `42501`).
- **Test C (`UPDATE` isolation):** Passed (cross-org `UPDATE` affected 0 rows; reassigning `organization_id` rejected with `42501`).
- **Test D (`DELETE` isolation & append-only `audit_logs`):** Passed (cross-org `DELETE` affected 0 rows; `nova_app` `UPDATE`/`DELETE` on `audit_logs` rejected with `42501`).
- **Test E (Missing context):** Passed (0 rows returned across all 16 tables; `INSERT` rejected with `42501`; `UPDATE`/`DELETE` affected 0 rows).
- **Test F (Invalid context):** Passed (malformed UUID and invalid `app.tenant_mode` returned 0 rows).
- **Test G (Pool reuse after commit & rollback):** Passed (reused pool clients retained zero context and returned 0 rows).
- **Test H (Role bypass & `nova_worker`):** Passed (`ALTER TABLE ... DISABLE ROW LEVEL SECURITY`, `DROP POLICY`, `CREATE TABLE`, and `SELECT app_schema_migrations` all rejected with `42501`; `nova_worker` enforces `system` RLS).
- **Test I (Public access under RLS):** Passed (hides unpublished projects, drafts, and internal tables; rejects public `UPDATE`/`DELETE` with 0 rows and cross-org `enquiries` `INSERT` with `42501`).
- **Test J (Cross-table joins & HTTP stack under `nova_app`):** Passed (`projects<->properties`, `buildings<->floors`, `imports<->import_rows`, `property_geometry<->layouts`, and Express `/api/crm`, `/api/public`, `/api/ai` under `nova_app`).

## 5. Remaining Limitations & Production Dependencies

- **Legacy compatibility (SAFE/DEFERRED):** Non-PostgreSQL SQLite paths remain only when `POSTGRES_ENABLED` is `false`.
- **Browser E2E automation (DEFERRED):** Frontend verified via TypeScript build, Vite bundle, static/contract assertions, and mocked `localStorage`/`fetch` runtime checks; Playwright/browser E2E is not configured in this repository.
- **Production readiness (BLOCKED on Stage 3.8 external discovery):** Production Supabase catalog discovery, schema reconciliation, role provisioning, and NOVA data migration remain blocked on read-only production catalog access.

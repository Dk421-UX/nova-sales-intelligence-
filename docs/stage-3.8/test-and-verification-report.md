# Stage 3.8 — Test & Verification Report

**Test Date:** 2026-12-08  
**PostgreSQL Test Container:** `nova-stage34-postgres-test` (`127.0.0.1:5433`, DB `nova_stage34_test`)  
**Existing Container Touched:** None (`nb-local-postgres` untouched)

---

## 1. Summary of Verified Commands

| Check | Command | Scope | Result |
|---|---|---|---|
| Production build | `npm run build` | `tsc` + Vite production bundle (1,814 modules transformed) | **PASS** (exit 0) |
| Unit & Contract Test Suite | `npm test` (`tests/runAllTests.ts`) | Test Groups 0–17 (Security, Seed, Health, Property, Drafts, Excel, AI, Layouts, Official Content, Freshness, Branding, Status Filters, Stage 3.5 RBAC, Stage 3.6 Workspace API, **Stage 3.8 Env Validation**) | **PASS — 105 PASSED, 0 FAILED** |
| Migration Status | `npm run postgres:status` | Migrations `0001`–`0004` on `nova_stage34_test` | **PASS** — all 4 `applied = true`, `checksumMatches = true` |
| Migration Checksums | `npm run postgres:verify` | SHA-256 verification of historical SQL migrations | **PASS** — `PostgreSQL migration verification passed.` |
| PostgreSQL Integration Suite | `npm run test:postgres` (`tests/postgres/run.ts`) | Infrastructure, transactions, rollback, concurrent/failing migrations, Stage 3.5, Stage 3.6, Stage 3.7, and **Stage 3.8 synthetic SQLite-to-PostgreSQL migration suite** | **PASS** (exit 0) |
| Dedicated RLS Penetration Suite | `npm run test:rls` (`tests/postgres/runRls.ts`) | `nova_app` restricted role, SELECT/INSERT/UPDATE/DELETE policies, missing/invalid context, pool reuse, role bypass prevention, public mode, cross-table joins, HTTP stack | **PASS** (exit 0) |
| Real NOVA Dry-Run | `npm run postgres:nova-migrate -- --dry-run` | Read-only simulation against `nova_explorer.db` -> `nova_stage34_test` | **PASS** (0 PG writes; anomalies & 1 orphaned version reported) |
| Post-Test DB Cleanliness Check | `psql` count query on `nova_stage34_test` | `organizations`, `projects`, `properties`, `platform_users` | **PASS** — `orgs: 0, projects: 0, properties: 0, users: 0` |

---

## 2. Stage 3.8 Specific Verification Details

### A. Unit Contracts (Test Group 17 in `tests/runAllTests.ts`)
Verified [`validateEnvironment`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/utils/envValidator.ts#L20-L87):
- Production `POSTGRES_ENABLED=true` with `DATABASE_APP_URL`, `DATABASE_SSL=true`, 32+ char `JWT_SECRET`, and `CORS_ALLOWED_ORIGINS` validates cleanly without requiring Supabase REST keys (`databaseProvider = 'postgresql'`, `isValid = true`).
- Production `POSTGRES_ENABLED=true` rejects `DATABASE_SSL=false`.
- Production `POSTGRES_ENABLED=true` rejects un-enforced non-restricted DB configuration when neither `DATABASE_APP_URL` nor `POSTGRES_ENFORCE_RESTRICTED_ROLE=true` is set.

### B. Synthetic SQLite -> PostgreSQL Migration Tests (`tests/postgres/stage38MigrationTests.ts`)
Verified against `nova_stage34_test`:
1. **Dry-run non-mutation:** Reports counts, anomalies (`auditLogsWithNullProject: 1`, `propertiesMissingArea: 1`), and quarantined orphan records (`2`) without inserting organization or domain rows into PostgreSQL.
2. **Apply + Tenant/RBAC mapping:** Migrates synthetic `ADMIN` and `CRM_STAFF` users into `platform_users` (`auth_subject = legacyUserId`) + `organization_memberships` + `membership_roles` (`ADMIN`+`OWNER`, `INVENTORY_EDITOR`) and verifies `resolveTenantContextForSubject` works immediately.
3. **Orphan & Edge-Case Handling:** Quarantines missing-project property and missing-import `import_rows` cleanly without aborting transaction; preserves `properties` missing `area_sqft` and `audit_logs` with `project_id = NULL`.
4. **Restricted `nova_app` RLS Verification:** Executes `SET LOCAL ROLE nova_app` read checks proving Org A sees its 2 migrated projects (`crossTenantProjectsVisibleToOtherOrg: 0`) and Org B sees only Org B's private project.
5. **Idempotence:** Re-running `--apply` inserts `0` duplicates and preserves exact target counts.

### C. Real `nova_explorer.db` Dry-Run Result (`scripts/postgres/nova-migrate.ts --dry-run`)
Verified read-only classification across `nova_explorer.db`:
- `users`: 2 source / 2 eligible
- `projects`: 12 source / 12 eligible
- `project_versions`: 14 source / 13 eligible / **1 quarantined** (`ver_kng_1` missing referenced project `proj_kng_pudur_opt3`)
- `layouts`: 12 source / 12 eligible
- `buildings`: 2 source / 2 eligible
- `floors`: 8 source / 8 eligible
- `properties`: 287 source / 287 eligible (1 preserved with `area_sqft` NULL/missing; flagged in warnings)
- `imports`: 19 source / 19 eligible
- `import_rows`: 959 source / 959 eligible
- `audit_logs`: 537 source / 537 eligible (**425 have `project_id IS NULL`** and will be scoped directly by `organization_id`)

---

## 3. Items NOT Executed (Externally Blocked / Gated)

- Live production catalog discovery (`DATABASE_URL` / read-only `pg_catalog` credentials unavailable) -> **BLOCKED**
- Production `pg_dump` / Supabase PITR confirmation -> **NOT STARTED**
- Production DDL rollout, NOVA production data backfill, or production traffic cutover -> **NOT EXECUTED (0 production writes performed)**

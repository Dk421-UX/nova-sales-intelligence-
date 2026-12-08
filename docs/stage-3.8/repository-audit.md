# Stage 3.8 — Repository, Environment & Source Data Audit

**Stage:** Stage 3.8 — Production Schema Discovery, NOVA Data Migration & Controlled Cutover  
**Audit Date:** 2026-12-08  
**Branch:** `stage-2-foundation-stabilization`

---

## 1. Repository State Verified

Key baseline commits on `stage-2-foundation-stabilization`:

| Commit | Stage Summary |
|---|---|
| `fd41fe1` | Stage 3.4 PostgreSQL infrastructure & integration baseline |
| `6edbbe3` | Stage 3.5 Organizations, memberships, RBAC & `TenantContext` |
| `95df32a` | Stage 3.6 Tenant-aware PostgreSQL repositories & persistence |
| `508c389` | Stage 3.6 closure (legacy API compatibility, AI/draft tenant safety) |
| `2e6a6f7` | Stage 3.7 PostgreSQL RLS (`0004_postgresql_rls_policies.sql`), `nova_app`, `nova_worker`, penetration tests |

### Migration Files Present (`server/db/postgres/migrations/`)

1. `0001_postgres_infrastructure_only.sql` — infrastructure baseline & `postgres_schema_migrations` tracking table.
2. `0002_organizations_memberships_rbac.sql` — `platform_users`, `organizations`, `organization_settings`, `organization_memberships`, `permissions` (13 seeded permissions), `organization_roles`, `role_permissions`, `membership_roles`.
3. `0003_tenant_domain_schema.sql` — 16 organization-owned domain tables with `organization_id` and composite tenant foreign keys.
4. `0004_postgresql_rls_policies.sql` — restricted roles (`nova_app`, `nova_worker`), fail-closed context functions (`app_current_organization_id()`, `app_current_tenant_mode()`), and `ENABLE` + `FORCE ROW LEVEL SECURITY` on all 16 domain tables.

---

## 2. Deployment & Configuration Audit

- **Deployment Topology (`vercel.json`, `api/index.ts`):** Rewrites `/api/(.*)` and `/uploads/(.*)` to Serverless entrypoint `api/index.ts`, which re-exports the Express application from `server/index.ts`.
- **Supabase Client (`server/db/supabaseClient.ts`):** Exposes `getSupabase()`, `getSupabaseAdmin()`, and `isSupabaseConfigured()` using `SUPABASE_URL`, anon/publishable, and service-role/secret keys.
- **Environment Key Audit (`.env` — key names only, values redacted):**
  - Present: `PORT`, `NODE_ENV`, `JWT_SECRET`, `JWT_EXPIRES_IN`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`, `GROQ_API_KEY`, `GROQ_API_URL`, `GROQ_MODEL`, `NOVA_OFFICIAL_WEBSITE_URL`.
  - Missing for direct PostgreSQL & catalog discovery: `DATABASE_URL`, `DATABASE_APP_URL`, `POSTGRES_ENABLED`, `DATABASE_SSL`, `POSTGRES_ENFORCE_RESTRICTED_ROLE`, read-only `pg_catalog` inspection credentials, and Supabase Management API access token.

### Configuration Gap Remediated in Stage 3.8

- Updated [`validateEnvironment`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/utils/envValidator.ts#L20-L87) so production mode with `POSTGRES_ENABLED=true`:
  - Accepts direct PostgreSQL credentials (`DATABASE_APP_URL` / `DATABASE_URL`) without falsely demanding Supabase REST keys.
  - Enforces `DATABASE_SSL=true`.
  - Enforces restricted role protection (`DATABASE_APP_URL` or `POSTGRES_ENFORCE_RESTRICTED_ROLE=true`).
  - Enforces `JWT_SECRET` >= 32 chars and non-empty `CORS_ALLOWED_ORIGINS`.
- Updated [`.env.example`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/.env.example) and [`.env.production.example`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/.env.production.example) to document direct multi-tenant PostgreSQL variables and `PUBLIC_DEFAULT_ORGANIZATION_SLUG`.

---

## 3. Local NOVA SQLite Source Data Inventory (`nova_explorer.db`)

Aggregate-only inspection of `nova_explorer.db` (zero PII retrieved or stored):

| Table | Row Count | Notes / Data Quality Findings |
|---|---|---|
| `users` | 2 | Legacy staff/admin users (`ADMIN`, `CRM_STAFF`) |
| `projects` | 12 | All canonical NOVA projects |
| `project_versions` | 14 | 13 eligible; **1 orphaned row (`ver_kng_1`) references removed `proj_kng_pudur_opt3`** (cleaned by SQLite migration `009`) |
| `layouts` | 12 | Spatial layout definitions |
| `buildings` | 2 | Apartment buildings |
| `floors` | 8 | Apartment floors |
| `properties` | 287 | Includes 1 row with missing `area_sqft`; 0 superseded; 0 archived; 0 active duplicates |
| `imports` | 19 | All have non-null `detected_project_id` |
| `import_rows` | 959 | All linked cleanly (`orphanImportRows = 0`) |
| `audit_logs` | 537 | **425 rows have `project_id IS NULL`** (organization/system-level events) |
| `schema_migrations` | 7 | SQLite migration history |
| `data_conflicts` | 0 | Clean |
| `draft_changes` | 0 | Clean |
| `enquiries` | 0 | Clean |
| `official_content_cache` | 0 | Clean |
| `project_media` | 0 | Clean |
| `project_sources` | 0 | Clean |
| `property_geometry` | 0 | Clean |

### Referential Integrity Summary

- `orphanProperties`: `0`
- `orphanProjectVersions`: `1` (`ver_kng_1` -> `proj_kng_pudur_opt3`, automatically quarantined by `novaMigrationTool.ts`)
- `orphanLayouts`: `0`
- `orphanFloors`: `0`
- `orphanImportRows`: `0`
- `importsNullProject`: `0`
- `auditsNullProject`: `425` (critical migration design requirement: `audit_logs.organization_id` must be assigned directly from the target organization, never inferred via `project_id`)
- `propertiesMissingArea`: `1` (must be preserved during migration since `properties.area_sqft` is nullable in `0003_tenant_domain_schema.sql` and flagged for CRM remediation)

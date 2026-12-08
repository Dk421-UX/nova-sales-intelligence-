# Stage 3.6 — Repository and Architecture Audit

## 1. Current persistence architecture

- **Legacy request-time store:** `server/db/database.ts` (`getDb()`) opens synchronous `better-sqlite3` (`nova_explorer.db` or `process.env.DB_PATH`) initialized from `server/db/schema.sql` and migrated via `server/db/migrations.ts`.
- **Startup hydration & async write-through:** When `SUPABASE_URL` and keys are present, `server/index.ts` invokes `initAndSyncFromSupabase()` (`server/db/supabaseSync.ts`) to hydrate 17 tables into SQLite, and services fire-and-forget `syncEntityToSupabase()`, `syncBatchToSupabase()`, or `deleteEntityFromSupabase()` after local SQLite writes.
- **Stage 3.5 PostgreSQL foundation:** `server/db/postgres/` (`pool.ts`, `transaction.ts`, `migrationRunner.ts`, `health.ts`) and `server/services/tenant/` already provide opt-in PostgreSQL pooling (`POSTGRES_ENABLED=true`), `withTenantTransaction`, `TenantContext`, RBAC, and `/api/organizations` routes (`server/routes/organizationApi.ts`).

## 2. Existing database tables & schema inconsistencies

### SQLite (`server/db/schema.sql`) — 16 tables
`users`, `projects`, `project_versions`, `project_media`, `layouts`, `buildings`, `floors`, `properties`, `property_geometry`, `data_conflicts`, `imports`, `import_rows`, `draft_changes`, `audit_logs`, `enquiries`, `official_content_cache`, `project_sources`. (17 tables total.)

### PostgreSQL (`0001` + `0002`) — 9 tables
`app_schema_migrations`, `platform_users`, `organizations`, `organization_settings`, `organization_memberships`, `permissions`, `organization_roles`, `role_permissions`, `membership_roles`.

### Schema inconsistencies identified
- `data_conflicts` and `draft_changes` exist in SQLite `schema.sql` and are actively used by `excelService.ts`, while `supabase_canonical_schema.sql` omits both tables.
- `enquiries` uses `customer_name`, `customer_phone`, `customer_email` in SQLite vs `name`, `phone`, `email` in `supabase_canonical_schema.sql`.
- `official_content_cache` uses `project_id`, `source_url`, `title`, `description`, `amenities`, `media_urls` in SQLite vs `cache_key`, `content_type`, `content_data`, `expires_at` in `supabase_canonical_schema.sql`.
- `project_media` has `mime_type`, `file_size_bytes` in SQLite vs `source_type`, `source_url`, `is_verified`, `is_published`, `uploaded_by` in `supabase_canonical_schema.sql`.
- Production Supabase catalog remains undiscovered; Stage 3.6 PostgreSQL domain migrations apply only to the canonical test/local PostgreSQL database until Stage 3.8 reconciliation.

## 3. Organization ownership mapping

| Table | Ownership | Key Strategy |
|---|---|---|
| `projects` | Organization-owned | `organization_id` NOT NULL, `UNIQUE (organization_id, id)`, `UNIQUE (organization_id, slug)` |
| `project_versions`, `project_media`, `project_sources`, `layouts`, `buildings`, `data_conflicts` | Organization-owned (project children) | `organization_id` NOT NULL + composite FK `(organization_id, project_id) -> projects(organization_id, id)` |
| `floors` | Organization-owned (building child) | `organization_id` NOT NULL + composite FK `(organization_id, building_id) -> buildings(organization_id, id)` |
| `properties` | Organization-owned | `organization_id` NOT NULL + composite FKs to `projects`, `buildings`, `floors` + tenant-scoped active partial unique index |
| `property_geometry` | Organization-owned | `organization_id` NOT NULL + composite FKs to `properties(organization_id, id)` and `layouts(organization_id, id)` |
| `imports`, `import_rows` | Organization-owned | `organization_id` NOT NULL + composite FKs to `projects` and `imports(organization_id, id)` |
| `draft_changes` | Organization-owned | `organization_id` NOT NULL + composite FKs to `projects` and `properties` |
| `audit_logs` | Organization-owned | `organization_id` NOT NULL + `membership_id` + `actor_user_id` + optional `(organization_id, project_id)` |
| `enquiries` | Organization-owned | `organization_id` NOT NULL + composite FKs to `projects` and `properties` |
| `official_content_cache` | Organization-owned | `organization_id` NOT NULL + optional composite FK to `projects` |

## 4. Services requiring modification

- **Core CRM & inventory services:** `projectService.ts`, `propertyService.ts`, `publishService.ts`, `excelService.ts`, `auditService.ts` — migrate to tenant-aware PostgreSQL repositories via `withTenantTransaction` when PostgreSQL is enabled, while preserving legacy SQLite compatibility mode when `POSTGRES_ENABLED` is not enabled so existing Stage 2/3 SQLite regression tests remain green.
- **Supporting services:** `officialWebsiteService.ts` (cache scoped by `organizationId`), `layoutAnalysisService.ts` (project-owned analysis lookups), `healthService.ts` (report PostgreSQL health when enabled), `storageService.ts` (tenant-prefixed storage paths when organization context is present).
- **AI services (`server/services/ai/retrievalLayer.ts`, `tools.ts`):** Currently query global SQLite; must accept `PublicContext` / `TenantContext` when routing through PostgreSQL public/staff workspaces.

## 5. APIs requiring modification

- `server/routes/crmApi.ts`: Integrate `resolveTenantContext` + `requirePermission(...)` for organization-scoped staff routes when `X-Organization-Id` / `X-Organization-Slug` or PostgreSQL tenant mode is active, dispatching to tenant-aware PostgreSQL services/repositories.
- `server/routes/publicApi.ts`: Resolve published organization workspace via `X-Organization-Slug` / `organizationSlug` / configured public workspace slug (`public_catalog_enabled = true` and `status = 'ACTIVE'`) into a `PublicContext`, ensuring unpublished or other-tenant inventory is never exposed.
- `server/routes/aiApi.ts`: Accept optional workspace slug/organization context and scope AI retrieval accordingly.

## 6. Frontend components requiring modification

- `src/types/models.ts`: Add `OrganizationSummary`, `TenantContextSummary`, and `User` workspace types.
- `src/services/api.ts`: Add organization/workspace APIs (`getOrganizations`, `createOrganization`, `getOrganizationDetails`), store active organization ID/slug, attach `X-Organization-Id` header on CRM calls and `X-Organization-Slug` where applicable, and propagate HTTP `401`/`403` status codes cleanly.
- `src/App.tsx`: Clear organization-scoped state on logout and workspace switch.
- `src/views/CrmDashboardView.tsx`: Add workspace/organization selector in the CRM header, handle `403` permission errors gracefully without crashing, refresh projects/inventory/drafts/audit logs on workspace switch, and clear stale data before loading the new workspace.

## 7. Risks and migration dependencies

- **Dual-mode compatibility:** `npm test` (`tests/runAllTests.ts`) runs without `POSTGRES_ENABLED=true` and tests synchronous SQLite service signatures directly; preserving synchronous SQLite adapters for non-Postgres test/local mode while routing PostgreSQL mode through async `TenantContext`-enforced repositories avoids breaking existing tests while making PostgreSQL the canonical multi-tenant engine.
- **Production catalog discovery:** Still unresolved externally; migration `0003` targets the canonical local/test PostgreSQL database and prepares for Stage 3.7 RLS without touching production Supabase.

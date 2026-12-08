# Stage 3.6 — Implementation and Security Review Report

## Classification Key

- **IMPLEMENTED**: Code/schema written and integrated.
- **TESTED**: Executed and verified in automated tests against `nova-stage34-postgres-test` or `npm test`.
- **PARTIALLY IMPLEMENTED**: Core path implemented; remaining legacy/supporting path retained for staged transition.
- **NOT IMPLEMENTED / DEFERRED TO A LATER STAGE**: Explicitly scoped to Stage 3.7, Stage 3.8, or Phase 3+.
- **BLOCKED**: External dependency unavailable.

---

## 1. Original architecture findings

- Detailed in `docs/stage-3.6-audit.md`.
- Legacy persistence used SQLite (`server/db/database.ts`) for request-time reads/writes, `server/db/supabaseSync.ts` for startup hydration and fire-and-forget async upserts, and global `requireRole` checks without `organization_id`.
- Schema discrepancies existed between SQLite `schema.sql` (`data_conflicts`, `draft_changes`, `enquiries` columns) and `supabase_canonical_schema.sql`.

## 2. Schema and migration changes — IMPLEMENTED & TESTED

- Added `server/db/postgres/migrations/0003_tenant_domain_schema.sql` (migrations `0001` and `0002` unmodified).
- Created 16 organization-owned PostgreSQL tables: `projects`, `project_versions`, `project_media`, `project_sources`, `layouts`, `buildings`, `floors`, `properties`, `property_geometry`, `data_conflicts`, `imports`, `import_rows`, `draft_changes`, `audit_logs`, `enquiries`, `official_content_cache`.
- Enforced `organization_id UUID NOT NULL`, `UNIQUE (organization_id, id)` parent keys, `UNIQUE (organization_id, slug)` on `projects`, tenant-scoped active property partial unique index, composite foreign keys across all parent/child relations, and tenant-first indexes.

## 3. Repository architecture — IMPLEMENTED & TESTED

- Created `server/repositories/`:
  - `types.ts`: `PublicContext`, `ScopeContext`, `assertScopeContext`, `assertStaffContext`, `runScopedRead`, `runScopedWrite` (fail-closed if `TenantContext` / `PublicContext` is missing or invalid).
  - `projectRepository.ts`, `propertyRepository.ts`, `publishRepository.ts`, `importRepository.ts`, `auditRepository.ts`, `enquiryRepository.ts`, `contentCacheRepository.ts`, `publicWorkspaceRepository.ts`, `index.ts`.
- All queries are parameterized, scoped by `ctx.organizationId`, and executed inside `withTenantTransaction` (staff) or read-only/write `withPostgresTransaction` with `app.organization_id` set via `set_config(..., true)`.

## 4. Backend services migrated — IMPLEMENTED & TESTED (PARTIALLY IMPLEMENTED for legacy compatibility)

- Created `server/services/tenantDomainService.ts` (**IMPLEMENTED & TESTED**): projects, project health, versions, layouts, buildings, properties, geometry, draft staging/publishing, Excel import preview/apply, audit logs, enquiries, official content cache, and tenant-keyed property query cache (`${organizationId}:...`).
- Updated `server/services/storageService.ts` (**IMPLEMENTED**): `uploadLayoutToStorage` accepts optional `organizationId` to prefix storage keys as `org/<organizationId>/<projectId>/...`.
- Legacy SQLite services (`projectService.ts`, `propertyService.ts`, `publishService.ts`, `excelService.ts`, `auditService.ts`) remain intact for non-Postgres local compatibility (`POSTGRES_ENABLED !== 'true'`).

## 5. APIs migrated — IMPLEMENTED & TESTED

- `server/routes/crmApi.ts` (**IMPLEMENTED & TESTED**): Added `withCrmTenant(permission, legacyRoles)` using `resolveTenantContext` + `requirePermission` when `isPostgresEnabled()` is true, dispatching all project, layout, property, draft/publish, Excel import, audit, and inventory-clear routes to `tenantDomainService`. `GET /auth/me` also returns active `organizations`.
- `server/routes/publicApi.ts` (**IMPLEMENTED & TESTED**): Added `resolvePublicWorkspace` (`X-Organization-Slug`, query param, or single configured public workspace) creating `PublicContext` and routing public project, layout, building, property, comparison, branding, official content, and enquiry endpoints through `tenantDomainService`.
- `server/routes/aiApi.ts` (**IMPLEMENTED & TESTED**): When `isPostgresEnabled()`, resolves `PublicContext` and returns workspace-scoped published catalog data instead of querying global SQLite.

## 6. Frontend changes — IMPLEMENTED & TESTED (Contracts)

- `src/types/models.ts`: Added `OrganizationSummary`, `TenantContextSummary`, and `User.organizations`.
- `src/services/api.ts`: Added workspace state helpers (`getActiveOrganizationId`, `setActiveOrganizationId`, `setPublicWorkspaceSlug`, `clearWorkspaceState`), `/organizations` methods, `X-Organization-Id` on CRM requests, `X-Organization-Slug` on public/AI requests, and HTTP `status`/`code` error propagation.
- `src/App.tsx`: Clears workspace state on logout.
- `src/views/CrmDashboardView.tsx`: Added workspace organization selector, `handleOrganizationChange` clearing all stale org-scoped state before loading the new workspace, and `401`/`403` handling.

## 7. Testing performed — TESTED

- `npm run build`: Passed (`tsc && vite build`, 1814 modules, 1.71s).
- `npm test`: **98 passed, 0 failed** (Groups 0–14 regression + Group 15 Stage 3.5 RBAC/TenantContext + Group 16 Stage 3.6 frontend workspace contracts; existing AI test logged DNS failure `ENOTFOUND api.groq.com` and passed via deterministic fallback).
- `npm run test:postgres` (against `nova-stage34-postgres-test`): Passed (Stage 3.4 + Stage 3.5 + Stage 3.6 two-organization repository, service, composite FK `23503`, draft/public isolation, CRM/public/AI HTTP integration, and Excel import isolation tests).
- `npm run postgres:status` & `npm run postgres:verify`: Passed (`0001`, `0002`, `0003` applied, checksums match).
- Database safety (`psql`): Confirmed `0` leftover synthetic rows (`orgs: 0`, `projects: 0`, `properties: 0`, `audits: 0`).

## 8. Security verification

- **TenantContext propagation & fail-closed checks:** Verified `null`/invalid contexts throw `TENANT_CONTEXT_REQUIRED` / `INVALID_TENANT_CONTEXT`.
- **Cross-tenant isolation:** Verified Org A cannot read, update, delete, import-apply, or submit enquiries against Org B records; DB composite FK rejects cross-tenant attachments (`23503`).
- **Public endpoint isolation:** Verified `PublicContext` forces `is_published = true`, suppresses `draft_status`, and rejects cross-tenant project enquiries (`404`).
- **Cache & storage isolation:** `tenantPropertyCache` keys include `organizationId`; `storageService` prefixes uploads with `org/<organizationId>/...`.
- **Transaction & pool safety:** `withTenantTransaction` uses parameterized `set_config(..., true)` and rolls back cleanly on errors.
- **Unresolved security layers (by design):** PostgreSQL RLS (`Stage 3.7`) and non-bypass application DB roles (`Stage 3.7`) are not yet active; legacy SQLite paths remain active only when `POSTGRES_ENABLED` is not `true`.

## 9. Remaining legacy persistence paths — PARTIALLY IMPLEMENTED

- `server/services/projectService.ts`, `propertyService.ts`, `publishService.ts`, `excelService.ts`, `auditService.ts`, `layoutAnalysisService.ts`, `officialWebsiteService.ts`, `healthService.ts`, and `server/services/ai/retrievalLayer.ts` still contain SQLite `getDb()` and `supabaseSync.ts` paths used when `POSTGRES_ENABLED` is `false`.
- `reconfigure-type`, `layout-analysis/approve`, and `sync-official` in `crmApi.ts` still invoke legacy SQLite helpers when called.

## 10. Known limitations & 11. Production dependencies

- **DEFERRED TO STAGE 3.7:** PostgreSQL Row-Level Security (`ENABLE` / `FORCE ROW LEVEL SECURITY`), non-bypass `nova_app` / `nova_worker` roles, and RLS penetration tests.
- **BLOCKED (external dependency):** Production Supabase catalog discovery (`pg_catalog` / `information_schema` / RLS / storage policies) remains unavailable; Stage 3.8 NOVA backfill and production cutover cannot proceed until discovery and reconciliation are completed.

## 12. Exact Stage 3.7 readiness

**READY FOR STAGE 3.7** — All domain tables carry `organization_id NOT NULL`, repositories use `withTenantTransaction` setting `app.organization_id`, and two-organization isolation tests pass. Stage 3.7 can immediately implement PostgreSQL RLS policies, non-bypass roles, and direct database-level isolation tests.

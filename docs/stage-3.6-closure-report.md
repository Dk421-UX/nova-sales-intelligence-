# Stage 3.6 — Closure Report

## Status: CLOSED

All remaining legacy CRM endpoints and persistence paths were audited and remediated so that when `POSTGRES_ENABLED=true`, no CRM, public, AI, or health endpoint silently falls back to SQLite or bypasses `TenantContext` / `PublicContext`.

## 1. Legacy CRM Endpoints Remediated

| Endpoint | Prior behavior in Postgres mode | Remediated behavior (TESTED) |
|---|---|---|
| `POST /api/crm/projects/:id/reconfigure-type` & `/reconfigure` | Verified `TenantContext`, then mutated SQLite (`getDb()`) + async Supabase sync | Routed via `tenantDomainService.reconfigureProjectType(req.tenantContext, ...)` inside `withTenantTransaction` (updates `projects`, creates `project_versions`, supersedes `PLOT` inventory when switching to `APARTMENT`, writes `audit_logs`) |
| `GET` / `POST /api/crm/projects/:id/layout-analysis` & `/approve` | Read/wrote SQLite `layouts.reference_stats` via `layoutAnalysisService` | Routed via `tenantDomainService.getLayoutAnalysis` & `approveLayoutAnalysis(req.tenantContext, ...)` in PostgreSQL (also remediated `GET /api/public/projects/:slug/layout-analysis`) |
| `POST /api/crm/projects/:slug/sync-official` | Queried global SQLite `projects.slug` and wrote SQLite `official_content_cache` / `project_sources` | Routed via `tenantDomainService.syncOfficialProjectContent(req.tenantContext, ...)` scoped by `(organization_id, slug)` inside `withTenantTransaction` |

Also fixed:
- `POST /api/crm/excel/preview` error fallback no longer calls SQLite `inspectSheetStructure(..., projectId)` in PostgreSQL mode.
- `tenantDomainService.clearProjectInventory` now accepts `CLEAR <PROJECT NAME> INVENTORY` matching `CrmDashboardView.tsx`.

## 2. Classification of Remaining Persistence Paths

| Module / Path | Classification | Details |
|---|---|---|
| `server/services/projectService.ts`, `propertyService.ts`, `publishService.ts`, `excelService.ts`, `auditService.ts` | **Safe legacy compatibility** | Reachable only when `POSTGRES_ENABLED` is `false`; bypassed in PostgreSQL mode (`crmApi.ts` / `publicApi.ts`). |
| `server/services/layoutAnalysisService.ts`, `officialWebsiteService.ts` | **Safe legacy compatibility** | SQLite methods bypassed in PostgreSQL mode; tenant-scoped equivalents added in `projectRepository.ts` + `tenantDomainService.ts`. |
| `server/services/healthService.ts` | **Migrated (IMPLEMENTED)** | Checks `getPostgresHealth()` when `isPostgresEnabled()` is true instead of querying SQLite. |
| `server/index.ts` (`readinessMiddleware`) | **Migrated (IMPLEMENTED)** | Uses `getPostgresHealth()` when `isPostgresEnabled()` is true rather than waiting on SQLite hydration. |
| `server/services/ai/retrievalLayer.ts`, `tools.ts` | **Safe legacy compatibility** | Bypassed in `aiApi.ts` when `isPostgresEnabled()` is true (`publicWorkspaceRepository` + `tenantDomainService`). |
| `POST /api/crm/auth/login` | **Safe legacy compatibility** | Credential authentication only against `users`; grants zero tenant authorization without live PostgreSQL `resolveTenantContext`. |
| `server/db/supabaseSync.ts` | **Deferred (Stage 3.8)** | Never invoked when `POSTGRES_ENABLED=true`. |

## 3. Frontend Closure Verification

- `src/views/CrmDashboardView.tsx`: Workspace selector is rendered both in the main header and in the empty/permission-error fallback card (`!currentProject`), clearing all org-scoped state on `handleOrganizationChange` and displaying `403` errors cleanly.
- `src/services/api.ts`: Runtime unit tests (`tests/runAllTests.ts` Group 16) verified `X-Organization-Id` on CRM requests, `X-Organization-Slug` on public requests, `403` + `code` propagation, and `clearWorkspaceState()` clearing token and active org ID.

## 4. Verification Results

- `npm run build`: **Passed** (`tsc && vite build`, 1814 modules, 3.55s).
- `npm test`: **102 passed, 0 failed**.
- `npm run test:postgres`: **Passed** (includes cross-tenant & own-tenant HTTP tests for `reconfigure-type`, `layout-analysis/approve`, and `sync-official`).

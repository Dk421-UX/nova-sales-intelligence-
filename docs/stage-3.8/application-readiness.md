# Stage 3.8 — Application Cutover Readiness Assessment

**Verdict:** Multi-tenant PostgreSQL persistence, auth/RBAC, and production environment validation are implemented and verified locally; production storage (`uploads/`) persistence on Serverless requires durable object storage planning prior to multi-tenant scaling.

---

## 1. Subsystem Readiness Matrix

| Subsystem | Multi-Tenant PG Implementation | Local / CI Verification | Production Notes |
|---|---|---|---|
| Env Validation (`server/utils/envValidator.ts`) | Supports `POSTGRES_ENABLED=true`, `DATABASE_APP_URL`, `DATABASE_SSL=true`, `POSTGRES_ENFORCE_RESTRICTED_ROLE=true` | Verified in `tests/runAllTests.ts` Test Group 17 | Ready |
| Auth & `TenantContext` (`server/middleware/auth.ts`, `server/services/tenant/`) | Resolves `authSubject = req.user.id` + active `organization_memberships` + frozen permissions | Verified in Group 15 + `stage35Tests.ts` | Legacy migrated users preserve `users.id` as `auth_subject` |
| CRM & Domain Routes (`crmApi.ts`, `publicApi.ts`, `aiApi.ts`, `organizationApi.ts`) | Tenant-scoped via `tenantDomainService` & 5 Postgres repositories when `isPostgresEnabled()` | Verified in `stage36Tests.ts` & `stage37RlsTests.ts` | Supports `?organizationSlug=` / `X-Organization-Slug` public routing and `X-Organization-Id` staff routing |
| Public Default Tenant Resolution | Configurable via `PUBLIC_DEFAULT_ORGANIZATION_SLUG` (documented in `.env.example` & `.env.production.example`) | Checked in config/env examples | Set `PUBLIC_DEFAULT_ORGANIZATION_SLUG=nova` during initial pilot if apex domain defaults to NOVA |
| Frontend Workspace UI | Sends `X-Organization-Id`, `X-Organization-Slug`, clears stale state on switch, surfaces 403 RBAC errors | Verified in Group 16 | Ready |
| Serverless Runtime (`api/index.ts`, `vercel.json`) | Express app exported for Vercel rewrites (`/api/*`, `/uploads/*`) | Build (`tsc && vite build`) succeeds | `/uploads/*` ephemeral disk caveat applies on Vercel |
| Uploaded Media & PDFs | Local disk `uploads/` in dev | Not migrated to cloud bucket in Stage 3.8 | Recommend durable object storage bucket check during Phase B (`storage.buckets`) |

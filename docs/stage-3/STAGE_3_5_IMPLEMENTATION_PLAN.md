# Stage 3.5 implementation plan

## Audit summary (Phase 0)

- **Git baseline:** Branch `stage-2-foundation-stabilization`, commit `fd41fe1` (`stage-3.4: finalize PostgreSQL verification and stage-3.5 readiness`).
- **Existing PostgreSQL foundation (`server/db/postgres/`):** Opt-in `pg.Pool`, health check, transaction wrapper (`withPostgresTransaction`, `withTenantTransaction`), advisory-locked SHA-256 migration runner, and infrastructure migration `0001_postgres_infrastructure_only.sql`.
- **Existing authentication (`server/middleware/auth.ts`, `server/routes/crmApi.ts`):**
  - Login (`POST /api/crm/auth/login`) queries SQLite `users` (`id TEXT PRIMARY KEY`, e.g. `usr_admin`, `usr_staff`) and signs an `HS256` JWT carrying `{ id, username, email, role, fullName }`.
  - `authenticateToken` enforces `HS256`, validates `decoded.id && decoded.role`, returns `401` on missing token, and returns `403` on expired/invalid tokens (explicitly asserted in `tests/runAllTests.ts`).
  - Existing CRM routes use global `requireRole(['ADMIN', 'CRM_STAFF'])` and SQLite/Supabase persistence (`getDb()`), which will remain intact until Stage 3.6/3.8.

## Identity compatibility decision

- Legacy SQLite/Supabase `users.id` values are non-UUID strings (`usr_admin`, `usr_staff`), and no PostgreSQL `users` table exists in the verified PostgreSQL migration chain (`0001` creates only `app_schema_migrations`).
- **Bridge design:** Introduce `platform_users` in migration `0002` with:
  - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()` (canonical global user UUID used across `organization_memberships` and `TenantContext.userId`).
  - `auth_subject TEXT NOT NULL UNIQUE` (maps 1:1 to verified `req.user.id`, e.g., `usr_admin` or future OIDC/Supabase UUID subject).
  - Non-secret metadata (`email`, `display_name`, `is_active`, timestamps); no passwords or duplicate authentication system.
- Controlled idempotent upsert (`ON CONFLICT (auth_subject) DO UPDATE`) prevents duplicate identities for the same subject without mutating legacy SQLite user IDs or breaking existing NOVA login.

## Implementation sequence

1. **Migration `0002_organizations_memberships_rbac.sql`:**
   - Tables: `platform_users`, `organizations`, `organization_settings`, `organization_memberships`, `permissions`, `organization_roles`, `role_permissions`, `membership_roles`.
   - Composite unique keys `(organization_id, id)` on `organizations`, `organization_memberships`, and `organization_roles`, plus composite foreign keys on `membership_roles` so role assignments cannot cross organization boundaries at the database level.
   - Deterministic permission catalog seed (`13` core permissions) and atomic per-organization role template seeding (`OWNER`, `ADMIN`, `SALES`, `INVENTORY_EDITOR`, `ANALYST`, `VIEWER`).
2. **Domain services (`server/services/tenant/`):**
   - `platformUserService.ts`: resolve/provision global `platform_users` by verified `auth_subject`.
   - `rbacCatalog.ts` & `roleService.ts`: centralized role-permission mappings, role creation/assignment, cross-org rejection, owner protection, privilege escalation checks.
   - `organizationService.ts`: atomic organization creation (organization + settings + 6 seeded roles + role permissions + initial `OWNER` membership + owner role assignment in one transaction), lookup, settings update, suspend/activate.
   - `membershipService.ts`: create/invite/activate/suspend/revoke memberships (version increment on every auth-relevant state change; no hard delete), list members, list user organizations.
   - `permissionService.ts`: live effective permission resolution, unknown-permission denial.
   - `tenantContextService.ts`: trusted server-side `TenantContext` construction (`Object.freeze` + immutable permission/role views).
3. **Middleware & transaction integration:**
   - `server/middleware/auth.ts`: add `resolveTenantContext` and `requirePermission(permission)` alongside existing `authenticateToken`/`requireRole` without breaking existing CRM/NOVA routes.
   - `server/db/postgres/transaction.ts`: enforce strict UUID validation and complete `TenantContext` validation in `withTenantTransaction` using parameterized `set_config(..., true)`.
4. **Organization API (`server/routes/organizationApi.ts` & `server/index.ts`):**
   - Mount `/api/organizations` (and `/organizations`) guarded by `authenticateToken`, `resolveTenantContext`, and `requirePermission`, with Zod validation, audit/safe error handling, and `503` guard if PostgreSQL is disabled.
   - Document which existing `crmApi.ts` routes remain on legacy `requireRole` until Stage 3.6 tenant-aware repositories exist.
5. **Verification & security review:**
   - Expand `tests/postgres/run.ts` (plus dedicated Stage 3.5 test modules) covering migration 0002, organization atomicity, multi-org memberships, RBAC, immediate revocation, `TenantContext`, transaction-local `set_config` isolation/reset, and Express HTTP integration tests against `nova-stage34-postgres-test`.
   - Produce full Stage 3.5 documentation, security review, `STAGE_3_6_READINESS.md`, and `NEXT_STAGE_HANDOVER.md`.

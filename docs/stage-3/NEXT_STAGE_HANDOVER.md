# Next stage handover (Stage 3.5 -> Stage 3.6)

## 1. Current branch and commit state

- **Branch:** `stage-2-foundation-stabilization`
- **Prior Stage 3.4 checkpoint:** `fd41fe1` (`stage-3.4: finalize PostgreSQL verification and stage-3.5 readiness`)
- **Stage 3.5 checkpoint:** Created on `stage-2-foundation-stabilization` immediately following verification (see `git log -1` for exact hash).
- **Untracked preserved artifact:** `docs/stage-3.zip` (must remain untracked and untouched).

## 2. What Stage 3.5 implemented

- Additive PostgreSQL migration `0002_organizations_memberships_rbac.sql` (`0001` unchanged).
- Multi-tenant organization, platform user bridge, membership lifecycle, RBAC catalog/role/permission services, and immutable `TenantContext` under `server/services/tenant/`.
- Express middleware `resolveTenantContext` and `requirePermission` in `server/middleware/auth.ts`.
- Strict UUID validation and transaction-local `set_config(..., true)` enforcement in `server/db/postgres/transaction.ts`.
- Organization management endpoints in `server/routes/organizationApi.ts` mounted at `/api/organizations` and `/organizations` in `server/index.ts`.

## 3. New database tables (PostgreSQL)

- `platform_users` (UUID `id`, unique `auth_subject` bridge to legacy text user IDs like `usr_admin`)
- `organizations` (UUID `id`, unique `slug`, `display_name`, `status`)
- `organization_settings` (`organization_id` PK, `branding` JSONB, `public_catalog_enabled`, `locale`, `timezone`)
- `organization_memberships` (`id`, `(organization_id, user_id)` unique, `(organization_id, id)` unique, `status`, `version`, `revoked_at`)
- `permissions` (13 seeded permission keys)
- `organization_roles` (`id`, `(organization_id, key)` unique, `(organization_id, id)` unique)
- `role_permissions` (composite FK to `(organization_id, role_id)`)
- `membership_roles` (composite FKs to both `(organization_id, membership_id)` and `(organization_id, role_id)`)

## 4. New services and middleware

- `server/services/tenant/`: `types.ts`, `rbacCatalog.ts`, `platformUserService.ts`, `permissionService.ts`, `roleService.ts`, `organizationService.ts`, `membershipService.ts`, `tenantContextService.ts`, `index.ts`.
- `server/middleware/auth.ts`: `resolveTenantContext`, `requirePermission(permission)`.
- `server/routes/organizationApi.ts`: `organizationRouter`.

## 5. Authentication compatibility

- Existing `POST /api/crm/auth/login`, SQLite `users` lookup, `HS256` JWT structure, `authenticateToken` (`401` missing token, `403` invalid/expired token), and legacy `requireRole(['ADMIN', 'CRM_STAFF'])` routes in `server/routes/crmApi.ts` remain intact so NOVA CRM/customer workflows continue operating without regression.
- Legacy `/api/crm/*`, `/api/public/*`, and `/api/ai/*` routes still use SQLite (`getDb()`) and global role checks until Stage 3.6 introduces tenant-aware repositories.

## 6. Exact test results (verified 2026-12-07/08)

- `npm run build`: passed (`tsc && vite build`, 1814 modules, 2.52s).
- `npm test`: **94 passed, 0 failed** (Groups 0–14 regression + Group 15 Stage 3.5 RBAC/TenantContext unit contracts; existing AI test logged `ENOTFOUND api.groq.com` and passed via deterministic fallback).
- `npm run test:postgres` (against `nova-stage34-postgres-test`, `127.0.0.1:5433/nova_stage34_test`): passed (Stage 3.4 checks + Stage 3.5 migration, org, multi-org membership, RBAC, escalation, `TenantContext`, transaction-local `set_config` reset/pool isolation, HTTP integration, and immediate revocation checks).
- `npm run postgres:status` & `npm run postgres:verify`: passed (`0001` and `0002` applied, checksums match).

## 7. Security guarantees

- Live PostgreSQL membership and permission resolution on every organization-scoped request (revoked/suspended memberships and suspended organizations lose access immediately even with a valid JWT).
- Database composite foreign keys prevent cross-organization role assignments (`23503`).
- Last active `OWNER` cannot be revoked, suspended, or stripped of `OWNER` (`409 LAST_OWNER_PROTECTED`); non-owners cannot assign `OWNER` or grant unheld permissions.
- `TenantContext` is frozen (`Object.freeze`) and `withTenantTransaction` sets only transaction-local (`is_local = true`) `app.organization_id`, `app.user_id`, `app.membership_id`, and `app.request_id` after strict UUID validation.

## 8. Known limitations

- Existing domain tables (`projects`, `properties`, `layouts`, `imports`, `audit_logs`, etc.) are not yet in PostgreSQL migrations and remain in SQLite/Supabase sync (`getDb()`).
- PostgreSQL Row-Level Security (`ENABLE` / `FORCE ROW LEVEL SECURITY`) and non-bypass application/worker roles are not yet enabled (Stage 3.7).
- Full invitation delivery UI, ownership-transfer UI, and `40001`/`40P01` fault-injection tests are deferred.

## 9. Unresolved external dependencies

- **Production Supabase catalog discovery** remains blocked on least-privileged read-only PostgreSQL catalog / management metadata access (`.env` holds only Supabase URL/client keys, no `DATABASE_URL`).
- **Production canonical baseline reconciliation & operational approvals** are required before Stage 3.8 NOVA backfill or production cutover.

## 10. Exact next objective: Stage 3.6 — Tenant-Aware Repositories and Direct PostgreSQL Application Persistence

1. Design and add tenant-scoped PostgreSQL domain tables/migrations (`0003+`) for local/test verification (projects, layouts, buildings, floors, properties, geometry, imports, drafts, conflicts, enquiries, audit logs) carrying `organization_id` and composite `(organization_id, id)` parent/child integrity.
2. Implement `TenantContext`-required and `PublicContext`-required repository contracts (`server/repositories/`) backed by `withTenantTransaction`.
3. Migrate `server/services/*` (`projectService`, `propertyService`, `publishService`, `excelService`, `auditService`) and `server/routes/crmApi.ts` onto `resolveTenantContext`, `requirePermission`, and tenant-aware repositories, while preserving NOVA backward compatibility.

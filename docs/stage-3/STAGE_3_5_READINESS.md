# Stage 3.5 readiness & technical handover

## Status: READY WITH DOCUMENTED PRODUCTION DISCOVERY DEPENDENCY

Stage 3.4 engineering foundation verification is complete (`npm run build`, `npm test` 86/86, `npm run test:postgres` repeated pass, `postgres:status`, `postgres:verify`, and `nova-stage34-postgres-test` database safety verified). Stage 3.5 implementation may begin immediately in isolated local PostgreSQL and application middleware/service boundaries. Production schema discovery remains an external dependency before any production canonical migration, backfill, RLS enablement, or cutover.

## Stage 3.5 scope: Organization Identity, Memberships, Roles, Permissions & Tenant Context

Target chain: `User -> Organization -> Membership -> Role -> Permissions -> TenantContext`

1. **Organization model:** Define `organizations`, `organization_settings`, `organization_memberships`, `organization_roles`, `permissions`, `role_permissions`, and `membership_roles` schemas (PostgreSQL additive migrations `0002+` for local/test Postgres, with typed domain interfaces).
2. **Organization identity & creation:** UUID primary keys, unique workspace `slug` (routing only, never authorization proof), display name, lifecycle status (`ACTIVE`, `SUSPENDED`, etc.), and creation flow assigning initial owner membership.
3. **User-to-organization memberships:** `(organization_id, user_id)` unique membership linking global user identity to organization with status (`ACTIVE`, `INVITED`, `SUSPENDED`, `REVOKED`), `joined_at`, `revoked_at`, `invited_by`, and `version`.
4. **Multiple organizations per user:** Support switching/selecting an active organization per request via trusted server-checked route/header/session selection without baking a single permanent `organization_id` into user identity.
5. **Roles & permissions:** Platform permission catalog (e.g., `org:manage`, `members:manage`, `projects:read`, `projects:write`, `properties:write`, `imports:apply`, `drafts:publish`, `audit:read`) mapped to organization/system roles (`OWNER`, `ADMIN`, `SALES`, `INVENTORY_EDITOR`, `ANALYST`, `VIEWER`).
6. **Membership revocation:** Revoke by updating membership status to `REVOKED`, setting `revoked_at`, and incrementing `version` (never hard-delete); verify live membership status/version on every authenticated request so revoked users lose access immediately.
7. **Server-side `TenantContext`:** Construct immutable server-derived context (`organizationId`, `membershipId`, `userId`, `roleKeys`, `permissions`, `membershipVersion`, `requestId`, `source: 'staff' | 'public' | 'system'`) exclusively from verified JWT identity + live membership lookup. Never trust raw client `organization_id` without membership verification.
8. **Authentication integration:** Extend `server/middleware/auth.ts` (`authenticateToken`, `AuthenticatedUser`) so JWT carries global user identity/session claims while organization authorization resolves dynamically per request. Preserve backward-compatible NOVA bootstrap/login behavior while phasing out global `ADMIN`/`CRM_STAFF` role trust as sole tenant authority.
9. **Authorization middleware:** Introduce `resolveTenantContext` and `requirePermission(permission)` middleware to replace/supplement `requireRole` in `server/routes/crmApi.ts`.
10. **Organization-aware API design:** Scope staff endpoints to resolved `TenantContext` (explicit workspace slug/ID parameter or trusted `X-Organization-Id` / route prefix validated against active membership) and establish clean 401 vs 403 vs 404 boundaries.
11. **Tenant context validation:** Wire `TenantContext` cleanly into `withTenantTransaction` (`server/db/postgres/transaction.ts`) so transaction-local `app.organization_id`, `app.user_id`, `app.membership_id`, and `app.request_id` are validated and set consistently.
12. **Unit & integration tests:** Add isolated unit tests and PostgreSQL integration tests (against `nova-stage34-postgres-test` / `*_test`) covering organization creation, multi-org user membership, role/permission resolution, immediate revocation blocking, cross-tenant rejection, and invalid `TenantContext` rejection.

## Explicitly out of scope for Stage 3.5 (deferred to later stages)

- Full tenant-aware domain repositories across all existing SQLite/Supabase services.
- PostgreSQL Row-Level Security (RLS) policy enablement on domain tables.
- NOVA production data backfill/migration or production database cutover.
- Customer intelligence modules, billing/subscriptions, WhatsApp automation, and multi-tenant AI retrieval.

## Recommended first implementation step for Stage 3.5

1. Author the additive PostgreSQL identity/organization migration (`server/db/postgres/migrations/0002_organizations_memberships_rbac.sql`) and verify it cleanly against `nova-stage34-postgres-test` via `npm run test:postgres` without breaking `0001` or existing SQLite `npm test`.
2. Implement the server-side `TenantContext`, membership/RBAC resolver, and `resolveTenantContext` / `requirePermission` middleware alongside `server/middleware/auth.ts` with dedicated multi-org and revocation tests.

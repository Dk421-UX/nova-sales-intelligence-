# Stage 3.5 remaining blockers

## Technical blockers resolved in Stage 3.5

- PostgreSQL organization, settings, platform user bridge, membership, role, and permission schema (`0002_organizations_memberships_rbac.sql`) implemented.
- Server-derived immutable `TenantContext`, live RBAC authorization (`resolveTenantContext`, `requirePermission`), and transaction-local `set_config(..., true)` integration implemented.

## Remaining technical work (scoped to Stages 3.6–3.8)

1. **Tenant-aware domain repositories (Stage 3.6):** Existing CRM, public, and AI services still query SQLite via `getDb()` without `TenantContext` or `organization_id` predicates.
2. **PostgreSQL Row-Level Security (Stage 3.7):** `app.organization_id` transaction-local settings are installed, but RLS policies and non-bypass application/worker database roles are not yet enabled.
3. **Authentication token contract alignment (optional/compatibility):** `authenticateToken` currently returns `403` on expired/invalid JWTs (enforced by existing `tests/runAllTests.ts`); align or preserve explicitly as documented.

## External production dependencies

1. **Read-only production schema discovery:** Still blocked on least-privileged read-only PostgreSQL catalog / Supabase management metadata access (`.env` holds only Supabase URL and client keys, no `DATABASE_URL`).
2. **Production canonical baseline reconciliation & operational approvals:** Required before Stage 3.8 NOVA data backfill, RLS enablement, role provisioning, or production cutover.

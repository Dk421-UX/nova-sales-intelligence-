# Stage 3.6 readiness

## Status: READY FOR STAGE 3.6 IMPLEMENTATION

Stage 3.5 established the multi-tenant identity and authorization foundation (`platform_users`, `organizations`, `organization_settings`, `organization_memberships`, `permissions`, `organization_roles`, `role_permissions`, `membership_roles`), RBAC services, immutable `TenantContext`, Express authorization middleware (`resolveTenantContext`, `requirePermission`), transaction-local `withTenantTransaction` validation, and `/api/organizations` endpoints.

## Ready to begin in Stage 3.6

- **Tenant-aware repositories:** Build PostgreSQL repository interfaces accepting `TenantContext` (staff) and `PublicContext` (published catalog) for projects, layouts, buildings/floors, properties, geometry, imports, drafts, conflicts, enquiries, and audit logs.
- **Direct PostgreSQL persistence path:** Replace direct `getDb()` calls inside services behind repository contracts and begin transitioning request-time domain reads/writes off SQLite/Supabase async sync.
- **Route migration:** Move `/api/crm/*` routes progressively onto `resolveTenantContext` + `requirePermission(...)` once their backing services accept `TenantContext`.

## Not ready / still gated

- **Production database migration / NOVA backfill / cutover (Stage 3.8):** Still gated on read-only production Supabase catalog discovery and reconciliation.
- **PostgreSQL RLS enforcement (Stage 3.7):** Requires domain tables with `organization_id` columns and non-bypass app/worker database roles first.

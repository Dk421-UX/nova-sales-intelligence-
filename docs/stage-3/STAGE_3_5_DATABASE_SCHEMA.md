# Stage 3.5 database schema

## Migration

- **File:** `server/db/postgres/migrations/0002_organizations_memberships_rbac.sql`
- **Type:** Additive, transactional PostgreSQL DDL + deterministic permission catalog seed.
- **Unchanged baseline:** `0001_postgres_infrastructure_only.sql` was not modified.

## Tables created

1. `platform_users`
   - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
   - `auth_subject TEXT NOT NULL UNIQUE` (non-empty check) — maps 1:1 to verified auth subject (`req.user.id`, including legacy SQLite text IDs like `usr_admin` or future OIDC/Supabase UUID subjects).
   - `email TEXT`, `display_name TEXT`, `is_active BOOLEAN NOT NULL DEFAULT true`, `created_at`, `updated_at`.
   - Partial index `idx_platform_users_email_lower` on `LOWER(email)`.
2. `organizations`
   - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
   - `slug TEXT NOT NULL UNIQUE` (`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])$`)
   - `display_name TEXT NOT NULL` (non-empty check)
   - `status TEXT NOT NULL DEFAULT 'ACTIVE'` (`ACTIVE`, `SUSPENDED`, `ARCHIVED`)
   - `created_at`, `updated_at`; index `idx_organizations_status`.
3. `organization_settings`
   - `organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE`
   - `branding JSONB NOT NULL DEFAULT '{}'::jsonb` (`jsonb_typeof(branding) = 'object'`)
   - `public_catalog_enabled BOOLEAN NOT NULL DEFAULT false`
   - `locale TEXT NOT NULL DEFAULT 'en-IN'`, `timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata'`, timestamps.
4. `organization_memberships`
   - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
   - `organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT`
   - `user_id UUID NOT NULL REFERENCES platform_users(id) ON DELETE RESTRICT`
   - `status TEXT NOT NULL DEFAULT 'ACTIVE'` (`INVITED`, `ACTIVE`, `SUSPENDED`, `REVOKED`)
   - `invited_by UUID REFERENCES platform_users(id) ON DELETE SET NULL`
   - `joined_at`, `revoked_at`, `version INTEGER NOT NULL DEFAULT 1`, timestamps.
   - Constraints: `UNIQUE (organization_id, user_id)`, `UNIQUE (organization_id, id)` (for composite tenant FK enforcement), `version >= 1`, `revoked_at IS NOT NULL` when `status = 'REVOKED'`.
   - Indexes: `idx_org_memberships_user_status`, `idx_org_memberships_org_status`, partial `idx_org_memberships_active`.
5. `permissions`
   - `key TEXT PRIMARY KEY` (`^[a-z][a-z0-9_]*:[a-z][a-z0-9_]*$`), `description TEXT NOT NULL`, `created_at`.
   - Seeded deterministically with 13 permission keys via `ON CONFLICT (key) DO NOTHING`.
6. `organization_roles`
   - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
   - `organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE`
   - `key TEXT NOT NULL`, `display_name TEXT NOT NULL`, `is_system BOOLEAN NOT NULL DEFAULT false`, `created_at`.
   - Constraints: `UNIQUE (organization_id, key)`, `UNIQUE (organization_id, id)`.
   - Index: `idx_org_roles_org_key`.
7. `role_permissions`
   - `(organization_id, role_id, permission_key)` with `PRIMARY KEY (role_id, permission_key)`, `FOREIGN KEY (organization_id, role_id) REFERENCES organization_roles(organization_id, id) ON DELETE CASCADE`, and `FOREIGN KEY (permission_key) REFERENCES permissions(key) ON DELETE RESTRICT`.
   - Index: `idx_role_permissions_org_role`.
8. `membership_roles`
   - `(organization_id, membership_id, role_id, assigned_by, created_at)` with `PRIMARY KEY (membership_id, role_id)`.
   - Composite cross-tenant prevention FKs:
     - `FOREIGN KEY (organization_id, membership_id) REFERENCES organization_memberships(organization_id, id) ON DELETE CASCADE`
     - `FOREIGN KEY (organization_id, role_id) REFERENCES organization_roles(organization_id, id) ON DELETE CASCADE`
   - Indexes: `idx_membership_roles_org_membership`, `idx_membership_roles_role`.

# Stage 3.5 identity and membership

## Global identity bridge (`platform_users`)

- Existing NOVA users in SQLite (`server/db/schema.sql`) and Supabase snapshot (`server/db/supabase_canonical_schema.sql`) use non-UUID text identifiers (`usr_admin`, `usr_staff`) and local `bcrypt` login in `POST /api/crm/auth/login`.
- `platform_users` provides a UUID primary key (`id`) mapped uniquely to `auth_subject` (`req.user.id`) without altering existing login credentials, duplicating passwords, or mutating legacy user IDs.
- `ensurePlatformUser` (`server/services/tenant/platformUserService.ts`) uses atomic `INSERT ... ON CONFLICT (auth_subject) DO UPDATE` so concurrent requests for the same identity never create duplicate platform user records.
- `resolveTenantContextForSubject` uses `resolvePlatformUserBySubject` (read-only lookup) and never auto-provisions memberships or organizations.

## Organization & membership lifecycle

- **Atomic organization creation (`createOrganization`):** Runs in a single PostgreSQL transaction: ensures creator `platform_users` record, creates `organizations`, creates `organization_settings`, seeds all 6 system roles and `role_permissions` for that organization, creates an `ACTIVE` `organization_memberships` record, and assigns the organization's `OWNER` role. Any failure rolls back cleanly so no ownerless organization can exist.
- **Multi-organization membership:** A user (`platform_users.id`) may hold distinct `organization_memberships` rows across many organizations, each with independent status, version, and `membership_roles` assignments.
- **Membership states:** `INVITED`, `ACTIVE`, `SUSPENDED`, `REVOKED`. Only `ACTIVE` memberships inside `ACTIVE` organizations resolve a `TenantContext`.
- **Non-destructive revocation:** `revokeMembership` updates `status = 'REVOKED'`, records `revoked_at`, and increments `version` rather than deleting the row, preserving audit history while blocking access immediately on the next request.
- **Owner protection:** `assertNotRemovingLastActiveOwner` locks active `OWNER` rows (`FOR UPDATE OF m`) and rejects revoking, suspending, or stripping the `OWNER` role from the sole active `OWNER` (`409 LAST_OWNER_PROTECTED`). Ownership transfer proceeds by first assigning `OWNER` to another active member (by an existing `OWNER`), then stepping down or revoking the prior owner.

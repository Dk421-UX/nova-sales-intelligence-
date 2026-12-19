# Organization and membership data model

## Proposed normalized model

Use PostgreSQL UUIDs for new platform entities. Preserve legacy text IDs for NOVA business entities during migration; do not rewrite existing project/property IDs.

```mermaid
erDiagram
 USERS ||--o{ ORGANIZATION_MEMBERSHIPS : joins
 ORGANIZATIONS ||--o{ ORGANIZATION_MEMBERSHIPS : has
 ORGANIZATIONS ||--|| ORGANIZATION_SETTINGS : configures
 ORGANIZATIONS ||--o{ ORGANIZATION_ROLES : defines
 ORGANIZATION_ROLES ||--o{ ROLE_PERMISSIONS : grants
 ORGANIZATION_MEMBERSHIPS ||--o{ MEMBERSHIP_ROLES : assigned
 ORGANIZATION_ROLES ||--o{ MEMBERSHIP_ROLES : assigned
 ORGANIZATIONS ||--o{ PROJECTS : owns
```

Recommended relations:

- `organizations(id, slug, display_name, status, created_at, updated_at)`; globally unique slug only for workspace routing, not as authorization proof.
- `organization_memberships(id, organization_id, user_id, status, joined_at, revoked_at, invited_by, version)`; unique `(organization_id, user_id)`, and status such as `ACTIVE`, `INVITED`, `SUSPENDED`, `REVOKED`.
- `organization_settings(organization_id PK, branding/config JSONB, public_catalog_enabled, locale/timezone, created_at, updated_at)`. Keep secrets outside it.
- `organization_roles(id, organization_id nullable, key, display_name, is_system, created_at)`. Seed platform templates (owner/admin/sales/inventory-editor/analyst/viewer) and allow organization-defined roles only after permission governance is designed.
- `permissions(key PK, description)` plus `role_permissions(role_id, permission_key)`, and `membership_roles(membership_id, role_id)`. A simpler membership `role` enum is acceptable for the first migration, but must remain organization-scoped.

Users may belong to multiple organizations. Global identity is authenticated once; memberships determine access separately for each organization. Organization administrators are members assigned a tenant-admin/owner permission set. Revoke membership by changing status and recording timestamp—do not delete it; invalidate or re-check authorization on every request so active sessions lose access immediately.

## Tenant context

`TenantContext` should contain only server-derived fields: `organizationId`, `membershipId`, `userId`, granted permissions, authentication/session version, request ID and source (staff/public/system). It is created after JWT identity lookup and a live active-membership check. A user’s selected organization may be a route subdomain/path or a signed server-side session selection, but it must be checked against membership on every request. A raw `organization_id` from client input is data to validate, never authority.

## Ownership implementation rule

For all organization-owned relational tables, add non-null `organization_id` after backfill. Child rows retain their existing project/import references and add a same-organization FK constraint strategy: composite unique parent keys `(organization_id,id)` plus composite child FKs where practical; otherwise use a trigger/checking repository migration. This prevents a valid foreign ID from another organization being attached accidentally. Add tenant-first indexes such as `(organization_id, id)`, `(organization_id, slug)`, `(organization_id, project_id, status)`, and tenant-aware uniqueness for project slugs and property identity.

Platform/system records do not receive an arbitrary organization ID. Operator actions can use a separate immutable platform audit record or a nullable `organization_id` with an explicit actor scope; do not overload a fake “system organization.”

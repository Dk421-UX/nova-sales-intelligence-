# Stage 3.5 RBAC model

## Permission catalog (`permissions`)

13 canonical permissions are defined centrally in `server/services/tenant/rbacCatalog.ts` and seeded into `permissions`:

- `org:read`, `org:manage`
- `members:read`, `members:manage`
- `roles:read`, `roles:manage`
- `projects:read`, `projects:write`
- `properties:read`, `properties:write`
- `imports:apply`, `drafts:publish`
- `audit:read`

Any permission outside `KNOWN_PERMISSIONS` is denied unconditionally by `verifyPermissionGrant` and `assertKnownPermissions`.

## Organization-scoped role templates

Seeded per organization on creation (`is_system = true`):

| Role | Grants |
|---|---|
| `OWNER` | All 13 permissions (full organization & role administration) |
| `ADMIN` | All except `roles:manage` (operations & member administration; cannot assign/revoke `OWNER` or grant `roles:manage`) |
| `INVENTORY_EDITOR` | `org:read`, `projects:read`, `projects:write`, `properties:read`, `properties:write`, `imports:apply`, `drafts:publish` |
| `SALES` | `org:read`, `projects:read`, `properties:read`, `properties:write` |
| `ANALYST` | `org:read`, `projects:read`, `properties:read`, `audit:read` |
| `VIEWER` | `org:read`, `projects:read`, `properties:read` |

## Authorization & escalation rules

- Effective permissions are the union of `role_permissions` across all `membership_roles` held by an `ACTIVE` membership in an `ACTIVE` organization.
- `assertNoPrivilegeEscalation` blocks any non-`OWNER` from assigning `OWNER`, creating/granting permissions they do not personally possess, or suspending/revoking an `OWNER` membership.
- Composite foreign keys on `membership_roles` (`(organization_id, membership_id)` and `(organization_id, role_id)`) enforce tenant isolation of role assignments at the PostgreSQL constraint layer.
- Client-supplied `role`, `permissions`, or JWT global role claims are never used for organization authorization.

# Stage 3.5 tenant context

## Immutable server-derived structure

Implemented in `server/services/tenant/types.ts` and constructed exclusively via `buildImmutableTenantContext` (`server/services/tenant/tenantContextService.ts`) using `Object.freeze` on both the context object and its `roleKeys` / `permissions` arrays:

```ts
export interface TenantContext {
  readonly organizationId: string;
  readonly membershipId: string;
  readonly userId: string;
  readonly roleKeys: readonly string[];
  readonly permissions: readonly string[];
  readonly membershipVersion: number;
  readonly requestId: string;
  readonly source: 'staff' | 'public' | 'system';
}
```

## Resolution & Express middleware (`server/middleware/auth.ts`)

1. `authenticateToken` verifies the `HS256` JWT and populates `req.user`.
2. `resolveTenantContext` verifies `req.user?.id` and PostgreSQL readiness, extracts the requested workspace identifier from `:organizationId` or `X-Organization-Id` (rejecting mismatches with `400`), and calls `resolveTenantContextForSubject`.
3. `resolveTenantContextForSubject` runs a live read-only PostgreSQL query checking:
   - Active `platform_users` record for `req.user.id`
   - `ACTIVE` `organizations` record
   - `ACTIVE` `organization_memberships` record
   - Current `membership_roles` -> `organization_roles` -> `role_permissions` -> `permissions`
4. `requirePermission(permission)` checks `verifyPermissionGrant(req.tenantContext, permission)` and returns `403 PERMISSION_DENIED` on missing or unknown permissions.

## PostgreSQL transaction integration (`server/db/postgres/transaction.ts`)

- `withTenantTransaction(context, callback, options)` validates strict UUIDs for `organizationId`, `userId`, `membershipId`, and `requestId` (requiring `userId` and `membershipId` for staff contexts) before acquiring a pool client.
- Inside the transaction, `setLocalContext` executes parameterized `SELECT set_config($1, $2, true)` for:
  - `app.organization_id`
  - `app.user_id`
  - `app.membership_id`
  - `app.request_id`
- Using `is_local = true` guarantees PostgreSQL resets all tenant settings automatically on `COMMIT` and `ROLLBACK`, preventing tenant leakage across pooled connections.

## Backward compatibility boundary

- Existing `/api/crm/*` routes in `server/routes/crmApi.ts` remain on `authenticateToken` + `requireRole` + SQLite/Supabase sync until Stage 3.6 introduces tenant-aware PostgreSQL domain repositories.
- New organization management endpoints are mounted at `/api/organizations` and `/organizations` (`server/routes/organizationApi.ts`) behind `authenticateToken`, `resolveTenantContext`, and `requirePermission`.

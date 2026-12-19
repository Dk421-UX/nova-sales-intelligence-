# Repository interface design

## Principles

Repository methods are data access boundaries—not a generic SQL wrapper. Organization-owned methods accept `TenantContext` first and never infer organization from resource IDs. `PlatformContext` is limited to migrations/controlled operator actions. `PublicContext` contains a resolved, published organization ID and cannot read CRM-only fields. Return DTOs rather than database driver rows.

```ts
type TenantContext = Readonly<{
  organizationId: string; membershipId: string; userId: string;
  permissions: ReadonlySet<string>; requestId: string;
}>;
type PublicContext = Readonly<{ organizationId: string; workspaceSlug: string }>;
type Transaction = { /* query interface bound to one scoped connection */ };
```

## Contracts (design, not implementation)

| Repository | Core scoped operations |
|---|---|
| Users | `findIdentityById(userId)` is global; credential lifecycle is identity-scoped. It does not list tenant data. |
| Organizations | Platform-controlled `findByWorkspace`; tenant-scoped settings read/update. |
| Memberships | `findActive(ctx user, org)`, invite/revoke/list within organization, session/membership version checks. |
| Projects | `list(ctx, filters)`, `findById(ctx,id)`, `findPublished(publicCtx,slug)`, create/update/archive. No global `findBySlug`. |
| Properties | Scoped list/find/create/update/archive, staged/published state, atomic project inventory operations. |
| Layouts | Scoped active/versioned layout lookup, geometry mapping and publication; validates same organization project/layout/property. |
| Buildings/Floors | Scoped hierarchy retrieval/mutation, validates project/building ownership. |
| Imports | Create preview, read/apply by scoped import ID, row storage, conflict/missing state. Import rows never independently fetch by globally supplied import ID. |
| Audit logs | Append within the same transaction as mutation; scoped query/list. Append-only policy in service and database privileges. |
| Enquiries | Create against resolved public organization/project; staff reads scoped to tenant. |
| AI retrieval | `getPublishedCatalog(publicCtx, filters)`, `findPublishedProject`, `searchPublishedInventory`; all queries scope organization before project filters. |

## Transactional repository composition

Repositories receive a transaction/query executor rather than opening connections. A service starts `withTenantTransaction(ctx, async tx => ...)`, constructs/obtains transaction-bound repositories, performs authorization-sensitive resource lookup and writes entity + audit + outbox in one commit. Read-only methods still use a scoped transaction/connection wrapper so RLS context is installed consistently.

For local adapters, require the same method signatures. The SQLite adapter can apply organization predicates and use local transactions, but is a development/test compatibility tool—not a production fallback or synchronization peer.

## Prevention of unscoped access

Make raw database access private to repository infrastructure. Do not export a generic `getDb` from production domain code. Lint/review rules should reject SQL against organization-owned tables outside repositories. Methods that need global identity data must be deliberately named and restricted; resource methods require context at compile time and RLS independently rejects absent/mismatched tenant scope.

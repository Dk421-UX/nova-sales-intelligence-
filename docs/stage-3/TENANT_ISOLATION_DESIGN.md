# Tenant isolation design

## Layers of enforcement

1. **Route/middleware:** staff routes require verified identity and active membership. Public routes resolve a published organization workspace from trusted host/path configuration before accepting a project slug. Do not expose global IDs as a tenant selector.
2. **Authorization:** policy checks require permissions against the `TenantContext`, not global `ADMIN`/`CRM_STAFF`. Resource lookup must include tenant predicate before deciding “not found” vs “forbidden.”
3. **Repositories/database:** repository interfaces require `TenantContext`; SQL always filters/writes `organization_id`. Eliminate unscoped `getDb()` domain queries before multi-tenant release.
4. **PostgreSQL RLS:** enable and force RLS for every organization-owned table. Policies compare `organization_id` against a transaction-local, signed server-set setting or a trusted JWT claim. Application service role is privileged and must only be used by backend code that sets/validates tenant context; browser clients must never receive it.
5. **Defense checks:** tenant-aware foreign keys, non-null tenant columns after backfill, tests with two tenants, and audit records with tenant/membership identifiers.

## RLS approach

Use a dedicated application database role for normal API transactions rather than the Supabase service role. At transaction start, set a local tenant setting derived from server authentication; policies use it for `SELECT`, `INSERT`, `UPDATE`, and `DELETE`. Background workers use a separate role and must set the same scoped context for each job transaction. Migration/admin tooling has narrowly controlled bypass privileges. Test RLS directly using the non-bypass role; service-role tests alone prove nothing.

## Non-database scopes

| Scope | Required isolation |
|---|---|
| API cache | Key by organization ID plus published/access state; invalidate only same tenant keys. |
| Object storage | Private source prefix `org/<uuid>/...`; authorize every signed URL. Public derivatives use an explicit published-asset record and tenant public slug, never raw upload paths. |
| AI | Pass `TenantContext` to planner, retrieval, tools and prompt construction. Every query has tenant predicate; context/provenance/logs/metering carry tenant ID. Do not allow cross-project searches across tenants. |
| Jobs | Persist `organization_id`, initiating membership/user and idempotency key in every job. Worker creates context anew; payload fields are not trusted to select another tenant. |
| Audit | Append organization ID, membership ID, actor ID and correlation ID. Retrieval is tenant-scoped. |
| Search/vector indexes | Namespace/filter by organization ID at write and query time; RLS does not protect an external search provider automatically. |

## Existing modules requiring special treatment

`propertyQueryCache` currently keys public filters only; it must include tenant/public workspace. `AiRetrievalLayer` begins global catalog queries and cross-project searches; all must take tenant context. `storageService.ts` currently creates a public `layouts` bucket and key prefix based on global project ID. `supabaseSync.ts` hydrates global tables with a service role, so it must be replaced by direct PostgreSQL repository access before relying on RLS.

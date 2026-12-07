# Multi-tenant architecture audit

## Scope and verified current state

This Stage 3.1 assessment is documentation-only, performed 2026-12-07. It examined `server/db/schema.sql`, `server/db/supabase_canonical_schema.sql`, `migrations.ts`, `supabaseSync.ts`, auth/routes/services, storage and AI code, React API usage, and tests. No schema, code, environment, Supabase policy, database or data was changed.

The product is a React/Vite SPA plus Express modular monolith. Customer views call `src/services/api.ts`, then `/api/public`, `/api/crm`, or `/api/ai`; routers call services that read/write SQLite via `getDb()`. In production, `server/db/supabaseSync.ts` hydrates Supabase tables to SQLite on startup. Services subsequently make mostly asynchronous Supabase upserts/deletes. Thus Supabase is intended as the canonical production source, but SQLite is the request-time operational data store.

## Present tenant posture

There is no tenant concept. `users` has a global `role`; JWT claims contain user identity and that role only (`server/middleware/auth.ts`). `projects.slug` is globally unique. CRM service queries are globally scoped; public APIs resolve global IDs/slugs; AI retrieval queries all published projects; audit queries accept a project filter only; layouts are stored below a project-ID prefix in a public bucket. No membership, organization, permission, row-level security, job tenant context, or tenant-aware cache key exists.

This is suitable for its current single-company NOVA use only. It is unsafe to onboard a second organization before Stage 3.2 isolation work.

## Current flow and future control point

```mermaid
flowchart LR
 UI[React client] --> API[Express router]
 API --> AUTH[JWT: global user + role]
 API --> SVC[Project/property/import/AI services]
 SVC --> SQLITE[SQLite request-time store]
 SQLITE <-.startup hydration.-> PG[Supabase PostgreSQL]
 SVC -.async upsert/delete.-> PG
 SVC --> OBJ[Public layouts bucket]
```

Target request ordering is: authenticate identity → resolve trusted active organization membership → create immutable `TenantContext` → authorize action → execute only tenant-scoped repository/query/storage/job/AI operations → audit. The organization must never be accepted from a request body, project ID, slug, storage key or an unsigned client header.

## Table ownership summary

| Current table | Classification | Tenant design rationale |
|---|---|---|
| `users` | Globally shared identity | One person may join many organizations. Remove global business role as authority after compatibility transition. |
| `projects`, `project_versions`, `project_media`, `layouts`, `buildings`, `properties`, `property_geometry` | Organization-owned | Core catalog hierarchy; direct `organization_id` makes filtering, RLS and storage authorization explicit. |
| `floors` | Organization-owned indirectly | Ownership derives through `buildings`; direct `organization_id` is recommended for RLS/indexing and cross-tenant FK checks. |
| `data_conflicts`, `imports`, `import_rows`, `draft_changes` | Organization-owned | Imports are operational records; rows inherit import ownership but should carry organization ID for RLS. |
| `audit_logs` | Organization-owned, system-audited | Must record tenant and actor membership; platform operator events need a defined system scope. |
| `enquiries`, `project_sources`, `official_content_cache` | Organization-owned | Customer PII, sources and cached public content belong to the company owning the project. |
| `schema_migrations` | Globally shared platform data | Never tenant-owned. |
| Supabase bucket/config, environment config | System configuration | Platform-owned; tenant configuration should move to organization settings, not environment variables. |

## Key risks / unresolved facts

- Deployed PostgreSQL RLS and Storage policies were not inspected or changed. Current server uses a Supabase service-role client, which bypasses RLS.
- `supabaseSync.ts` performs all-table hydration and some local mirror cleanup. Tenant columns and RLS cannot safely be introduced by merely adding filters to this mechanism.
- A background-job system does not yet exist; import and sync work runs in request/service paths. The job isolation strategy is therefore a target design.
- Existing public layouts bucket is intentionally public. Whether future tenant public assets require custom domains, signed URLs, or public CDN paths is a product/security decision.

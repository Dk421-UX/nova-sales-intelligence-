# Stage 3.4 canonical database baseline design

## Status

Designed, not implemented. Local PostgreSQL infrastructure migration `0001_postgres_infrastructure_only.sql` and the `app_schema_migrations` tracking table are verified against `nova-stage34-postgres-test`, while this canonical multi-tenant relational baseline remains an architectural specification rather than an executable migration. Read-only production schema discovery must precede any canonical production baseline migration.

## Identity and organization

- `users`: global identity, UUID primary key for new identities; retain legacy text IDs during transition through `legacy_id` or compatible type strategy. Store credential/auth-provider references, never organization business role as sole authority.
- `organizations`: UUID primary key, unique workspace slug, display name, lifecycle status, timestamps.
- `organization_memberships`: UUID key, `(organization_id,user_id)` unique, active/invited/revoked state, joined/revoked timestamps, membership version for revocation/session checks.
- `organization_settings`: one row per organization, branding and non-secret configuration; no provider credentials.
- Roles/permissions: platform permission catalog, organization/system role definitions, role-permission and membership-role joins. A user may have memberships in multiple organizations.

## Domain ownership and keys

All organization-owned tables receive non-null `organization_id` after backfill: projects, project versions/media/sources, layouts, buildings, floors, properties, geometry, imports/import rows, draft changes, conflicts, audit logs, enquiries and official content cache. Keep existing NOVA business IDs initially to preserve URLs/relationships. New platform entities use UUIDs.

Use direct tenant ownership even where it is derivable. Add `unique (organization_id,id)` parent keys and composite child references such as `(organization_id,project_id) -> projects(organization_id,id)` to prevent cross-tenant attachments. Candidate uniqueness includes `(organization_id,slug)` for projects and the existing active property identity extended with organization/project. Add tenant-first indexes: `(organization_id,project_id,status)`, `(organization_id,created_at desc)` for audit/activity/import, and scoped public publication indexes.

## Real-estate and intelligence tables

Preserve the existing project/property/layout/building/floor/geometry hierarchy. Preserve audit provenance, import raw/normalized records, project sources, conflict state, enquiry capture and publication/draft flags. Future additive tables—not current requirements—include customer master, transactions/purchase history, documents/evidence, background jobs, usage records and AI request/evidence records. Each needs owner organization ID and provenance/actor timestamps.

## RLS and public access

RLS will apply to every organization-owned table. Normal app/worker transactions establish trusted server-validated organization context; policies deny missing context. Public catalogue access should use an explicit published workspace context and only expose approved published fields/rows, not broad tenant RLS bypass. Service-role credentials are excluded from normal requests.

## Migration conflicts to resolve after discovery

Repository snapshots differ: SQLite has `data_conflicts` and `draft_changes`, while the inspected canonical Supabase SQL snapshot omits them; types/defaults/indexes also differ. Do not choose a snapshot as truth. Compare deployed catalog to all artifacts, classify production-only and code-only structures, then write additive reviewed migrations with NOVA backfill/reconciliation.

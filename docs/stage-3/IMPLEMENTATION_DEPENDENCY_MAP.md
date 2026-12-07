# Implementation dependency map

| Area / actual file | Current responsibility | Multi-tenant impact and future change | Dependencies |
|---|---|---|---|
| `server/db/schema.sql`, `supabase_canonical_schema.sql` | Divergent SQLite/Postgres-style schemas | Replace with a canonical PostgreSQL migration path; add organizations, memberships, settings, ownership columns/indexes/RLS. SQLite remains development fixture only. | Migration sequencing, Supabase deployed state. |
| `server/db/migrations.ts` | SQLite schema markers and data cleanup | Do not use for production tenant backfill; adapt only if local developer fixture needs matching schema. | Canonical migrations. |
| `server/db/supabaseSync.ts` | Global startup hydration and async cloud writes | Retire production read/write mirror; otherwise every fetch/upsert/delete needs verified tenant scope and causes RLS/service-role risk. | Repositories, cutover/reconciliation. |
| `server/db/supabaseClient.ts` | Anonymous/service Supabase clients | Limit service role to controlled migrations/workers; introduce normal application DB role/connection behavior. | Secret management/RLS. |
| `server/middleware/auth.ts` | JWT identity and global role | Resolve active membership, session version and tenant context; replace `requireRole` with permission policy. | Users/memberships, route middleware. |
| `server/routes/crmApi.ts` | Global staff CRM routes/login/uploads | Bind route context before service calls; remove project ID as authority; scope uploads/imports/admin operations. | Auth/policy/repos/storage. |
| `server/routes/publicApi.ts` | Global published discovery/enquiries | Resolve tenant public workspace first; scope slugs/IDs and enquiry creation. | Public routing/organization settings. |
| `server/routes/aiApi.ts` | Public AI request with optional global project slug | Resolve public/staff context and pass it explicitly to AI service. | AI retrieval/policy/rate/metering. |
| `server/services/projectService.ts` | Global project/layout CRUD | Require context in all read/mutation functions and scoped project lookup. | Repository layer/audit/storage. |
| `server/services/propertyService.ts`, `publishService.ts` | Global inventory/drafts/cache | Scope filters, property IDs, drafts and cache keys. | Project scope/audit/repositories. |
| `server/services/excelService.ts` | Import preview/apply and row persistence | Bind import and all rows to context; prevent cross-tenant import ID/project attacks. | Source/evidence/jobs later. |
| `server/services/auditService.ts` | Audit write/list by optional project | Require and persist organization/membership; scope reads. | Policy and immutable audit schema. |
| `server/services/storageService.ts` | Public layouts bucket keyed by project ID | Private tenant prefixes, published derivatives, signed access. | Organization settings/assets/public UI. |
| `server/services/ai/*` | Global Nova aliases, SQLite retrieval/tools/in-memory logs | Context required at every method; scope retrieval/tooling/logging and remove Nova-specific global assumptions. | Tenant repo/evidence/provider policy. |
| `src/App.tsx`, `src/services/api.ts`, views/components | State navigation and global API paths/branding | Add workspace resolution/selector, membership-aware UX and tenant-safe route/API contracts while retaining NOVA compatibility. | Backend contracts/public-domain decision. |
| `tests/*.ts`, especially auth/AI/import/persistence suites | Single-tenant, seed-dependent checks | Add two-tenant fixtures, RLS direct tests and negative isolation contracts; retain existing NOVA regression tests. | Isolated Postgres test environment. |

Implementation order: canonical PostgreSQL migration/repository design → identity/membership/context → scoped service APIs and public workspace resolution → RLS/direct database cutover → storage/import/audit/AI/job scopes → UI/configuration → performance/operational hardening.

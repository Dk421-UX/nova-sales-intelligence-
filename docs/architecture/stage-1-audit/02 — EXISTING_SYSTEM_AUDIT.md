# Existing system audit

## Verified capability inventory

| Module / evidence | Current behavior | Disposition | Reason and SaaS effect |
|---|---|---|---|
| Customer exploration: `src/views/Customer*`, `publicApi.ts` | project cards, property filters, detail, comparison, enquiry, layouts | Extend | Strong pilot experience; requires public workspace/brand resolution and tenant-scoped queries. |
| CRM: `CrmDashboardView.tsx`, `crmApi.ts` | projects, inventory, draft/publish, layouts, audit display | Refactor | Preserves domain functionality but all authenticated users see one global catalog. |
| Property domain: `propertyService.ts`, schema | plots/apartments/shops, geometry, archive/supersede | Reuse/extend | Good domain seed. Add `organization_id`, normalized history/evidence and policy checks. |
| Project/layout domain: `projectService.ts`, `layoutAnalysisService.ts` | project lifecycle, versioning, buildings/floors/layout media | Extend | Static `VERIFIED_LAYOUT_ANALYSES` keyed by Nova IDs must become evidence-backed tenant data. |
| Excel import: `excelService.ts` | sheets, header/mapping heuristics, preview, duplicate/conflict states, transactional local apply | Extend | Valuable ingestion kernel; needs durable blob, job, source/evidence and idempotency design. |
| Auth: `auth.ts`, CRM login | local credentials, bcrypt, signed JWT, two roles | Replace/refactor | Cannot represent organization membership, SSO/MFA, revocation, scopes, or tenant selection. |
| Audit: `auditService.ts`, `audit_logs` | mutation audit rows | Extend | Retain provenance concept but make immutable, tenant scoped, and cover auth/access/import/job/AI decisions. |
| Supabase bridge: `supabaseSync.ts` | startup full hydration + async write-through | Replace incrementally | Unsafe as a long-term production topology; PostgreSQL should be online source queried directly. |
| AI: `services/ai/*` | rules/retrieval, provider call, grounding, in-memory logs | Refactor | Good grounding intent, but global/Nova-specific and lacks durable evaluations/metering/isolation. |
| Tests: `tests/*.ts` | custom regression/integration scripts | Extend | Broad feature intent, but tests are coupled to seed data and inspect source strings; add isolated contract/security tests. |

## What works well

- The product has actual end-to-end inventory operations instead of a static mock: persistent projects/properties, imports, staging and customer publication are represented in schema and services.
- The universal property model accommodates plots and apartments, including building/floor fields and spatial geometry.
- The importer performs useful normalization, header scoring, mapping, duplicate detection, validation and a preview-before-apply workflow.
- Customer-facing queries explicitly exclude drafts, archived and superseded inventory; `propertyService.ts` uses bound query values.
- AI attempts retrieval before generation and performs a grounding/provenance pass.
- Production startup has a readiness gate instead of silently serving while hydration is incomplete.

## Confirmed functional limitations

- App navigation is in-memory; deep links, tenant subdomains/custom domains and browser routing are absent (`src/App.tsx`).
- `src/services/api.ts` stores a bearer JWT in `localStorage`; the client-side redirect is not an authorization boundary.
- Public routes derive identity only from globally unique project slugs/IDs, not a workspace.
- CRM route authorization is role-only. Numerous authenticated read/write routes do not apply `requireRole`, and none checks record ownership.
- `layoutAnalysisService.ts`, `intentRouter.ts`, `grokProvider.ts`, `seed.ts`, config defaults and UI copy are NOVA-specific.
- CRM configurability is low: brand, roles, statuses, labels, import templates and public presentation are primarily code-defined.

## Preserve during migration

Keep API behavior behind compatibility adapters first: public catalogue, interactive layouts, published/draft separation, inventory statuses, import-preview UX, project versions, geometry mapping, and audit-facing UI. Existing NOVA records should be migrated into an initial organization rather than rewritten or re-seeded.

## Refactoring shape

Introduce a request-scoped `TenantContext` and policy layer before changing individual domain services. Then replace direct `getDb()` usage with repositories that require tenant context. Compatibility endpoints can resolve NOVA’s organization until tenant-aware URLs/UI are introduced. This preserves behavior while making unscoped access difficult to write.

## Items requiring further verification

- Actual deployed Supabase schema, RLS state, bucket privacy and production environment values were not queried to avoid credential/external changes.
- Traffic, import size, concurrency, provider bills, backup settings and production monitoring cannot be inferred from source.
- No package vulnerability scan was run because it would require registry access and installation/update decisions. Run a locked dependency scan in CI.

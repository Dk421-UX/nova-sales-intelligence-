# Migration and implementation roadmap

## Guiding rule

Use incremental compatibility changes. Existing NOVA public and CRM flows remain operational while NOVA is migrated into the first organization. Each phase needs a reversible rollout, backup/reconciliation plan, observability and explicit go/no-go criteria.

| Phase | Objective | Existing areas affected | New/change modules | Risks / dependencies | Tests and completion criteria |
|---|---|---|---|---|---|
| 0. Stabilize | Establish baseline and close launch blockers. | `config.ts`, `seed.ts`, `index.ts`, auth/routes. | Secret/bootstrap procedure, CORS/rate-limit/validation policy. | Credential rotation and deploy coordination. | Build/test baseline; startup fails safely without production secret; approved origin and auth abuse tests pass. |
| 1. Tenant foundation | Add organizations/memberships and scoped access without moving business features. | schema files, `auth.ts`, routes, services, `api.ts`, `App.tsx`. | Tenant resolver, `TenantContext`, policy service, RLS migrations, organization UI/session selection. | Backfill mappings, cross-tenant defects. | Two-org integration suite proves list/read/write/search/audit denial across all resource types. |
| 2. Canonical PostgreSQL | Remove SQLite from production write/read path. | `database.ts`, `supabaseSync.ts`, services, deployment. | Postgres repository layer, transactional migrations, outbox, reconciliation tooling. | Data mismatch/downtime. | Snapshot reconciliation counts/checksums; dual-read comparison; rollback tested; no ignored cloud-write failures. |
| 3. Storage and ingest | Evolve Excel into durable universal ingestion. | `excelService.ts`, CRM import UI/routes, storage service. | Sources, documents, batches, evidence, job/outbox/worker, CSV adapter. | PII/files, retries, parser security. | Hash/idempotency/retry tests; malware/type policy; import preserves source/evidence and supports reviewer approval. |
| 4. Knowledge and intelligence | Generalize Nova-specific data/AI. | `services/ai/*`, `layoutAnalysisService.ts`, public UI. | Provider interfaces, tenant-scoped retrieval, evidence citations, evaluation/usage tables. | Prompt leakage/cost/unreliable extraction. | Cross-tenant AI red-team tests; retrieval citations; token/budget records; offline evaluation baseline. |
| 5. Product configuration | Support branded/customer-specific workspaces and commercial controls. | React views/components, public API, config. | Branding/config module, custom domain resolver, roles, subscription/metering. | UX complexity and entitlement bugs. | Tenant branding/cache isolation; permission matrix; metering reconciliation. |
| 6. Scale/operate | Reliable production operations and optional integrations. | deployment and services. | Observability, backup runbooks, queue scaling, webhooks/integration adapters. | Operational maturity. | Load/soak/restore/DR drills meet agreed SLO/RTO/RPO; alert response exercised. |

## Database migration safety

Do not mass-update production first. Create additive tables/columns and migration scripts; take verified backups; map legacy NOVA user/project/property IDs to a generated organization; validate foreign-key and row-count invariants in staging; deploy tenant context in shadow/compatibility mode; backfill in chunks; enable RLS after policy tests; then cut over reads and retire the mirror only after dual-read and reconciliation windows. Record every migration in a single PostgreSQL migration system, not duplicated SQLite/schema files.

## Recommended first implementation milestone

“Tenant foundation and production safety”: fail-closed secrets, an `organizations`/`organization_members` schema, a request-scoped tenant resolver and policy layer, scoped repository interfaces, RLS proof tests, and NOVA backfilled as the sole organization—while leaving the current public project exploration and CRM UI behavior intact. It unlocks safe SaaS work; adding another tenant before it would be unsafe.

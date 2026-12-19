# PostgreSQL migration and cutover strategy

## Additive migration plan

1. Read-only discovery: capture deployed PostgreSQL schema, extensions, roles, policies, storage posture, row counts, checksums/sample data relationships and backup/PITR configuration. This is mandatory because repository SQL snapshots are not proof of deployment state.
2. Establish canonical migration tooling/directory and baseline it against the discovered production schema. Do not execute duplicate `CREATE TABLE IF NOT EXISTS` snapshots as the migration history.
3. Add organizations/memberships and nullable tenant columns to organization-owned tables. Create NOVA organization and membership mappings. Backfill in parent-to-child batches; maintain legacy IDs.
4. Add tenant-first indexes, tenant-aware uniqueness and same-organization foreign key protections. Verify no null/mismatch remains, then enforce non-null.
5. Implement repositories/tenant context/shadow reads. Compare current legacy query output with tenant-scoped PostgreSQL output for NOVA using recorded request cases and count/checksum reconciliation.
6. Add RLS policies and test with non-bypass app/worker roles in staging. Switch application production reads/writes to direct PostgreSQL transactions. End SQLite startup hydration and async sync writes.
7. Monitor reconciliation, errors, query latency/pool saturation and RLS-denied events through a defined stabilization period. Decommission obsolete mirror code only after approval.

## Reconciliation and backups

Before each irreversible enforcement step, take a restorable logical/physical database backup according to provider capabilities and inventory object storage. Validate a restore in isolated infrastructure, establish RPO/RTO, and record expected counts for every legacy table plus project/property/import/audit relationships. Reconciliation must check IDs, tenant assignment, published data snapshots, foreign-key integrity, duplicate uniqueness and audit coverage—not only total row count.

## Shadow reads and cutover conditions

Shadow reads must be read-only, tenant-scoped and sampled without changing customer responses. Log only safe identifiers/counts/correlation data. Cutover requires: migrations reviewed; backup restore proven; NOVA backfill reconciliation clean; all repository contract and two-tenant/RLS tests passing; service role absent from normal data path; direct PostgreSQL health/readiness verified; rollback runbook exercised; and owners approve a maintenance/monitoring plan.

## Rollback

Additive columns/tables allow pre-cutover application rollback without deleting data. After direct writes begin, do not roll back to dual-write SQLite: it recreates split-brain. Roll back to a prior compatible PostgreSQL application release/policy pair, or restore from tested backup only for a validated incident. RLS/policy changes must be versioned and deployed with application expectations; an app-only rollback can create outage or exposure.

## File order for implementation

1. New PostgreSQL migration/connection/repository infrastructure (decision on runner first).
2. `server/config.ts`, startup composition in `server/index.ts`, replace production `database.ts` usage.
3. `server/middleware/auth.ts` plus new tenant-context/policy middleware.
4. Repositories, then refactor `projectService.ts`, `propertyService.ts`, `publishService.ts`, `excelService.ts`, `auditService.ts`, `layoutAnalysisService.ts`, `officialWebsiteService.ts` and `services/ai/*`.
5. Refactor `crmApi.ts`, `publicApi.ts`, `aiApi.ts`, storage and frontend API contracts.
6. Retire production `supabaseSync.ts` paths; update health/tests and add PostgreSQL integration/RLS/migration suites.

## Unresolved decisions

Select migration runner and direct PostgreSQL connection provisioning; confirm Supabase connection/pool constraints; choose local test PostgreSQL lifecycle; define public database access model; finalize permissions/session invalidation; define outbox/job implementation; and inspect live Supabase roles/RLS/schema/backups before any production migration.

# Canonical PostgreSQL architecture design

## Verified current database architecture

The repository has three schema artifacts: `server/db/schema.sql` (SQLite), `server/db/supabase_schema.sql`, and `server/db/supabase_canonical_schema.sql` (PostgreSQL/Supabase-oriented). SQLite schema includes `data_conflicts` and `draft_changes`; the canonical Supabase schema inspected does not include those two tables, and differs in defaults/types and selected fields. `server/db/migrations.ts` is SQLite-only and includes data-specific cleanup migrations. There is no single canonical, ordered PostgreSQL migration system in the repository.

`server/db/database.ts` opens a synchronous `better-sqlite3` database, enables foreign keys/WAL, and initializes from `schema.sql`. `server/db/supabaseSync.ts` hydrates tables into SQLite at startup, then `projectService`, `propertyService`, `publishService`, `excelService`, and `auditService` often call asynchronous `sync*ToSupabase` after local mutation. The sync functions upsert by `id` or delete by `id`, without a transaction shared with local changes. Services use local SQLite for request-time reads.

SQLite transaction boundaries exist in imports, project operations, publishing, seed and hydration. They are local only. Current foreign keys are largely project/import hierarchy based; indexes favor project/status and audit/import lookup, but no database artifact has tenant ownership, RLS, connection pooling or direct PostgreSQL transaction context.

## Target architecture

```mermaid
flowchart LR
 React --> Express
 Express --> Auth[Identity + TenantContext]
 Auth --> Services[Application services]
 Services --> Repos[Repository interfaces]
 Repos --> Tx[PostgreSQL transaction runner]
 Tx --> PG[(Canonical PostgreSQL + RLS)]
 Local[Local development/tests] --> SqliteAdapter[SQLite repository adapter]
 SqliteAdapter --> SQLite[(isolated SQLite)]
```

Production services must use direct PostgreSQL repositories; SQLite is not read, written, hydrated, or synchronized in production. The existing Supabase JS data client/service key is not the normal transactional data access path. It may remain for explicitly privileged storage/admin operations only, with narrow controls.

## PostgreSQL schema source of truth

Adopt one versioned PostgreSQL migration directory/tooling choice before implementation. It must supersede both Supabase SQL snapshots as executable authority. Baseline migration must be reconciled against the actual deployed database, which has not been inspected in this stage. Subsequent migrations are additive, reviewable, repeatable, transactional where PostgreSQL permits, and record checksums/version in a global migrations table.

Reconcile schema differences explicitly, not by copying SQLite DDL: PostgreSQL `timestamptz`, JSONB where queryable, appropriate check constraints, tenant keys/RLS, and indexes based on query plans. Preserve legacy text business IDs initially; use UUIDs for new platform entities.

## Database access rules

- Application services depend on repository contracts, never `getDb()` or Supabase tables directly.
- Every organization-owned read/write contract requires a `TenantContext` or a restricted public context; no default/unscoped overload.
- A transaction runner leases a pool connection, sets transaction-local trusted context, invokes repositories, commits/rolls back, and releases in `finally`.
- Multi-entity domain changes—project reconfiguration, import apply, draft publish, layout replacement and audit/outbox insert—use one PostgreSQL transaction.
- External side effects occur after commit through an outbox/job mechanism, never as ignored inline synchronization.

## Known transition risks

The deployed Supabase schema, connection limits, enabled RLS, backup/PITR and data divergence are unverified. The PostgreSQL client/pooling library choice is unresolved: `pg` exists in dependencies but the current source does not expose a direct transaction repository. Do not claim the SQL snapshots equal production state. Before implementation, capture a read-only schema/data inventory and select one migration runner with operational approval.

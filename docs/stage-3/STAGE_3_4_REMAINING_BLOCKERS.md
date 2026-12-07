# Stage 3.4 remaining blockers

## Resolved in local verification

- **Local PostgreSQL verification (resolved):** Docker Desktop and isolated container `nova-stage34-postgres-test` (`postgres:16`, `127.0.0.1:5433 -> 5432`, `nova_stage34_test`) ran `npm run test:postgres`, `npm run postgres:status`, and `npm run postgres:verify` cleanly on 2026-12-07.

## Remaining external / production blockers

1. **Read-only production catalog discovery:** Provide a least-privileged, read-only PostgreSQL catalog connection (`default_transaction_read_only=on`) or approved Supabase management metadata access covering tables, columns, data types, constraints, indexes, roles, RLS status/policies, and storage buckets/policies without permitting row/schema writes.
2. **Production schema reconciliation:** After read-only discovery, compare live Supabase catalog metadata against repository SQL artifacts (`server/db/schema.sql`, `supabase_canonical_schema.sql`) and approve a canonical additive migration/baseline. Do not build the production baseline from repository snapshots alone.
3. **Production operational approvals:** Obtain explicit operational approval before any NOVA tenant ownership backfill, PostgreSQL RLS enablement, direct PostgreSQL production cutover, or production role provisioning.

# Stage 3.5 readiness

## Ready

The codebase has an opt-in pool, transaction abstraction, migration runner, migration checksum/advisory lock design, local/test configuration guard, SQLite regression coverage and multi-tenant architecture designs. Stage 3.5 planning for organizations, memberships, tenant context and permission contracts can proceed.

## Not ready for implementation/cutover

Do not implement or deploy tenant schema/RLS/direct production PostgreSQL persistence until: an isolated PostgreSQL integration suite passes; production schema/catalog discovery is completed read-only; a canonical baseline and role plan are approved; migration/backfill/reconciliation runbooks are tested; and repository/tenant-context implementation is scheduled.

## Recommended sequence

1. Start Docker or provision a disposable `*_test` PostgreSQL database and run `npm run test:postgres`.
2. Obtain read-only catalog discovery of the intended Supabase production database.
3. Reconcile production catalog against repository schema artifacts and approve canonical additive migration plan.
4. Implement organization identity/membership and transaction-scoped tenant context behind repositories in Stage 3.5; do not enable RLS until direct PostgreSQL integration tests exist.

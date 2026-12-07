# Stage 3.4 remaining blockers

1. Start Docker Desktop or provide a disposable PostgreSQL database whose name includes `test`, `testing`, or `ci`. Set `POSTGRES_ENABLED=true`, and set equal `DATABASE_URL` and `POSTGRES_TEST_DATABASE_URL`; do not use production credentials.
2. Provide a least-privileged, read-only PostgreSQL catalog connection or approved Supabase management metadata access. It must allow catalog/policy/index/constraint inspection and optional aggregate counts only; it must not permit data or schema writes.
3. After those gates, run PostgreSQL integration tests, review real production schema differences, and approve a canonical additive migration/baseline. Do not create the baseline from repository snapshots alone.
4. Obtain explicit production operational approval before any NOVA tenant ownership backfill, RLS enablement, direct PostgreSQL cutover, or role provisioning.

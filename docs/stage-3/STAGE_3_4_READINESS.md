# Stage 3.4 readiness

Ready: explicit pool/health/transaction/migration infrastructure; canonical migration location; checksum/version/advisory-lock foundations; local-only role template; opt-in test command; unchanged SQLite application path.

Not ready: direct PostgreSQL application repositories, deployed schema discovery, reviewed PostgreSQL baseline, production role provisioning, RLS, tenant context middleware, organization tables/backfill, PostgreSQL integration database execution, outbox/jobs, and removal of SQLite/Supabase synchronization.

Recommended next step: provision an isolated local/staging PostgreSQL test database, exercise migration infrastructure including destructive rollback/commit/failure cases, then perform read-only production schema discovery and design the first reviewed additive canonical PostgreSQL migration. Do not enable direct PostgreSQL production persistence yet.

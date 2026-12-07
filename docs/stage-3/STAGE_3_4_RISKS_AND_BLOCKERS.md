# Stage 3.4 risks and blockers

## Blockers

1. No isolated PostgreSQL test database: direct integration tests, transaction lifecycle, migration execution and concurrency remain unverified.
2. Docker daemon unavailable; `psql` unavailable; local PostgreSQL service status could not be inspected with current privileges.
3. Production schema discovery is blocked: existing Supabase REST credentials did not yield catalog metadata and no read-only PostgreSQL/catalog credential was configured.
4. No approved canonical production baseline exists; existing SQLite and Supabase snapshot schemas diverge.

## Risks

- Existing production persistence remains SQLite request-time state plus Supabase hydration/asynchronous writes; split-brain/data-loss risks remain from prior audits.
- Migration runner creates/checks its tracking table using its connection. It must run with a controlled migration role, not future normal application role.
- Integration test safety now requires a test-designated database name, but remote approval via `POSTGRES_TEST_ALLOW_REMOTE=true` is an operator assertion and should be used only for disposable infrastructure.
- RLS, tenant context, direct repositories, role provisioning, storage isolation and AI isolation are not operational.
- The existing AI provider test emits a DNS failure then deterministic fallback; it is not an HTTP 404 based on currently observed test output.

## Requires human approval/access

Start Docker or provide a disposable named PostgreSQL test database; supply read-only production catalog access through a secure channel; approve a migration runner/role provisioning workflow; approve production schema discovery and later NOVA migration/cutover windows. No production action should begin without these.

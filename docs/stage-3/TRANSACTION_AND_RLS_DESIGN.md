# Transaction and RLS design

## Connection pooling and transactions

Use a PostgreSQL pool configured by deployment capacity; select max connections, idle timeout, statement timeout and pool wait timeout only after inspecting Supabase/runtime limits. Each request obtains one client only inside a transaction wrapper and always releases it in `finally`. Do not hold a database connection while calling LLM, storage, HTTP or long document parsing services.

Illustrative transaction sequence:

1. Authenticate identity and resolve active membership outside or at the beginning of a short DB transaction.
2. `BEGIN` (default `READ COMMITTED`; raise isolation only for demonstrated conflicts).
3. `SET LOCAL app.organization_id = <validated UUID>` and, if needed, `SET LOCAL app.user_id`, `app.membership_id`, `app.request_id`. These values come only from server-validated context and parameterized statements.
4. Run scoped repositories, including audit/outbox rows.
5. `COMMIT`; on any error `ROLLBACK`; release client in every path.

Use `SELECT ... FOR UPDATE` or optimistic version columns for contested inventory/publish/import transitions. Map unique/FK/check/serialization failures to safe domain errors; retry only known serialization/deadlock errors with bounded idempotent logic. Never return driver stacks/SQL values to clients. Add `statement_timeout` and cancellation policies to prevent pool exhaustion.

## Roles and RLS

Define at least three database principals:

- **Migration/operator role:** controlled deployment-only role; DDL and controlled data backfill; bypass capability only where necessary.
- **Application role:** normal Express API role; no `BYPASSRLS`, least table privileges, cannot alter policies. All tenant table access occurs under RLS.
- **Worker role:** least privileges for job tables/domain tables; does not bypass RLS and establishes one tenant context per job transaction.

The existing Supabase service-role key bypasses RLS and must not be used for normal API data access. Its use must be isolated to deliberate privileged operations, preferably replaced by a dedicated controlled path.

For each organization-owned table: enable and force RLS; policy predicates compare `organization_id` to `current_setting('app.organization_id', true)::uuid`. Missing/invalid settings must deny. `WITH CHECK` protects inserts/updates, and `USING` protects reads/deletes. Tables with child ownership get direct organization ID and tenant-consistent foreign keys. Public policy access must be separate and limited to explicit published records, or public access should route through a narrowly scoped backend role/context.

## Important caveat

`SET LOCAL` is transaction-scoped and resets at commit/rollback, avoiding connection-pool tenant bleed. It is safe only if application users cannot execute arbitrary SQL or set arbitrary DB settings. Test using the actual non-bypass app role. RLS does not protect Supabase Storage, cache, external vector indexes or service-role clients; each needs its own context enforcement.

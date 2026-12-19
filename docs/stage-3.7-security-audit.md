# Stage 3.7 — RLS Security and Role Architecture Audit

## 1. Current Role and Ownership Inspection (`nova_stage34_test`)

Verified via `pg_roles` and `pg_tables` on `nova-stage34-postgres-test`:

- **Current connection role (`nova_test`):** `rolsuper = true`, `rolbypassrls = true`, `rolcreaterole = true`, `rolcreatedb = true`, `rolcanlogin = true`.
- **Table ownership:** `nova_test` owns all 25 tables in schema `public` (`app_schema_migrations`, 8 Stage 3.5 identity/RBAC tables, and 16 Stage 3.6 domain tables).
- **RLS status prior to Stage 3.7:** `rowsecurity = false` on all 25 tables.

## 2. Security Gaps Identified at Audit

1. **Superuser / `BYPASSRLS` connection risk:** Because `nova_test` has `rolsuper = true` and `rolbypassrls = true`, enabling RLS alone would have zero effect on queries executed through the current `pg.Pool` connection.
2. **Table ownership bypass risk:** Even without `BYPASSRLS`, a role that owns a table bypasses RLS unless `FORCE ROW LEVEL SECURITY` is enabled—and application roles must never own domain tables regardless.
3. **Pool connection separation:** `server/db/postgres/pool.ts` currently exposes one `getPostgresPool()` reading `DATABASE_URL` (`nova_test`). Migrations require the owner/admin role (`DATABASE_URL`), whereas normal application queries must connect via a restricted `DATABASE_APP_URL` (`nova_app`, `NOSUPERUSER`, `NOBYPASSRLS`) and fail safely if an unexpected privileged role is active.
4. **Transaction context (`app.tenant_mode`):** `server/db/postgres/transaction.ts` sets `app.organization_id`, `app.user_id`, `app.membership_id`, and `app.request_id` via `set_config(..., true)`, but does not yet set `app.tenant_mode` (`staff` / `public` / `system`) for PostgreSQL RLS policies to distinguish restricted public reads from full staff CRUD.
5. **Public vs. staff policy separation:** Public catalog queries (`PublicContext`) must only read published projects, published active layouts, published non-archived non-superseded properties, and submit `enquiries` (`INSERT` only), with zero access to `draft_changes`, `imports`, `import_rows`, `data_conflicts`, `audit_logs`, or `enquiries` reads.
6. **Append-only audit log enforcement:** `audit_logs` should deny `UPDATE` and `DELETE` privileges to `nova_app` and `nova_worker` at the PostgreSQL grant layer.

## 3. Target Role & Connection Architecture

| Role | Attributes | Purpose | Table Ownership |
|---|---|---|---|
| Migration / operator (`nova_test` in local test) | `CREATEROLE` / owner of schema tables | Runs `migrationRunner.ts` (`0001`–`0004`), provisions roles & RLS | Owns all 25 tables |
| `nova_app` | `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS` | Express API pool (`DATABASE_APP_URL`) | Owns zero tables |
| `nova_worker` | `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS` | Future background jobs | Owns zero tables |

## 4. Pooled Connection & Nested Transaction Assessment

- `withPostgresTransaction` and `withTenantTransaction` always acquire a fresh `PoolClient`, run `BEGIN`, install `set_config($1, $2, true)` (`is_local = true`), execute the callback, `COMMIT` or `ROLLBACK`, and `release()` in `finally`.
- Because `is_local = true` scopes settings strictly to the current transaction, pooled connections reset all `app.*` settings upon commit or rollback.
- Nested calls passing an existing `tx` (`DbExecutor`) reuse the already-scoped transaction without overwriting or clearing `app.organization_id`.

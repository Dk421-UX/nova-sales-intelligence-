# Stage 3.8 — Production Schema Discovery Report

**Status:** **BLOCKED (External Production Catalog Access Unavailable)**  
**Discovery Mode Attempted:** Read-only metadata & catalog probe from local workspace  
**Production Mutations Performed:** **0 (None)**

---

## 1. Discovery Verdict

Live read-only production PostgreSQL discovery could **not** be executed because no direct PostgreSQL connection string (`DATABASE_URL` or read-only `pg_catalog` role), Supabase PostgreSQL pooler URI, or Supabase Management API token is configured in the environment.

- Supabase REST credentials (`SUPABASE_URL` + keys) were verified present as environment variable names, and earlier REST metadata probes did not expose PostgreSQL catalog metadata (`pg_class`, `pg_policies`, `pg_roles`, `information_schema`, constraints, or applied migration tables).
- In accordance with Stage 3.8 non-negotiable safety rules, production schemas, applied migrations, RLS state, and row counts are marked **`UNKNOWN / BLOCKED`** rather than guessed.

---

## 2. Prepared Read-Only Discovery Asset

All discovery SQL is prepared in [`scripts/postgres/production-discovery-queries.sql`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/scripts/postgres/production-discovery-queries.sql) with strict read-only protections:

- Sets `SET default_transaction_read_only = on;` and `SET statement_timeout = '10000';`
- Inspects only:
  1. Server version, connected role, and installed PostgreSQL extensions (`pg_extension`)
  2. Schemas, tables, column types, defaults, and nullability (`information_schema.tables`, `information_schema.columns`)
  3. Primary keys, unique constraints, foreign keys, indexes, and migration tracking tables (`schema_migrations`, `_prisma_migrations`, `supabase_migrations`, `postgres_schema_migrations`)
  4. Functions, triggers, and sequences in `public`
  5. Database roles (`pg_roles` flags: `rolsuper`, `rolbypassrls`, `rolcanlogin`), RLS flags (`relrowsecurity`, `relforcerowsecurity`), active policies (`pg_policies`), and table grants (`information_schema.table_privileges`)
  6. Supabase Storage bucket definitions (`storage.buckets` metadata only)
  7. Aggregate estimated row counts and relation sizes (`pg_stat_user_tables`) — **zero PII selected**

---

## 3. Exact Access Prerequisite to Unblock Phase B

To complete live Phase B discovery without risking production writes:

1. Provide a **read-only PostgreSQL connection URI** (`psql` / TLS `sslmode=require`) backed by a dedicated non-superuser role with `pg_read_all_stats` + metadata `SELECT` (or Supabase read-only dashboard SQL execution of `scripts/postgres/production-discovery-queries.sql`).
2. Save the sanitized catalog output into `docs/stage-3.8/` and re-run Phase C reconciliation against live output.

---

## 4. Downstream Gates Blocked Until Phase B Completes

1. Live schema reconciliation against `0001`–`0004`
2. Exact production diff proposal (`ALTER` / additive Stage 3.8 migration decision, if any)
3. Verified production backup & PITR confirmation
4. Any NOVA production backfill or controlled cutover execution

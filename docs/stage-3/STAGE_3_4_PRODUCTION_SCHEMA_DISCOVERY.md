# Stage 3.4 production schema discovery

## Verified facts

- Environment key-name audit on 2026-12-07 confirmed `.env` defines `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_PUBLISHABLE_KEY`, and `SUPABASE_SECRET_KEY`, with no `DATABASE_URL` or read-only PostgreSQL catalog connection string.
- Earlier head-only Supabase REST/storage metadata attempts via configured server-side client credentials returned no usable schema, index, constraint, role, or policy metadata and were stopped without writes.
- No secret values were printed, committed, or modified.

## Not verified (external dependency)

None of the following production facts are established from live catalog inspection: PostgreSQL version; catalog schemas, tables, columns, and data types; primary, foreign, unique, and check constraints; indexes; extensions; migration history; RLS enablement and policies; database roles and privileges; storage buckets and policies; or row counts. Existing local `schema.sql` and Supabase snapshot files are historical repository artifacts, not verified production state.

## Required read-only access

Provide either a production-safe, least-privileged read-only PostgreSQL catalog connection or approved Supabase management/catalog access with permission to inspect only metadata (`pg_catalog`, `information_schema`, policy/index/constraint views, storage bucket metadata) and optional aggregate counts. Do not paste credentials in chat. The discovery procedure must use a read-only role, set `default_transaction_read_only=on`, query no customer rows, redact URLs/credentials from output, and store sensitive inventory outside source control.

## Production safety statement

Production was not contacted during final Stage 3.4 local verification, and no production schema, data, RLS, role, migration, bucket, or storage policy change was performed.

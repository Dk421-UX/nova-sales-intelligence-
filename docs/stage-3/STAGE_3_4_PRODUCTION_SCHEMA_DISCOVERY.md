# Stage 3.4 production schema discovery

## Verified facts

Environment presence checks found configured Supabase URL and key variables. No direct `DATABASE_URL` was configured. A head-only Supabase REST probe over known table names was attempted through the existing server-side admin client. It produced unavailable/no usable metadata and was stopped before completion; it executed no writes and returned no row data or credentials.

## Not verified

None of the following production facts are established: PostgreSQL version; catalog schemas/tables/columns/types; primary/foreign/unique/check constraints; indexes; extensions; migration history; RLS enablement/policies; database roles/privileges; storage buckets/policies; or row counts. Existing local `schema.sql` and Supabase snapshot files are historical repository artifacts, not evidence of deployed production state.

## Required read-only access

Provide either a production-safe read-only PostgreSQL catalog connection or approved Supabase management/catalog access with permission to inspect only metadata (`pg_catalog`, `information_schema`, policy/index/constraint views) and optional aggregate counts. Do not provide service credentials in chat. The discovery procedure must use a read-only role, set `default_transaction_read_only=on`, query no customer rows, redact URLs/credentials from output, and save a metadata inventory outside source control if sensitive.

## Production safety statement

Production was not modified. No production schema, data, RLS, role, migration, bucket or storage policy change was performed.

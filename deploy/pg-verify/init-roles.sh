#!/bin/sh
set -eu

# Reproducible least-privilege role bootstrap for VIYAAN CONNECT PostgreSQL 16 verification.
# - Migration admin ($POSTGRES_USER) owns the database & schema and runs migrations ONLY.
# - nova_app and nova_worker are strictly non-superuser, NOBYPASSRLS roles.
# - CREATE on schema public is revoked from PUBLIC so restricted roles cannot alter schema.

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v db_name="$POSTGRES_DB" \
  -v app_pass="$VIYAAN_APP_PASSWORD" \
  -v worker_pass="$VIYAAN_WORKER_PASSWORD" <<'EOSQL'
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

SELECT format(
  'CREATE ROLE nova_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L',
  :'app_pass'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') \gexec

SELECT format(
  'CREATE ROLE nova_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L',
  :'worker_pass'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') \gexec

SELECT format('GRANT CONNECT ON DATABASE %I TO nova_app, nova_worker', :'db_name') \gexec
GRANT USAGE ON SCHEMA public TO nova_app, nova_worker;
EOSQL

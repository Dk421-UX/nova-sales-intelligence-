-- =============================================================================
-- Stage 3.8 — Production Read-Only PostgreSQL & Supabase Discovery Queries
-- =============================================================================
-- Safety:
--   1. Forces session read-only mode so no DDL/DML writes can occur.
--   2. Queries catalog metadata, security/RLS settings, and aggregate counts only.
--   3. Never selects emails, phone numbers, names, tokens, passwords, or PII.
--   4. Run ONLY with a least-privilege read-only inspection role or approved
--      read-only connection session.
-- =============================================================================

SET default_transaction_read_only = on;
SET statement_timeout = '10000';

-- -----------------------------------------------------------------------------
-- 1. Environment & Session Identity
-- -----------------------------------------------------------------------------
SELECT
    current_database() AS database_name,
    current_user AS connected_role,
    session_user AS session_role,
    version() AS server_version,
    current_setting('server_version_num') AS server_version_num,
    pg_is_in_recovery() AS is_replica;

-- Check whether any Supabase / custom GUCs or extensions are installed
SELECT
    extname AS extension_name,
    extversion AS extension_version,
    nspname AS extension_schema
FROM pg_extension e
JOIN pg_namespace n ON n.oid = e.extnamespace
ORDER BY extname;

-- -----------------------------------------------------------------------------
-- 2. Schemas & Tables Overview
-- -----------------------------------------------------------------------------
SELECT
    table_schema,
    table_name,
    table_type
FROM information_schema.tables
WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
ORDER BY table_schema, table_name;

-- Columns, data types, nullability, and defaults for public & app schemas
SELECT
    c.table_schema,
    c.table_name,
    c.ordinal_position,
    c.column_name,
    c.data_type,
    c.udt_name,
    c.character_maximum_length,
    c.is_nullable,
    c.column_default
FROM information_schema.columns c
WHERE c.table_schema IN ('public', 'storage', 'auth')
ORDER BY c.table_schema, c.table_name, c.ordinal_position;

-- -----------------------------------------------------------------------------
-- 3. Primary Keys, Foreign Keys, Unique Constraints & Indexes
-- -----------------------------------------------------------------------------
SELECT
    tc.table_schema,
    tc.table_name,
    tc.constraint_name,
    tc.constraint_type,
    string_agg(kcu.column_name, ', ' ORDER BY kcu.ordinal_position) AS columns
FROM information_schema.table_constraints tc
LEFT JOIN information_schema.key_column_usage kcu
    ON tc.constraint_schema = kcu.constraint_schema
    AND tc.constraint_name = kcu.constraint_name
WHERE tc.table_schema = 'public'
GROUP BY tc.table_schema, tc.table_name, tc.constraint_name, tc.constraint_type
ORDER BY tc.table_name, tc.constraint_type, tc.constraint_name;

-- Foreign key targets
SELECT
    tc.table_name AS source_table,
    kcu.column_name AS source_column,
    ccu.table_name AS target_table,
    ccu.column_name AS target_column,
    rc.delete_rule,
    rc.update_rule
FROM information_schema.table_constraints tc
JOIN information_schema.key_column_usage kcu
    ON tc.constraint_schema = kcu.constraint_schema
    AND tc.constraint_name = kcu.constraint_name
JOIN information_schema.referential_constraints rc
    ON tc.constraint_schema = rc.constraint_schema
    AND tc.constraint_name = rc.constraint_name
JOIN information_schema.constraint_column_usage ccu
    ON rc.unique_constraint_schema = ccu.constraint_schema
    AND rc.unique_constraint_name = ccu.constraint_name
WHERE tc.constraint_type = 'FOREIGN KEY'
  AND tc.table_schema = 'public'
ORDER BY tc.table_name, kcu.column_name;

-- Indexes on public schema
SELECT
    schemaname,
    tablename,
    indexname,
    indexdef
FROM pg_indexes
WHERE schemaname = 'public'
ORDER BY tablename, indexname;

-- Applied migration tracking tables (if any exist)
SELECT
    table_schema,
    table_name
FROM information_schema.tables
WHERE table_name IN ('app_schema_migrations', 'schema_migrations', '_prisma_migrations', 'supabase_migrations')
   OR table_schema = 'supabase_migrations';

-- -----------------------------------------------------------------------------
-- 4. Functions, Triggers, Views, and Sequences
-- -----------------------------------------------------------------------------
SELECT
    n.nspname AS schema_name,
    p.proname AS function_name,
    pg_get_function_identity_arguments(p.oid) AS arguments,
    p.prosecdef AS security_definer
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
ORDER BY p.proname;

SELECT
    event_object_schema,
    event_object_table,
    trigger_name,
    action_timing,
    event_manipulation
FROM information_schema.triggers
WHERE trigger_schema = 'public'
ORDER BY event_object_table, trigger_name;

SELECT
    sequence_schema,
    sequence_name,
    data_type
FROM information_schema.sequences
WHERE sequence_schema = 'public'
ORDER BY sequence_name;

-- -----------------------------------------------------------------------------
-- 5. Security, Roles, Grants & Row-Level Security (RLS) State
-- -----------------------------------------------------------------------------
SELECT
    rolname,
    rolsuper,
    rolbypassrls,
    rolcanlogin,
    rolcreaterole,
    rolcreatedb,
    rolconnlimit
FROM pg_roles
WHERE rolname NOT LIKE 'pg_%'
ORDER BY rolname;

SELECT
    n.nspname AS schema_name,
    c.relname AS table_name,
    c.relrowsecurity AS rls_enabled,
    c.relforcerowsecurity AS rls_forced
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind = 'r'
ORDER BY c.relname;

SELECT
    schemaname,
    tablename,
    policyname,
    permissive,
    roles,
    cmd,
    qual,
    with_check
FROM pg_policies
WHERE schemaname IN ('public', 'storage')
ORDER BY schemaname, tablename, policyname;

SELECT
    grantee,
    table_schema,
    table_name,
    string_agg(privilege_type, ', ' ORDER BY privilege_type) AS privileges
FROM information_schema.table_privileges
WHERE table_schema = 'public'
GROUP BY grantee, table_schema, table_name
ORDER BY table_name, grantee;

-- -----------------------------------------------------------------------------
-- 6. Storage Buckets (Supabase Storage, if storage schema exists)
-- -----------------------------------------------------------------------------
-- Run only if information_schema confirms storage.buckets exists:
SELECT
    id,
    name,
    public,
    file_size_limit,
    allowed_mime_types,
    created_at
FROM storage.buckets
ORDER BY name;

-- -----------------------------------------------------------------------------
-- 7. Aggregate-Only Table Row Counts (Zero PII)
-- -----------------------------------------------------------------------------
-- Fast planner/stat estimates across all public tables (works even on large tables)
SELECT
    schemaname,
    relname AS table_name,
    n_live_tup AS estimated_live_rows,
    n_dead_tup AS estimated_dead_rows,
    pg_size_pretty(pg_total_relation_size(relid)) AS total_size
FROM pg_stat_user_tables
WHERE schemaname IN ('public', 'storage')
ORDER BY schemaname, relname;

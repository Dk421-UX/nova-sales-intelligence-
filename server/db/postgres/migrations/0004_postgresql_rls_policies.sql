-- Stage 3.7: Restricted PostgreSQL roles, minimal privileges, and enforced Row-Level Security (RLS).
-- Additive migration only. Does not modify 0001, 0002, or 0003.

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
        CREATE ROLE nova_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    ELSE
        ALTER ROLE nova_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
        CREATE ROLE nova_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    ELSE
        ALTER ROLE nova_worker NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    END IF;
END
$$;

-- Fail-closed transaction-local context helpers.
-- Missing, empty, or malformed values evaluate to NULL, causing all RLS USING/WITH CHECK predicates to deny.
CREATE OR REPLACE FUNCTION app_current_organization_id()
RETURNS UUID
LANGUAGE sql
STABLE
AS $$
    SELECT CASE
        WHEN COALESCE(current_setting('app.organization_id', true), '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        THEN current_setting('app.organization_id', true)::uuid
        ELSE NULL
    END;
$$;

CREATE OR REPLACE FUNCTION app_current_tenant_mode()
RETURNS TEXT
LANGUAGE sql
STABLE
AS $$
    SELECT CASE
        WHEN current_setting('app.tenant_mode', true) IN ('staff', 'public', 'system')
        THEN current_setting('app.tenant_mode', true)
        ELSE NULL
    END;
$$;

-- Baseline privilege hardening
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;

GRANT USAGE ON SCHEMA public TO nova_app, nova_worker;
GRANT EXECUTE ON FUNCTION app_current_organization_id(), app_current_tenant_mode() TO nova_app, nova_worker;

-- Stage 3.5 identity & RBAC table grants for nova_app (never owns tables, no schema/migration privileges)
GRANT SELECT, INSERT, UPDATE ON platform_users TO nova_app;
GRANT SELECT, INSERT, UPDATE ON organizations TO nova_app;
GRANT SELECT, INSERT, UPDATE ON organization_settings TO nova_app;
GRANT SELECT, INSERT, UPDATE ON organization_memberships TO nova_app;
GRANT SELECT ON permissions TO nova_app;
GRANT SELECT, INSERT, UPDATE ON organization_roles TO nova_app;
GRANT SELECT, INSERT ON role_permissions TO nova_app;
GRANT SELECT, INSERT, DELETE ON membership_roles TO nova_app;

-- Stage 3.6 domain table grants for nova_app (protected by enforced RLS below)
GRANT SELECT, INSERT, UPDATE, DELETE ON
    projects,
    project_media,
    layouts,
    buildings,
    floors,
    properties,
    property_geometry,
    data_conflicts,
    enquiries,
    official_content_cache
TO nova_app;

GRANT SELECT, INSERT, UPDATE ON
    project_sources,
    imports
TO nova_app;

GRANT SELECT, INSERT ON
    project_versions,
    import_rows,
    audit_logs
TO nova_app;

GRANT SELECT, INSERT, DELETE ON
    draft_changes
TO nova_app;

-- Minimal grants for nova_worker (protected by enforced RLS below)
GRANT SELECT ON organizations, organization_settings TO nova_worker;
GRANT SELECT, INSERT, UPDATE ON
    projects,
    properties,
    imports,
    import_rows,
    data_conflicts,
    project_sources,
    official_content_cache
TO nova_worker;
GRANT SELECT, INSERT ON audit_logs TO nova_worker;

-- Enable and FORCE RLS on all 16 organization-owned domain tables
ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE projects FORCE ROW LEVEL SECURITY;

ALTER TABLE project_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_versions FORCE ROW LEVEL SECURITY;

ALTER TABLE project_media ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_media FORCE ROW LEVEL SECURITY;

ALTER TABLE project_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_sources FORCE ROW LEVEL SECURITY;

ALTER TABLE layouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE layouts FORCE ROW LEVEL SECURITY;

ALTER TABLE buildings ENABLE ROW LEVEL SECURITY;
ALTER TABLE buildings FORCE ROW LEVEL SECURITY;

ALTER TABLE floors ENABLE ROW LEVEL SECURITY;
ALTER TABLE floors FORCE ROW LEVEL SECURITY;

ALTER TABLE properties ENABLE ROW LEVEL SECURITY;
ALTER TABLE properties FORCE ROW LEVEL SECURITY;

ALTER TABLE property_geometry ENABLE ROW LEVEL SECURITY;
ALTER TABLE property_geometry FORCE ROW LEVEL SECURITY;

ALTER TABLE data_conflicts ENABLE ROW LEVEL SECURITY;
ALTER TABLE data_conflicts FORCE ROW LEVEL SECURITY;

ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;

ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE ROW LEVEL SECURITY;

ALTER TABLE draft_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE draft_changes FORCE ROW LEVEL SECURITY;

ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;

ALTER TABLE enquiries ENABLE ROW LEVEL SECURITY;
ALTER TABLE enquiries FORCE ROW LEVEL SECURITY;

ALTER TABLE official_content_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE official_content_cache FORCE ROW LEVEL SECURITY;

-- 1. projects
DROP POLICY IF EXISTS projects_staff_isolation ON projects;
CREATE POLICY projects_staff_isolation ON projects
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

DROP POLICY IF EXISTS projects_public_published_read ON projects;
CREATE POLICY projects_public_published_read ON projects
    FOR SELECT
    USING (app_current_tenant_mode() = 'public' AND organization_id = app_current_organization_id() AND is_published = true);

-- 2. project_versions (staff/system only; no public access)
DROP POLICY IF EXISTS project_versions_staff_isolation ON project_versions;
CREATE POLICY project_versions_staff_isolation ON project_versions
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

-- 3. project_media
DROP POLICY IF EXISTS project_media_staff_isolation ON project_media;
CREATE POLICY project_media_staff_isolation ON project_media
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

DROP POLICY IF EXISTS project_media_public_read ON project_media;
CREATE POLICY project_media_public_read ON project_media
    FOR SELECT
    USING (app_current_tenant_mode() = 'public' AND organization_id = app_current_organization_id() AND is_published = true);

-- 4. project_sources
DROP POLICY IF EXISTS project_sources_staff_isolation ON project_sources;
CREATE POLICY project_sources_staff_isolation ON project_sources
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

DROP POLICY IF EXISTS project_sources_public_read ON project_sources;
CREATE POLICY project_sources_public_read ON project_sources
    FOR SELECT
    USING (app_current_tenant_mode() = 'public' AND organization_id = app_current_organization_id());

-- 5. layouts
DROP POLICY IF EXISTS layouts_staff_isolation ON layouts;
CREATE POLICY layouts_staff_isolation ON layouts
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

DROP POLICY IF EXISTS layouts_public_published_read ON layouts;
CREATE POLICY layouts_public_published_read ON layouts
    FOR SELECT
    USING (app_current_tenant_mode() = 'public' AND organization_id = app_current_organization_id() AND status = 'PUBLISHED' AND is_active = true);

-- 6. buildings
DROP POLICY IF EXISTS buildings_staff_isolation ON buildings;
CREATE POLICY buildings_staff_isolation ON buildings
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

DROP POLICY IF EXISTS buildings_public_read ON buildings;
CREATE POLICY buildings_public_read ON buildings
    FOR SELECT
    USING (app_current_tenant_mode() = 'public' AND organization_id = app_current_organization_id());

-- 7. floors
DROP POLICY IF EXISTS floors_staff_isolation ON floors;
CREATE POLICY floors_staff_isolation ON floors
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

DROP POLICY IF EXISTS floors_public_read ON floors;
CREATE POLICY floors_public_read ON floors
    FOR SELECT
    USING (app_current_tenant_mode() = 'public' AND organization_id = app_current_organization_id());

-- 8. properties
DROP POLICY IF EXISTS properties_staff_isolation ON properties;
CREATE POLICY properties_staff_isolation ON properties
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

DROP POLICY IF EXISTS properties_public_published_read ON properties;
CREATE POLICY properties_public_published_read ON properties
    FOR SELECT
    USING (
        app_current_tenant_mode() = 'public'
        AND organization_id = app_current_organization_id()
        AND is_published = true
        AND is_archived = false
        AND is_superseded = false
    );

-- 9. property_geometry
DROP POLICY IF EXISTS property_geometry_staff_isolation ON property_geometry;
CREATE POLICY property_geometry_staff_isolation ON property_geometry
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

DROP POLICY IF EXISTS property_geometry_public_read ON property_geometry;
CREATE POLICY property_geometry_public_read ON property_geometry
    FOR SELECT
    USING (app_current_tenant_mode() = 'public' AND organization_id = app_current_organization_id());

-- 10. data_conflicts (staff/system only; no public access)
DROP POLICY IF EXISTS data_conflicts_staff_isolation ON data_conflicts;
CREATE POLICY data_conflicts_staff_isolation ON data_conflicts
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

-- 11. imports (staff/system only; no public access)
DROP POLICY IF EXISTS imports_staff_isolation ON imports;
CREATE POLICY imports_staff_isolation ON imports
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

-- 12. import_rows (staff/system only; no public access)
DROP POLICY IF EXISTS import_rows_staff_isolation ON import_rows;
CREATE POLICY import_rows_staff_isolation ON import_rows
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

-- 13. draft_changes (staff/system only; no public access)
DROP POLICY IF EXISTS draft_changes_staff_isolation ON draft_changes;
CREATE POLICY draft_changes_staff_isolation ON draft_changes
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

-- 14. audit_logs (staff/system append-only; no public access)
DROP POLICY IF EXISTS audit_logs_staff_select ON audit_logs;
CREATE POLICY audit_logs_staff_select ON audit_logs
    FOR SELECT
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

DROP POLICY IF EXISTS audit_logs_staff_insert ON audit_logs;
CREATE POLICY audit_logs_staff_insert ON audit_logs
    FOR INSERT
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

-- 15. enquiries (staff/system full scoped; public INSERT-only, zero public SELECT)
DROP POLICY IF EXISTS enquiries_staff_isolation ON enquiries;
CREATE POLICY enquiries_staff_isolation ON enquiries
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

DROP POLICY IF EXISTS enquiries_public_insert ON enquiries;
CREATE POLICY enquiries_public_insert ON enquiries
    FOR INSERT
    WITH CHECK (app_current_tenant_mode() = 'public' AND organization_id = app_current_organization_id());

-- 16. official_content_cache
DROP POLICY IF EXISTS official_content_cache_staff_isolation ON official_content_cache;
CREATE POLICY official_content_cache_staff_isolation ON official_content_cache
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

DROP POLICY IF EXISTS official_content_cache_public_read ON official_content_cache;
CREATE POLICY official_content_cache_public_read ON official_content_cache
    FOR SELECT
    USING (app_current_tenant_mode() = 'public' AND organization_id = app_current_organization_id() AND status = 'ACTIVE');

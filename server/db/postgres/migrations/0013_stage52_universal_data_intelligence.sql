-- Stage 5.2: Universal Data Intelligence Platform
-- Additive PostgreSQL migration: Data Source Registry, Custom Versioned Schemas,
-- Organization Data Catalog, and Schema Drift Observability.
-- All tables enforce ENABLE + FORCE ROW LEVEL SECURITY under restricted nova_app / nova_worker roles.

CREATE TABLE IF NOT EXISTS data_sources (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  source_type TEXT NOT NULL DEFAULT 'FILE_UPLOAD' CHECK (source_type IN ('FILE_UPLOAD', 'SPREADSHEET', 'CSV', 'API_FUTURE', 'DATABASE_FUTURE', 'CLOUD_STORAGE_FUTURE')),
  description TEXT,
  connection_status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (connection_status IN ('ACTIVE', 'PAUSED', 'ERROR', 'ARCHIVED')),
  retention_days INTEGER NOT NULL DEFAULT 365 CHECK (retention_days >= 30 AND retention_days <= 3650),
  data_classification TEXT NOT NULL DEFAULT 'INTERNAL' CHECK (data_classification IN ('PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'RESTRICTED', 'PERSONAL_DATA')),
  last_file_checksum TEXT,
  last_schema_snapshot JSONB,
  last_synced_at TIMESTAMPTZ,
  last_error TEXT,
  owner_user_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_data_sources_org_status ON data_sources (organization_id, connection_status);
CREATE INDEX IF NOT EXISTS idx_data_sources_org_checksum ON data_sources (organization_id, last_file_checksum);

CREATE TABLE IF NOT EXISTS organization_custom_schemas (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  entity_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  industry_profile TEXT NOT NULL DEFAULT 'universal',
  version INTEGER NOT NULL DEFAULT 1,
  fields_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DEPRECATED')),
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, entity_key, version)
);

CREATE INDEX IF NOT EXISTS idx_custom_schemas_org_entity ON organization_custom_schemas (organization_id, entity_key, version DESC);

CREATE TABLE IF NOT EXISTS data_catalog_assets (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  source_id TEXT REFERENCES data_sources(id) ON DELETE SET NULL,
  asset_type TEXT NOT NULL CHECK (asset_type IN ('WORKBOOK', 'WORKSHEET', 'CSV_DATASET', 'SCHEMA', 'MAPPING_PROFILE', 'IMPORT_SESSION')),
  name TEXT NOT NULL,
  description TEXT,
  file_checksum TEXT,
  data_classification TEXT NOT NULL DEFAULT 'INTERNAL' CHECK (data_classification IN ('PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'RESTRICTED', 'PERSONAL_DATA')),
  row_count INTEGER NOT NULL DEFAULT 0,
  column_count INTEGER NOT NULL DEFAULT 0,
  schema_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  quality_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  lineage_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  owner_user_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_catalog_assets_org_type ON data_catalog_assets (organization_id, asset_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_catalog_assets_org_checksum ON data_catalog_assets (organization_id, file_checksum);

CREATE TABLE IF NOT EXISTS schema_drift_events (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  source_id TEXT REFERENCES data_sources(id) ON DELETE SET NULL,
  asset_id TEXT REFERENCES data_catalog_assets(id) ON DELETE SET NULL,
  severity TEXT NOT NULL CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH')),
  summary TEXT NOT NULL,
  drift_details JSONB NOT NULL DEFAULT '{}'::jsonb,
  review_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (review_status IN ('PENDING', 'ACKNOWLEDGED', 'ACCEPTED', 'REJECTED')),
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_schema_drift_org_status ON schema_drift_events (organization_id, review_status, created_at DESC);

-- Enable & Force Row-Level Security on all 4 Stage 5.2 tables
ALTER TABLE data_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE data_sources FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_data_sources ON data_sources;
CREATE POLICY tenant_isolation_data_sources ON data_sources
  USING (organization_id = app_current_organization_id())
  WITH CHECK (organization_id = app_current_organization_id());

ALTER TABLE organization_custom_schemas ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_custom_schemas FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_custom_schemas ON organization_custom_schemas;
CREATE POLICY tenant_isolation_custom_schemas ON organization_custom_schemas
  USING (organization_id = app_current_organization_id())
  WITH CHECK (organization_id = app_current_organization_id());

ALTER TABLE data_catalog_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE data_catalog_assets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_catalog_assets ON data_catalog_assets;
CREATE POLICY tenant_isolation_catalog_assets ON data_catalog_assets
  USING (organization_id = app_current_organization_id())
  WITH CHECK (organization_id = app_current_organization_id());

ALTER TABLE schema_drift_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE schema_drift_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_schema_drift ON schema_drift_events;
CREATE POLICY tenant_isolation_schema_drift ON schema_drift_events
  USING (organization_id = app_current_organization_id())
  WITH CHECK (organization_id = app_current_organization_id());

-- Grant DML privileges to restricted application & worker roles
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      data_sources,
      organization_custom_schemas,
      data_catalog_assets,
      schema_drift_events
    TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      data_sources,
      organization_custom_schemas,
      data_catalog_assets,
      schema_drift_events
    TO nova_worker;
  END IF;
END
$$;

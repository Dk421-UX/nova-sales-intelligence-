-- Stage 4.1: Universal Real Estate Data Ingestion Engine
-- Additive migration only. Preserves 0001, 0002, 0003, and 0004 intact.

ALTER TABLE imports
    ADD COLUMN IF NOT EXISTS dataset_category TEXT NOT NULL DEFAULT 'PROPERTIES'
        CHECK (dataset_category IN (
            'CUSTOMERS',
            'CUSTOMER_CONTACTS',
            'PROJECTS',
            'PROPERTIES',
            'BUILDINGS',
            'FLOORS',
            'INVENTORY',
            'PURCHASE_RECORDS',
            'ENQUIRIES',
            'OTHER_UNKNOWN'
        )),
    ADD COLUMN IF NOT EXISTS classification_confidence DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    ADD COLUMN IF NOT EXISTS lifecycle_status TEXT NOT NULL DEFAULT 'READY_FOR_REVIEW'
        CHECK (lifecycle_status IN (
            'UPLOADED',
            'ANALYZING',
            'READY_FOR_REVIEW',
            'APPROVED',
            'PROCESSING',
            'COMPLETED',
            'FAILED',
            'CANCELLED',
            'PARTIALLY_COMPLETED',
            'NEEDS_ATTENTION'
        )),
    ADD COLUMN IF NOT EXISTS source_storage_key TEXT,
    ADD COLUMN IF NOT EXISTS source_mime_type TEXT,
    ADD COLUMN IF NOT EXISTS source_size_bytes BIGINT,
    ADD COLUMN IF NOT EXISTS source_sha256 TEXT,
    ADD COLUMN IF NOT EXISTS source_encoding TEXT,
    ADD COLUMN IF NOT EXISTS mapping_config JSONB,
    ADD COLUMN IF NOT EXISTS mapping_template_id TEXT,
    ADD COLUMN IF NOT EXISTS profile_summary JSONB,
    ADD COLUMN IF NOT EXISTS duplicate_summary JSONB,
    ADD COLUMN IF NOT EXISTS error_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS warning_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS duration_ms INTEGER,
    ADD COLUMN IF NOT EXISTS failure_summary TEXT,
    ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE INDEX IF NOT EXISTS idx_pg_imports_org_lifecycle
    ON imports (organization_id, lifecycle_status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pg_imports_org_sha256
    ON imports (organization_id, source_sha256)
    WHERE source_sha256 IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_imports_org_idempotency
    ON imports (organization_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

ALTER TABLE import_rows
    ADD COLUMN IF NOT EXISTS validation_tier TEXT NOT NULL DEFAULT 'VALID'
        CHECK (validation_tier IN ('VALID', 'WARNING', 'INVALID', 'NEEDS_REVIEW')),
    ADD COLUMN IF NOT EXISTS issues JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS duplicate_status TEXT NOT NULL DEFAULT 'NO_MATCH'
        CHECK (duplicate_status IN ('NO_MATCH', 'POSSIBLE_MATCH', 'PROBABLE_DUPLICATE', 'EXACT_DUPLICATE')),
    ADD COLUMN IF NOT EXISTS duplicate_matches JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS target_entity_type TEXT,
    ADD COLUMN IF NOT EXISTS target_entity_id TEXT,
    ADD COLUMN IF NOT EXISTS outcome_status TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (outcome_status IN ('PENDING', 'APPLIED', 'SKIPPED', 'FAILED')),
    ADD COLUMN IF NOT EXISTS outcome_message TEXT;

CREATE INDEX IF NOT EXISTS idx_pg_import_rows_org_tier
    ON import_rows (organization_id, import_id, validation_tier, outcome_status);

CREATE TABLE IF NOT EXISTS ingestion_mapping_templates (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    dataset_category TEXT NOT NULL
        CHECK (dataset_category IN (
            'CUSTOMERS',
            'CUSTOMER_CONTACTS',
            'PROJECTS',
            'PROPERTIES',
            'BUILDINGS',
            'FLOORS',
            'INVENTORY',
            'PURCHASE_RECORDS',
            'ENQUIRIES',
            'OTHER_UNKNOWN'
        )),
    column_mappings JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ingestion_templates_org_name_cat_unique UNIQUE (organization_id, name, dataset_category)
);

CREATE INDEX IF NOT EXISTS idx_pg_ingestion_templates_org_cat
    ON ingestion_mapping_templates (organization_id, dataset_category, updated_at DESC);

CREATE TABLE IF NOT EXISTS ingestion_records (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    import_id TEXT NOT NULL,
    import_row_id TEXT,
    dataset_category TEXT NOT NULL
        CHECK (dataset_category IN (
            'CUSTOMERS',
            'CUSTOMER_CONTACTS',
            'PROJECTS',
            'PROPERTIES',
            'BUILDINGS',
            'FLOORS',
            'INVENTORY',
            'PURCHASE_RECORDS',
            'ENQUIRIES',
            'OTHER_UNKNOWN'
        )),
    entity_key TEXT NOT NULL,
    raw_data JSONB NOT NULL DEFAULT '{}'::jsonb,
    normalized_data JSONB NOT NULL DEFAULT '{}'::jsonb,
    duplicate_status TEXT NOT NULL DEFAULT 'NO_MATCH',
    source_checksum TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ingestion_records_org_import_fk
        FOREIGN KEY (organization_id, import_id)
        REFERENCES imports(organization_id, id)
        ON DELETE CASCADE,
    CONSTRAINT ingestion_records_org_cat_key_unique UNIQUE (organization_id, dataset_category, entity_key)
);

CREATE INDEX IF NOT EXISTS idx_pg_ingestion_records_org_cat
    ON ingestion_records (organization_id, dataset_category, created_at DESC);

CREATE TABLE IF NOT EXISTS ingestion_duplicate_candidates (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    import_id TEXT NOT NULL,
    row_index INTEGER NOT NULL,
    dataset_category TEXT NOT NULL,
    match_tier TEXT NOT NULL CHECK (match_tier IN ('EXACT_DUPLICATE', 'PROBABLE_DUPLICATE', 'POSSIBLE_MATCH')),
    signal_type TEXT NOT NULL,
    match_key TEXT NOT NULL,
    existing_entity_type TEXT,
    existing_entity_id TEXT,
    summary JSONB NOT NULL DEFAULT '{}'::jsonb,
    resolution_status TEXT NOT NULL DEFAULT 'OPEN' CHECK (resolution_status IN ('OPEN', 'CONFIRMED_SKIP', 'CONFIRMED_KEEP', 'RESOLVED')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ingestion_dups_org_import_fk
        FOREIGN KEY (organization_id, import_id)
        REFERENCES imports(organization_id, id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pg_ingestion_dups_org_import
    ON ingestion_duplicate_candidates (organization_id, import_id, row_index);

-- Grant minimal least-privilege access to restricted roles
GRANT UPDATE ON import_rows TO nova_app, nova_worker;

GRANT SELECT, INSERT, UPDATE, DELETE ON
    ingestion_mapping_templates,
    ingestion_records,
    ingestion_duplicate_candidates
TO nova_app;

GRANT SELECT, INSERT, UPDATE ON
    ingestion_mapping_templates,
    ingestion_records,
    ingestion_duplicate_candidates
TO nova_worker;

-- Enable & FORCE RLS on all new organization-owned tables (staff/system only; zero public exposure)
ALTER TABLE ingestion_mapping_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE ingestion_mapping_templates FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ingestion_mapping_templates_staff_isolation ON ingestion_mapping_templates;
CREATE POLICY ingestion_mapping_templates_staff_isolation ON ingestion_mapping_templates
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

ALTER TABLE ingestion_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE ingestion_records FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ingestion_records_staff_isolation ON ingestion_records;
CREATE POLICY ingestion_records_staff_isolation ON ingestion_records
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

ALTER TABLE ingestion_duplicate_candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE ingestion_duplicate_candidates FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ingestion_duplicate_candidates_staff_isolation ON ingestion_duplicate_candidates;
CREATE POLICY ingestion_duplicate_candidates_staff_isolation ON ingestion_duplicate_candidates
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

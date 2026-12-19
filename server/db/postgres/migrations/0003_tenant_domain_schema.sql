-- Stage 3.6: Canonical multi-tenant PostgreSQL domain schema.
-- Additive migration only. Does not modify 0001 or 0002.
-- Prepared for Stage 3.7 RLS policies via explicit organization_id ownership and composite tenant FKs.

CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    project_type TEXT NOT NULL CHECK (project_type IN ('PLOT', 'APARTMENT', 'COMMERCIAL')),
    location TEXT NOT NULL,
    city TEXT NOT NULL DEFAULT '',
    description TEXT,
    highlights JSONB NOT NULL DEFAULT '[]'::jsonb,
    amenities JSONB NOT NULL DEFAULT '[]'::jsonb,
    total_area_reference TEXT,
    total_units_reference INTEGER,
    brochure_reference TEXT,
    cover_image TEXT,
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'COMING_SOON', 'INVENTORY_PENDING', 'SOLD_OUT', 'COMPLETED', 'ARCHIVED')),
    source TEXT DEFAULT 'OFFICIAL_WEBSITE',
    official_url TEXT,
    current_version INTEGER NOT NULL DEFAULT 1,
    is_published BOOLEAN NOT NULL DEFAULT true,
    last_verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT projects_org_id_unique UNIQUE (organization_id, id),
    CONSTRAINT projects_org_slug_unique UNIQUE (organization_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_pg_projects_org_published
    ON projects (organization_id, is_published, name);

CREATE TABLE IF NOT EXISTS project_versions (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL,
    project_id TEXT NOT NULL,
    version_number INTEGER NOT NULL,
    project_type TEXT NOT NULL,
    change_summary TEXT NOT NULL,
    performed_by TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT project_versions_org_project_fk
        FOREIGN KEY (organization_id, project_id)
        REFERENCES projects(organization_id, id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pg_project_versions_org_proj
    ON project_versions (organization_id, project_id, version_number DESC);

CREATE TABLE IF NOT EXISTS project_media (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL,
    project_id TEXT NOT NULL,
    media_type TEXT NOT NULL CHECK (media_type IN ('COVER_IMAGE', 'BROCHURE_PDF', 'LAYOUT_PLAN_PDF', 'GALLERY_IMAGE', 'FLOOR_PLAN_PDF')),
    title TEXT NOT NULL,
    file_path TEXT NOT NULL,
    mime_type TEXT,
    file_size_bytes BIGINT,
    source_type TEXT DEFAULT 'CRM_UPLOAD',
    source_url TEXT,
    is_featured BOOLEAN NOT NULL DEFAULT false,
    is_verified BOOLEAN NOT NULL DEFAULT true,
    is_published BOOLEAN NOT NULL DEFAULT true,
    uploaded_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT project_media_org_project_fk
        FOREIGN KEY (organization_id, project_id)
        REFERENCES projects(organization_id, id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pg_project_media_org_proj
    ON project_media (organization_id, project_id);

CREATE TABLE IF NOT EXISTS project_sources (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL,
    project_id TEXT NOT NULL,
    source_url TEXT NOT NULL,
    source_type TEXT NOT NULL CHECK (source_type IN ('OFFICIAL_WEBSITE', 'BROCHURE_PDF', 'CAD_LAYOUT', 'DAILY_EXCEL', 'CRM_MANUAL')),
    content_version TEXT NOT NULL DEFAULT '1.0',
    retrieved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    CONSTRAINT project_sources_org_project_fk
        FOREIGN KEY (organization_id, project_id)
        REFERENCES projects(organization_id, id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pg_project_sources_org_proj
    ON project_sources (organization_id, project_id);

CREATE TABLE IF NOT EXISTS layouts (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    layout_type TEXT NOT NULL CHECK (layout_type IN ('MASTER_PLAN', 'SUBDIVISION_PLAN', 'FLOOR_PLAN', 'SCHEME_PLAN')),
    version TEXT NOT NULL DEFAULT '1.0',
    svg_content TEXT,
    image_url TEXT,
    width DOUBLE PRECISION NOT NULL DEFAULT 1000,
    height DOUBLE PRECISION NOT NULL DEFAULT 800,
    viewbox TEXT NOT NULL DEFAULT '0 0 1000 800',
    reference_stats JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'PUBLISHED' CHECK (status IN ('DRAFT', 'PUBLISHED', 'ARCHIVED')),
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT layouts_org_id_unique UNIQUE (organization_id, id),
    CONSTRAINT layouts_org_project_fk
        FOREIGN KEY (organization_id, project_id)
        REFERENCES projects(organization_id, id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pg_layouts_org_proj_active
    ON layouts (organization_id, project_id, is_active);

CREATE TABLE IF NOT EXISTS buildings (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    total_floors INTEGER NOT NULL DEFAULT 1,
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT buildings_org_id_unique UNIQUE (organization_id, id),
    CONSTRAINT buildings_org_project_fk
        FOREIGN KEY (organization_id, project_id)
        REFERENCES projects(organization_id, id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pg_buildings_org_proj
    ON buildings (organization_id, project_id);

CREATE TABLE IF NOT EXISTS floors (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL,
    building_id TEXT NOT NULL,
    floor_number INTEGER NOT NULL,
    floor_name TEXT NOT NULL,
    floor_plan_svg TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT floors_org_id_unique UNIQUE (organization_id, id),
    CONSTRAINT floors_org_building_fk
        FOREIGN KEY (organization_id, building_id)
        REFERENCES buildings(organization_id, id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pg_floors_org_building
    ON floors (organization_id, building_id, floor_number);

CREATE TABLE IF NOT EXISTS properties (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL,
    project_id TEXT NOT NULL,
    property_type TEXT NOT NULL CHECK (property_type IN ('PLOT', 'APARTMENT', 'COMMERCIAL_SHOP')),
    property_number TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'AVAILABLE' CHECK (status IN ('AVAILABLE', 'BOOKED', 'REGISTERED', 'SOLD', 'RESERVED', 'BLOCKED')),
    draft_status TEXT CHECK (draft_status IS NULL OR draft_status IN ('AVAILABLE', 'BOOKED', 'REGISTERED', 'SOLD', 'RESERVED', 'BLOCKED')),
    section_or_phase TEXT,
    facing TEXT,
    area_sqft NUMERIC(12, 2),
    price NUMERIC(15, 2),
    price_display TEXT,
    building_id TEXT,
    floor_id TEXT,
    unit_type TEXT,
    plinth_area_sqft NUMERIC(12, 2),
    common_area_sqft NUMERIC(12, 2),
    saleable_area_sqft NUMERIC(12, 2),
    carpet_area_sqft NUMERIC(12, 2),
    uds_sqft NUMERIC(12, 2),
    share_type TEXT,
    is_published BOOLEAN NOT NULL DEFAULT true,
    is_archived BOOLEAN NOT NULL DEFAULT false,
    is_superseded BOOLEAN NOT NULL DEFAULT false,
    superseded_reason TEXT,
    has_pending_changes BOOLEAN NOT NULL DEFAULT false,
    source_document TEXT,
    source_sheet TEXT,
    source_row INTEGER,
    last_verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT properties_org_id_unique UNIQUE (organization_id, id),
    CONSTRAINT properties_org_project_fk
        FOREIGN KEY (organization_id, project_id)
        REFERENCES projects(organization_id, id)
        ON DELETE RESTRICT,
    CONSTRAINT properties_org_building_fk
        FOREIGN KEY (organization_id, building_id)
        REFERENCES buildings(organization_id, id)
        ON DELETE SET NULL,
    CONSTRAINT properties_org_floor_fk
        FOREIGN KEY (organization_id, floor_id)
        REFERENCES floors(organization_id, id)
        ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_properties_org_proj_num_active
    ON properties (organization_id, project_id, property_number, COALESCE(section_or_phase, ''))
    WHERE is_superseded = false AND is_archived = false;

CREATE INDEX IF NOT EXISTS idx_pg_properties_org_proj_status
    ON properties (organization_id, project_id, status, is_published, is_superseded, is_archived);

CREATE INDEX IF NOT EXISTS idx_pg_properties_org_facing
    ON properties (organization_id, facing);

CREATE INDEX IF NOT EXISTS idx_pg_properties_org_area
    ON properties (organization_id, area_sqft);

CREATE TABLE IF NOT EXISTS property_geometry (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL,
    property_id TEXT NOT NULL,
    layout_id TEXT NOT NULL,
    geometry_type TEXT NOT NULL DEFAULT 'POLYGON' CHECK (geometry_type IN ('POLYGON', 'RECT', 'PATH', 'PIN')),
    svg_path TEXT,
    polygon_points JSONB,
    center_x DOUBLE PRECISION NOT NULL,
    center_y DOUBLE PRECISION NOT NULL,
    label_x DOUBLE PRECISION,
    label_y DOUBLE PRECISION,
    custom_styling JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT property_geometry_org_prop_layout_unique UNIQUE (organization_id, property_id, layout_id),
    CONSTRAINT property_geometry_org_property_fk
        FOREIGN KEY (organization_id, property_id)
        REFERENCES properties(organization_id, id)
        ON DELETE CASCADE,
    CONSTRAINT property_geometry_org_layout_fk
        FOREIGN KEY (organization_id, layout_id)
        REFERENCES layouts(organization_id, id)
        ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS data_conflicts (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL,
    project_id TEXT NOT NULL,
    property_id TEXT,
    field_name TEXT NOT NULL,
    source_a TEXT NOT NULL,
    value_a TEXT NOT NULL,
    source_b TEXT NOT NULL,
    value_b TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RESOLVED', 'IGNORED')),
    resolution_note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT data_conflicts_org_project_fk
        FOREIGN KEY (organization_id, project_id)
        REFERENCES projects(organization_id, id)
        ON DELETE CASCADE,
    CONSTRAINT data_conflicts_org_property_fk
        FOREIGN KEY (organization_id, property_id)
        REFERENCES properties(organization_id, id)
        ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_pg_data_conflicts_org_proj
    ON data_conflicts (organization_id, project_id, status);

CREATE TABLE IF NOT EXISTS imports (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL,
    filename TEXT NOT NULL,
    uploaded_by TEXT NOT NULL,
    detected_project_id TEXT,
    detected_sheet_name TEXT,
    total_rows INTEGER NOT NULL DEFAULT 0,
    valid_rows INTEGER NOT NULL DEFAULT 0,
    conflict_rows INTEGER NOT NULL DEFAULT 0,
    missing_rows INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'PREVIEW' CHECK (status IN ('PREVIEW', 'APPLIED', 'REJECTED')),
    change_summary JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT imports_org_id_unique UNIQUE (organization_id, id),
    CONSTRAINT imports_org_fk
        FOREIGN KEY (organization_id)
        REFERENCES organizations(id)
        ON DELETE RESTRICT,
    CONSTRAINT imports_org_project_fk
        FOREIGN KEY (organization_id, detected_project_id)
        REFERENCES projects(organization_id, id)
        ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_pg_imports_org_created
    ON imports (organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS import_rows (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL,
    import_id TEXT NOT NULL,
    row_index INTEGER NOT NULL,
    raw_data JSONB NOT NULL,
    normalized_data JSONB NOT NULL,
    validation_status TEXT NOT NULL CHECK (validation_status IN ('VALID', 'INVALID', 'CONFLICT', 'DUPLICATE', 'MISSING')),
    validation_message TEXT,
    CONSTRAINT import_rows_org_import_fk
        FOREIGN KEY (organization_id, import_id)
        REFERENCES imports(organization_id, id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pg_import_rows_org_import
    ON import_rows (organization_id, import_id, row_index);

CREATE TABLE IF NOT EXISTS draft_changes (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL,
    project_id TEXT NOT NULL,
    property_id TEXT,
    change_type TEXT NOT NULL CHECK (change_type IN ('STATUS_UPDATE', 'ATTRIBUTE_UPDATE', 'PROPERTY_CREATE', 'PROPERTY_ARCHIVE')),
    old_data JSONB,
    new_data JSONB NOT NULL,
    staged_by TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT draft_changes_org_project_fk
        FOREIGN KEY (organization_id, project_id)
        REFERENCES projects(organization_id, id)
        ON DELETE CASCADE,
    CONSTRAINT draft_changes_org_property_fk
        FOREIGN KEY (organization_id, property_id)
        REFERENCES properties(organization_id, id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pg_draft_changes_org_proj
    ON draft_changes (organization_id, project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    membership_id UUID,
    actor_user_id UUID,
    entity_type TEXT NOT NULL CHECK (entity_type IN ('PROPERTY', 'PROJECT', 'LAYOUT', 'IMPORT', 'PUBLISH', 'CONFIG')),
    entity_id TEXT NOT NULL,
    project_id TEXT,
    action TEXT NOT NULL,
    old_values JSONB,
    new_values JSONB,
    performed_by TEXT NOT NULL,
    user_role TEXT NOT NULL,
    ip_address TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT audit_logs_org_project_fk
        FOREIGN KEY (organization_id, project_id)
        REFERENCES projects(organization_id, id)
        ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_pg_audit_logs_org_proj_time
    ON audit_logs (organization_id, project_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pg_audit_logs_org_time
    ON audit_logs (organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS enquiries (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL,
    project_id TEXT NOT NULL,
    property_id TEXT,
    customer_name TEXT NOT NULL,
    customer_phone TEXT NOT NULL,
    customer_email TEXT,
    message TEXT,
    status TEXT NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW', 'CONTACTED', 'CLOSED')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT enquiries_org_project_fk
        FOREIGN KEY (organization_id, project_id)
        REFERENCES projects(organization_id, id)
        ON DELETE RESTRICT,
    CONSTRAINT enquiries_org_property_fk
        FOREIGN KEY (organization_id, property_id)
        REFERENCES properties(organization_id, id)
        ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_pg_enquiries_org_proj_time
    ON enquiries (organization_id, project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS official_content_cache (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id TEXT,
    source_url TEXT NOT NULL,
    title TEXT,
    description TEXT,
    amenities JSONB NOT NULL DEFAULT '[]'::jsonb,
    media_urls JSONB NOT NULL DEFAULT '[]'::jsonb,
    retrieved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    CONSTRAINT official_content_cache_org_project_fk
        FOREIGN KEY (organization_id, project_id)
        REFERENCES projects(organization_id, id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pg_official_content_cache_org_proj
    ON official_content_cache (organization_id, project_id);

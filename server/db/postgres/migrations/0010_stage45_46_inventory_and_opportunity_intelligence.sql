-- Stages 4.5 + 4.6: Universal Inventory Intelligence & Business Opportunity Engine
-- Additive migration only. Preserves 0001-0009 intact.

-- 1. Configurable industry terminology per organization (real estate vs other industries)
CREATE TABLE IF NOT EXISTS organization_intelligence_labels (
    organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
    industry_type TEXT NOT NULL DEFAULT 'real_estate',
    project_label TEXT NOT NULL DEFAULT 'Project',
    inventory_label TEXT NOT NULL DEFAULT 'Property',
    unit_label TEXT NOT NULL DEFAULT 'Unit',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Historical inventory status, pricing & ownership change ledger
CREATE TABLE IF NOT EXISTS inventory_status_history (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    property_id TEXT NOT NULL,
    previous_status TEXT,
    new_status TEXT NOT NULL,
    previous_price DOUBLE PRECISION,
    new_price DOUBLE PRECISION,
    previous_owner_customer_id TEXT,
    new_owner_customer_id TEXT,
    change_source TEXT NOT NULL DEFAULT 'MANUAL',
    reason TEXT,
    recorded_by UUID REFERENCES platform_users(id) ON DELETE SET NULL,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT inv_history_org_project_fk
        FOREIGN KEY (organization_id, project_id)
        REFERENCES projects(organization_id, id)
        ON DELETE CASCADE,
    CONSTRAINT inv_history_org_property_fk
        FOREIGN KEY (organization_id, property_id)
        REFERENCES properties(organization_id, id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pg_inv_history_org_prop
    ON inventory_status_history (organization_id, property_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_pg_inv_history_org_time
    ON inventory_status_history (organization_id, occurred_at DESC);

-- 3. Deterministic, explainable business opportunities
CREATE TABLE IF NOT EXISTS business_opportunities (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    opportunity_key TEXT NOT NULL,
    opportunity_type TEXT NOT NULL,
    priority TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (priority IN ('HIGH', 'MEDIUM', 'LOW')),
    title TEXT NOT NULL,
    explanation TEXT NOT NULL,
    customer_id TEXT,
    project_id TEXT,
    property_id TEXT,
    supporting_evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
    source_records JSONB NOT NULL DEFAULT '[]'::jsonb,
    evidence_strength TEXT NOT NULL DEFAULT 'VERIFIED_FACT' CHECK (evidence_strength IN ('VERIFIED_FACT', 'STRONG_EVIDENCE', 'MODERATE_EVIDENCE')),
    recommended_action TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW', 'REVIEWED', 'ACTIONED', 'DISMISSED')),
    reviewed_by UUID REFERENCES platform_users(id) ON DELETE SET NULL,
    reviewed_at TIMESTAMPTZ,
    review_notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT business_opportunities_org_key_unique UNIQUE (organization_id, opportunity_key)
);

CREATE INDEX IF NOT EXISTS idx_pg_business_opps_org_status_prio
    ON business_opportunities (organization_id, status, priority, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_pg_business_opps_org_cust
    ON business_opportunities (organization_id, customer_id)
    WHERE customer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pg_business_opps_org_proj
    ON business_opportunities (organization_id, project_id)
    WHERE project_id IS NOT NULL;

-- 4. Row-Level Security (ENABLE + FORCE) & least-privilege grants
DO $$
DECLARE
    tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'organization_intelligence_labels',
        'inventory_status_history',
        'business_opportunities'
    ] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
        EXECUTE format('DROP POLICY IF EXISTS %I_tenant_isolation ON %I', tbl, tbl);
        EXECUTE format(
            'CREATE POLICY %I_tenant_isolation ON %I
             USING (app_current_tenant_mode() IN (''staff'', ''system'') AND organization_id = app_current_organization_id())
             WITH CHECK (app_current_tenant_mode() IN (''staff'', ''system'') AND organization_id = app_current_organization_id())',
            tbl, tbl
        );
    END LOOP;
END $$;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON
            organization_intelligence_labels,
            inventory_status_history,
            business_opportunities
        TO nova_app;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON
            organization_intelligence_labels,
            inventory_status_history,
            business_opportunities
        TO nova_worker;
    END IF;
END $$;

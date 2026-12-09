-- Stage 4.3: Data Cleaning Engine, Entity Resolution, Conflict Detection,
-- Transactional Customer Merge & Controlled Remediation.
-- Additive migration only. Preserves 0001-0006 intact.

-- 1. Extend customers with merge pointer, normalized name, and quality score
ALTER TABLE customers
    ADD COLUMN IF NOT EXISTS merged_into_customer_id TEXT,
    ADD COLUMN IF NOT EXISTS normalized_name TEXT,
    ADD COLUMN IF NOT EXISTS quality_score INTEGER NOT NULL DEFAULT 100;

-- Safely widen customer_status CHECK constraint to allow 'MERGED'
DO $$
DECLARE
    con_name TEXT;
BEGIN
    SELECT c.conname INTO con_name
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    WHERE t.relname = 'customers'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%customer_status%';
    IF con_name IS NOT NULL THEN
        EXECUTE format('ALTER TABLE customers DROP CONSTRAINT %I', con_name);
    END IF;
    ALTER TABLE customers
        ADD CONSTRAINT customers_customer_status_check
        CHECK (customer_status IN ('ACTIVE', 'PROSPECT', 'INACTIVE', 'ARCHIVED', 'MERGED'));
END $$;

CREATE INDEX IF NOT EXISTS idx_pg_customers_org_merged
    ON customers (organization_id, merged_into_customer_id)
    WHERE merged_into_customer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pg_customers_org_norm_name
    ON customers (organization_id, normalized_name)
    WHERE normalized_name IS NOT NULL;

-- 2. Organization-specific regional cleaning & matching rules
CREATE TABLE IF NOT EXISTS organization_cleaning_rules (
    organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
    default_country_code TEXT NOT NULL DEFAULT 'IN',
    phone_dial_code TEXT NOT NULL DEFAULT '+91',
    default_currency TEXT NOT NULL DEFAULT 'INR',
    date_format TEXT NOT NULL DEFAULT 'DMY' CHECK (date_format IN ('DMY', 'MDY', 'YMD')),
    thresholds JSONB NOT NULL DEFAULT '{"exact":90,"strongProbable":70,"possible":48}'::jsonb,
    custom_rules JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. Data quality issues (missing, invalid, suspicious, format warnings)
CREATE TABLE IF NOT EXISTS data_quality_issues (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    entity_type TEXT NOT NULL DEFAULT 'CUSTOMER',
    entity_id TEXT NOT NULL,
    field_name TEXT NOT NULL,
    issue_type TEXT NOT NULL CHECK (issue_type IN ('MISSING', 'INVALID', 'SUSPICIOUS', 'FORMAT_WARNING')),
    severity TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH')),
    raw_value TEXT,
    normalized_value TEXT,
    rule_applied TEXT NOT NULL,
    explanation TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RESOLVED', 'DISMISSED')),
    resolved_by UUID REFERENCES platform_users(id) ON DELETE SET NULL,
    resolved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT data_quality_issues_unique_key UNIQUE (organization_id, entity_type, entity_id, field_name, issue_type)
);

CREATE INDEX IF NOT EXISTS idx_pg_dq_issues_org_status
    ON data_quality_issues (organization_id, status, severity, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pg_dq_issues_org_entity
    ON data_quality_issues (organization_id, entity_id);

-- 4. Entity match candidates (explainable duplicate detection with review workflow)
CREATE TABLE IF NOT EXISTS entity_match_candidates (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    entity_type TEXT NOT NULL DEFAULT 'CUSTOMER',
    left_customer_id TEXT NOT NULL,
    right_customer_id TEXT NOT NULL,
    match_tier TEXT NOT NULL CHECK (match_tier IN ('EXACT', 'STRONG_PROBABLE', 'POSSIBLE', 'UNCERTAIN')),
    confidence_score INTEGER NOT NULL CHECK (confidence_score >= 0 AND confidence_score <= 100),
    matching_signals JSONB NOT NULL DEFAULT '[]'::jsonb,
    conflicting_signals JSONB NOT NULL DEFAULT '[]'::jsonb,
    explanation TEXT NOT NULL,
    recommended_action TEXT NOT NULL DEFAULT 'REVIEW_AND_MERGE',
    status TEXT NOT NULL DEFAULT 'DETECTED' CHECK (status IN ('DETECTED', 'PENDING_REVIEW', 'APPROVED', 'REJECTED', 'DEFERRED', 'MERGED', 'CLOSED')),
    reviewed_by UUID REFERENCES platform_users(id) ON DELETE SET NULL,
    reviewed_at TIMESTAMPTZ,
    review_notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT entity_match_candidates_pair_order CHECK (left_customer_id < right_customer_id),
    CONSTRAINT entity_match_candidates_org_pair_unique UNIQUE (organization_id, left_customer_id, right_customer_id)
);

CREATE INDEX IF NOT EXISTS idx_pg_match_candidates_org_status
    ON entity_match_candidates (organization_id, status, confidence_score DESC);

-- 5. Field-level conflicts across records
CREATE TABLE IF NOT EXISTS field_conflicts (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    entity_type TEXT NOT NULL DEFAULT 'CUSTOMER',
    entity_id TEXT NOT NULL,
    related_entity_id TEXT,
    candidate_id TEXT REFERENCES entity_match_candidates(id) ON DELETE SET NULL,
    field_name TEXT NOT NULL,
    left_raw_value TEXT,
    left_normalized_value TEXT,
    left_source_ref TEXT,
    right_raw_value TEXT,
    right_normalized_value TEXT,
    right_source_ref TEXT,
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RESOLVED_LEFT', 'RESOLVED_RIGHT', 'RESOLVED_CUSTOM', 'DISMISSED')),
    chosen_value TEXT,
    resolved_by UUID REFERENCES platform_users(id) ON DELETE SET NULL,
    resolved_at TIMESTAMPTZ,
    resolution_notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT field_conflicts_unique_pair_field UNIQUE (organization_id, entity_id, related_entity_id, field_name)
);

CREATE INDEX IF NOT EXISTS idx_pg_field_conflicts_org_status
    ON field_conflicts (organization_id, status, created_at DESC);

-- 6. Transactional customer merge history with snapshot for controlled remediation
CREATE TABLE IF NOT EXISTS entity_merge_history (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    surviving_customer_id TEXT NOT NULL,
    merged_customer_id TEXT NOT NULL,
    candidate_id TEXT REFERENCES entity_match_candidates(id) ON DELETE SET NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    merge_strategy JSONB NOT NULL DEFAULT '{}'::jsonb,
    snapshot_before JSONB NOT NULL DEFAULT '{}'::jsonb,
    reassigned_contacts_count INTEGER NOT NULL DEFAULT 0,
    reassigned_purchases_count INTEGER NOT NULL DEFAULT 0,
    reassigned_provenance_count INTEGER NOT NULL DEFAULT 0,
    reassigned_enquiries_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'COMPLETED' CHECK (status IN ('COMPLETED', 'REMEDIATED')),
    merged_by UUID REFERENCES platform_users(id) ON DELETE SET NULL,
    merged_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    remediated_by UUID REFERENCES platform_users(id) ON DELETE SET NULL,
    remediated_at TIMESTAMPTZ,
    remediation_notes TEXT
);

CREATE INDEX IF NOT EXISTS idx_pg_merge_history_org_surviving
    ON entity_merge_history (organization_id, surviving_customer_id, merged_at DESC);

-- 7. Customer aliases (alternate IDs, external codes, former names preserved after merge)
CREATE TABLE IF NOT EXISTS customer_aliases (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    customer_id TEXT NOT NULL,
    alias_type TEXT NOT NULL CHECK (alias_type IN ('MERGED_CUSTOMER_ID', 'EXTERNAL_CODE', 'ALTERNATE_NAME')),
    raw_value TEXT NOT NULL,
    normalized_value TEXT,
    source_merge_id TEXT REFERENCES entity_merge_history(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pg_customer_aliases_org_customer
    ON customer_aliases (organization_id, customer_id);

-- 8. Row-Level Security (ENABLE + FORCE) & least-privilege grants
DO $$
DECLARE
    tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'organization_cleaning_rules',
        'data_quality_issues',
        'entity_match_candidates',
        'field_conflicts',
        'entity_merge_history',
        'customer_aliases'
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
            organization_cleaning_rules,
            data_quality_issues,
            entity_match_candidates,
            field_conflicts,
            entity_merge_history,
            customer_aliases
        TO nova_app;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON
            organization_cleaning_rules,
            data_quality_issues,
            entity_match_candidates,
            field_conflicts,
            entity_merge_history,
            customer_aliases
        TO nova_worker;
    END IF;
END $$;

-- Stage 4.4: Customer Relationship & Retention Intelligence
-- Additive migration only. Preserves 0001-0008 intact.

-- 1. Extend customers with current lifecycle stage and last interaction timestamp
ALTER TABLE customers
    ADD COLUMN IF NOT EXISTS lifecycle_stage TEXT NOT NULL DEFAULT 'NEW_CUSTOMER',
    ADD COLUMN IF NOT EXISTS last_interaction_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_pg_customers_org_lifecycle
    ON customers (organization_id, lifecycle_stage)
    WHERE customer_status <> 'MERGED';

-- 2. Organization-configurable lifecycle stages & industry adapter settings
CREATE TABLE IF NOT EXISTS organization_lifecycle_config (
    organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
    industry_adapter TEXT NOT NULL DEFAULT 'universal',
    stages JSONB NOT NULL DEFAULT '[]'::jsonb,
    inactivity_days INTEGER NOT NULL DEFAULT 60 CHECK (inactivity_days >= 7 AND inactivity_days <= 730),
    followup_categories JSONB NOT NULL DEFAULT '["General Follow-up","Enquiry Response","Post-Purchase Check-in","Re-engagement"]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. Auditable customer lifecycle transitions with supporting evidence
CREATE TABLE IF NOT EXISTS customer_lifecycle_events (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    customer_id TEXT NOT NULL,
    from_stage TEXT,
    to_stage TEXT NOT NULL,
    reason TEXT NOT NULL,
    evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
    source TEXT NOT NULL DEFAULT 'SYSTEM_RULE' CHECK (source IN ('SYSTEM_RULE', 'MANUAL', 'IMPORT')),
    recorded_by UUID REFERENCES platform_users(id) ON DELETE SET NULL,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pg_lifecycle_events_org_cust
    ON customer_lifecycle_events (organization_id, customer_id, occurred_at DESC);

-- 4. Unified customer activity timeline (deduplicated via optional dedupe_key)
CREATE TABLE IF NOT EXISTS customer_activities (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    customer_id TEXT NOT NULL,
    activity_type TEXT NOT NULL,
    title TEXT NOT NULL,
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    source TEXT NOT NULL DEFAULT 'SYSTEM',
    dedupe_key TEXT,
    performed_by UUID REFERENCES platform_users(id) ON DELETE SET NULL,
    provenance_ref TEXT,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT customer_activities_org_dedupe_unique UNIQUE (organization_id, dedupe_key)
);

CREATE INDEX IF NOT EXISTS idx_pg_customer_activities_org_cust
    ON customer_activities (organization_id, customer_id, occurred_at DESC);

-- 5. Saved organization-scoped customer segments (AND/OR filter rules)
CREATE TABLE IF NOT EXISTS customer_segments (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT,
    logic_operator TEXT NOT NULL DEFAULT 'AND' CHECK (logic_operator IN ('AND', 'OR')),
    conditions JSONB NOT NULL DEFAULT '[]'::jsonb,
    last_member_count INTEGER NOT NULL DEFAULT 0,
    last_evaluated_at TIMESTAMPTZ,
    created_by UUID REFERENCES platform_users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pg_customer_segments_org
    ON customer_segments (organization_id, updated_at DESC);

-- 6. Employee follow-up task management with idempotency and history preservation
CREATE TABLE IF NOT EXISTS customer_followups (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    customer_id TEXT NOT NULL,
    assigned_to_user_id UUID REFERENCES platform_users(id) ON DELETE SET NULL,
    category TEXT NOT NULL DEFAULT 'General Follow-up',
    title TEXT NOT NULL,
    notes TEXT,
    due_at TIMESTAMPTZ NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'COMPLETED', 'CANCELLED')),
    idempotency_key TEXT UNIQUE,
    completed_at TIMESTAMPTZ,
    cancelled_at TIMESTAMPTZ,
    created_by UUID REFERENCES platform_users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pg_customer_followups_org_status_due
    ON customer_followups (organization_id, status, due_at ASC);

CREATE INDEX IF NOT EXISTS idx_pg_customer_followups_org_cust
    ON customer_followups (organization_id, customer_id, due_at DESC);

-- 7. Deterministic evidence-backed retention recommendations
CREATE TABLE IF NOT EXISTS retention_recommendations (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    customer_id TEXT NOT NULL,
    recommendation_key TEXT NOT NULL,
    category TEXT NOT NULL,
    title TEXT NOT NULL,
    explanation TEXT NOT NULL,
    supporting_evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
    evidence_strength TEXT NOT NULL DEFAULT 'VERIFIED_FACT' CHECK (evidence_strength IN ('VERIFIED_FACT', 'STRONG_EVIDENCE', 'MODERATE_EVIDENCE')),
    suggested_action TEXT NOT NULL,
    relevant_date TIMESTAMPTZ,
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ACTIONED', 'DISMISSED')),
    acted_by UUID REFERENCES platform_users(id) ON DELETE SET NULL,
    acted_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT retention_recommendations_org_cust_key UNIQUE (organization_id, customer_id, recommendation_key)
);

CREATE INDEX IF NOT EXISTS idx_pg_retention_recs_org_status
    ON retention_recommendations (organization_id, status, created_at DESC);

-- 8. Row-Level Security (ENABLE + FORCE) & least-privilege grants
DO $$
DECLARE
    tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'organization_lifecycle_config',
        'customer_lifecycle_events',
        'customer_activities',
        'customer_segments',
        'customer_followups',
        'retention_recommendations'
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
            organization_lifecycle_config,
            customer_lifecycle_events,
            customer_activities,
            customer_segments,
            customer_followups,
            retention_recommendations
        TO nova_app;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON
            organization_lifecycle_config,
            customer_lifecycle_events,
            customer_activities,
            customer_segments,
            customer_followups,
            retention_recommendations
        TO nova_worker;
    END IF;
END $$;

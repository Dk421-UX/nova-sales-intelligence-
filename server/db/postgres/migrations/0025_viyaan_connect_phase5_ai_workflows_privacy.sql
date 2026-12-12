-- VIYAAN CONNECT Phase 5 — AI Suggestions (Human-Approval Gated), Bounded Workflows & Privacy Governance
-- Additive migration preserving 0001-0024 checksums and enforcing FORCE ROW LEVEL SECURITY.

CREATE TABLE IF NOT EXISTS connect_ai_suggestions (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL REFERENCES connect_conversations(id) ON DELETE CASCADE,
    suggestion_type TEXT NOT NULL DEFAULT 'SUMMARY_AND_DRAFT',
    intent TEXT NOT NULL DEFAULT 'GENERAL_ENQUIRY',
    sentiment TEXT NOT NULL DEFAULT 'NEUTRAL',
    urgency TEXT NOT NULL DEFAULT 'NORMAL',
    topics_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    summary_text TEXT NOT NULL,
    draft_reply_text TEXT NOT NULL,
    evidence_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    status TEXT NOT NULL DEFAULT 'PENDING_REVIEW' CHECK (status IN ('PENDING_REVIEW', 'APPROVED_AND_SENT', 'DISMISSED')),
    generated_by_model TEXT NOT NULL DEFAULT 'deterministic-grounded',
    reviewed_by TEXT,
    reviewed_at TIMESTAMPTZ,
    sent_message_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_connect_ai_suggestions_conv
    ON connect_ai_suggestions (organization_id, conversation_id, created_at DESC);

CREATE TABLE IF NOT EXISTS connect_workflows (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT,
    trigger_event TEXT NOT NULL CHECK (trigger_event IN (
        'CONVERSATION_CREATED', 'CUSTOMER_REPLY', 'CONVERSATION_ASSIGNED',
        'STATUS_CHANGED', 'INACTIVITY_DETECTED', 'FOLLOWUP_DUE'
    )),
    conditions_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    actions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    is_enabled BOOLEAN NOT NULL DEFAULT true,
    max_executions_per_conversation INTEGER NOT NULL DEFAULT 3 CHECK (max_executions_per_conversation BETWEEN 1 AND 20),
    created_by TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_connect_workflows_org_trigger
    ON connect_workflows (organization_id, trigger_event, is_enabled);

CREATE TABLE IF NOT EXISTS connect_workflow_runs (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    workflow_id TEXT NOT NULL REFERENCES connect_workflows(id) ON DELETE CASCADE,
    conversation_id TEXT,
    trigger_event TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('SUCCEEDED', 'FAILED', 'SKIPPED_LOOP_GUARD')),
    actions_executed_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    error_message TEXT,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ,
    UNIQUE (organization_id, workflow_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_connect_workflow_runs_org
    ON connect_workflow_runs (organization_id, started_at DESC);

CREATE TABLE IF NOT EXISTS connect_privacy_requests (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    customer_id TEXT NOT NULL,
    request_type TEXT NOT NULL CHECK (request_type IN ('DATA_EXPORT', 'ANONYMIZE', 'RETENTION_PURGE')),
    status TEXT NOT NULL DEFAULT 'COMPLETED' CHECK (status IN ('COMPLETED', 'REJECTED')),
    requested_by TEXT NOT NULL,
    reason TEXT,
    summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_connect_privacy_requests_org
    ON connect_privacy_requests (organization_id, created_at DESC);

-- Enable & Force Row-Level Security on all Phase 5 tables
DO $$
DECLARE
    tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'connect_ai_suggestions',
        'connect_workflows',
        'connect_workflow_runs',
        'connect_privacy_requests'
    ]
    LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
        EXECUTE format('DROP POLICY IF EXISTS %I ON %I', tbl || '_tenant_isolation', tbl);
        EXECUTE format(
            'CREATE POLICY %I ON %I FOR ALL USING (organization_id = app_current_organization_id()) WITH CHECK (organization_id = app_current_organization_id())',
            tbl || '_tenant_isolation',
            tbl
        );
    END LOOP;
END $$;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
            connect_ai_suggestions,
            connect_workflows,
            connect_workflow_runs,
            connect_privacy_requests
        TO nova_app;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
            connect_ai_suggestions,
            connect_workflows,
            connect_workflow_runs,
            connect_privacy_requests
        TO nova_worker;
    END IF;
END $$;

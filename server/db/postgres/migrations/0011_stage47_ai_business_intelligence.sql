-- Stage 4.7: Evidence-Grounded Universal AI Business Intelligence Engine
-- Additive migration only. Preserves 0001-0010 intact.

-- 1. Per-organization AI provider preferences (secrets remain server-side env vars only)
CREATE TABLE IF NOT EXISTS organization_ai_settings (
    organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
    provider_type TEXT NOT NULL DEFAULT 'deterministic_only'
        CHECK (provider_type IN ('deterministic_only', 'openai_compatible', 'ollama', 'lm_studio', 'groq')),
    endpoint_url TEXT,
    model_name TEXT,
    external_ai_enabled BOOLEAN NOT NULL DEFAULT false,
    max_context_chars INTEGER NOT NULL DEFAULT 6000 CHECK (max_context_chars >= 1000 AND max_context_chars <= 32000),
    timeout_ms INTEGER NOT NULL DEFAULT 12000 CHECK (timeout_ms >= 2000 AND timeout_ms <= 60000),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Private organization- and user-scoped AI BI conversations
CREATE TABLE IF NOT EXISTS ai_bi_conversations (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    title TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pg_ai_bi_conv_org_user
    ON ai_bi_conversations (organization_id, user_id, updated_at DESC);

-- 3. AI BI conversation messages with structured evidence contract
CREATE TABLE IF NOT EXISTS ai_bi_messages (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL REFERENCES ai_bi_conversations(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    answer_type TEXT CHECK (answer_type IN ('VERIFIED_FACT', 'DERIVED_CALCULATION', 'INFERENCE', 'RECOMMENDATION', 'INSUFFICIENT_DATA')),
    evidence_strength TEXT CHECK (evidence_strength IN ('HIGH_VERIFIED', 'MODERATE_PARTIAL', 'LOW_LIMITED', 'INSUFFICIENT')),
    evidence_references JSONB NOT NULL DEFAULT '[]'::jsonb,
    calculation_explanation TEXT,
    limitations JSONB NOT NULL DEFAULT '[]'::jsonb,
    suggested_action TEXT,
    executed_operations JSONB NOT NULL DEFAULT '[]'::jsonb,
    provider_used TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pg_ai_bi_msg_org_conv
    ON ai_bi_messages (organization_id, conversation_id, created_at ASC);

-- 4. Organization-scoped knowledge documents for grounded RAG retrieval
CREATE TABLE IF NOT EXISTS ai_knowledge_documents (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    source_type TEXT NOT NULL DEFAULT 'COMPANY_DOC'
        CHECK (source_type IN ('COMPANY_DOC', 'PROJECT_NOTE', 'POLICY', 'FAQ')),
    source_ref TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    content_text TEXT NOT NULL,
    chunks JSONB NOT NULL DEFAULT '[]'::jsonb,
    is_stale BOOLEAN NOT NULL DEFAULT false,
    uploaded_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pg_ai_docs_org_updated
    ON ai_knowledge_documents (organization_id, updated_at DESC);

-- 5. Row-Level Security (ENABLE + FORCE) & least-privilege grants
DO $$
DECLARE
    tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'organization_ai_settings',
        'ai_bi_conversations',
        'ai_bi_messages',
        'ai_knowledge_documents'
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
            organization_ai_settings,
            ai_bi_conversations,
            ai_bi_messages,
            ai_knowledge_documents
        TO nova_app;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON
            organization_ai_settings,
            ai_bi_conversations,
            ai_bi_messages,
            ai_knowledge_documents
        TO nova_worker;
    END IF;
END $$;

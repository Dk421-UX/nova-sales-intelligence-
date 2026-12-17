-- Migration 0033: Phase 6 Universal Intelligence, Conversational Memory, AI Usage & Notification Intelligence Center
-- Additive migration preserving historical migrations 0001-0032.
-- Enforces strict tenant isolation via PostgreSQL Row-Level Security (RLS).

CREATE TABLE IF NOT EXISTS ai_memory_items (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('CUSTOMER', 'STAFF', 'ORGANIZATION')),
  customer_id TEXT,
  user_id TEXT,
  memory_kind TEXT NOT NULL CHECK (memory_kind IN (
    'VERIFIED_FACT',
    'RECORDED_EVENT',
    'CUSTOMER_PROVIDED',
    'PREFERENCE',
    'INTERACTION_SUMMARY',
    'AI_INTERPRETATION'
  )),
  content TEXT NOT NULL,
  provenance_source TEXT NOT NULL,
  provenance_ref TEXT,
  confidence NUMERIC(4,3) NOT NULL DEFAULT 0.700 CHECK (confidence >= 0 AND confidence <= 1),
  verified_at TIMESTAMPTZ,
  retention_expires_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'CORRECTED', 'DELETED')),
  corrected_by TEXT,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ai_usage_ledger (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('STAFF', 'CUSTOMER', 'SYSTEM')),
  actor_id TEXT,
  provider_type TEXT NOT NULL,
  model_name TEXT,
  fallback_used BOOLEAN NOT NULL DEFAULT FALSE,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd NUMERIC(10,6) NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'OK' CHECK (status IN ('OK', 'FALLBACK', 'ERROR', 'RATE_LIMITED')),
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS customer_ai_conversations (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  relationship_space_id TEXT,
  title TEXT NOT NULL DEFAULT 'Relationship Assistant',
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ESCALATED', 'ARCHIVED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS customer_ai_messages (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES customer_ai_conversations(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('CUSTOMER', 'ASSISTANT', 'SYSTEM')),
  content TEXT NOT NULL,
  evidence_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  provider_type TEXT,
  model_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS viyaan_notifications (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  audience_type TEXT NOT NULL CHECK (audience_type IN ('CUSTOMER', 'STAFF')),
  customer_id TEXT,
  user_id TEXT,
  event_type TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'RELEVANT' CHECK (priority IN ('CRITICAL', 'IMPORTANT', 'RELEVANT', 'INFORMATIONAL')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  deep_link TEXT,
  group_key TEXT,
  dedupe_key TEXT,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  read_at TIMESTAMPTZ,
  delivery_channel TEXT NOT NULL DEFAULT 'IN_APP' CHECK (delivery_channel IN ('IN_APP', 'WEB_PUSH', 'EXTERNAL')),
  outbox_message_id TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_aimem_org_scope ON ai_memory_items (organization_id, scope_type, customer_id, status);
CREATE INDEX IF NOT EXISTS idx_aiusage_org_created ON ai_usage_ledger (organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_caic_org_customer ON customer_ai_conversations (organization_id, customer_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_caim_org_conv ON customer_ai_messages (organization_id, conversation_id, created_at ASC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_vnotif_org_dedupe ON viyaan_notifications (organization_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_vnotif_org_audience ON viyaan_notifications (organization_id, audience_type, customer_id, user_id, is_read, created_at DESC);

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'ai_memory_items',
    'ai_usage_ledger',
    'customer_ai_conversations',
    'customer_ai_messages',
    'viyaan_notifications'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_isolation ON %I', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY %I_tenant_isolation ON %I USING (organization_id = NULLIF(current_setting(''app.current_organization_id'', true), '''')::uuid) WITH CHECK (organization_id = NULLIF(current_setting(''app.current_organization_id'', true), '''')::uuid)',
      tbl, tbl
    );
  END LOOP;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      ai_memory_items, ai_usage_ledger, customer_ai_conversations, customer_ai_messages, viyaan_notifications
      TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      ai_memory_items, ai_usage_ledger, customer_ai_conversations, customer_ai_messages, viyaan_notifications
      TO nova_worker;
  END IF;
END $$;

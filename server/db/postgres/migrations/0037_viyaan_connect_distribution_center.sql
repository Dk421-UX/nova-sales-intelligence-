-- Migration 0037: VIYAAN CONNECT Unified Communication Center & Bulk Relationship URL Distribution
-- Additive migration preserving historical migrations 0001-0036.
-- Enforces strict tenant isolation via PostgreSQL Row-Level Security (RLS).

CREATE TABLE IF NOT EXISTS comm_distribution_batches (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'RELATIONSHIP_URL_SHARE' CHECK (
    purpose IN ('RELATIONSHIP_URL_SHARE', 'PROJECT_UPDATE', 'FOLLOWUP', 'GENERAL', 'CAMPAIGN')
  ),
  channel TEXT NOT NULL CHECK (
    channel IN ('WHATSAPP_MESSENGER', 'WHATSAPP_CLOUD_API', 'SMS', 'EMAIL')
  ),
  delivery_mode TEXT NOT NULL CHECK (
    delivery_mode IN ('MANUAL_ASSISTED', 'AUTOMATED_PROVIDER')
  ),
  subject_template TEXT,
  body_template TEXT NOT NULL,
  template_id TEXT,
  target_project_id TEXT,
  segment_id TEXT,
  status TEXT NOT NULL DEFAULT 'READY' CHECK (
    status IN ('DRAFT', 'READY', 'IN_PROGRESS', 'COMPLETED', 'PAUSED', 'CANCELLED')
  ),
  total_recipients INTEGER NOT NULL DEFAULT 0,
  eligible_count INTEGER NOT NULL DEFAULT 0,
  excluded_count INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS comm_distribution_items (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  batch_id TEXT NOT NULL REFERENCES comm_distribution_batches(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  recipient_address TEXT,
  relationship_space_id TEXT,
  relationship_space_url TEXT,
  rendered_subject TEXT,
  rendered_body TEXT NOT NULL,
  channel TEXT NOT NULL,
  delivery_mode TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ELIGIBLE' CHECK (
    status IN (
      'ELIGIBLE',
      'EXCLUDED',
      'QUEUED',
      'PROCESSING',
      'MANUAL_COMPOSER_OPENED',
      'MANUALLY_CONFIRMED_SENT',
      'PROVIDER_ACCEPTED',
      'SENT',
      'DELIVERED',
      'READ',
      'FAILED',
      'SUPPRESSED',
      'CANCELLED'
    )
  ),
  exclusion_reason TEXT,
  outbox_message_id TEXT,
  provider_message_id TEXT,
  error_message TEXT,
  opened_at TIMESTAMPTZ,
  confirmed_sent_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  confirmed_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, batch_id, customer_id)
);

ALTER TABLE customer_relationship_spaces
  ADD COLUMN IF NOT EXISTS last_shared_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_pg_cdb_org_created ON comm_distribution_batches (organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_cdi_org_batch ON comm_distribution_items (organization_id, batch_id, status);
CREATE INDEX IF NOT EXISTS idx_pg_cdi_org_cust ON comm_distribution_items (organization_id, customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_cdi_outbox ON comm_distribution_items (outbox_message_id) WHERE outbox_message_id IS NOT NULL;

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'comm_distribution_batches',
    'comm_distribution_items'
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
      comm_distribution_batches, comm_distribution_items
      TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      comm_distribution_batches, comm_distribution_items
      TO nova_worker;
  END IF;
END $$;

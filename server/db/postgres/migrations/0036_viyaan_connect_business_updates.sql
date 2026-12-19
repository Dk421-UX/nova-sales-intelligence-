-- Migration 0036: VIYAAN CONNECT Universal Business Update Publishing, Delivery Tracking,
-- Granular Notification Category Preferences, and Reusable Data Transformation Recipes.
-- Additive migration preserving historical migrations 0001-0035.
-- Enforces strict tenant isolation via PostgreSQL Row-Level Security (RLS).

CREATE TABLE IF NOT EXISTS business_updates (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'ANNOUNCEMENT' CHECK (
    category IN (
      'PROJECT_UPDATE',
      'BOOKING_UPDATE',
      'ANNOUNCEMENT',
      'APPOINTMENT_REMINDER',
      'CUSTOMER_UPDATE',
      'DOCUMENT_SHARED',
      'COMPANY_NEWS',
      'PROMOTIONAL_APPROVED'
    )
  ),
  image_url TEXT,
  attachment_url TEXT,
  attachment_name TEXT,
  audience_rule TEXT NOT NULL DEFAULT 'INDIVIDUAL',
  target_customer_id TEXT,
  target_project_id TEXT,
  target_location TEXT,
  channels_json JSONB NOT NULL DEFAULT '["PERSONAL_SPACE","WEB_PUSH"]'::jsonb,
  template_id TEXT,
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (
    status IN ('DRAFT', 'REVIEW', 'SCHEDULED', 'PUBLISHED', 'PAUSED', 'CANCELLED', 'ARCHIVED')
  ),
  scheduled_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  archived_at TIMESTAMPTZ,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS business_update_deliveries (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  update_id TEXT NOT NULL REFERENCES business_updates(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  rendered_title TEXT NOT NULL,
  rendered_body TEXT NOT NULL,
  relationship_space_url TEXT,
  channel TEXT NOT NULL DEFAULT 'PERSONAL_SPACE' CHECK (
    channel IN ('PERSONAL_SPACE', 'WEB_PUSH', 'WHATSAPP', 'EMAIL', 'SMS')
  ),
  delivery_status TEXT NOT NULL DEFAULT 'CREATED' CHECK (
    delivery_status IN (
      'CREATED',
      'QUEUED',
      'PROCESSING',
      'ACCEPTED_BY_PUSH_SERVICE',
      'SENT',
      'DELIVERED',
      'FAILED',
      'EXPIRED',
      'CANCELLED',
      'SUPPRESSED',
      'UNKNOWN'
    )
  ),
  outbox_message_id TEXT,
  provider_message_id TEXT,
  error_message TEXT,
  viewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, update_id, customer_id, channel)
);

CREATE TABLE IF NOT EXISTS data_transform_recipes (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  target_entity TEXT NOT NULL DEFAULT 'CUSTOMERS',
  steps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  date_locale_preference TEXT NOT NULL DEFAULT 'DMY' CHECK (date_locale_preference IN ('DMY', 'MDY', 'AUTO')),
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE customer_notification_preferences
  ADD COLUMN IF NOT EXISTS category_prefs_json JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_pg_bupd_org_status ON business_updates (organization_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_bupddel_org_cust ON business_update_deliveries (organization_id, customer_id, channel, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_bupddel_org_upd ON business_update_deliveries (organization_id, update_id, delivery_status);
CREATE INDEX IF NOT EXISTS idx_pg_bupddel_outbox ON business_update_deliveries (outbox_message_id) WHERE outbox_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pg_dtr_org ON data_transform_recipes (organization_id, updated_at DESC);

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'business_updates',
    'business_update_deliveries',
    'data_transform_recipes'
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
      business_updates, business_update_deliveries, data_transform_recipes
      TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      business_updates, business_update_deliveries, data_transform_recipes
      TO nova_worker;
  END IF;
END $$;

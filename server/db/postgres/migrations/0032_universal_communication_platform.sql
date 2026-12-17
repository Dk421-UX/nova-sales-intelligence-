-- Migration 0032: Phase 5 Universal Communication & Notification Infrastructure
-- Additive migration preserving historical migrations 0001-0031.
-- Durable transactional outbox, immutable delivery events, tenant API keys,
-- Web Push VAPID subscriptions, customer notification preferences, and worker heartbeats.

CREATE TABLE IF NOT EXISTS comm_outbox_messages (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  customer_id TEXT,
  channel TEXT NOT NULL CHECK (channel IN ('WHATSAPP', 'SMS', 'TELEGRAM', 'EMAIL', 'WEB_PUSH')),
  provider_name TEXT NOT NULL,
  message_category TEXT NOT NULL DEFAULT 'TRANSACTIONAL'
    CHECK (message_category IN ('TRANSACTIONAL', 'NOTIFICATION', 'CAMPAIGN', 'STAFF_NOTIFICATION', 'RELATIONSHIP_UPDATE', 'AI_DRAFT')),
  recipient_address TEXT NOT NULL,
  template_id TEXT,
  subject TEXT,
  body_text TEXT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'PROCESSING', 'SENT', 'DELIVERED', 'FAILED', 'RETRY_WAIT', 'CANCELLED', 'SUPPRESSED')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  next_retry_at TIMESTAMPTZ,
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  provider_message_id TEXT,
  error_class TEXT,
  error_code TEXT,
  error_message TEXT,
  dead_lettered_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS comm_outbox_events (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES comm_outbox_messages(id) ON DELETE CASCADE,
  previous_status TEXT,
  new_status TEXT NOT NULL,
  event_source TEXT NOT NULL,
  provider_event_id TEXT,
  detail TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS comm_api_keys (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  scopes_json JSONB NOT NULL DEFAULT '["comm:send","comm:read"]'::jsonb,
  rate_limit_per_min INTEGER NOT NULL DEFAULT 60,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ROTATED', 'REVOKED')),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS customer_web_push_subscriptions (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth_secret TEXT NOT NULL,
  device_label TEXT,
  user_agent TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INVALID', 'OPTED_OUT')),
  last_delivered_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, endpoint)
);

CREATE TABLE IF NOT EXISTS customer_notification_preferences (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  whatsapp_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  sms_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  telegram_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  email_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  web_push_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  quiet_hours_start TEXT,
  quiet_hours_end TEXT,
  timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  max_messages_per_day INTEGER NOT NULL DEFAULT 5,
  opted_out_all BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, customer_id)
);

CREATE TABLE IF NOT EXISTS comm_worker_heartbeats (
  worker_id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'RUNNING',
  active_jobs INTEGER NOT NULL DEFAULT 0,
  processed_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  retry_count INTEGER NOT NULL DEFAULT 0,
  avg_latency_ms NUMERIC(10,2) NOT NULL DEFAULT 0,
  last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_com_queue_poll
  ON comm_outbox_messages (status, next_retry_at, created_at);
CREATE INDEX IF NOT EXISTS idx_com_org_created
  ON comm_outbox_messages (organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_com_org_customer
  ON comm_outbox_messages (organization_id, customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_com_lease_recovery
  ON comm_outbox_messages (status, lease_expires_at)
  WHERE status = 'PROCESSING';

CREATE UNIQUE INDEX IF NOT EXISTS idx_coe_org_provider_event
  ON comm_outbox_events (organization_id, provider_event_id)
  WHERE provider_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_coe_org_msg_created
  ON comm_outbox_events (organization_id, message_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_cak_org_status
  ON comm_api_keys (organization_id, status);
CREATE INDEX IF NOT EXISTS idx_cwps_org_customer_status
  ON customer_web_push_subscriptions (organization_id, customer_id, status);

-- Enable and force RLS on all tenant-scoped Phase 5 tables
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'comm_outbox_messages',
    'comm_outbox_events',
    'comm_api_keys',
    'customer_web_push_subscriptions',
    'customer_notification_preferences'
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
      comm_outbox_messages, comm_outbox_events, comm_api_keys,
      customer_web_push_subscriptions, customer_notification_preferences, comm_worker_heartbeats
      TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      comm_outbox_messages, comm_outbox_events, comm_api_keys,
      customer_web_push_subscriptions, customer_notification_preferences, comm_worker_heartbeats
      TO nova_worker;
  END IF;
END $$;

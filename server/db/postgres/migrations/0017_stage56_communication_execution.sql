-- Stage 5.6: Enterprise-Grade Multi-Channel Communication Execution Engine
-- Additive PostgreSQL migration only. Historical migrations 0001-0016 remain untouched.
-- Enforces ENABLE + FORCE ROW LEVEL SECURITY with least-privilege grants to nova_app and nova_worker.

-- Safely extend authoritative customer_comm_consents channel check to cover SMS_DLT and TELEGRAM_BOT (reusing single consent authority)
ALTER TABLE public.customer_comm_consents
  DROP CONSTRAINT IF EXISTS customer_comm_consents_channel_type_check;
ALTER TABLE public.customer_comm_consents
  ADD CONSTRAINT customer_comm_consents_channel_type_check
  CHECK (channel_type IN ('WHATSAPP_OFFICIAL', 'EMAIL_SMTP', 'SMS_DLT', 'TELEGRAM_BOT'));

-- 1. Organization-scoped provider configurations (AES-256-GCM encrypted credentials, never plaintext)
CREATE TABLE IF NOT EXISTS public.comm_provider_configs (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  channel_type TEXT NOT NULL CHECK (channel_type IN ('WHATSAPP_OFFICIAL', 'EMAIL_SMTP', 'SMS_DLT', 'TELEGRAM_BOT')),
  provider_name TEXT NOT NULL CHECK (
    provider_name IN (
      'meta_whatsapp', 'configurable_email', 'india_dlt_sms', 'telegram_bot',
      'mock_whatsapp', 'mock_email', 'mock_sms', 'mock_telegram'
    )
  ),
  display_label TEXT NOT NULL,
  is_enabled BOOLEAN NOT NULL DEFAULT false,
  sender_identifier TEXT,
  sender_verified BOOLEAN NOT NULL DEFAULT false,
  business_account_id TEXT,
  api_version TEXT,
  endpoint_url TEXT,
  encrypted_secret TEXT,
  secret_key_id TEXT,
  secret_masked_hint TEXT,
  encrypted_webhook_secret TEXT,
  webhook_secret_key_id TEXT,
  webhook_secret_masked_hint TEXT,
  capabilities_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  rate_limit_per_minute INTEGER NOT NULL DEFAULT 60 CHECK (rate_limit_per_minute >= 1 AND rate_limit_per_minute <= 10000),
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, channel_type)
);

-- 2. Campaign Communication Executions
CREATE TABLE IF NOT EXISTS public.comm_executions (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  campaign_id TEXT NOT NULL REFERENCES public.campaign_studio_campaigns(id) ON DELETE RESTRICT,
  audience_snapshot_id TEXT NOT NULL REFERENCES public.campaign_audience_snapshots(id) ON DELETE RESTRICT,
  approval_history_id TEXT,
  channel_type TEXT NOT NULL CHECK (channel_type IN ('WHATSAPP_OFFICIAL', 'EMAIL_SMTP', 'SMS_DLT', 'TELEGRAM_BOT')),
  provider_config_id TEXT REFERENCES public.comm_provider_configs(id) ON DELETE SET NULL,
  provider_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'CREATED' CHECK (
    status IN ('CREATED', 'PREFLIGHT_PASSED', 'RUNNING', 'PAUSED', 'COMPLETED', 'CANCELLED', 'FAILED')
  ),
  idempotency_key TEXT NOT NULL,
  execution_config_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  preflight_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  total_items INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1 AND max_attempts <= 10),
  rate_limit_per_minute INTEGER NOT NULL DEFAULT 60,
  created_by TEXT,
  approved_by TEXT,
  started_by TEXT,
  started_at TIMESTAMPTZ,
  paused_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  cancel_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, idempotency_key)
);

-- 3. Durable Recipient Execution Queue Items
CREATE TABLE IF NOT EXISTS public.comm_execution_items (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  execution_id TEXT NOT NULL REFERENCES public.comm_executions(id) ON DELETE CASCADE,
  customer_id TEXT,
  recipient_contact TEXT NOT NULL,
  masked_recipient TEXT NOT NULL,
  channel_type TEXT NOT NULL CHECK (channel_type IN ('WHATSAPP_OFFICIAL', 'EMAIL_SMTP', 'SMS_DLT', 'TELEGRAM_BOT')),
  provider_name TEXT NOT NULL,
  template_version INTEGER,
  provider_template_name TEXT,
  rendered_subject TEXT,
  rendered_body TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  consent_revalidation_status TEXT NOT NULL DEFAULT 'PENDING',
  dispatch_state TEXT NOT NULL DEFAULT 'PENDING' CHECK (
    dispatch_state IN (
      'PENDING', 'SCHEDULED', 'CLAIMED', 'PROCESSING', 'SUBMITTED',
      'RETRY_WAIT', 'DELIVERED', 'READ', 'FAILED', 'DEAD_LETTER',
      'SKIPPED', 'CANCELLED', 'UNKNOWN'
    )
  ),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  claimed_by TEXT,
  lease_expires_at TIMESTAMPTZ,
  next_retry_at TIMESTAMPTZ,
  provider_message_id TEXT,
  provider_raw_status TEXT,
  last_error_class TEXT,
  last_error_code TEXT,
  last_error_message TEXT,
  processing_latency_ms INTEGER,
  submitted_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, idempotency_key)
);

-- 4. Idempotent Provider Delivery Events
CREATE TABLE IF NOT EXISTS public.comm_delivery_events (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  execution_id TEXT REFERENCES public.comm_executions(id) ON DELETE CASCADE,
  execution_item_id TEXT REFERENCES public.comm_execution_items(id) ON DELETE CASCADE,
  provider_name TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  provider_message_id TEXT NOT NULL,
  normalized_status TEXT NOT NULL,
  raw_status TEXT NOT NULL,
  error_code TEXT,
  error_message TEXT,
  event_timestamp TIMESTAMPTZ NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  safe_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (organization_id, provider_name, provider_event_id)
);

-- 5. Inbound Replies & Opt-Out Messages
CREATE TABLE IF NOT EXISTS public.comm_inbound_messages (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  customer_id TEXT,
  channel_type TEXT NOT NULL CHECK (channel_type IN ('WHATSAPP_OFFICIAL', 'EMAIL_SMTP', 'SMS_DLT', 'TELEGRAM_BOT')),
  provider_name TEXT NOT NULL,
  provider_message_id TEXT NOT NULL,
  sender_contact TEXT NOT NULL,
  masked_sender TEXT NOT NULL,
  message_type TEXT NOT NULL DEFAULT 'TEXT',
  message_text TEXT NOT NULL,
  is_opt_out BOOLEAN NOT NULL DEFAULT false,
  opt_out_keyword TEXT,
  resolution_status TEXT NOT NULL DEFAULT 'UNRESOLVED' CHECK (resolution_status IN ('MATCHED', 'UNRESOLVED', 'REVIEWED')),
  processing_status TEXT NOT NULL DEFAULT 'PROCESSED',
  received_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, provider_name, provider_message_id)
);

-- 6. Channel-Specific Suppression List (Bounces, Spam Complaints, Unsubscribes, STOP Opt-Outs)
CREATE TABLE IF NOT EXISTS public.comm_suppressions (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  customer_id TEXT,
  channel_type TEXT NOT NULL CHECK (channel_type IN ('WHATSAPP_OFFICIAL', 'EMAIL_SMTP', 'SMS_DLT', 'TELEGRAM_BOT')),
  normalized_contact TEXT NOT NULL,
  masked_contact TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('OPT_OUT', 'UNSUBSCRIBE', 'HARD_BOUNCE', 'SPAM_COMPLAINT', 'ADMIN_SUPPRESSED')),
  source TEXT NOT NULL DEFAULT 'WEBHOOK',
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, channel_type, normalized_contact)
);

CREATE INDEX IF NOT EXISTS idx_pg_comm_exec_org_status ON public.comm_executions (organization_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_comm_items_claim ON public.comm_execution_items (organization_id, execution_id, dispatch_state, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_pg_comm_items_provider_msg ON public.comm_execution_items (provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pg_comm_items_customer ON public.comm_execution_items (organization_id, customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_comm_events_item ON public.comm_delivery_events (organization_id, execution_item_id, event_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_pg_comm_inbound_org ON public.comm_inbound_messages (organization_id, resolution_status, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_comm_suppressions_org ON public.comm_suppressions (organization_id, channel_type, normalized_contact);

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'comm_provider_configs',
    'comm_executions',
    'comm_execution_items',
    'comm_delivery_events',
    'comm_inbound_messages',
    'comm_suppressions'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I;', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I
       USING (organization_id = app_current_organization_id())
       WITH CHECK (organization_id = app_current_organization_id());',
      tbl
    );
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO nova_app;', tbl);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO nova_worker;', tbl);
    END IF;
  END LOOP;
END $$;

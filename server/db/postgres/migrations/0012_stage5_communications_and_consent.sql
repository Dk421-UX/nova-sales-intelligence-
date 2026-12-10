-- Stage 5: Provider-Independent Communications, Consent Enforcement & Campaign Automation
-- Strictly tenant-scoped with ENABLE + FORCE ROW LEVEL SECURITY and nova_app / nova_worker grants.

CREATE TABLE IF NOT EXISTS public.organization_comm_channels (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  channel_type TEXT NOT NULL CHECK (channel_type IN ('WHATSAPP_OFFICIAL', 'EMAIL_SMTP')),
  display_label TEXT NOT NULL,
  provider_name TEXT NOT NULL DEFAULT 'meta_cloud_api',
  sender_identifier TEXT,
  business_account_id TEXT,
  is_enabled BOOLEAN NOT NULL DEFAULT false,
  webhook_verify_token_hint TEXT,
  config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, channel_type)
);

CREATE TABLE IF NOT EXISTS public.customer_comm_consents (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  channel_type TEXT NOT NULL CHECK (channel_type IN ('WHATSAPP_OFFICIAL', 'EMAIL_SMTP')),
  consent_status TEXT NOT NULL DEFAULT 'UNSPECIFIED' CHECK (consent_status IN ('OPTED_IN', 'OPTED_OUT', 'UNSPECIFIED')),
  consent_source TEXT NOT NULL DEFAULT 'ADMIN_RECORD',
  consent_notes TEXT,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, customer_id, channel_type)
);

CREATE TABLE IF NOT EXISTS public.comm_templates (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  channel_type TEXT NOT NULL CHECK (channel_type IN ('WHATSAPP_OFFICIAL', 'EMAIL_SMTP')),
  purpose TEXT NOT NULL,
  name TEXT NOT NULL,
  provider_template_name TEXT,
  language_code TEXT NOT NULL DEFAULT 'en',
  approval_status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (approval_status IN ('DRAFT', 'APPROVED', 'REJECTED')),
  subject_template TEXT,
  body_template TEXT NOT NULL,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.comm_campaigns (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  channel_type TEXT NOT NULL CHECK (channel_type IN ('WHATSAPP_OFFICIAL', 'EMAIL_SMTP')),
  purpose TEXT NOT NULL,
  segment_id TEXT,
  template_id TEXT REFERENCES public.comm_templates(id) ON DELETE SET NULL,
  target_project_id TEXT,
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'APPROVED', 'EXECUTING', 'COMPLETED', 'CANCELLED')),
  idempotency_key TEXT,
  total_recipients INTEGER NOT NULL DEFAULT 0,
  eligible_count INTEGER NOT NULL DEFAULT 0,
  blocked_consent_count INTEGER NOT NULL DEFAULT 0,
  sent_count INTEGER NOT NULL DEFAULT 0,
  delivered_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  replied_count INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  executed_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.comm_messages (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  campaign_id TEXT NOT NULL REFERENCES public.comm_campaigns(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  channel_type TEXT NOT NULL CHECK (channel_type IN ('WHATSAPP_OFFICIAL', 'EMAIL_SMTP')),
  recipient_address TEXT,
  subject_text TEXT,
  personalized_body TEXT NOT NULL,
  grounding_context JSONB NOT NULL DEFAULT '{}'::jsonb,
  consent_snapshot TEXT NOT NULL DEFAULT 'UNSPECIFIED',
  delivery_status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (delivery_status IN ('DRAFT', 'QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'BLOCKED_CONSENT', 'CANCELLED')),
  provider_message_id TEXT,
  error_message TEXT,
  reply_text TEXT,
  replied_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, campaign_id, customer_id)
);

CREATE INDEX IF NOT EXISTS idx_pg_comm_consents_org ON public.customer_comm_consents (organization_id, channel_type, consent_status);
CREATE INDEX IF NOT EXISTS idx_pg_comm_templates_org ON public.comm_templates (organization_id, channel_type, approval_status);
CREATE INDEX IF NOT EXISTS idx_pg_comm_campaigns_org ON public.comm_campaigns (organization_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_comm_messages_org ON public.comm_messages (organization_id, campaign_id, delivery_status);

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'organization_comm_channels',
    'customer_comm_consents',
    'comm_templates',
    'comm_campaigns',
    'comm_messages'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I;', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I
       USING (
         current_setting(''app.organization_id'', true) IS NOT NULL
         AND current_setting(''app.organization_id'', true) <> ''''
         AND organization_id = current_setting(''app.organization_id'', true)::uuid
       )
       WITH CHECK (
         current_setting(''app.organization_id'', true) IS NOT NULL
         AND current_setting(''app.organization_id'', true) <> ''''
         AND organization_id = current_setting(''app.organization_id'', true)::uuid
       );',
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

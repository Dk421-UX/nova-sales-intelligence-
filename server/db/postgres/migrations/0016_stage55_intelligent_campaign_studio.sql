-- Stage 5.5: Intelligent Campaign Studio (Planning, Audience Snapshots, Template Versions, Validation & Approval Workflow)
-- Additive PostgreSQL migration only. Historical migrations 0001-0015 remain untouched.
-- Enforces ENABLE + FORCE ROW LEVEL SECURITY with least-privilege grants to nova_app and nova_worker.
-- STRICT STAGE 5.5 BOUNDARY: Planning, validation, and approval artifacts only — zero message sending / dispatch queues.

CREATE TABLE IF NOT EXISTS organization_campaign_policies (
  organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  custom_campaign_types JSONB NOT NULL DEFAULT '[]'::jsonb,
  custom_tone_presets JSONB NOT NULL DEFAULT '[]'::jsonb,
  allow_self_approval BOOLEAN NOT NULL DEFAULT false,
  require_opt_out_notice BOOLEAN NOT NULL DEFAULT true,
  max_audience_size INTEGER NOT NULL DEFAULT 5000 CHECK (max_audience_size >= 1 AND max_audience_size <= 500000),
  allowed_channels JSONB NOT NULL DEFAULT '["WHATSAPP_OFFICIAL","EMAIL_SMTP"]'::jsonb,
  updated_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS campaign_studio_campaigns (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  objective TEXT NOT NULL,
  campaign_type TEXT NOT NULL,
  description TEXT,
  selected_channels JSONB NOT NULL DEFAULT '["WHATSAPP_OFFICIAL"]'::jsonb,
  primary_channel TEXT NOT NULL DEFAULT 'WHATSAPP_OFFICIAL' CHECK (primary_channel IN ('WHATSAPP_OFFICIAL', 'EMAIL_SMTP')),
  audience_config JSONB NOT NULL DEFAULT '{}'::jsonb,
  latest_snapshot_id TEXT,
  template_id TEXT REFERENCES comm_templates(id) ON DELETE SET NULL,
  template_version INTEGER,
  language_code TEXT NOT NULL DEFAULT 'en',
  tone_style TEXT NOT NULL DEFAULT 'PROFESSIONAL',
  subject_template TEXT,
  body_template TEXT NOT NULL DEFAULT '',
  approved_factual_notes TEXT,
  personalization_config JSONB NOT NULL DEFAULT '{}'::jsonb,
  target_project_id TEXT,
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (
    status IN (
      'DRAFT',
      'AUDIENCE_CONFIGURED',
      'CONTENT_READY',
      'VALIDATION_REQUIRED',
      'PENDING_APPROVAL',
      'APPROVED',
      'READY_FOR_EXECUTION',
      'ARCHIVED'
    )
  ),
  validation_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by TEXT,
  updated_by TEXT,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS campaign_audience_snapshots (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  campaign_id TEXT NOT NULL REFERENCES campaign_studio_campaigns(id) ON DELETE CASCADE,
  channel_type TEXT NOT NULL CHECK (channel_type IN ('WHATSAPP_OFFICIAL', 'EMAIL_SMTP')),
  segment_id TEXT,
  audience_criteria JSONB NOT NULL DEFAULT '{}'::jsonb,
  matching_config_version INTEGER,
  total_matched_crm INTEGER NOT NULL DEFAULT 0,
  eligible_count INTEGER NOT NULL DEFAULT 0,
  excluded_count INTEGER NOT NULL DEFAULT 0,
  opted_out_count INTEGER NOT NULL DEFAULT 0,
  unspecified_consent_count INTEGER NOT NULL DEFAULT 0,
  invalid_contact_count INTEGER NOT NULL DEFAULT 0,
  duplicate_contact_count INTEGER NOT NULL DEFAULT 0,
  members_snapshot JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS campaign_template_versions (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  template_id TEXT NOT NULL REFERENCES comm_templates(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  channel_type TEXT NOT NULL CHECK (channel_type IN ('WHATSAPP_OFFICIAL', 'EMAIL_SMTP')),
  language_code TEXT NOT NULL DEFAULT 'en',
  name TEXT NOT NULL,
  subject_template TEXT,
  body_template TEXT NOT NULL,
  variables_used JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_archived BOOLEAN NOT NULL DEFAULT false,
  change_note TEXT,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, template_id, version_number)
);

CREATE TABLE IF NOT EXISTS campaign_approval_history (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  campaign_id TEXT NOT NULL REFERENCES campaign_studio_campaigns(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (
    action IN ('SUBMIT', 'APPROVE', 'REJECT', 'REQUEST_CHANGES', 'WITHDRAW', 'MARK_READY', 'ARCHIVE')
  ),
  previous_status TEXT NOT NULL,
  new_status TEXT NOT NULL,
  actor_id TEXT,
  reason TEXT,
  validation_status_at_action TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pg_studio_campaigns_org_status
  ON campaign_studio_campaigns (organization_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_pg_audience_snapshots_org_camp
  ON campaign_audience_snapshots (organization_id, campaign_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pg_tpl_versions_org_tpl
  ON campaign_template_versions (organization_id, template_id, version_number DESC);

CREATE INDEX IF NOT EXISTS idx_pg_approval_hist_org_camp
  ON campaign_approval_history (organization_id, campaign_id, created_at DESC);

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'organization_campaign_policies',
    'campaign_studio_campaigns',
    'campaign_audience_snapshots',
    'campaign_template_versions',
    'campaign_approval_history'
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

-- Stage 6.7: Customer Purchase-Date Intelligence, Configurable Cohorts, Relationship Priority,
-- Customer-Level Campaign Strategies, Bounded Journeys, Layout Calibration & Admin Bulk Checkpoints
-- Additive migration only. Preserves historical migrations 0001-0019 intact.

ALTER TABLE public.customer_purchases
  ADD COLUMN IF NOT EXISTS purchase_date_raw TEXT,
  ADD COLUMN IF NOT EXISTS purchase_date_precision TEXT NOT NULL DEFAULT 'UNKNOWN',
  ADD COLUMN IF NOT EXISTS purchase_year INTEGER,
  ADD COLUMN IF NOT EXISTS purchase_month INTEGER;

ALTER TABLE public.layouts
  ADD COLUMN IF NOT EXISTS calibration_json JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS public.org_customer_intelligence_config (
  organization_id UUID PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  cohorts_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  date_basis TEXT NOT NULL DEFAULT 'LATEST_PURCHASE',
  timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  priority_weights_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.campaign_customer_strategies (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  campaign_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  objective TEXT NOT NULL,
  recommended_channel TEXT NOT NULL,
  strategy_angle TEXT NOT NULL,
  included_reason TEXT NOT NULL,
  recorded_facts_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  populated_vars_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  missing_vars_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  draft_subject TEXT,
  draft_body TEXT NOT NULL,
  human_edited_body TEXT,
  draft_rationale TEXT NOT NULL,
  requires_human_edit BOOLEAN NOT NULL DEFAULT FALSE,
  risks_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  generated_by TEXT,
  updated_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(organization_id, campaign_id, customer_id)
);

CREATE TABLE IF NOT EXISTS public.campaign_journeys (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  campaign_id TEXT,
  name TEXT NOT NULL,
  objective TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  entry_criteria_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  exit_criteria_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  steps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  max_messages_per_customer INTEGER NOT NULL DEFAULT 3,
  min_hours_between_messages INTEGER NOT NULL DEFAULT 48,
  max_retries INTEGER NOT NULL DEFAULT 2,
  human_escalation_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.campaign_journey_enrollments (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  journey_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'ACTIVE',
  current_step_index INTEGER NOT NULL DEFAULT 0,
  messages_sent_count INTEGER NOT NULL DEFAULT 0,
  retries_used INTEGER NOT NULL DEFAULT 0,
  last_message_at TIMESTAMPTZ,
  next_action_at TIMESTAMPTZ,
  exit_reason TEXT,
  history_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(organization_id, journey_id, customer_id)
);

CREATE TABLE IF NOT EXISTS public.admin_bulk_checkpoints (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  operation TEXT NOT NULL,
  affected_count INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL,
  snapshot_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  result_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  executed_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pg_camp_cust_strat ON public.campaign_customer_strategies (organization_id, campaign_id, customer_id);
CREATE INDEX IF NOT EXISTS idx_pg_camp_journeys_org ON public.campaign_journeys (organization_id, status);
CREATE INDEX IF NOT EXISTS idx_pg_camp_journey_enroll ON public.campaign_journey_enrollments (organization_id, journey_id, state);
CREATE INDEX IF NOT EXISTS idx_pg_admin_bulk_ckpt ON public.admin_bulk_checkpoints (organization_id, created_at DESC);

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'org_customer_intelligence_config',
    'campaign_customer_strategies',
    'campaign_journeys',
    'campaign_journey_enrollments',
    'admin_bulk_checkpoints'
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

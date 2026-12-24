-- Migration 0043: Stage 3C + 3D + 3E Customer Engagement Intelligence & Campaign Automation
-- Additive, backward-compatible migration preserving migrations 0001-0042 and all existing data.
-- Adds:
--   1. customer_reply_classifications (Stage 3C inbound reply understanding + human review workflow)
--   2. retention_automation_rules (Stage 3E trigger-based campaign automation rules)
--   3. retention_automation_runs (Stage 3E idempotent execution history & failure recovery log)
-- Strictly multi-tenant with FORCE ROW LEVEL SECURITY and grants to nova_app / nova_worker.

CREATE TABLE IF NOT EXISTS customer_reply_classifications (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('EMAIL', 'WHATSAPP', 'SMS', 'TELEGRAM', 'WEB_PUSH', 'PORTAL', 'PHONE')),
  direction TEXT NOT NULL DEFAULT 'INBOUND' CHECK (direction IN ('INBOUND', 'OUTBOUND')),
  message_text TEXT NOT NULL,
  intent TEXT NOT NULL CHECK (
    intent IN (
      'INTERESTED',
      'NOT_INTERESTED',
      'WANTS_MORE_INFO',
      'REQUESTS_CALLBACK',
      'NEEDS_TIME_TO_DECIDE',
      'COMPLAINT',
      'WANTS_MEETING',
      'UNCERTAIN'
    )
  ),
  confidence NUMERIC(4,3) NOT NULL DEFAULT 0.500,
  requires_human_review BOOLEAN NOT NULL DEFAULT TRUE,
  review_status TEXT NOT NULL DEFAULT 'PENDING_REVIEW' CHECK (review_status IN ('PENDING_REVIEW', 'CONFIRMED', 'OVERRIDDEN')),
  reviewed_intent TEXT,
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  matched_signals_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  activity_id TEXT,
  followup_id TEXT,
  provider_message_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS retention_automation_rules (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  trigger_type TEXT NOT NULL CHECK (
    trigger_type IN (
      'INACTIVE_CUSTOMER',
      'POST_PURCHASE_FOLLOWUP',
      'APPOINTMENT_REMINDER',
      'UNRESOLVED_FOLLOWUP',
      'LIFECYCLE_TRANSITION',
      'REPEAT_PURCHASE_OPPORTUNITY',
      'BEHAVIOUR_REPLY_TRIGGERED'
    )
  ),
  trigger_config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  channels_json JSONB NOT NULL DEFAULT '["PERSONAL_SPACE","WEB_PUSH"]'::jsonb,
  routing_mode TEXT NOT NULL DEFAULT 'EXPLICIT' CHECK (routing_mode IN ('EXPLICIT', 'AUTO_LOWEST_COST')),
  approval_mode TEXT NOT NULL DEFAULT 'REVIEW_BEFORE_SEND' CHECK (approval_mode IN ('REVIEW_BEFORE_SEND', 'AUTO_SEND_ELIGIBLE')),
  message_title TEXT NOT NULL,
  message_template TEXT NOT NULL,
  destination_url TEXT,
  template_id TEXT,
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'ACTIVE', 'PAUSED', 'CANCELLED')),
  last_evaluated_at TIMESTAMPTZ,
  evaluation_claimed_at TIMESTAMPTZ,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS retention_automation_runs (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  rule_id TEXT NOT NULL REFERENCES retention_automation_rules(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  channel TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('PENDING_APPROVAL', 'QUEUED', 'SUPPRESSED', 'FAILED', 'SKIPPED', 'CANCELLED')),
  outbox_message_id TEXT,
  reason TEXT,
  evidence_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, rule_id, dedupe_key)
);

CREATE INDEX IF NOT EXISTS idx_crc_org_customer_created
  ON customer_reply_classifications (organization_id, customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_crc_org_review
  ON customer_reply_classifications (organization_id, requires_human_review, review_status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_crc_org_provider_msg_unique
  ON customer_reply_classifications (organization_id, provider_message_id)
  WHERE provider_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_rar_org_status
  ON retention_automation_rules (organization_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_rar_active_due
  ON retention_automation_rules (status, last_evaluated_at, evaluation_claimed_at)
  WHERE status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS idx_rarun_org_rule_created
  ON retention_automation_runs (organization_id, rule_id, created_at DESC);

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'customer_reply_classifications',
    'retention_automation_rules',
    'retention_automation_runs'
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

-- Hardened SECURITY DEFINER claimer for background worker discovery under FORCE RLS.
-- Allows restricted NOBYPASSRLS roles (nova_app / nova_worker) to atomically claim due ACTIVE
-- automation rules with FOR UPDATE SKIP LOCKED and automatic stale-lease recovery without
-- weakening table-level tenant RLS policies.
CREATE OR REPLACE FUNCTION public.claim_due_retention_automation_rules(
  p_limit INTEGER DEFAULT 10,
  p_stale_seconds INTEGER DEFAULT 300
)
RETURNS TABLE (
  id TEXT,
  organization_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 10), 1), 50);
  v_stale INTEGER := LEAST(GREATEST(COALESCE(p_stale_seconds, 300), 30), 3600);
BEGIN
  RETURN QUERY
  WITH due AS (
    SELECT r.id
      FROM public.retention_automation_rules r
     WHERE r.status = 'ACTIVE'
       AND (r.last_evaluated_at IS NULL OR r.last_evaluated_at <= NOW() - INTERVAL '60 seconds')
       AND (
             r.evaluation_claimed_at IS NULL
             OR r.evaluation_claimed_at <= NOW() - make_interval(secs => v_stale)
           )
     ORDER BY COALESCE(r.last_evaluated_at, '1970-01-01'::timestamptz) ASC
     LIMIT v_limit
     FOR UPDATE SKIP LOCKED
  )
  UPDATE public.retention_automation_rules r
     SET evaluation_claimed_at = NOW(),
         updated_at = NOW()
    FROM due
   WHERE r.id = due.id
  RETURNING r.id, r.organization_id;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_due_retention_automation_rules(INTEGER, INTEGER) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      customer_reply_classifications, retention_automation_rules, retention_automation_runs
      TO nova_app;
    GRANT EXECUTE ON FUNCTION public.claim_due_retention_automation_rules(INTEGER, INTEGER) TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      customer_reply_classifications, retention_automation_rules, retention_automation_runs
      TO nova_worker;
    GRANT EXECUTE ON FUNCTION public.claim_due_retention_automation_rules(INTEGER, INTEGER) TO nova_worker;
  END IF;
END $$;

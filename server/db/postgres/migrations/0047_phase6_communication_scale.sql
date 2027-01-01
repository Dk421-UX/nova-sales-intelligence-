-- Migration 0047: Phase 6 — Enterprise Communication Scale, Template Lifecycle & Chunked WhatsApp Distribution
-- Strictly additive & reversible migration preserving historical migrations 0001-0046.
-- Rollback instructions:
--   DROP FUNCTION IF EXISTS public.claim_pending_distribution_batches(INTEGER, INTEGER);
--   DROP INDEX IF EXISTS idx_pg_comm_templates_org_scope;
--   DROP INDEX IF EXISTS idx_pg_bud_org_update_status;
--   DROP INDEX IF EXISTS idx_pg_cdi_org_batch_retry;
--   DROP INDEX IF EXISTS idx_pg_cdb_org_mat_status;
--   ALTER TABLE public.comm_templates DROP COLUMN IF EXISTS template_scope, DROP COLUMN IF EXISTS is_archived, DROP COLUMN IF EXISTS archived_at;
--   ALTER TABLE public.comm_distribution_batches DROP COLUMN IF EXISTS batch_size, DROP COLUMN IF EXISTS concurrency, DROP COLUMN IF EXISTS materialization_status, DROP COLUMN IF EXISTS materialization_cursor, DROP COLUMN IF EXISTS config_json, DROP COLUMN IF EXISTS provider_mode, DROP COLUMN IF EXISTS worker_claimed_at;
--   ALTER TABLE public.comm_distribution_items DROP COLUMN IF EXISTS retry_count, DROP COLUMN IF EXISTS last_error_code;

-- 1. Extend comm_templates for multi-channel reusable templates + strict INTERNAL_CRM vs WHATSAPP_PROVIDER_TEMPLATE separation
ALTER TABLE IF EXISTS public.comm_templates
  ADD COLUMN IF NOT EXISTS template_scope TEXT NOT NULL DEFAULT 'INTERNAL_CRM',
  ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

DO $$
DECLARE
  v_con TEXT;
BEGIN
  SELECT conname INTO v_con
    FROM pg_constraint
   WHERE conrelid = 'public.comm_templates'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%WHATSAPP_OFFICIAL%'
   LIMIT 1;
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.comm_templates DROP CONSTRAINT %I', v_con);
  END IF;
  ALTER TABLE public.comm_templates
    ADD CONSTRAINT comm_templates_channel_type_check
    CHECK (channel_type IN ('WHATSAPP_OFFICIAL', 'EMAIL_SMTP', 'BULK_UPDATE', 'SMS_DLT'));
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.comm_templates'::regclass
       AND conname = 'comm_templates_scope_check'
  ) THEN
    ALTER TABLE public.comm_templates
      ADD CONSTRAINT comm_templates_scope_check
      CHECK (template_scope IN ('INTERNAL_CRM', 'WHATSAPP_PROVIDER_TEMPLATE'));
  END IF;
END $$;

-- Backfill existing approved WhatsApp provider templates with a provider_template_name
UPDATE public.comm_templates
   SET template_scope = 'WHATSAPP_PROVIDER_TEMPLATE'
 WHERE channel_type = 'WHATSAPP_OFFICIAL'
   AND provider_template_name IS NOT NULL
   AND length(trim(provider_template_name)) > 0
   AND template_scope = 'INTERNAL_CRM';

-- 2. Extend comm_distribution_batches for high-volume (2,000-10,000 recipient) chunked execution & worker control
ALTER TABLE IF EXISTS public.comm_distribution_batches
  ADD COLUMN IF NOT EXISTS batch_size INTEGER NOT NULL DEFAULT 100,
  ADD COLUMN IF NOT EXISTS concurrency INTEGER NOT NULL DEFAULT 4,
  ADD COLUMN IF NOT EXISTS materialization_status TEXT NOT NULL DEFAULT 'COMPLETED',
  ADD COLUMN IF NOT EXISTS materialization_cursor INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS provider_mode TEXT NOT NULL DEFAULT 'MANUAL_DELIVERY',
  ADD COLUMN IF NOT EXISTS worker_claimed_at TIMESTAMPTZ;

DO $$
DECLARE
  v_con TEXT;
BEGIN
  SELECT conname INTO v_con
    FROM pg_constraint
   WHERE conrelid = 'public.comm_distribution_batches'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%IN_PROGRESS%'
   LIMIT 1;
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.comm_distribution_batches DROP CONSTRAINT %I', v_con);
  END IF;
  ALTER TABLE public.comm_distribution_batches
    ADD CONSTRAINT comm_distribution_batches_status_check
    CHECK (status IN ('DRAFT', 'QUEUED', 'PREPARING', 'READY', 'IN_PROGRESS', 'COMPLETED', 'PAUSED', 'CANCELLED'));
END $$;

-- 3. Extend comm_distribution_items for granular retry telemetry & RETRYING state
ALTER TABLE IF EXISTS public.comm_distribution_items
  ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_error_code TEXT;

DO $$
DECLARE
  v_con TEXT;
BEGIN
  SELECT conname INTO v_con
    FROM pg_constraint
   WHERE conrelid = 'public.comm_distribution_items'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%MANUAL_COMPOSER_OPENED%'
   LIMIT 1;
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.comm_distribution_items DROP CONSTRAINT %I', v_con);
  END IF;
  ALTER TABLE public.comm_distribution_items
    ADD CONSTRAINT comm_distribution_items_status_check
    CHECK (
      status IN (
        'ELIGIBLE',
        'EXCLUDED',
        'QUEUED',
        'PROCESSING',
        'RETRYING',
        'MANUAL_COMPOSER_OPENED',
        'MANUALLY_CONFIRMED_SENT',
        'PROVIDER_ACCEPTED',
        'SENT',
        'DELIVERED',
        'READ',
        'SKIPPED',
        'FAILED',
        'SUPPRESSED',
        'CANCELLED'
      )
    );
END $$;

-- 4. Composite high-volume query indexes
CREATE INDEX IF NOT EXISTS idx_pg_comm_templates_org_scope
  ON public.comm_templates (organization_id, template_scope, is_archived, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_pg_bud_org_update_status
  ON public.business_update_deliveries (organization_id, update_id, delivery_status);

CREATE INDEX IF NOT EXISTS idx_pg_cdi_org_batch_retry
  ON public.comm_distribution_items (organization_id, batch_id, status, updated_at);

CREATE INDEX IF NOT EXISTS idx_pg_cdb_org_mat_status
  ON public.comm_distribution_batches (organization_id, status, materialization_status);

-- 5. Narrow SECURITY DEFINER worker claimer for async high-volume distribution batches under FORCE RLS
CREATE OR REPLACE FUNCTION public.claim_pending_distribution_batches(
  p_limit INTEGER DEFAULT 5,
  p_stale_seconds INTEGER DEFAULT 300
)
RETURNS TABLE (
  id TEXT,
  organization_id UUID,
  created_by TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 5), 1), 50);
  v_stale INTERVAL := make_interval(secs => LEAST(GREATEST(COALESCE(p_stale_seconds, 300), 30), 3600));
BEGIN
  RETURN QUERY
  WITH due AS (
    SELECT b.id
      FROM public.comm_distribution_batches b
     WHERE b.materialization_status IN ('QUEUED', 'PREPARING')
       AND b.status NOT IN ('PAUSED', 'CANCELLED', 'COMPLETED')
       AND (b.worker_claimed_at IS NULL OR b.worker_claimed_at <= NOW() - v_stale)
     ORDER BY b.updated_at ASC
     LIMIT v_limit
     FOR UPDATE SKIP LOCKED
  )
  UPDATE public.comm_distribution_batches b
     SET worker_claimed_at = NOW(),
         updated_at = NOW()
    FROM due
   WHERE b.id = due.id
  RETURNING b.id, b.organization_id, b.created_by;
END $$;

REVOKE ALL ON FUNCTION public.claim_pending_distribution_batches(INTEGER, INTEGER) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
    GRANT EXECUTE ON FUNCTION public.claim_pending_distribution_batches(INTEGER, INTEGER) TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT EXECUTE ON FUNCTION public.claim_pending_distribution_batches(INTEGER, INTEGER) TO nova_worker;
  END IF;
END $$;

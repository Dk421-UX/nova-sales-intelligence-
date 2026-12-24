-- Migration 0042: Stage 3B Unified Bulk Customer Retention & Omnichannel Campaign Outbox
-- Additive, backward-compatible migration preserving migrations 0001-0041 and all existing data.
-- Adds:
--   1. Indexed campaign_id, scheduled_for, and priority columns on comm_outbox_messages (+ PAUSED status).
--   2. Durable per-(organization_id, channel, window_bucket) rate-limit table comm_rate_limit_buckets
--      for concurrency-safe, livelock-free atomic slot acquisition across workers and restarts.
--   3. TELEGRAM channel, PAUSED delivery status, frozen audience snapshot, destination URL, routing mode,
--      async keyset materialization progress columns, and expiring scheduler lease columns on business_updates.
--   4. True multi-tenant fair + priority-aware LATERAL FOR UPDATE SKIP LOCKED claiming in claim_comm_outbox_batch()
--      so one tenant's large campaign backlog can never starve another tenant at the same priority.
--   5. Atomic expiring-lease claimer claim_due_scheduled_business_updates() covering both due SCHEDULED updates
--      and active QUEUED/MATERIALIZING async campaign batches with automatic 5-minute stale-lease recovery.

-- 1. comm_outbox_messages additive columns & PAUSED status support
ALTER TABLE IF EXISTS comm_outbox_messages
  ADD COLUMN IF NOT EXISTS campaign_id TEXT,
  ADD COLUMN IF NOT EXISTS scheduled_for TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS priority SMALLINT NOT NULL DEFAULT 50;

DO $$
DECLARE
  v_con TEXT;
BEGIN
  SELECT conname INTO v_con
    FROM pg_constraint
   WHERE conrelid = 'public.comm_outbox_messages'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%RETRY_WAIT%'
   LIMIT 1;
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.comm_outbox_messages DROP CONSTRAINT %I', v_con);
  END IF;
  ALTER TABLE public.comm_outbox_messages
    ADD CONSTRAINT comm_outbox_messages_status_check
    CHECK (status IN ('PENDING', 'PROCESSING', 'SENT', 'DELIVERED', 'FAILED', 'RETRY_WAIT', 'CANCELLED', 'SUPPRESSED', 'PAUSED'));
END $$;

CREATE INDEX IF NOT EXISTS idx_com_org_campaign
  ON comm_outbox_messages (organization_id, campaign_id, status)
  WHERE campaign_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_com_scheduled_priority
  ON comm_outbox_messages (status, priority DESC, scheduled_for, created_at)
  WHERE status IN ('PENDING', 'RETRY_WAIT');

CREATE INDEX IF NOT EXISTS idx_com_org_priority_due
  ON comm_outbox_messages (organization_id, priority DESC, created_at ASC)
  WHERE status IN ('PENDING', 'RETRY_WAIT');

-- 2. Durable atomic provider rate-limit buckets (RLS-isolated per organization)
CREATE TABLE IF NOT EXISTS comm_rate_limit_buckets (
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  window_bucket TEXT NOT NULL,
  used_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (organization_id, channel, window_bucket)
);

ALTER TABLE comm_rate_limit_buckets ENABLE ROW LEVEL SECURITY;
ALTER TABLE comm_rate_limit_buckets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS comm_rate_limit_buckets_tenant_isolation ON comm_rate_limit_buckets;
CREATE POLICY comm_rate_limit_buckets_tenant_isolation ON comm_rate_limit_buckets
  USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE comm_rate_limit_buckets TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE comm_rate_limit_buckets TO nova_worker;
  END IF;
END $$;

-- 3. business_updates & business_update_deliveries additive columns
ALTER TABLE IF EXISTS business_updates
  ADD COLUMN IF NOT EXISTS target_customer_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS target_segment_id TEXT,
  ADD COLUMN IF NOT EXISTS routing_mode TEXT NOT NULL DEFAULT 'EXPLICIT',
  ADD COLUMN IF NOT EXISTS destination_url TEXT,
  ADD COLUMN IF NOT EXISTS audience_snapshot_json JSONB,
  ADD COLUMN IF NOT EXISTS scheduled_claimed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS materialization_cursor INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS materialization_total INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS materialization_status TEXT NOT NULL DEFAULT 'IDLE';

CREATE INDEX IF NOT EXISTS idx_pg_bupd_scheduled_due
  ON business_updates (status, scheduled_at, scheduled_claimed_at)
  WHERE status = 'SCHEDULED' AND scheduled_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pg_bupd_materializing
  ON business_updates (materialization_status, scheduled_claimed_at)
  WHERE materialization_status IN ('QUEUED', 'MATERIALIZING');

DO $$
DECLARE
  v_con TEXT;
BEGIN
  SELECT conname INTO v_con
    FROM pg_constraint
   WHERE conrelid = 'public.business_update_deliveries'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%PERSONAL_SPACE%'
   LIMIT 1;
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.business_update_deliveries DROP CONSTRAINT %I', v_con);
  END IF;
  ALTER TABLE public.business_update_deliveries
    ADD CONSTRAINT business_update_deliveries_channel_check
    CHECK (channel IN ('PERSONAL_SPACE', 'WEB_PUSH', 'WHATSAPP', 'EMAIL', 'SMS', 'TELEGRAM'));
END $$;

DO $$
DECLARE
  v_con TEXT;
BEGIN
  SELECT conname INTO v_con
    FROM pg_constraint
   WHERE conrelid = 'public.business_update_deliveries'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%ACCEPTED_BY_PUSH_SERVICE%'
   LIMIT 1;
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.business_update_deliveries DROP CONSTRAINT %I', v_con);
  END IF;
  ALTER TABLE public.business_update_deliveries
    ADD CONSTRAINT business_update_deliveries_status_check
    CHECK (delivery_status IN (
      'CREATED', 'QUEUED', 'PROCESSING', 'ACCEPTED_BY_PUSH_SERVICE',
      'SENT', 'DELIVERED', 'FAILED', 'EXPIRED', 'CANCELLED', 'SUPPRESSED', 'PAUSED', 'UNKNOWN'
    ));
END $$;

-- 4. True multi-tenant fair + priority-aware LATERAL FOR UPDATE SKIP LOCKED claiming
-- Evaluates distinct active organizations first so one tenant's huge campaign backlog
-- can NEVER crowd out another tenant's campaigns at the same priority, while higher-priority
-- transactional messages always claim first and concurrent workers claim distinct rows.
CREATE OR REPLACE FUNCTION public.claim_comm_outbox_batch(
  p_worker_id TEXT,
  p_limit INTEGER DEFAULT 20,
  p_lease_seconds INTEGER DEFAULT 60
)
RETURNS SETOF public.comm_outbox_messages
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100);
  v_lease INTEGER := LEAST(GREATEST(COALESCE(p_lease_seconds, 60), 10), 600);
BEGIN
  IF p_worker_id IS NULL OR length(trim(p_worker_id)) = 0 THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH active_orgs AS (
    SELECT m.organization_id,
           MAX(m.priority) AS max_priority,
           MIN(m.created_at) AS oldest_created_at
      FROM public.comm_outbox_messages m
     WHERE m.status IN ('PENDING', 'RETRY_WAIT')
       AND (m.next_retry_at IS NULL OR m.next_retry_at <= NOW())
       AND (m.scheduled_for IS NULL OR m.scheduled_for <= NOW())
     GROUP BY m.organization_id
     ORDER BY MAX(m.priority) DESC, MIN(m.created_at) ASC
     LIMIT 50
  ),
  per_org_unlocked AS (
    SELECT sub.id,
           sub.organization_id,
           sub.priority,
           sub.created_at,
           ROW_NUMBER() OVER (
             PARTITION BY sub.organization_id
             ORDER BY sub.priority DESC, sub.created_at ASC
           ) AS org_rank
      FROM active_orgs ao
      CROSS JOIN LATERAL (
        SELECT m.id, m.organization_id, m.priority, m.created_at
          FROM public.comm_outbox_messages m
         WHERE m.organization_id = ao.organization_id
           AND m.status IN ('PENDING', 'RETRY_WAIT')
           AND (m.next_retry_at IS NULL OR m.next_retry_at <= NOW())
           AND (m.scheduled_for IS NULL OR m.scheduled_for <= NOW())
         ORDER BY m.priority DESC, m.created_at ASC
         LIMIT v_limit
         FOR UPDATE OF m SKIP LOCKED
      ) sub
  ),
  chosen AS (
    SELECT p.id
      FROM per_org_unlocked p
     ORDER BY p.priority DESC, p.org_rank ASC, p.created_at ASC
     LIMIT v_limit
  )
  UPDATE public.comm_outbox_messages m
     SET status = 'PROCESSING',
         lease_owner = p_worker_id,
         lease_expires_at = NOW() + make_interval(secs => v_lease),
         updated_at = NOW()
    FROM chosen
   WHERE m.id = chosen.id
  RETURNING m.*;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_comm_outbox_batch(TEXT, INTEGER, INTEGER) FROM PUBLIC;

-- 5. Atomic expiring-lease claimer for due SCHEDULED campaigns and active async materializations
-- Recovers stale leases automatically after p_stale_seconds (default 300s = 5 minutes).
CREATE OR REPLACE FUNCTION public.claim_due_scheduled_business_updates(
  p_limit INTEGER DEFAULT 10,
  p_stale_seconds INTEGER DEFAULT 300
)
RETURNS TABLE (
  id TEXT,
  organization_id UUID,
  created_by TEXT,
  status TEXT,
  materialization_status TEXT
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
    SELECT u.id
      FROM public.business_updates u
     WHERE (
             (u.status = 'SCHEDULED' AND u.scheduled_at IS NOT NULL AND u.scheduled_at <= NOW())
             OR (u.materialization_status IN ('QUEUED', 'MATERIALIZING') AND u.status NOT IN ('PAUSED', 'CANCELLED', 'ARCHIVED'))
           )
       AND (
             u.scheduled_claimed_at IS NULL
             OR u.scheduled_claimed_at <= NOW() - make_interval(secs => v_stale)
           )
     ORDER BY COALESCE(u.scheduled_at, u.updated_at) ASC
     LIMIT v_limit
     FOR UPDATE SKIP LOCKED
  )
  UPDATE public.business_updates u
     SET scheduled_claimed_at = NOW(),
         updated_at = NOW()
    FROM due
   WHERE u.id = due.id
  RETURNING u.id, u.organization_id, u.created_by, u.status, u.materialization_status;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_due_scheduled_business_updates(INTEGER, INTEGER) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
    GRANT EXECUTE ON FUNCTION public.claim_comm_outbox_batch(TEXT, INTEGER, INTEGER) TO nova_app;
    GRANT EXECUTE ON FUNCTION public.claim_due_scheduled_business_updates(INTEGER, INTEGER) TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT EXECUTE ON FUNCTION public.claim_comm_outbox_batch(TEXT, INTEGER, INTEGER) TO nova_worker;
    GRANT EXECUTE ON FUNCTION public.claim_due_scheduled_business_updates(INTEGER, INTEGER) TO nova_worker;
  END IF;
END $$;

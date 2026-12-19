-- Migration 0040: RLS Tenant-Mode Hardening, Narrow SECURITY DEFINER Resolvers & Least-Privilege Grants
-- Additive, non-destructive PostgreSQL migration preserving historical migrations 0001-0039 untouched.
--
-- Fixes three verified production RLS & role gaps:
-- 1. Hardens RLS policies on tenant-owned tables created in migrations 0012 and 0030-0037 to require
--    public.app_current_tenant_mode() IN ('staff', 'system') in addition to public.app_current_organization_id(),
--    blocking 'public' storefront transactions from reading/writing internal CRM, webhook, API-key, or outbox tables.
-- 2. Adds narrow SECURITY DEFINER resolvers (mirroring 0018 & 0039) so restricted NOBYPASSRLS roles
--    (nova_app / nova_worker) can authenticate /api/v1 API keys and claim/recover durable outbox batches
--    under FORCE ROW LEVEL SECURITY without weakening table-level tenant RLS.
-- 3. Revokes unnecessary staff session/revocation table privileges from nova_worker (least privilege).

-- ============================================================================
-- 1. Harden tenant RLS policies for migrations 0012 and 0030-0037
-- ============================================================================
DO $$
DECLARE
  rec RECORD;
BEGIN
  FOR rec IN
    SELECT * FROM (VALUES
      -- Migration 0012
      ('organization_comm_channels', 'tenant_isolation'),
      ('customer_comm_consents', 'tenant_isolation'),
      ('comm_templates', 'tenant_isolation'),
      ('comm_campaigns', 'tenant_isolation'),
      ('comm_messages', 'tenant_isolation'),
      -- Migration 0030
      ('matching_recommendation_feedback', 'mrf_tenant_isolation'),
      -- Migration 0031
      ('customer_relationship_spaces', 'crs_tenant_isolation'),
      ('relationship_space_tokens', 'rst_tenant_isolation'),
      ('relationship_space_events', 'rse_tenant_isolation'),
      -- Migration 0032
      ('comm_outbox_messages', 'comm_outbox_messages_tenant_isolation'),
      ('comm_outbox_events', 'comm_outbox_events_tenant_isolation'),
      ('comm_api_keys', 'comm_api_keys_tenant_isolation'),
      ('customer_web_push_subscriptions', 'customer_web_push_subscriptions_tenant_isolation'),
      ('customer_notification_preferences', 'customer_notification_preferences_tenant_isolation'),
      -- Migration 0033
      ('ai_memory_items', 'ai_memory_items_tenant_isolation'),
      ('ai_usage_ledger', 'ai_usage_ledger_tenant_isolation'),
      ('customer_ai_conversations', 'customer_ai_conversations_tenant_isolation'),
      ('customer_ai_messages', 'customer_ai_messages_tenant_isolation'),
      ('viyaan_notifications', 'viyaan_notifications_tenant_isolation'),
      -- Migration 0035
      ('webhook_endpoints', 'webhook_endpoints_tenant_isolation'),
      ('webhook_deliveries', 'webhook_deliveries_tenant_isolation'),
      ('organization_onboarding_progress', 'organization_onboarding_progress_tenant_isolation'),
      -- Migration 0036
      ('business_updates', 'business_updates_tenant_isolation'),
      ('business_update_deliveries', 'business_update_deliveries_tenant_isolation'),
      ('data_transform_recipes', 'data_transform_recipes_tenant_isolation'),
      -- Migration 0037
      ('comm_distribution_batches', 'comm_distribution_batches_tenant_isolation'),
      ('comm_distribution_items', 'comm_distribution_items_tenant_isolation')
    ) AS t(tbl_name, pol_name)
  LOOP
    IF to_regclass(format('public.%I', rec.tbl_name)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', rec.tbl_name);
      EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', rec.tbl_name);
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', rec.pol_name, rec.tbl_name);
      EXECUTE format(
        'CREATE POLICY %I ON public.%I
           USING (
             public.app_current_tenant_mode() IN (''staff'', ''system'')
             AND organization_id = public.app_current_organization_id()
           )
           WITH CHECK (
             public.app_current_tenant_mode() IN (''staff'', ''system'')
             AND organization_id = public.app_current_organization_id()
           )',
        rec.pol_name,
        rec.tbl_name
      );
    END IF;
  END LOOP;
END $$;

-- ============================================================================
-- 2. Narrow SECURITY DEFINER Resolver for /api/v1 Tenant API Key Authentication
-- ============================================================================
CREATE OR REPLACE FUNCTION public.resolve_comm_api_key(
  p_key_hash TEXT
)
RETURNS TABLE (
  id TEXT,
  organization_id UUID,
  name TEXT,
  key_prefix TEXT,
  scopes_json JSONB,
  rate_limit_per_min INTEGER,
  status TEXT,
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_by TEXT,
  created_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_key_hash IS NULL OR length(trim(p_key_hash)) < 32 THEN
    RETURN;
  END IF;

  RETURN QUERY
  UPDATE public.comm_api_keys k
     SET last_used_at = NOW()
   WHERE k.key_hash = p_key_hash
     AND k.status = 'ACTIVE'
  RETURNING
    k.id,
    k.organization_id,
    k.name,
    k.key_prefix,
    k.scopes_json,
    k.rate_limit_per_min,
    k.status,
    k.last_used_at,
    k.revoked_at,
    k.created_by,
    k.created_at;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_comm_api_key(TEXT) FROM PUBLIC;

-- ============================================================================
-- 3. Narrow SECURITY DEFINER Worker Leasing Functions for Durable Outbox
-- ============================================================================
CREATE OR REPLACE FUNCTION public.recover_expired_comm_outbox_leases()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count INTEGER := 0;
BEGIN
  UPDATE public.comm_outbox_messages
     SET status = 'RETRY_WAIT',
         lease_owner = NULL,
         lease_expires_at = NULL,
         next_retry_at = NOW(),
         error_class = 'RETRYABLE',
         error_code = 'WORKER_LEASE_EXPIRED',
         error_message = 'Recovered after worker lease expired.',
         updated_at = NOW()
   WHERE status = 'PROCESSING'
     AND lease_expires_at IS NOT NULL
     AND lease_expires_at <= NOW();

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.recover_expired_comm_outbox_leases() FROM PUBLIC;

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
  WITH candidate AS (
    SELECT m.id
      FROM public.comm_outbox_messages m
     WHERE m.status IN ('PENDING', 'RETRY_WAIT')
       AND (m.next_retry_at IS NULL OR m.next_retry_at <= NOW())
     ORDER BY m.created_at ASC
     LIMIT v_limit
     FOR UPDATE SKIP LOCKED
  )
  UPDATE public.comm_outbox_messages m
     SET status = 'PROCESSING',
         lease_owner = p_worker_id,
         lease_expires_at = NOW() + make_interval(secs => v_lease),
         updated_at = NOW()
    FROM candidate
   WHERE m.id = candidate.id
  RETURNING m.*;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_comm_outbox_batch(TEXT, INTEGER, INTEGER) FROM PUBLIC;

-- ============================================================================
-- 4. Explicit Least-Privilege Grants & Revocations
-- ============================================================================
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
    GRANT EXECUTE ON FUNCTION public.resolve_comm_api_key(TEXT) TO nova_app;
    GRANT EXECUTE ON FUNCTION public.recover_expired_comm_outbox_leases() TO nova_app;
    GRANT EXECUTE ON FUNCTION public.claim_comm_outbox_batch(TEXT, INTEGER, INTEGER) TO nova_app;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT EXECUTE ON FUNCTION public.resolve_comm_api_key(TEXT) TO nova_worker;
    GRANT EXECUTE ON FUNCTION public.recover_expired_comm_outbox_leases() TO nova_worker;
    GRANT EXECUTE ON FUNCTION public.claim_comm_outbox_batch(TEXT, INTEGER, INTEGER) TO nova_worker;

    -- Least privilege: background workers never need access to staff refresh sessions or revoked JWTs
    IF to_regclass('public.staff_refresh_sessions') IS NOT NULL THEN
      REVOKE ALL ON TABLE public.staff_refresh_sessions FROM nova_worker;
    END IF;
    IF to_regclass('public.revoked_access_tokens') IS NOT NULL THEN
      REVOKE ALL ON TABLE public.revoked_access_tokens FROM nova_worker;
    END IF;
  END IF;
END $$;

-- ============================================================================
-- 5. Expand Campaign Lifecycle Status CHECK Constraints (Migration 0034 Parity)
-- ============================================================================
DO $$
BEGIN
  IF to_regclass('public.campaign_studio_campaigns') IS NOT NULL THEN
    ALTER TABLE public.campaign_studio_campaigns
      DROP CONSTRAINT IF EXISTS campaign_studio_campaigns_status_check;
    ALTER TABLE public.campaign_studio_campaigns
      ADD CONSTRAINT campaign_studio_campaigns_status_check CHECK (
        status IN (
          'DRAFT',
          'READY',
          'AUDIENCE_CONFIGURED',
          'CONTENT_READY',
          'VALIDATION_REQUIRED',
          'PENDING_APPROVAL',
          'APPROVED',
          'READY_FOR_EXECUTION',
          'SCHEDULED',
          'ACTIVE',
          'EXECUTING',
          'PAUSED',
          'COMPLETED',
          'ARCHIVED',
          'DELETED'
        )
      );
  END IF;

  IF to_regclass('public.comm_campaigns') IS NOT NULL THEN
    ALTER TABLE public.comm_campaigns
      DROP CONSTRAINT IF EXISTS comm_campaigns_status_check;
    ALTER TABLE public.comm_campaigns
      ADD CONSTRAINT comm_campaigns_status_check CHECK (
        status IN (
          'DRAFT',
          'APPROVED',
          'SCHEDULED',
          'ACTIVE',
          'EXECUTING',
          'PAUSED',
          'COMPLETED',
          'CANCELLED',
          'ARCHIVED',
          'DELETED'
        )
      );
  END IF;
END $$;

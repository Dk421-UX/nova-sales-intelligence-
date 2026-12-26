-- Migration 0045: Multi-Tenant Branded Customer PWA, Device Sessions,
-- Distinct Engagement Tracking (opened/viewed/acknowledged), and Smart Recall Jobs.
-- Strictly additive migration preserving migrations 0001-0044 and all existing data.
-- Enforces PostgreSQL ROW LEVEL SECURITY + FORCE ROW LEVEL SECURITY on all new tenant tables.

ALTER TABLE business_update_deliveries
  ADD COLUMN IF NOT EXISTS opened_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMPTZ;

ALTER TABLE business_updates
  ADD COLUMN IF NOT EXISTS recall_policy_json JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS relationship_space_device_sessions (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  relationship_space_id TEXT NOT NULL REFERENCES customer_relationship_spaces(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  token_version INTEGER NOT NULL DEFAULT 1,
  session_token_hash TEXT NOT NULL UNIQUE,
  device_label TEXT,
  user_agent_hash TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'REVOKED', 'EXPIRED')),
  expires_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  revoke_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS update_recall_jobs (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  update_id TEXT NOT NULL REFERENCES business_updates(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  step_number INTEGER NOT NULL CHECK (step_number >= 1 AND step_number <= 3),
  channels_json JSONB NOT NULL DEFAULT '["WEB_PUSH","EMAIL"]'::jsonb,
  stop_on TEXT NOT NULL DEFAULT 'VIEWED'
    CHECK (stop_on IN ('OPENED', 'VIEWED', 'ACKNOWLEDGED')),
  scheduled_for TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'PROCESSING', 'QUEUED', 'SUPPRESSED', 'CANCELLED', 'FAILED')),
  outbox_message_id TEXT,
  selected_channel TEXT,
  stop_reason TEXT,
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, update_id, customer_id, step_number)
);

CREATE INDEX IF NOT EXISTS idx_pg_rsds_org_cust_status
  ON relationship_space_device_sessions (organization_id, customer_id, status, expires_at DESC);

CREATE INDEX IF NOT EXISTS idx_pg_rsds_space_ver
  ON relationship_space_device_sessions (organization_id, relationship_space_id, token_version, status);

CREATE INDEX IF NOT EXISTS idx_pg_urj_due
  ON update_recall_jobs (status, scheduled_for)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_pg_urj_org_update_cust
  ON update_recall_jobs (organization_id, update_id, customer_id, status);

CREATE INDEX IF NOT EXISTS idx_pg_urj_org_cust_sent
  ON update_recall_jobs (organization_id, customer_id, status, updated_at DESC);

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'relationship_space_device_sessions',
    'update_recall_jobs'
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

-- Narrow SECURITY DEFINER function: resolves strictly non-confidential public tenant branding by slug.
-- Never returns customer rows, credentials, or private documents.
CREATE OR REPLACE FUNCTION public.resolve_public_tenant_branding(
  p_org_slug TEXT
)
RETURNS TABLE (
  organization_id UUID,
  slug TEXT,
  display_name TEXT,
  branding JSONB,
  business_email TEXT,
  contact_phone TEXT,
  locale TEXT,
  timezone TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_org_slug IS NULL OR length(btrim(p_org_slug)) = 0 OR length(btrim(p_org_slug)) > 80 THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    o.id AS organization_id,
    o.slug,
    o.display_name,
    COALESCE(s.branding, '{}'::jsonb) AS branding,
    s.business_email,
    s.contact_phone,
    COALESCE(s.locale, 'en-IN') AS locale,
    COALESCE(s.timezone, 'Asia/Kolkata') AS timezone
  FROM public.organizations o
  LEFT JOIN public.organization_settings s
    ON s.organization_id = o.id
  WHERE LOWER(o.slug) = LOWER(btrim(p_org_slug))
    AND o.status = 'ACTIVE'
  LIMIT 1;
END;
$$;

-- Narrow SECURITY DEFINER function: resolves an active, unexpired customer device session by SHA-256 hash
-- AND verifies org slug match, active space, active customer, and matching active_token_version.
-- Rotating or revoking the customer's Relationship Space token immediately invalidates all prior sessions.
CREATE OR REPLACE FUNCTION public.resolve_space_device_session(
  p_session_hash TEXT,
  p_org_slug TEXT
)
RETURNS TABLE (
  session_id TEXT,
  organization_id UUID,
  org_slug TEXT,
  org_name TEXT,
  relationship_space_id TEXT,
  customer_id TEXT,
  customer_name TEXT,
  customer_city TEXT,
  space_status TEXT,
  requires_verification BOOLEAN,
  token_version INTEGER,
  expires_at TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_session_hash IS NULL OR length(btrim(p_session_hash)) < 32 THEN
    RETURN;
  END IF;
  IF p_org_slug IS NULL OR length(btrim(p_org_slug)) = 0 THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    ds.id AS session_id,
    ds.organization_id,
    o.slug AS org_slug,
    o.display_name AS org_name,
    ds.relationship_space_id,
    ds.customer_id,
    c.customer_name,
    c.city AS customer_city,
    sp.status AS space_status,
    sp.requires_verification,
    ds.token_version,
    ds.expires_at
  FROM public.relationship_space_device_sessions ds
  JOIN public.organizations o
    ON o.id = ds.organization_id
   AND o.status = 'ACTIVE'
   AND LOWER(o.slug) = LOWER(btrim(p_org_slug))
  JOIN public.customer_relationship_spaces sp
    ON sp.id = ds.relationship_space_id
   AND sp.organization_id = ds.organization_id
   AND sp.customer_id = ds.customer_id
   AND sp.status = 'ACTIVE'
   AND sp.active_token_version = ds.token_version
  JOIN public.customers c
    ON c.id = ds.customer_id
   AND c.organization_id = ds.organization_id
   AND c.deleted_at IS NULL
   AND COALESCE(UPPER(c.customer_status), 'ACTIVE') NOT IN ('DELETED', 'MERGED')
  WHERE ds.session_token_hash = p_session_hash
    AND ds.status = 'ACTIVE'
    AND ds.expires_at > NOW()
  LIMIT 1;
END;
$$;

-- Narrow SECURITY DEFINER worker lease recovery for crashed recall jobs under FORCE RLS.
CREATE OR REPLACE FUNCTION public.recover_expired_update_recall_leases()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count INTEGER := 0;
BEGIN
  UPDATE public.update_recall_jobs
  SET status = 'PENDING',
      lease_owner = NULL,
      lease_expires_at = NULL,
      updated_at = NOW()
  WHERE status = 'PROCESSING'
    AND lease_expires_at IS NOT NULL
    AND lease_expires_at < NOW();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- Narrow SECURITY DEFINER atomic FOR UPDATE SKIP LOCKED claim for due recall jobs under FORCE RLS.
CREATE OR REPLACE FUNCTION public.claim_due_update_recall_jobs(
  p_worker_id TEXT,
  p_limit INTEGER DEFAULT 10,
  p_lease_seconds INTEGER DEFAULT 30
)
RETURNS SETOF public.update_recall_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 10), 1), 50);
  v_lease INTERVAL := make_interval(secs => LEAST(GREATEST(COALESCE(p_lease_seconds, 30), 10), 300));
BEGIN
  RETURN QUERY
  WITH due_jobs AS (
    SELECT j.id
    FROM public.update_recall_jobs j
    WHERE j.status = 'PENDING'
      AND j.scheduled_for <= NOW()
    ORDER BY j.scheduled_for ASC, j.created_at ASC
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.update_recall_jobs target
  SET status = 'PROCESSING',
      lease_owner = p_worker_id,
      lease_expires_at = NOW() + v_lease,
      attempt_count = target.attempt_count + 1,
      updated_at = NOW()
  FROM due_jobs
  WHERE target.id = due_jobs.id
  RETURNING target.*;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_public_tenant_branding(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resolve_space_device_session(TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.recover_expired_update_recall_leases() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_due_update_recall_jobs(TEXT, INTEGER, INTEGER) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      relationship_space_device_sessions, update_recall_jobs
      TO nova_app;
    GRANT EXECUTE ON FUNCTION public.resolve_public_tenant_branding(TEXT) TO nova_app;
    GRANT EXECUTE ON FUNCTION public.resolve_space_device_session(TEXT, TEXT) TO nova_app;
    GRANT EXECUTE ON FUNCTION public.recover_expired_update_recall_leases() TO nova_app;
    GRANT EXECUTE ON FUNCTION public.claim_due_update_recall_jobs(TEXT, INTEGER, INTEGER) TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      relationship_space_device_sessions, update_recall_jobs
      TO nova_worker;
    GRANT EXECUTE ON FUNCTION public.resolve_public_tenant_branding(TEXT) TO nova_worker;
    GRANT EXECUTE ON FUNCTION public.resolve_space_device_session(TEXT, TEXT) TO nova_worker;
    GRANT EXECUTE ON FUNCTION public.recover_expired_update_recall_leases() TO nova_worker;
    GRANT EXECUTE ON FUNCTION public.claim_due_update_recall_jobs(TEXT, INTEGER, INTEGER) TO nova_worker;
  END IF;
END $$;

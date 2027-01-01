-- Migration 0048: Phase 7 — Unified Data Management, Recovery/Trash, Storage Reconciliation & Scheduled Bulk Web Push
-- Strictly additive & reversible migration preserving historical migrations 0001-0047.
-- Dependency: Requires migration 0047_phase6_communication_scale.sql (and 0036/0042/0045/0046).
-- Reversibility: All 4 new tables (organization_data_retention_policies, data_management_jobs,
--   data_deletion_audit_logs, storage_cleanup_queue), 12 additive columns, 7 indexes, and
--   promote_due_scheduled_business_updates(INTEGER) are non-destructive and reversible via
--   the rollback procedure documented in the Phase 7 Engineering Report.

-- 1. Tenant-configurable Data Retention & Recovery Window Policies (default 30 days; excludes legal/audit holds)
CREATE TABLE IF NOT EXISTS public.organization_data_retention_policies (
  organization_id UUID PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  recovery_window_days INTEGER NOT NULL DEFAULT 30 CHECK (recovery_window_days >= 1 AND recovery_window_days <= 365),
  notification_history_days INTEGER NOT NULL DEFAULT 90 CHECK (notification_history_days >= 7 AND notification_history_days <= 3650),
  communication_history_days INTEGER NOT NULL DEFAULT 180 CHECK (communication_history_days >= 7 AND communication_history_days <= 3650),
  temporary_records_days INTEGER NOT NULL DEFAULT 14 CHECK (temporary_records_days >= 1 AND temporary_records_days <= 365),
  protect_financial_records BOOLEAN NOT NULL DEFAULT true,
  protect_audit_logs BOOLEAN NOT NULL DEFAULT true,
  updated_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Asynchronous Bulk Data Management & Cleanup Jobs (prevents blocking HTTP requests on large deletions)
CREATE TABLE IF NOT EXISTS public.data_management_jobs (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  operation_type TEXT NOT NULL CHECK (operation_type IN (
    'DELETE_ONE',
    'DELETE_SELECTED',
    'CLEAR_SECTION',
    'CLEAR_FILTERED',
    'CLEAR_ALL_ELIGIBLE',
    'ARCHIVE',
    'RESTORE',
    'PERMANENT_DELETE',
    'PURGE_EXPIRED_TRASH',
    'STORAGE_RECONCILE'
  )),
  category TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'RUNNING', 'COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED')),
  total_items INTEGER NOT NULL DEFAULT 0,
  processed_items INTEGER NOT NULL DEFAULT 0,
  failed_items INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT,
  filter_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message TEXT,
  requested_by TEXT NOT NULL,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_dm_jobs_org_idem
  ON public.data_management_jobs (organization_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pg_dm_jobs_org_status
  ON public.data_management_jobs (organization_id, status, created_at DESC);

-- 3. Immutable Deletion, Clear, Archive & Restore Audit Trail (SELECT + INSERT only for restricted app roles)
CREATE TABLE IF NOT EXISTS public.data_deletion_audit_logs (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  job_id TEXT REFERENCES public.data_management_jobs(id) ON DELETE SET NULL,
  operation_type TEXT NOT NULL,
  category TEXT NOT NULL,
  action_mode TEXT NOT NULL CHECK (action_mode IN ('SOFT_DELETE', 'ARCHIVE', 'RESTORE', 'CLEAR_HISTORY', 'PERMANENT_DELETE', 'STORAGE_CLEANUP')),
  affected_count INTEGER NOT NULL DEFAULT 0,
  related_affected_count INTEGER NOT NULL DEFAULT 0,
  files_affected_count INTEGER NOT NULL DEFAULT 0,
  restorable BOOLEAN NOT NULL DEFAULT false,
  recovery_expires_at TIMESTAMPTZ,
  actor_user_id TEXT NOT NULL,
  actor_label TEXT,
  reason TEXT,
  filter_summary TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pg_dm_audit_org_created
  ON public.data_deletion_audit_logs (organization_id, created_at DESC);

-- 4. Durable Storage Cleanup & Reconciliation Queue (prevents silent storage orphans on failed bucket deletes)
CREATE TABLE IF NOT EXISTS public.storage_cleanup_queue (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  asset_kind TEXT NOT NULL CHECK (asset_kind IN ('CUSTOMER_DOCUMENT', 'IMPORT_SOURCE', 'BRANDING_ASSET', 'ORPHAN_OBJECT')),
  bucket_name TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  entity_id TEXT,
  customer_id TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'COMPLETED', 'FAILED', 'SKIPPED')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  requested_by TEXT,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pg_storage_cleanup_pending
  ON public.storage_cleanup_queue (organization_id, status, updated_at ASC);

-- 5. Additive Soft-Delete / Trash & Bulk Web Push Metadata on Existing Tables
ALTER TABLE IF EXISTS public.business_updates
  ADD COLUMN IF NOT EXISTS campaign_name TEXT,
  ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'NORMAL',
  ADD COLUMN IF NOT EXISTS action_label TEXT,
  ADD COLUMN IF NOT EXISTS icon_url TEXT,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_by TEXT;

ALTER TABLE IF EXISTS public.comm_templates
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_by TEXT;

ALTER TABLE IF EXISTS public.customer_documents
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_by TEXT,
  ADD COLUMN IF NOT EXISTS purge_after_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS storage_delete_status TEXT NOT NULL DEFAULT 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_pg_bupd_org_scheduled
  ON public.business_updates (organization_id, status, scheduled_at)
  WHERE status = 'SCHEDULED' AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_pg_bupd_org_deleted
  ON public.business_updates (organization_id, deleted_at)
  WHERE deleted_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pg_comm_templates_org_deleted
  ON public.comm_templates (organization_id, deleted_at)
  WHERE deleted_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pg_cust_docs_org_deleted
  ON public.customer_documents (organization_id, deleted_at)
  WHERE deleted_at IS NOT NULL;

-- 6. Enable & Force Row-Level Security on All New Phase 7 Tenant Tables
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'organization_data_retention_policies',
    'data_management_jobs',
    'data_deletion_audit_logs',
    'storage_cleanup_queue'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_isolation ON public.%I', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY %I_tenant_isolation ON public.%I USING (organization_id = NULLIF(current_setting(''app.current_organization_id'', true), '''')::uuid) WITH CHECK (organization_id = NULLIF(current_setting(''app.current_organization_id'', true), '''')::uuid)',
      tbl, tbl
    );
  END LOOP;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      public.organization_data_retention_policies,
      public.data_management_jobs,
      public.storage_cleanup_queue
      TO nova_app;
    -- Deletion audit trail is strictly append-only (immutable)
    GRANT SELECT, INSERT ON TABLE public.data_deletion_audit_logs TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      public.organization_data_retention_policies,
      public.data_management_jobs,
      public.storage_cleanup_queue
      TO nova_worker;
    GRANT SELECT, INSERT ON TABLE public.data_deletion_audit_logs TO nova_worker;
  END IF;
END $$;

-- 7. Narrow SECURITY DEFINER worker helper to promote due SCHEDULED bulk campaigns under FORCE RLS
CREATE OR REPLACE FUNCTION public.promote_due_scheduled_business_updates(
  p_limit INTEGER DEFAULT 10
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
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 10), 1), 50);
BEGIN
  RETURN QUERY
  WITH due AS (
    SELECT u.id
      FROM public.business_updates u
     WHERE u.status = 'SCHEDULED'
       AND u.deleted_at IS NULL
       AND u.scheduled_at IS NOT NULL
       AND u.scheduled_at <= NOW()
     ORDER BY u.scheduled_at ASC
     LIMIT v_limit
     FOR UPDATE SKIP LOCKED
  )
  UPDATE public.business_updates u
     SET status = 'PUBLISHED',
         published_at = COALESCE(u.published_at, NOW()),
         materialization_status = 'QUEUED',
         materialization_cursor = 0,
         scheduled_claimed_at = NULL,
         updated_at = NOW()
    FROM due
   WHERE u.id = due.id
  RETURNING u.id, u.organization_id, u.created_by;
END $$;

REVOKE ALL ON FUNCTION public.promote_due_scheduled_business_updates(INTEGER) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
    GRANT EXECUTE ON FUNCTION public.promote_due_scheduled_business_updates(INTEGER) TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT EXECUTE ON FUNCTION public.promote_due_scheduled_business_updates(INTEGER) TO nova_worker;
  END IF;
END $$;

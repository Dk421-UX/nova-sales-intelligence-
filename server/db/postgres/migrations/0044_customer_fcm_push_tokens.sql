-- Migration 0044: Customer Relationship Space Firebase Cloud Messaging (FCM) Token Registry
-- Additive, non-destructive PostgreSQL migration preserving migrations 0001-0043 and all existing
-- Web Push VAPID subscriptions untouched.
--
-- Scope: Strictly isolated to Customer Relationship Space (/r/:token) push notifications.
-- Safe rollback: isolated additive table with zero inbound foreign keys from existing tables.
-- Apply to production Supabase ONLY after explicit owner authorization (`npm run postgres:migrate`).

CREATE TABLE IF NOT EXISTS public.customer_fcm_tokens (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  relationship_space_id TEXT,
  token TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  device_label TEXT,
  platform TEXT NOT NULL DEFAULT 'WEB'
    CHECK (platform IN ('ANDROID_CHROME', 'WINDOWS_CHROME', 'EDGE', 'IOS_PWA', 'WEB')),
  status TEXT NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'INVALID', 'REVOKED', 'REPLACED')),
  last_registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_accepted_at TIMESTAMPTZ,
  invalidated_at TIMESTAMPTZ,
  last_error_code TEXT,
  last_error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, token_hash)
);

CREATE INDEX IF NOT EXISTS idx_cfcm_org_customer_status
  ON public.customer_fcm_tokens (organization_id, customer_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_cfcm_org_space_status
  ON public.customer_fcm_tokens (organization_id, relationship_space_id, status)
  WHERE relationship_space_id IS NOT NULL;

ALTER TABLE public.customer_fcm_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_fcm_tokens FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS customer_fcm_tokens_tenant_isolation ON public.customer_fcm_tokens;
CREATE POLICY customer_fcm_tokens_tenant_isolation ON public.customer_fcm_tokens
  USING (
    public.app_current_tenant_mode() IN ('staff', 'system')
    AND organization_id = public.app_current_organization_id()
  )
  WITH CHECK (
    public.app_current_tenant_mode() IN ('staff', 'system')
    AND organization_id = public.app_current_organization_id()
  );

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.customer_fcm_tokens TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    -- Least privilege: durable communication worker only resolves active tokens and records acceptance/invalidation
    GRANT SELECT, UPDATE ON TABLE public.customer_fcm_tokens TO nova_worker;
  END IF;
END $$;

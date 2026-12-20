-- Migration 0041: Staff Web Push Subscriptions & Staff Notification Preferences (Categories + Sound)
-- Additive, backward-compatible PostgreSQL migration. Preserves migrations 0001-0040 untouched.
-- Apply to production Supabase ONLY after explicit owner authorization (`npm run postgres:migrate`).

CREATE TABLE IF NOT EXISTS public.staff_web_push_subscriptions (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.platform_users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth_secret TEXT NOT NULL,
  device_label TEXT,
  user_agent TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  last_delivered_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, endpoint)
);

CREATE TABLE IF NOT EXISTS public.staff_notification_preferences (
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.platform_users(id) ON DELETE CASCADE,
  in_app_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  push_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  sound_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  categories_json JSONB NOT NULL DEFAULT '{
    "newCustomer": true,
    "newInquiry": true,
    "followup": true,
    "campaignCompleted": true,
    "campaignFailed": true,
    "deliveryFailure": true,
    "integrationDisconnected": true,
    "importCompleted": true,
    "importFailed": true,
    "systemAlert": true
  }'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (organization_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_staff_push_org_user_status
  ON public.staff_web_push_subscriptions (organization_id, user_id, status);

CREATE INDEX IF NOT EXISTS idx_staff_push_org_status
  ON public.staff_web_push_subscriptions (organization_id, status, updated_at DESC);

ALTER TABLE public.staff_web_push_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.staff_web_push_subscriptions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS staff_web_push_subscriptions_tenant_isolation ON public.staff_web_push_subscriptions;
CREATE POLICY staff_web_push_subscriptions_tenant_isolation ON public.staff_web_push_subscriptions
  USING (
    public.app_current_tenant_mode() IN ('staff', 'system')
    AND organization_id = public.app_current_organization_id()
  )
  WITH CHECK (
    public.app_current_tenant_mode() IN ('staff', 'system')
    AND organization_id = public.app_current_organization_id()
  );

ALTER TABLE public.staff_notification_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.staff_notification_preferences FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS staff_notification_preferences_tenant_isolation ON public.staff_notification_preferences;
CREATE POLICY staff_notification_preferences_tenant_isolation ON public.staff_notification_preferences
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
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.staff_web_push_subscriptions, public.staff_notification_preferences TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT SELECT, UPDATE ON public.staff_web_push_subscriptions TO nova_worker;
    GRANT SELECT ON public.staff_notification_preferences TO nova_worker;
  END IF;
END $$;

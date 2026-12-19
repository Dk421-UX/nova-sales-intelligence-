-- Stage 5.3: Customer 360 & Relationship Intelligence
-- Additive PostgreSQL migration:
--  1. Safely extends existing customer_aliases with source_system & verification_status
--     so multiple source-system identifiers reuse existing RLS-protected identity tables.
--  2. Adds customer_preferences (tenant-scoped, ENABLE + FORCE ROW LEVEL SECURITY)
--     for explicitly recorded customer preferences (zero fabricated intent).

ALTER TABLE customer_aliases
  ADD COLUMN IF NOT EXISTS source_system TEXT,
  ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'customer_aliases_verification_status_check'
  ) THEN
    ALTER TABLE customer_aliases
      ADD CONSTRAINT customer_aliases_verification_status_check
      CHECK (verification_status IN ('UNVERIFIED', 'SOURCE_BACKED', 'VERIFIED', 'CONFLICTING'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS customer_preferences (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  preferred_cities JSONB NOT NULL DEFAULT '[]'::jsonb,
  preferred_categories JSONB NOT NULL DEFAULT '[]'::jsonb,
  budget_min NUMERIC(14, 2),
  budget_max NUMERIC(14, 2),
  preferred_area_min_sqft NUMERIC(12, 2),
  preferred_area_max_sqft NUMERIC(12, 2),
  preferred_facing TEXT,
  preferred_channel TEXT CHECK (preferred_channel IS NULL OR preferred_channel IN ('WHATSAPP_OFFICIAL', 'EMAIL_SMTP', 'PHONE', 'IN_PERSON')),
  custom_preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
  preference_source TEXT NOT NULL DEFAULT 'STAFF_RECORDED',
  verification_status TEXT NOT NULL DEFAULT 'VERIFIED' CHECK (verification_status IN ('UNVERIFIED', 'SOURCE_BACKED', 'VERIFIED')),
  notes TEXT,
  recorded_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, customer_id)
);

CREATE INDEX IF NOT EXISTS idx_pg_customer_preferences_org_customer
  ON customer_preferences (organization_id, customer_id);

ALTER TABLE customer_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_preferences FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_customer_preferences ON customer_preferences;
CREATE POLICY tenant_isolation_customer_preferences ON customer_preferences
  USING (organization_id = app_current_organization_id())
  WITH CHECK (organization_id = app_current_organization_id());

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON customer_preferences TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON customer_preferences TO nova_worker;
  END IF;
END
$$;

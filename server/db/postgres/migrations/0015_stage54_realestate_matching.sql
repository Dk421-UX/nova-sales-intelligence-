-- Stage 5.4: Real-Estate Intelligence, Customer-to-Property Matching & Reproducible Matching History
-- Additive PostgreSQL migration only. Historical migrations 0001-0014 remain untouched.
-- Enforces ENABLE + FORCE ROW LEVEL SECURITY with least-privilege grants to nova_app and nova_worker.

CREATE TABLE IF NOT EXISTS organization_matching_configs (
  organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  config_version INTEGER NOT NULL DEFAULT 1,
  weights JSONB NOT NULL DEFAULT '{"budget":30,"area":25,"location":20,"facing":10,"propertyType":10,"otherPreferences":5}'::jsonb,
  fresh_hours INTEGER NOT NULL DEFAULT 24 CHECK (fresh_hours >= 1 AND fresh_hours <= 8760),
  aging_hours INTEGER NOT NULL DEFAULT 168 CHECK (aging_hours >= 1 AND aging_hours <= 17520),
  exclude_stale_inventory BOOLEAN NOT NULL DEFAULT false,
  updated_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS property_matching_runs (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  project_scope_id TEXT,
  algorithm_version TEXT NOT NULL DEFAULT 'stage54-v1.0',
  config_version INTEGER NOT NULL DEFAULT 1,
  weights_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  constraints_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  inventory_freshness_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  candidate_count INTEGER NOT NULL DEFAULT 0,
  matched_count INTEGER NOT NULL DEFAULT 0,
  excluded_count INTEGER NOT NULL DEFAULT 0,
  results_snapshot JSONB NOT NULL DEFAULT '[]'::jsonb,
  exclusions_snapshot JSONB NOT NULL DEFAULT '[]'::jsonb,
  initiated_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pg_matching_runs_org_customer
  ON property_matching_runs (organization_id, customer_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pg_matching_runs_org_created
  ON property_matching_runs (organization_id, created_at DESC);

ALTER TABLE organization_matching_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_matching_configs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_matching_configs ON organization_matching_configs;
CREATE POLICY tenant_isolation_matching_configs ON organization_matching_configs
  USING (organization_id = app_current_organization_id())
  WITH CHECK (organization_id = app_current_organization_id());

ALTER TABLE property_matching_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE property_matching_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_matching_runs ON property_matching_runs;
CREATE POLICY tenant_isolation_matching_runs ON property_matching_runs
  USING (organization_id = app_current_organization_id())
  WITH CHECK (organization_id = app_current_organization_id());

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      organization_matching_configs,
      property_matching_runs
    TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      organization_matching_configs,
      property_matching_runs
    TO nova_worker;
  END IF;
END
$$;

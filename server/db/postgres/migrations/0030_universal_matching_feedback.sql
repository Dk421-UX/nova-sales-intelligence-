-- Migration 0030: Phase 3 Universal Matching Recommendation Feedback & Outcome Tracking
-- Additive migration preserving historical migrations 0001-0029.
-- Enforces strict tenant isolation via PostgreSQL Row-Level Security (RLS).

CREATE TABLE IF NOT EXISTS matching_recommendation_feedback (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  catalog_item_id TEXT NOT NULL,
  industry TEXT NOT NULL DEFAULT 'real_estate',
  run_id TEXT,
  feedback_status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (feedback_status IN (
      'PENDING',
      'INTERESTED',
      'SHORTLISTED',
      'SITE_VISIT_SCHEDULED',
      'NOT_INTERESTED',
      'REJECTED_PRICE',
      'REJECTED_LOCATION',
      'REJECTED_SIZE',
      'CONVERTED'
    )),
  outcome_status TEXT NOT NULL DEFAULT 'OPEN'
    CHECK (outcome_status IN ('OPEN', 'FOLLOW_UP_NEEDED', 'WON', 'LOST', 'DEFERRED')),
  notes TEXT,
  mismatch_reason TEXT,
  match_score_snapshot NUMERIC(5,2),
  confidence_snapshot NUMERIC(5,2),
  recorded_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mrf_org_customer_created
  ON matching_recommendation_feedback (organization_id, customer_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_mrf_org_item_created
  ON matching_recommendation_feedback (organization_id, catalog_item_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_mrf_org_outcome
  ON matching_recommendation_feedback (organization_id, outcome_status, created_at DESC);

ALTER TABLE matching_recommendation_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE matching_recommendation_feedback FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS mrf_tenant_isolation ON matching_recommendation_feedback;
CREATE POLICY mrf_tenant_isolation ON matching_recommendation_feedback
  USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE matching_recommendation_feedback TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE matching_recommendation_feedback TO nova_worker;
  END IF;
END $$;

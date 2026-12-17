-- Migration 0031: Phase 4 Permanent Customer Relationship Spaces & Opaque Token Security
-- Additive migration preserving historical migrations 0001-0030.
-- Enforces one permanent relationship identity per (organization_id, customer_id),
-- stores only SHA-256 hashes of >=256-bit opaque tokens, and enforces PostgreSQL RLS.

CREATE TABLE IF NOT EXISTS customer_relationship_spaces (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'SUSPENDED', 'REVOKED')),
  active_token_version INTEGER NOT NULL DEFAULT 1,
  requires_verification BOOLEAN NOT NULL DEFAULT TRUE,
  last_accessed_at TIMESTAMPTZ,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, customer_id)
);

CREATE TABLE IF NOT EXISTS relationship_space_tokens (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  relationship_space_id TEXT NOT NULL REFERENCES customer_relationship_spaces(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  token_version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'ROTATED', 'REVOKED')),
  revoked_at TIMESTAMPTZ,
  revoked_reason TEXT,
  last_used_at TIMESTAMPTZ,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS relationship_space_events (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  relationship_space_id TEXT NOT NULL REFERENCES customer_relationship_spaces(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  idempotency_key TEXT,
  event_type TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('STAFF', 'SYSTEM', 'CUSTOMER', 'PUBLIC')),
  actor_id TEXT,
  device_fingerprint TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_crs_org_customer
  ON customer_relationship_spaces (organization_id, customer_id);

CREATE INDEX IF NOT EXISTS idx_rst_org_space_status
  ON relationship_space_tokens (organization_id, relationship_space_id, status);

CREATE UNIQUE INDEX IF NOT EXISTS idx_rse_org_idempotency
  ON relationship_space_events (organization_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_rse_org_space_created
  ON relationship_space_events (organization_id, relationship_space_id, created_at DESC);

ALTER TABLE customer_relationship_spaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_relationship_spaces FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS crs_tenant_isolation ON customer_relationship_spaces;
CREATE POLICY crs_tenant_isolation ON customer_relationship_spaces
  USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid);

ALTER TABLE relationship_space_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE relationship_space_tokens FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rst_tenant_isolation ON relationship_space_tokens;
CREATE POLICY rst_tenant_isolation ON relationship_space_tokens
  USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid);

ALTER TABLE relationship_space_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE relationship_space_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rse_tenant_isolation ON relationship_space_events;
CREATE POLICY rse_tenant_isolation ON relationship_space_events
  USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE customer_relationship_spaces TO nova_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE relationship_space_tokens TO nova_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE relationship_space_events TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE customer_relationship_spaces TO nova_worker;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE relationship_space_tokens TO nova_worker;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE relationship_space_events TO nova_worker;
  END IF;
END $$;

-- Migration 0046: Customer Relationship Space 2.0
-- Strictly additive migration preserving migrations 0001-0045 and all existing customer data.
-- Adds:
--   1. customer_documents (private tenant+customer-scoped document library, versioning, expiry, revocation, access metrics)
--   2. customer_document_events (immutable access/modification audit trail)
--   3. customer_projects (customer-assigned projects with status, milestones, progress, media, internal vs customer notes)
--   4. Additive customer_purchases extensions (customer_notes, payment_status, payment_milestones_json, registration_status,
--      show_amount_to_customer default FALSE, metadata_json, archived_at, widened transaction_status constraint)
--   5. Safe non-secret QR metadata columns on customer_relationship_spaces (qr_download_count, qr_last_downloaded_at)
-- Enforces ENABLE + FORCE ROW LEVEL SECURITY on all new tenant tables with least-privilege grants.

CREATE TABLE IF NOT EXISTS customer_documents (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  project_id TEXT,
  booking_id TEXT,
  title TEXT NOT NULL,
  description TEXT,
  category TEXT NOT NULL DEFAULT 'OTHER',
  original_filename TEXT NOT NULL,
  storage_bucket TEXT NOT NULL DEFAULT 'tenant-customer-documents',
  storage_key TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  file_size_bytes BIGINT NOT NULL CHECK (file_size_bytes > 0),
  sha256 TEXT NOT NULL,
  version_number INTEGER NOT NULL DEFAULT 1 CHECK (version_number >= 1),
  replaced_by_document_id TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'REPLACED', 'REVOKED', 'EXPIRED')),
  expires_at TIMESTAMPTZ,
  uploaded_by TEXT NOT NULL,
  revoked_by TEXT,
  revoked_at TIMESTAMPTZ,
  revoke_reason TEXT,
  first_viewed_at TIMESTAMPTZ,
  last_downloaded_at TIMESTAMPTZ,
  download_count INTEGER NOT NULL DEFAULT 0 CHECK (download_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT customer_documents_org_customer_fk
    FOREIGN KEY (organization_id, customer_id)
    REFERENCES customers(organization_id, id)
    ON DELETE CASCADE,
  CONSTRAINT customer_documents_org_id_unique UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS customer_document_events (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  event_type TEXT NOT NULL
    CHECK (event_type IN ('UPLOADED', 'REPLACED', 'VIEWED', 'DOWNLOADED', 'REVOKED')),
  actor_type TEXT NOT NULL
    CHECK (actor_type IN ('STAFF', 'CUSTOMER', 'SYSTEM')),
  actor_id TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT customer_document_events_org_doc_fk
    FOREIGN KEY (organization_id, document_id)
    REFERENCES customer_documents(organization_id, id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS customer_projects (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  catalog_project_id TEXT,
  title TEXT NOT NULL,
  description TEXT,
  location TEXT,
  city TEXT,
  category TEXT,
  status TEXT NOT NULL DEFAULT 'IN_PROGRESS'
    CHECK (status IN ('PLANNING', 'UPCOMING', 'IN_PROGRESS', 'ON_HOLD', 'COMPLETED', 'CANCELLED')),
  progress_percent INTEGER NOT NULL DEFAULT 0 CHECK (progress_percent >= 0 AND progress_percent <= 100),
  start_date DATE,
  expected_completion_date DATE,
  milestones_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  customer_notes TEXT,
  internal_notes TEXT,
  media_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  archived_at TIMESTAMPTZ,
  created_by TEXT NOT NULL,
  updated_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT customer_projects_org_customer_fk
    FOREIGN KEY (organization_id, customer_id)
    REFERENCES customers(organization_id, id)
    ON DELETE CASCADE,
  CONSTRAINT customer_projects_org_catalog_fk
    FOREIGN KEY (organization_id, catalog_project_id)
    REFERENCES projects(organization_id, id)
    ON DELETE SET NULL
);

-- Strictly additive extensions to existing customer_purchases (existing `notes` remains internal-only)
ALTER TABLE customer_purchases
  ADD COLUMN IF NOT EXISTS customer_notes TEXT,
  ADD COLUMN IF NOT EXISTS payment_status TEXT,
  ADD COLUMN IF NOT EXISTS payment_milestones_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS registration_status TEXT,
  ADD COLUMN IF NOT EXISTS show_amount_to_customer BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

-- Safely widen customer_purchases.transaction_status CHECK constraint while preserving all historical values
DO $$
DECLARE
  con_name TEXT;
BEGIN
  SELECT c.conname INTO con_name
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  WHERE t.relname = 'customer_purchases'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) LIKE '%transaction_status%';
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE customer_purchases DROP CONSTRAINT %I', con_name);
  END IF;
  ALTER TABLE customer_purchases
    ADD CONSTRAINT customer_purchases_transaction_status_check
    CHECK (
      transaction_status IN (
        'RECORDED',
        'BOOKED',
        'AGREEMENT_SIGNED',
        'COMPLETED',
        'CANCELLED',
        'PENDING',
        'INITIATED',
        'PENDING_CONFIRMATION',
        'CONFIRMED',
        'PROCESSING'
      )
    );
END $$;

-- Safe non-secret QR usage metadata on existing customer_relationship_spaces (never stores raw tokens)
ALTER TABLE customer_relationship_spaces
  ADD COLUMN IF NOT EXISTS qr_download_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS qr_last_downloaded_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_pg_cust_docs_org_cust_status
  ON customer_documents (organization_id, customer_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pg_cust_docs_org_proj
  ON customer_documents (organization_id, project_id)
  WHERE project_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pg_cust_docs_org_booking
  ON customer_documents (organization_id, booking_id)
  WHERE booking_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pg_cust_doc_events_org_doc
  ON customer_document_events (organization_id, document_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pg_cust_projects_org_cust_status
  ON customer_projects (organization_id, customer_id, archived_at, updated_at DESC);

-- Enable & Force Row-Level Security on all new tenant tables
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'customer_documents',
    'customer_document_events',
    'customer_projects'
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

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      customer_documents, customer_document_events, customer_projects
      TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      customer_documents, customer_document_events, customer_projects
      TO nova_worker;
  END IF;
END $$;

-- Intelligent Data Import Manager & Safe Provenance-Aware Cleanup (Additive Migration 0026)
-- Preserves historical migrations 0001-0025 checksums intact.

ALTER TABLE public.imports
  ADD COLUMN IF NOT EXISTS is_test_import BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_protected BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS cancel_requested BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS processed_rows INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS progress_percent INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_heartbeat_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS batch_size INTEGER NOT NULL DEFAULT 100,
  ADD COLUMN IF NOT EXISTS timeout_ms INTEGER NOT NULL DEFAULT 120000;

ALTER TABLE public.projects ADD COLUMN IF NOT EXISTS source_import_id TEXT;
ALTER TABLE public.properties ADD COLUMN IF NOT EXISTS source_import_id TEXT;
ALTER TABLE public.buildings ADD COLUMN IF NOT EXISTS source_import_id TEXT;
ALTER TABLE public.floors ADD COLUMN IF NOT EXISTS source_import_id TEXT;
ALTER TABLE public.enquiries ADD COLUMN IF NOT EXISTS source_import_id TEXT;

CREATE INDEX IF NOT EXISTS idx_pg_imports_org_test_status
  ON public.imports (organization_id, is_test_import, lifecycle_status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_imports_org_checksum
  ON public.imports (organization_id, source_sha256)
  WHERE source_sha256 IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pg_projects_source_import
  ON public.projects (organization_id, source_import_id)
  WHERE source_import_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pg_properties_source_import
  ON public.properties (organization_id, source_import_id)
  WHERE source_import_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pg_buildings_source_import
  ON public.buildings (organization_id, source_import_id)
  WHERE source_import_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pg_floors_source_import
  ON public.floors (organization_id, source_import_id)
  WHERE source_import_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pg_enquiries_source_import
  ON public.enquiries (organization_id, source_import_id)
  WHERE source_import_id IS NOT NULL;

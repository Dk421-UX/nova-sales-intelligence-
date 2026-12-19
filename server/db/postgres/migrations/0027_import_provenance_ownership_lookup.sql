-- Phase 0: efficient, provenance-backed import cleanup for normalized legacy records.
-- Additive only. Historical migration checksums remain untouched.
CREATE INDEX IF NOT EXISTS idx_pg_source_provenance_org_import_entity
  ON public.source_provenance (organization_id, import_id, entity_type, entity_id)
  WHERE import_id IS NOT NULL;

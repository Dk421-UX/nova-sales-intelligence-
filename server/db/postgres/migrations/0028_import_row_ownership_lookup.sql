-- Phase 0: efficient cleanup lookup for imports whose immutable row outcome
-- points to a normalized customer but whose legacy record predates
-- source_import_id backfill. Additive; 0027 remains immutable.
CREATE INDEX IF NOT EXISTS idx_pg_import_rows_org_import_target
  ON public.import_rows (organization_id, import_id, target_entity_type, target_entity_id)
  WHERE target_entity_id IS NOT NULL;

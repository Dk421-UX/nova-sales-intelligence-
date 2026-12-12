-- Data Foundation Performance & Ownership Indexes (additive only)
CREATE INDEX IF NOT EXISTS idx_pg_customers_org_src_imp
  ON public.customers (organization_id, source_import_id)
  WHERE source_import_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pg_customers_org_status_created
  ON public.customers (organization_id, customer_status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pg_customers_org_ext_code
  ON public.customers (organization_id, external_customer_code)
  WHERE external_customer_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pg_customer_contacts_org_src_imp
  ON public.customer_contacts (organization_id, source_import_id)
  WHERE source_import_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pg_customer_contacts_org_norm_val
  ON public.customer_contacts (organization_id, normalized_value)
  WHERE normalized_value IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pg_customer_purchases_org_src_imp
  ON public.customer_purchases (organization_id, source_import_id)
  WHERE source_import_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pg_source_prov_org_entity
  ON public.source_provenance (organization_id, entity_type, entity_id);

CREATE INDEX IF NOT EXISTS idx_pg_import_rows_target_id
  ON public.import_rows (organization_id, target_entity_id)
  WHERE target_entity_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pg_import_rows_imp_outcome
  ON public.import_rows (organization_id, import_id, outcome_status, row_index);

CREATE INDEX IF NOT EXISTS idx_pg_merge_history_merged_cust
  ON public.entity_merge_history (organization_id, merged_customer_id);

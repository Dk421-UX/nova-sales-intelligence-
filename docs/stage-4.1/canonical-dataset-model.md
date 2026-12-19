# Stage 4.1 — Canonical Dataset & Field Model

**Source Registry:** [`server/services/ingestion/canonicalSchema.ts`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot viewer project/server/services/ingestion/canonicalSchema.ts)

---

## 1. Supported Dataset Categories

| Category Key | Target Persistence Destination | Required Fields | Recommended / Key Optional Fields |
|---|---|---|---|
| `CUSTOMERS` | `ingestion_records` (`dataset_category = 'CUSTOMERS'`) | `customer_name` | `phone`, `email`, `customer_code`, `city`, `location`, `alternate_phone`, `notes`, `is_active` |
| `CUSTOMER_CONTACTS` | `ingestion_records` (`dataset_category = 'CUSTOMER_CONTACTS'`) | `customer_name` | `phone`, `email`, `alternate_phone`, `customer_code`, `city` |
| `PROJECTS` | Core `projects` table (org-scoped upsert) | `project_name`, `location` | `project_type`, `city`, `status`, `project_slug`, `notes` |
| `PROPERTIES` | Core `properties` table (org + project scoped) | `property_number` | `status`, `area_sqft`, `facing`, `section_or_phase`, `price`, `project_name`, `property_type`, `unit_type`, `building_name`, `floor_name` |
| `INVENTORY` | Core `properties` table (live status/price sync) | `property_number` | `status`, `area_sqft`, `facing`, `price`, `section_or_phase`, `project_name`, `unit_type` |
| `BUILDINGS` | Core `buildings` table (org + project scoped) | `building_name` | `project_name`, `total_floors`, `notes` |
| `FLOORS` | Core `floors` table (org + building scoped) | `floor_name`, `floor_number` | `building_name`, `project_name` |
| `PURCHASE_RECORDS` | `ingestion_records` (`dataset_category = 'PURCHASE_RECORDS'`) | `customer_name`, `purchase_amount` | `phone`, `email`, `project_name`, `property_number`, `purchase_date`, `status`, `area_sqft` |
| `ENQUIRIES` | Core `enquiries` when project resolved; `ingestion_records` fallback | `customer_name`, `phone` | `email`, `project_name`, `property_number`, `status`, `notes`, `purchase_date` |
| `OTHER_UNKNOWN` | `ingestion_records` (explicit human review) | None (all optional) | All canonical fields available |

---

## 2. Database Schema Extensions (`0005_universal_ingestion_engine.sql` & SQLite Migration `10`)

- **Extended `imports`:** `dataset_category`, `classification_confidence`, `lifecycle_status`, `source_storage_key`, `source_mime_type`, `source_size_bytes`, `source_sha256`, `source_encoding`, `mapping_config`, `mapping_template_id`, `profile_summary`, `duplicate_summary`, `error_count`, `warning_count`, `started_at`, `completed_at`, `duration_ms`, `failure_summary`, `idempotency_key`.
- **Extended `import_rows`:** `validation_tier` (`VALID | WARNING | INVALID | NEEDS_REVIEW`), `issues` (JSONB), `duplicate_status`, `duplicate_matches` (JSONB), `target_entity_type`, `target_entity_id`, `outcome_status` (`PENDING | APPLIED | SKIPPED | FAILED`), `outcome_message`.
- **New Org-Owned RLS Tables:**
  - `ingestion_mapping_templates` (`UNIQUE(organization_id, name, dataset_category)`)
  - `ingestion_records` (`UNIQUE(organization_id, dataset_category, entity_key)`)
  - `ingestion_duplicate_candidates`

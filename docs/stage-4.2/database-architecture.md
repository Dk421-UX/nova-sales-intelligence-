# Stage 4.2 — Database Architecture (`0006_stage42_saas_customer_master.sql`)

**PostgreSQL Migration:** [`server/db/postgres/migrations/0006_stage42_saas_customer_master.sql`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/db/postgres/migrations/0006_stage42_saas_customer_master.sql)  
**SQLite Compatibility:** Migration `11` (`011_stage42_saas_customer_master`) in [`server/db/migrations.ts`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/db/migrations.ts)

---

## Additive Schema Extensions (Historical `0001`–`0005` Untouched)

1. **`platform_users` Extensions:** `username` (partial unique lower index), `password_hash`, `email_verified`, `email_verification_token_hash`, `email_verification_expires_at`, `password_reset_token_hash`, `password_reset_expires_at`, `last_login_at`.
2. **`organization_settings` Extensions:** `business_category`, `country`, `enabled_modules` (JSONB), `custom_config` (JSONB).
3. **`imports` Extensions:** `inferred_schema` (JSONB), `unmapped_columns_count`.
4. **New RLS-Enforced Tables (all `ENABLE` + `FORCE ROW LEVEL SECURITY`, granted minimally to `nova_app` / `nova_worker`):**
   - `organization_invitations` — tenant-scoped OR secret SHA-256 `app.invitation_token_hash` lookup policy.
   - `dataset_relationships` — cross-dataset suggested/confirmed/dismissed links with evidence JSONB.
   - `customers` — organization-scoped canonical customer master (`UNIQUE(organization_id, id)`).
   - `customer_contacts` — multiple phone/email channels (`raw_value` + `normalized_value`, `is_primary`, `verification_status`).
   - `customer_purchases` — transaction records linked via composite tenant FKs (`(organization_id, customer_id)`, nullable `(organization_id, project_id)`, `(organization_id, property_id)`).
   - `source_provenance` — entity-to-import/row/column lineage preserving `raw_values`, `normalized_values`, and `verification_status`.

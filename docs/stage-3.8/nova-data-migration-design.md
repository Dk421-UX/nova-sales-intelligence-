# Stage 3.8 — NOVA Data Migration Design

**Target Implementation:** [`server/db/postgres/novaMigrationTool.ts`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/db/postgres/novaMigrationTool.ts)  
**CLI Runner:** [`scripts/postgres/nova-migrate.ts`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/scripts/postgres/nova-migrate.ts) (`npm run postgres:nova-migrate`)

---

## 1. Architectural Principles

- **Multi-Tenant Purity:** All migrated NOVA rows are explicitly scoped to a single organization row (`slug = 'nova'`, configurable via `--org-slug`). Future customers use the same schema without touching NOVA's workspace.
- **No PII or Secret Leakage:** Console output and migration reports contain zero passwords, tokens, emails, phone numbers, or customer messages — only counts, table summaries, anomalies, and quarantined source IDs.
- **Read-Only Source Access:** Opens SQLite using `better-sqlite3` with `{ readonly: true, fileMustExist: true }`, guaranteeing the source database is never mutated.
- **Dry-Run Default:** Both the library helper (`dryRun = true` by default) and CLI (`--apply` required for writes) default to non-mutating simulation.
- **Remote Target Safety Guard:** Non-dry-run execution against any non-localhost PostgreSQL host is refused unless explicitly passed `--allow-remote-target`.

---

## 2. Identity & RBAC Mapping (`users` -> Tenant RBAC)

| Legacy SQLite (`users`) | Canonical PostgreSQL Target | Mapping Rule |
|---|---|---|
| `users.id` | `platform_users.auth_subject` | Preserved verbatim so JWT `req.user.id` resolves `TenantContext` cleanly |
| `users.email`, `full_name` | `platform_users.email`, `display_name` | Fallback to `username` if `full_name` is empty |
| `users.is_active` | `organization_memberships.status` | `1` -> `'ACTIVE'`, `0` -> `'SUSPENDED'` |
| `role = 'ADMIN'` | `organization_roles` (`ADMIN` + `OWNER`) | Active admins receive `ADMIN`; first active `ADMIN` receives `OWNER` if organization has no owner yet |
| `role = 'CRM_STAFF'` | `organization_roles` (`INVENTORY_EDITOR`) | Maps staff inventory editing authority cleanly without org/role admin escalation |

---

## 3. Foreign-Key Insert Order & Type Transformations

1. `organizations` + `organization_settings` + `organization_roles` + `role_permissions`
2. Transaction-local RLS context set inside migration transaction: `app.organization_id`, `app.tenant_mode = 'system'`, `app.request_id` (required because `0004` enables `FORCE ROW LEVEL SECURITY` on all 16 domain tables)
3. `platform_users` -> `organization_memberships` -> `membership_roles`
4. Domain tables in dependency order:
   1. `projects`
   2. `project_versions`, `project_media`, `project_sources`, `layouts`, `buildings`
   3. `floors`
   4. `properties`
   5. `property_geometry`, `data_conflicts`, `imports`
   6. `import_rows`, `draft_changes`, `audit_logs`, `enquiries`, `official_content_cache`

### Type Conversions & Real Data Edge-Case Handling

- **Booleans:** `0`/`1` integers converted safely to PostgreSQL `BOOLEAN`.
- **JSONB:** Stringified JSON columns (`highlights`, `amenities`, `reference_stats`, `polygon_points`, `custom_styling`, `change_summary`, `raw_data`, `normalized_data`, `old_data`, `new_data`, `old_values`, `new_values`, `media_urls`, `metadata`) parsed safely with deterministic fallbacks (`[]`, `{}`, `null`).
- **`audit_logs` with `project_id IS NULL` (425 of 537 rows in `nova_explorer.db`):** Preserved completely with `organization_id` assigned directly from the target organization and `project_id = NULL`.
- **Properties missing `area_sqft` (1 of 287 rows in `nova_explorer.db`):** Preserved in `properties` (`area_sqft` is nullable in `0003`) and surfaced in `report.anomalies.propertiesMissingArea` for CRM data cleanup rather than dropped.
- **Quarantine Policy:** Missing required parent references (e.g., property pointing to a deleted project, `project_versions` row `ver_kng_1` referencing removed `proj_kng_pudur_opt3` observed in `nova_explorer.db`, `import_rows` missing parent `import_id`, `property_geometry` missing `property_id`/`layout_id`, duplicate active `(project_id, property_number, section_or_phase)`) are recorded in `report.quarantined` without aborting valid rows.
- **Idempotence:** Batched `INSERT ... ON CONFLICT DO NOTHING` ensures re-running inserts 0 duplicates and preserves target totals.

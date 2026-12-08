# Stage 3.8 — Schema Reconciliation Matrix

**Status:** Static Repository Reconciliation Complete; Live Production Status = **UNKNOWN / BLOCKED (Pending Phase B Read-Only Catalog Discovery)**

---

## 1. Schemas Compared

This repository contains four distinct relational schema representations:

1. **SQLite Canonical Schema:** [`server/db/schema.sql`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/db/schema.sql) + runtime SQLite migrations (source of truth for `nova_explorer.db`)
2. **Legacy Supabase UUID Snapshot:** [`server/db/supabase_schema.sql`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/db/supabase_schema.sql) (older single-tenant draft using `UUID` PKs)
3. **Canonical Supabase Pre-Multi-Tenant Schema:** [`server/db/supabase_canonical_schema.sql`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/db/supabase_canonical_schema.sql) (single-tenant PostgreSQL schema using `VARCHAR(100)` IDs)
4. **Canonical Multi-Tenant PostgreSQL Migrations (Stages 3.4–3.7):** `server/db/postgres/migrations/0001`–`0004` (multi-tenant `organization_id` + RBAC + 16 domain tables + `FORCE ROW LEVEL SECURITY`)
5. **Live Production PostgreSQL:** **`UNKNOWN / BLOCKED`** until read-only catalog inspection completes.

---

## 2. Structural Comparison & Compatibility Matrix

| Dimension | SQLite (`schema.sql` + migrations) | `supabase_schema.sql` | `supabase_canonical_schema.sql` | Canonical Multi-Tenant (`0001`–`0004`) | Live Production |
|---|---|---|---|---|---|
| Multi-tenancy (`organization_id`) | None | None | None | Present on all domain + RBAC tables with composite FKs | **UNKNOWN** |
| Users & RBAC | Single `users` table (`ADMIN`, `CRM_STAFF`) | Single `users` table (UUID PK) | Single `users` table (`VARCHAR(100)`) | `platform_users`, `organizations`, `organization_settings`, `organization_memberships`, `permissions`, `organization_roles`, `role_permissions`, `membership_roles` | **UNKNOWN** |
| Domain Primary Keys | `TEXT` (`proj_...`, `prop_...`) | `UUID` (`uuid_generate_v4()`) | `VARCHAR(100)` (`proj_...`, `prop_...`) | `TEXT` (`proj_...`, `prop_...`) — **100% compatible with legacy IDs** | **UNKNOWN** |
| Boolean Columns | `INTEGER` (`0`/`1`) | `BOOLEAN` | `INTEGER` (`0`/`1`) | Native `BOOLEAN` | **UNKNOWN** |
| JSON Columns | `TEXT` JSON strings | `JSONB` | `TEXT` JSON strings | Native `JSONB` | **UNKNOWN** |
| Timestamps | `TEXT` ISO-8601 | `TIMESTAMPTZ` | `TIMESTAMPTZ` | `TIMESTAMPTZ` | **UNKNOWN** |
| Partial Active Property Index | `(project_id, property_number, coalesce(section_or_phase, '')) WHERE is_superseded=0 AND is_archived=0` | Different / older | Similar | `(organization_id, project_id, property_number, COALESCE(section_or_phase, '')) WHERE is_superseded = false AND is_archived = false` | **UNKNOWN** |
| `projects.source` / `official_url` | Added by SQLite migration | Check against live | Present | Present (`0003`) | **UNKNOWN** |
| RLS Enforcement | N/A | N/A | None | `ENABLE` + `FORCE ROW LEVEL SECURITY` via `0004` (`nova_app`, `nova_worker`) | **UNKNOWN** |

---

## 3. Production Scenarios Expected Once Discovery Unblocks

When Phase B read-only discovery runs on live production PostgreSQL, one of three scenarios will apply:

1. **Scenario A — Empty or Unused PostgreSQL Database:** Only Supabase managed schemas (`auth`, `storage`, etc.) exist and `public` has zero conflicting application tables -> standard additive `0001`–`0004` rollout proceeds cleanly.
2. **Scenario B — Legacy Single-Tenant Tables Already Exist in `public` (`supabase_schema.sql` or `supabase_canonical_schema.sql`):**
   - Requires explicit architectural reconciliation (e.g., either clean quarantine/rename to `legacy_v1_*` after verified snapshot, or a tailored additive reconciliation migration) **before** applying `0002`–`0004` so legacy UUID/single-tenant constraints do not collide with `0003`/`0004`.
3. **Scenario C — Partial/Drifted Tables Exist:** Compare column-by-column and index-by-index via `scripts/postgres/production-discovery-queries.sql` before proposing any DDL.

> **Decision Rule:** No production DDL is generated or applied while live production schema state remains `UNKNOWN / BLOCKED`.

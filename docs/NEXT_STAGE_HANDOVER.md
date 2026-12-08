# Next Stage Handover (Stage 3.6 -> Stage 3.7)

## 1. Current branch and commit state

- **Branch:** `stage-2-foundation-stabilization`
- **Prior checkpoints:**
  - `fd41fe1` (`stage-3.4: finalize PostgreSQL verification and stage-3.5 readiness`)
  - `6edbbe3` (`stage-3.5: implement organization, membership, RBAC, and tenant context`)
- **Stage 3.6 checkpoint:** Committed on `stage-2-foundation-stabilization` immediately following Stage 3.6 verification (`git log -1` for hash).
- **Preserved untracked artifact:** `docs/stage-3.zip` (must remain untouched).

## 2. What Stage 3.6 implemented

- **Canonical PostgreSQL domain schema (`0003_tenant_domain_schema.sql`):** 16 organization-owned tables (`projects`, `project_versions`, `project_media`, `project_sources`, `layouts`, `buildings`, `floors`, `properties`, `property_geometry`, `data_conflicts`, `imports`, `import_rows`, `draft_changes`, `audit_logs`, `enquiries`, `official_content_cache`) with `organization_id NOT NULL`, composite `(organization_id, id)` parent keys, and composite tenant foreign keys.
- **Tenant-aware repositories (`server/repositories/`):** `projectRepository`, `propertyRepository`, `publishRepository`, `importRepository`, `auditRepository`, `enquiryRepository`, `contentCacheRepository`, `publicWorkspaceRepository`, `types.ts`.
- **Tenant domain service (`server/services/tenantDomainService.ts`):** Direct PostgreSQL persistence for projects, layouts, properties, drafts/publish, Excel import preview/apply, audit logs, enquiries, official content cache, and tenant-scoped property query caching.
- **Backend API integration:** `crmApi.ts` (`resolveTenantContext` + `requirePermission` when `isPostgresEnabled()`), `publicApi.ts` (`PublicContext` workspace resolution), and `aiApi.ts` (workspace-scoped catalog responses).
- **Frontend integration:** `src/types/models.ts`, `src/services/api.ts` (`X-Organization-Id`, `X-Organization-Slug`, workspace helpers), `src/App.tsx`, and `src/views/CrmDashboardView.tsx` (workspace switcher, stale-state clearing on switch, `401`/`403` handling).

## 3. Verification results

- `npm run build`: Passed (`tsc && vite build`, 1814 modules, 1.71s).
- `npm test`: **98 passed, 0 failed** (Groups 0–16).
- `npm run test:postgres`: Passed against `nova-stage34-postgres-test` (`127.0.0.1:5433/nova_stage34_test`), verifying Stage 3.4 + Stage 3.5 + Stage 3.6 two-organization repository, service, composite FK, HTTP CRM/public/AI, and Excel import isolation.
- `npm run postgres:status` & `npm run postgres:verify`: Passed (`0001`, `0002`, `0003` applied with matching checksums).

## 4. Known limitations & legacy paths

- Legacy SQLite (`getDb()`) + `supabaseSync.ts` remains active only when `POSTGRES_ENABLED` is `false` (for local SQLite dev/test compatibility).
- `reconfigure-type`, `layout-analysis/approve`, and `sync-official` in `crmApi.ts` still delegate to legacy helpers.
- Production Supabase schema discovery remains an unresolved external dependency.

## 5. Exact next objective: Stage 3.7 — PostgreSQL RLS, Tenant Isolation and Security Verification

1. Provision non-bypass application (`nova_app`) and worker (`nova_worker`) PostgreSQL roles (`NOBYPASSRLS`) in local/test PostgreSQL.
2. Author additive migration `0004_postgresql_rls_policies.sql` enabling and forcing `ROW LEVEL SECURITY` on all organization-owned domain tables using `NULLIF(current_setting('app.organization_id', true), '')::uuid` with `USING` and `WITH CHECK` policies (fail-closed when missing).
3. Add direct non-bypass role RLS penetration tests proving SQL queries under Org A context cannot read/insert/update/delete Org B rows and missing context returns zero rows / rejects writes.

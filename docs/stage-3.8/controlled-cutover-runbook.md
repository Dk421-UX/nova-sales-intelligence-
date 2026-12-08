# Stage 3.8 — Controlled Production Cutover Runbook

> [!IMPORTANT]
> **EXECUTION GATE:** This runbook has **NOT** been executed against production. Live production cutover MUST NOT start until Phase B (read-only production discovery), Gate 2 (verified backups/PITR), and explicit human approval of the Production Change Proposal are complete.

---

## 1. Pre-Cutover Conditions (Go / No-Go Checklist)

| # | Gate Criteria | Verified State |
|---|---|---|
| 1 | Phase B read-only catalog discovery executed via [`scripts/postgres/production-discovery-queries.sql`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/scripts/postgres/production-discovery-queries.sql) | **BLOCKED (Missing DB catalog creds)** |
| 2 | Live production schema reconciled against `0001`–`0004` | **BLOCKED** |
| 3 | Managed Supabase PITR + SHA-256 verified SQLite backup (`nova_explorer.db`) + `pg_dump` verified | **NOT STARTED** |
| 4 | Restricted PostgreSQL roles (`nova_app`, `nova_worker`) provisioned with dedicated `DATABASE_APP_URL` | **NOT STARTED** |
| 5 | Explicit user/operator sign-off on Production Change Proposal | **NOT GRANTED** |
| 6 | Staging / isolated Postgres (`nova-stage34-postgres-test`) synthetic migration + RLS penetration tests passed | See `test-and-verification-report.md` |

---

## 2. Controlled Cutover Procedure (When Approved)

### Phase I — Freeze & Snapshot
1. Place legacy single-tenant admin mutations into maintenance/read-only notice mode (customer read traffic may continue during read-only snapshot).
2. Capture atomic online SQLite backup (`sqlite3 nova_explorer.db ".backup 'backups/nova_explorer_pre_stage38.db'"`) and record SHA-256 hash.
3. Capture `pg_dump` pre-migration backup (`backups/prod_pre_stage38.dump`) and record PITR timestamp.

### Phase II — Schema Migration & Security Hardening
1. Verify read-only discovery matches reconciled migration plan.
2. Run `npm run postgres:migrate` and `npm run postgres:verify` with owner `DATABASE_URL`.
3. Provision non-superuser, `NOBYPASSRLS` password for `nova_app` and verify `pg_roles` (`rolsuper = false`, `rolbypassrls = false`) and `relforcerowsecurity = true` across all 16 domain tables.

### Phase III — Dry-Run & Atomic Backfill
1. Run `npm run postgres:nova-migrate -- --dry-run --sqlite backups/nova_explorer_pre_stage38.db --org-slug nova --org-name "NOVA Properties"`.
2. Verify zero unexpected quarantines and expected anomaly counts (`auditLogsWithNullProject: 425`, `propertiesMissingArea: 1`).
3. Run `npm run postgres:nova-migrate -- --apply --allow-remote-target --sqlite backups/nova_explorer_pre_stage38.db --org-slug nova --org-name "NOVA Properties"`.
4. Verify idempotent second run (`insertedCount = 0` on all tables) and `rlsVerification.verified === true`.

### Phase IV — Canary Cutover & Functional Smoke Tests
1. Deploy/update environment variables:
   - `POSTGRES_ENABLED=true`
   - `DATABASE_URL=<migration_owner_url>` (migration ops only, not web app runtime)
   - `DATABASE_APP_URL=<nova_app_restricted_url>`
   - `POSTGRES_ENFORCE_RESTRICTED_ROLE=true`
   - `DATABASE_SSL=true`
   - `PUBLIC_DEFAULT_ORGANIZATION_SLUG=nova`
   - `JWT_SECRET=<32+ chars>`, `CORS_ALLOWED_ORIGINS=<https://...>`
2. Execute read-only & authenticated smoke verification against deployed endpoints:
   - `/api/health` -> PostgreSQL healthy & restricted role verified (`roleName: nova_app`, `bypassRls: false`)
   - Public catalog (`/api/public/projects?organizationSlug=nova` -> HTTP 200, 12 NOVA projects)
   - CRM login (`/api/auth/login`) -> resolves `TenantContext` for migrated NOVA users
   - Organization switcher & RBAC (`/api/crm/projects` with `X-Organization-Id`)
   - Public enquiry submission & CRM audit log visibility (including legacy `project_id IS NULL` events)

### Phase V — Post-Cutover Rollback Triggers

Trigger rollback (`POSTGRES_ENABLED=false` pre-write OR maintenance lock + export/fix-forward post-write) immediately upon any of:
- Any HTTP 500 spike or `TenantContext` resolution failure for valid NOVA accounts.
- Any RLS/role verification failure (`roleName !== 'nova_app'` or `bypassRls === true`).
- Any discrepancy between published public inventory counts and verified pre-cutover SQLite baseline.

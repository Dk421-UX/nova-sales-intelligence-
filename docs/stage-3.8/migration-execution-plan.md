# Stage 3.8 — Phased Migration Execution Plan

**Status:** Engineering Asset Ready; Production Execution = **NOT STARTED (Blocked on Discovery + Explicit Approval)**

---

## 1. Execution Sequence (Strict Order)

1. **Gate 1 — Production Discovery (Phase B):**
   - Execute [`scripts/postgres/production-discovery-queries.sql`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/scripts/postgres/production-discovery-queries.sql) via read-only `psql` session or Supabase read-only SQL runner.
   - Update [`docs/stage-3.8/production-discovery.md`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/docs/stage-3.8/production-discovery.md) and [`docs/stage-3.8/schema-reconciliation.md`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/docs/stage-3.8/schema-reconciliation.md).
2. **Gate 2 — Backup & Snapshot Verification:**
   - Capture SHA-256 verified SQLite backup + `pg_dump` custom dump + verify managed PITR snapshot timestamp.
3. **Gate 3 — Explicit Production Change Proposal & Approval:**
   - Review exact schema diff (none vs additive reconciliation for `supabase_schema.sql`/`supabase_canonical_schema.sql`), migration scripts `0001`–`0004`, and restricted role password provisioning (`nova_app`, `nova_worker`).
   - Obtain written operator/user approval before **any** production write.
4. **Gate 4 — Schema Rollout (`0001`–`0004`):**
   - Run `npm run postgres:migrate` using owner/migration credentials (`DATABASE_URL`), then `npm run postgres:verify`.
   - Assign hardened non-empty password for `nova_app` (separate `DATABASE_APP_URL`) and confirm `rolsuper = false`, `rolbypassrls = false`.
5. **Gate 5 — Non-Mutating NOVA Data Dry-Run:**
   - Run `npm run postgres:nova-migrate -- --dry-run --sqlite <verified_backup.db> --org-slug nova --org-name "NOVA Properties"`.
   - Confirm zero unexpected quarantines and exact count match against source counts (`users: 2`, `projects: 12`, `properties: 287`, `imports: 19`, `import_rows: 959`, `audit_logs: 537`).
6. **Gate 6 — Atomic NOVA Data Backfill (`--apply`):**
   - Put legacy SQLite admin mutations in read-only/maintenance freeze.
   - Execute `npm run postgres:nova-migrate -- --apply --allow-remote-target --sqlite <verified_backup.db> --org-slug nova --org-name "NOVA Properties"`.
   - Record returned `organizationId`, `tables`, `anomalies`, and `rlsVerification` counts.
   - Re-run with `--apply` a second time to verify idempotence (`insertedCount: 0` across all tables).
7. **Gate 7 — Application Environment Cutover & Smoke Verification:**
   - Follow [`docs/stage-3.8/controlled-cutover-runbook.md`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/docs/stage-3.8/controlled-cutover-runbook.md).

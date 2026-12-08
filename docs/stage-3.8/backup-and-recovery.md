# Stage 3.8 — Backup, Snapshot & Disaster Recovery Runbook

**Status:** Design Complete; Production Backup Verification = **BLOCKED (Pending Production Access)**

---

## 1. Recovery Objectives Before Any Production Change

- **RPO (Recovery Point Objective):** `0` committed transactions prior to migration window via pre-cutover physical/logical backup.
- **RTO (Recovery Time Objective):** `< 15 minutes` rollback to SQLite/pre-cutover snapshot if canary/smoke verification fails before write cutover.
- **Zero-Loss Principle:** Neither SQLite `nova_explorer.db` nor any existing production tables may be truncated or dropped until post-cutover parity and restore tests pass.

---

## 2. Pre-Migration Backup Checklist (Both Environments)

### Source SQLite (`nova_explorer.db`)

1. Quiesce or switch legacy SQLite admin writes to maintenance mode so no uncommitted WAL frames diverge.
2. Create an atomic online backup before migration:
   ```sql
   -- Using sqlite3 .backup so WAL pages are folded cleanly
   sqlite3 nova_explorer.db ".backup 'backups/nova_explorer_pre_stage38.db'"
   ```
3. Record SHA-256 checksum and read-only integrity check:
   ```powershell
   sqlite3 backups/nova_explorer_pre_stage38.db "PRAGMA integrity_check;"
   Get-FileHash backups/nova_explorer_pre_stage38.db -Algorithm SHA256
   ```

### Target Production PostgreSQL / Supabase

1. Confirm managed Supabase PITR (Point-in-Time Recovery) / daily physical snapshot timestamp is healthy **via operator console BEFORE issuing any DDL/DML** (`UNKNOWN` right now due to blocked access).
2. Export logical schema-only + full dump before running any production migration:
   ```bash
   pg_dump "$DATABASE_URL" --format=custom --no-owner --no-acl --file="backups/prod_pre_stage38.dump"
   pg_dump "$DATABASE_URL" --schema-only --no-owner --no-acl --file="backups/prod_pre_stage38_schema.sql"
   ```
3. Verify dump readability:
   ```bash
   pg_restore --list backups/prod_pre_stage38.dump | head -n 40
   ```

---

## 3. Rollback & Contingency Scenarios

| Failure Point | Impact | Deterministic Rollback Procedure |
|---|---|---|
| Preflight / Dry-Run failure | Zero DB writes | Fix anomaly/mismatch and re-run dry-run |
| Production DDL conflict on `0001`–`0004` | Partial schema state blocked by transactional migration runner | Migration runner rolls back failing migration file inside `BEGIN ... COMMIT` (verified by `test:postgres` failing-migration test); restore from `prod_pre_stage38.dump` if needed |
| NOVA data migration validation mismatch | `novaMigrationTool.ts` runs all table inserts inside a single PostgreSQL transaction | Transaction rolls back atomically; if committed and anomaly discovered post-apply, delete only `WHERE organization_id = <novaOrgId>` or keep `POSTGRES_ENABLED=false` during traffic fallback |
| Application cutover smoke failure (before new writes) | Traffic routed to PostgreSQL | Flip `POSTGRES_ENABLED=false` (or revert deployment env), preserve SQLite read/write baseline, inspect logs |
| Application cutover failure (after new PG writes) | Split-brain risk if blindly reverting | **Do NOT blindly revert to stale SQLite**; enable read-only mode on app, export PG delta for `<novaOrgId>`, or fix forward |

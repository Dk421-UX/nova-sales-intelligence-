# VIYAAN AI — Administrative Data Management, Bulk Operations & Recovery Guide

**Stage:** 6.7 Phase G  
**Core Safety Rule:** High-risk bulk operations are **previewed, validated, snapshotted, confirmed, transactionally executed, and audited**. Destructive physical deletion is disallowed in bulk mode.

---

## 1. Supported Administrative Entity Coverage
All tenant entities are managed inside their unified workspaces with RBAC + `TenantContext` isolation:
- **Customers, Contacts, Aliases, Preferences & Consents:** `Customers` workspace (`/crm/customers/*`, `/crm/communications/consents/*`)
- **Purchase Ledger & Provenance:** `Customers → Purchases` + `Data Hub` (`/crm/customers/purchases*`, `/crm/data-intelligence/*`)
- **Projects, Properties & Plot Layouts:** `Properties` workspace (`/crm/projects*`, `/crm/properties*`, `/crm/layouts/*`)
- **Follow-ups & Interactions:** `Customers → Follow-ups` & Customer 360 (`/crm/retention/*`)
- **Campaigns, Strategies, Journeys & Executions:** `Campaigns` workspace (`/crm/campaign-studio/*`, `/crm/execution/*`)
- **Team, Roles, AI Privacy & Audit Logs:** `Settings` workspace (`/saas/workspaces/*`, `/crm/ai-bi/config`, `/crm/audit-logs`)

---

## 2. Safe Bulk Operations Workflow (`server/services/adminBulkService.ts`)

### Step 1 — Pre-Flight Impact Preview (`POST /api/crm/admin/bulk/preview`, `org:manage`)
- Accepts `entityType` (`PROPERTIES` | `CUSTOMERS`), `operation` (`ARCHIVE` | `RESTORE` | `STATUS_UPDATE`), `recordIds` (capped at 200 per batch), and optional `targetStatus`.
- Validates tenant ownership of every ID, identifies conflicts (missing IDs, already archived/active, merged customers), and returns exact `eligibleCount`, `conflictCount`, and `eligibleRecords`.

### Step 2 — Snapshot & Transactional Execution (`POST /api/crm/admin/bulk/execute`, `org:manage`)
- Requires `confirmed: true` and an operational `reason` (minimum 5 characters).
- Writes a pre-change recovery snapshot into `admin_bulk_checkpoints` (`SQLite 026` / `PostgreSQL 0020` with RLS).
- Executes updates inside a single database transaction (so partial batch corruption cannot occur).
- Writes an immutable `BULK_<OPERATION>` audit entry containing `checkpointId`, `affectedCount`, and `reason` (zero sensitive secrets or raw PII leaked in audit summaries).

### Step 3 — Checkpoint Inspection (`GET /api/crm/admin/bulk/checkpoints`, `org:manage`)
- Lists recent recovery checkpoints with `id`, `entity_type`, `operation`, `affected_count`, `reason`, `executed_by`, and `created_at`.

---

## 3. Honest Backup & Recovery Procedure

### Local SQLite (`nova_explorer.db`)
1. **Before high-risk operations or imports:** Copy `nova_explorer.db` (plus `-wal` / `-shm` files if server is running, or stop server cleanly via `Ctrl+C` graceful shutdown first) to a timestamped backup folder outside the repo.
2. **Recovering from a bulk archive / status change:** Use `BULK_RESTORE` (for archived records) or inspect `admin_bulk_checkpoints.snapshot_json` to restore exact prior statuses per `checkpointId`.
3. **Irreversible operations (Honest Notice):** Once a confirmed permanent deletion (`DELETE /api/crm/properties/:id` for an unreferenced plot) or an external provider message dispatch completes, automatic database rollback cannot undo an external send; only pre-change file/DB backup restores deleted rows.

### Production PostgreSQL
- Use managed automated daily snapshots + Point-In-Time Recovery (PITR) before schema migrations or large organization imports.
- Verify migration checksums via `npm run postgres:status` and `npm run postgres:verify`.

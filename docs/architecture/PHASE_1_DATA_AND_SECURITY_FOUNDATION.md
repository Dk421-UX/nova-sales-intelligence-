# VIYAAN AI — Phase 1 Data Engineering & Security Foundation

**Branch:** `viyaan-connect/phase-2-to-6-unified`  
**Scope:** Phase 1 of the 8-Phase Production Roadmap (Data Foundation, Spreadsheet Security, Embedded Columnar Analytics, Auth/Vault Hardening, Universal Core Isolation, Production Docker Build).

---

## 1. Architecture Changes

1. **Hardened Spreadsheet & Delimited Ingestion (`server/services/ingestion/spreadsheetAdapter.ts`, `fileParser.ts`, `orchestrator.ts`):**
   - Removed vulnerable `xlsx@0.18.5` (SheetJS CE) completely from `package.json`, `server/`, and `tests/`.
   - Added MIT-licensed **ExcelJS (`4.4.0`)** + **`csv-parse` (`7.0.3`)** with pre-parse OOXML ZIP/XML security inspection (`inspectOoxmlZipSafety`):
     - Blocks truncated/corrupted ZIP archives, password-encrypted archives, path-traversal entries (`../`), ZIP bombs (entry count, entry size, total uncompressed size, compression ratio), and XXE (`<!DOCTYPE` / `<!ENTITY`) payloads before any parser touches the workbook.
     - Reads cached formula results without executing formulas, strips external hyperlink targets, and flags `xl/externalLinks/`.
     - Supports streaming `.xlsx` (`ExcelJS.stream.xlsx.WorkbookReader` for large workbooks) and streaming `.csv`/`.tsv` (`csv-parse`) with configurable `maxRows`, `maxColumns`, `timeoutMs`, and `AbortSignal` cancellation.
     - Legacy binary `.xls` (BIFF8) is explicitly rejected with clear user guidance to save as `.xlsx` or `.csv`.

2. **Embedded DuckDB Analytical & Parquet Layer (`server/services/analytics/duckdbAnalyticsService.ts`):**
   - Integrated MIT-licensed **`@duckdb/node-api` (`2.0.1-r.1`)** strictly in-process (`:memory:`) with configurable `DUCKDB_MEMORY_LIMIT` (default `256MB`) and `DUCKDB_THREADS` (default `2`).
   - **PostgreSQL remains the sole authoritative transactional source of truth.**
   - Supports large-file CSV profiling (`profileLargeCsvWithDuckDb`), ZSTD-compressed tenant-isolated Parquet snapshots under `private_object_storage/org/<organizationId>/analytics/` (`exportCsvToTenantParquet`), and allowlisted columnar aggregations (`aggregateTenantParquetSnapshot`) with strict path-traversal and SQL-identifier guards.

3. **Authentication, Rate-Limit & Credential Vault Hardening:**
   - **Fail-Closed JWT Revocation (`server/middleware/auth.ts`):** If persistent token revocation verification fails due to a database error, protected routes fail closed with **HTTP `503` (`AUTH_REVOCATION_UNAVAILABLE`)** instead of accepting potentially revoked tokens.
   - **Bounded Rate Limiter (`server/middleware/security.ts`):** Added periodic expired-bucket pruning and a configurable hard cap (`RATE_LIMIT_MAX_BUCKETS`, default `20,000`) to prevent unbounded memory growth under distributed scraping.
   - **HKDF-SHA256 Credential Vault (`server/services/communications/providers/credentialVault.ts`):** New secrets are encrypted with AES-256-GCM using **HKDF-SHA256** and a unique 16-byte random salt per secret (`v2:salt:iv:tag:cipher`), while preserving **100% backward compatibility** with existing `v1` (`iv:tag:cipher`) credentials and providing `rotateEncryptedSecret()` for zero-downtime key rotation.

4. **Universal Core Isolation (`server/services/tenant/adapters/pilotTenantAdapter.ts`):**
   - Removed hardcoded NOVA Life Space organization UUIDs and branding from universal core (`server/repositories/retentionRepository.ts`, `server/services/tenant/saasAuthService.ts`, `server/config.ts`).
   - Isolated first-tenant pilot defaults behind `getPilotTenantAdapterConfig()`, driven by `PILOT_TENANT_*` environment variables.

---

## 2. Dependency & License Inventory (Phase 1 Delta)

| Action | Package | Version | License | Purpose |
|---|---|---|---|---|
| **Removed** | `xlsx` | `0.18.5` | Apache-2.0 (unmaintained npm build with Prototype Pollution & ReDoS CVEs) | Replaced for security & streaming limits |
| **Added** | `exceljs` | `4.4.0` | **MIT** | Hardened `.xlsx` parsing & streaming `WorkbookReader` |
| **Added** | `csv-parse` | `7.0.3` | **MIT** | Streaming & sync RFC-4180 CSV/TSV parsing |
| **Added** | `@duckdb/node-api` | `2.0.1-r.1` | **MIT** | In-process columnar CSV profiling, ZSTD Parquet snapshots & fast aggregations |

---

## 3. Production Docker Build & Deployment

- **Dockerfile Fix:** `Dockerfile` now copies `scripts/` into the `builder` stage (`COPY scripts ./scripts`), prunes `devDependencies` (`npm prune --omit=dev`), copies `public/` assets, and launches directly via `./node_modules/.bin/tsx server/index.ts`.
- **Build Context Hygiene:** `.dockerignore` excludes `.git`, `node_modules`, `.env*`, `*.db*`, `private_object_storage`, `uploads`, `tests`, `docs`, and root binary documents.
- **Build & Start Commands (requires Docker Desktop / Docker Engine):**
  ```bash
  docker build -t viyaan-ai:production .
  docker compose -f docker-compose.production.yml up -d
  ```

---

## 4. Database Migrations & Backup / Recovery

- **Additive PostgreSQL Migrations (`0001–0029`):**
  ```bash
  npm run postgres:status
  npm run postgres:migrate
  npm run postgres:verify
  ```
- **Isolated PostgreSQL & RLS Verification:**
  ```bash
  POSTGRES_ENABLED=true DATABASE_URL=<test_url> POSTGRES_TEST_DATABASE_URL=<test_url> npm run test:postgres
  POSTGRES_ENABLED=true DATABASE_URL=<test_url> POSTGRES_TEST_DATABASE_URL=<test_url> npm run test:rls
  ```
- **Backup & Restore (`deploy/viyaan-connect/`):**
  - Run `./deploy/viyaan-connect/backup-postgres.sh` on a host cron schedule (e.g., daily `02:00 UTC`) with off-host encrypted archival.
  - Validate recoverability periodically in an isolated staging container using `./deploy/viyaan-connect/restore-postgres.sh <backup_file.sql.gz>`.

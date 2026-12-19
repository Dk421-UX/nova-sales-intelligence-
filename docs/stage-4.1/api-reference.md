# Stage 4.1 — Universal Ingestion API Reference

**Router:** [`server/routes/ingestionApi.ts`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer project/server/routes/ingestionApi.ts)  
**Mount Paths:** `/api/crm/ingestion/*` and `/crm/ingestion/*`  
**Authorization:** `authenticateToken` + `resolveTenantContext` + `requirePermission('imports:apply')` (PostgreSQL mode) / `requireRole(['ADMIN', 'CRM_STAFF'])` (local SQLite mode)

---

## Endpoints

| Method & Path | Purpose | Key Payload / Query Params | Response |
|---|---|---|---|
| `GET /schema` | Retrieve canonical dataset categories & field definitions | — | `{ success, categories, canonicalFields }` |
| `GET /templates` | List org-scoped saved mapping templates | `?category=...` | `{ success, templates }` |
| `POST /templates` | Create/update org-scoped mapping template | `{ name, datasetCategory, columnMappings }` | `201 { success, template }` |
| `POST /upload-analyze` | Upload `.xlsx`/`.xls`/`.csv`, validate bytes, store privately, classify, map, profile & detect duplicates | Multipart `file`, optional `projectId`, `sheetName`, `datasetCategory`, `templateId`, `manualMappings` | `{ success, analysis }` (`READY_FOR_REVIEW` / `NEEDS_ATTENTION`) |
| `POST /:importId/reanalyze` | Reanalyze already-stored source file with new sheet, category, template, or manual mapping overrides | `{ projectId?, sheetName?, explicitCategory?, manualMappings?, templateId?, headerRowIndex? }` | `{ success, analysis }` |
| `POST /:importId/approve` | Execute approved staged import in bounded transactional batches (idempotent) | `{ skipInvalid?, allowWarnings? }` | `{ success, idempotentReplay, lifecycleStatus, appliedCount, skippedCount, failedCount, durationMs }` |
| `POST /:importId/retry` | Retry only `PENDING` or `FAILED` rows for `FAILED` / `PARTIALLY_COMPLETED` batches | — | `{ success, lifecycleStatus, appliedCount, skippedCount, failedCount }` |
| `POST /:importId/cancel` | Cancel non-completed/non-running import | — | `{ success, importRecord }` |
| `GET /history` | List org-scoped import jobs & telemetry | `?limit=30&offset=0` | `{ success, imports }` |
| `GET /:importId` | Inspect full import job, filtered rows & duplicate candidates | `?validationTier=...&duplicateStatus=...&limit=200&offset=0` | `{ success, importRecord, rows, duplicateCandidates }` |
| `GET /:importId/report` | Export sanitized formula-safe CSV or JSON discrepancy report | `?format=csv \| json` | CSV attachment or JSON report |
| `GET /:importId/source-access` | Generate short-lived signed download info for authorized tenant member | — | `{ success, importId, filename, provider, signedUrl, expiresInSeconds }` |

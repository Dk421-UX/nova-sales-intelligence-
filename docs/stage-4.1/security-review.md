# Stage 4.1 — Security & Multi-Tenant Isolation Review

---

## Verified Controls

1. **Tenant Isolation & RBAC:**
   - Every `/api/crm/ingestion/*` endpoint resolves organization identity exclusively from server-side `TenantContext` (`req.tenantContext.organizationId`) after checking `'imports:apply'` permission. Client-supplied `organizationId` parameters in request bodies/queries are ignored for authority decisions.
   - `VIEWER`, `ANALYST`, and `SALES` roles lack `'imports:apply'` and receive `HTTP 403` (verified in PostgreSQL HTTP integration suite).
   - PostgreSQL migration `0005` enables and FORCES RLS (`ENABLE` + `FORCE ROW LEVEL SECURITY`) on `ingestion_mapping_templates`, `ingestion_records`, and `ingestion_duplicate_candidates` for `app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id()`.
2. **Malicious & Spoofed File Protections (`fileParser.ts`):**
   - Never trusts file extensions alone: rejects empty files, `> 15MB` payloads, `> 25,000` rows, `> 150` columns, PE executables (`MZ`), ELF binaries, PDFs, HTML/script tags disguised as `.csv`, and non-ZIP/non-OLE2 blobs disguised as `.xlsx`/`.xls`.
3. **Storage Isolation (`objectStorage.ts`):**
   - Rejects path traversal (`..`), `\0`, leading slashes, and cross-tenant key prefixes (`assertStorageKeyBelongsToOrganization`).
   - Private local storage resides outside `/uploads` and `public/` so static asset middleware cannot leak source spreadsheets.
   - Production uses private Supabase Storage bucket `tenant-imports` (`public: false`) with signed URL TTL capped at `60–300s`.
4. **CSV Injection & PII Hygiene:**
   - Formula injection prefixes (`=`, `+`, `-`, `@`, `\t`, `\r`) are stripped from parsed string values and escaped with a leading apostrophe in CSV report exports (`escapeCsvCell`).
   - Sensitive customer fields (`customer_name`, `phone`, `alternate_phone`, `email`) are masked (`maskSensitiveValue`) in validation issue payloads, sample previews, and audit logs. Audit logs record only aggregate counts, category, storage key, and lifecycle state.

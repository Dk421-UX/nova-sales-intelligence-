# Database and data audit

## Current persistence model (confirmed)

`server/db/schema.sql` defines SQLite tables: `users`, `projects`, `project_versions`, `project_media`, `layouts`, `buildings`, `floors`, `properties`, `property_geometry`, `data_conflicts`, `imports`, `import_rows`, `draft_changes`, `audit_logs`, `enquiries`, `official_content_cache`, and `project_sources`. It enforces several foreign keys and a partial uniqueness index for active property number + phase. JSON is stored as text in many fields.

`server/db/supabase_canonical_schema.sql` supplies a PostgreSQL-like parallel schema. `supabaseSync.ts` reads Supabase into local SQLite at startup and applies writes with Supabase service credentials. The implementation labels Supabase authoritative in production, but application services query SQLite (`getDb`) and most cloud replication is asynchronous/best effort.

## Source of truth and consistency assessment

| Question | Finding |
|---|---|
| Intended production source | Supabase PostgreSQL, according to `server/index.ts` and `supabaseSync.ts`. |
| Actual request-time data source | Local SQLite for public, CRM and AI retrieval services. |
| Hydration | Paginated full-table pull into SQLite; writes are inserted/replaced in one local transaction. Core-table cleanup deletes locally absent IDs. |
| Mutation path | Local transaction/statement first; many later `syncEntityToSupabase(...).catch(() => {})` calls are not awaited. |
| Consistency guarantee | No distributed transaction, outbox, retry ledger, version check, conflict resolution or replay mechanism found. |
| Serverless durability | SQLite resides under `/tmp` in serverless mode; it is an ephemeral cache, not suitable as an authoritative write store. |

Confirmed risks: a local mutation can succeed while its cloud sync fails silently; another instance can serve a different snapshot; concurrent writes can be lost through last-write-wins upserts; full snapshot hydration is increasingly expensive; and core-table cleanup can delete local data absent from a partial/incorrect cloud snapshot. The secondary-table behavior can continue on fetch failure, producing incomplete operational history. These are architectural data-integrity risks, not proof of a past data-loss event.

## Existing data and import flow

`ExcelImportWizard.tsx` uploads a workbook to Multer memory. `excelService.parseExcelSheets` discovers worksheets; `inspectSheetStructure`, header scoring and column mapping identify data; `generateImportPreview` normalizes values and compares active properties. It creates `imports` and `import_rows` in SQLite, classifying rows as new, updated/status-change, unchanged, invalid, duplicate, conflict or missing. `applyImport` applies eligible rows in a SQLite transaction, marks the import applied, audits it, then syncs properties/import/project to Supabase. The service caps buffers at 15 MB, but Multer itself has no route-level limits/file filter; this is addressed in the security assessment.

This is a reusable ingestion nucleus, but it presently accepts Excel only and has no durable original-file record, content hash/idempotency key, job model, source/evidence model, parser sandbox, review assignment, or universal document/OCR extraction.

## Proposed tenant-aware PostgreSQL model (target, not migration instruction)

Use UUID primary keys (legacy string IDs retained in `external_id` during transition) and `organization_id uuid not null` on every tenant-owned table. Define:

- Identity: `users` (global identity), `organizations`, `organization_members` (`unique(organization_id,user_id)`), `roles`, `member_roles` or a policy/grant table.
- Core: `projects`, `properties`, `buildings`, `floors`, `layouts`, `documents`, `transactions`, `enquiries`, `customers`, `communication_consents`.
- Ingestion/evidence: `data_sources`, `import_batches`, `import_rows`, `evidence_records`, `entity_relationships`, `data_quality_issues`.
- Platform: `activity_events`, immutable `audit_logs`, `subscriptions`, `usage_records`, `background_jobs` (or queue-owned job metadata).

Relationships: an organization owns projects/customers/data sources/documents; projects own layouts/inventory; an import batch belongs to an organization and source and yields evidence records; evidence may support multiple entity attributes through an attribution table; customer/property/transaction/enquiry relationships must be explicit rather than inferred from free text.

Indexes: `(organization_id, created_at desc)` for activity/audit; unique `(organization_id, slug)` projects; partial unique active inventory identity `(organization_id, project_id, normalized_number, coalesce(phase,''))`; `(organization_id, status)` inventory; `(organization_id, external_id)` for migration; GIN indexes only after observing JSON/search workload. Every foreign key should include organization-consistency enforcement, preferably composite tenant keys or triggers where a child may otherwise reference another tenant’s parent.

## Isolation and migration approach

Enable PostgreSQL RLS on all tenant-owned tables. Policies should compare `organization_id` to a signed, server-validated request claim; service-role access belongs only to trusted backend jobs and must set an explicit tenant context. RLS is defense in depth—not a replacement for API authorization. The application should authenticate user identity, resolve active membership, authorize capability and pass tenant context to every repository query.

Safest migration: inventory schemas/data; create an initial NOVA organization; backfill organization IDs in a transaction in a staging copy; introduce tenant-aware repositories and dual-read verification; route production reads directly to PostgreSQL; replace async mirror writes with transactional PostgreSQL writes plus an outbox; then retire SQLite production persistence only after reconciliation and backup validation. Do not add all proposed tables at once.

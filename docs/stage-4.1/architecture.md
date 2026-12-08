# Stage 4.1 — Universal Real Estate Data Ingestion Engine Architecture

**Stage:** Stage 4.1 — Universal Real Estate Data Ingestion Engine  
**Architecture Style:** Modular Monolith inside existing Express 5 / TypeScript / PostgreSQL + SQLite application  
**Tenant Boundary:** Server-derived `TenantContext` + PostgreSQL Row-Level Security (`0004` + `0005`)

---

## 1. End-to-End Processing Pipeline

1. **Authenticated Upload & Content Verification (`ingestionApi.ts` -> `fileParser.ts`):**
   - Validates `imports:apply` RBAC permission via `resolveTenantContext`.
   - Enforces file size limit (`15MB`), allowed extensions (`.xlsx`, `.xls`, `.csv`), magic-byte container signatures (`PK` ZIP for `.xlsx`, `OLE2` for `.xls`, non-binary/non-HTML checks for `.csv`), BOM/encoding detection (`utf-8`, `utf-8-bom`, `utf-16le`, `utf-16be`, `latin1`), CSV delimiter inference (`,`, `;`, `\t`, `|`), and bounded row/column limits (`25,000` rows, `150` columns).
2. **Private Tenant Object Storage (`server/services/storage/objectStorage.ts`):**
   - Stores immutable original files privately under `org/{organizationId}/imports/{importId}/source/{sanitizedFilename}` using Supabase Storage (`tenant-imports` private bucket when configured outside test mode) or isolated `private_object_storage/` outside public static routes in local dev/test.
3. **Dataset Classification (`server/services/ingestion/classifier.ts`):**
   - Deterministic scoring engine evaluating headers + sample value patterns across 10 real-estate categories (`CUSTOMERS`, `CUSTOMER_CONTACTS`, `PROJECTS`, `PROPERTIES`, `BUILDINGS`, `FLOORS`, `INVENTORY`, `PURCHASE_RECORDS`, `ENQUIRIES`, `OTHER_UNKNOWN`).
   - Flags uncertain classifications (`confidence < 0.55` or narrow margin) into `NEEDS_ATTENTION` rather than guessing target mutations.
4. **Intelligent Column Mapping (`server/services/ingestion/mapper.ts`):**
   - Applies in priority order: manual overrides -> saved organization templates -> normalized header synonym matching + sample value-type reinforcement.
   - Detects ambiguous mappings and missing required fields while preserving original headers.
5. **Normalization, Profiling & Schema Validation (`normalizer.ts`, `profilerAndValidator.ts`):**
   - Separates `raw_data` from `normalized_data` (`normalizePhoneField`, `normalizeEmailField`, `normalizeCurrencyField`, `normalizeDateField`, `normalizeNumberField`, `normalizeBooleanField`, `normalizeStatusField`, `normalizeFacingField`).
   - Classifies rows (`VALID`, `WARNING`, `INVALID`, `NEEDS_REVIEW`) with masked error values (`maskSensitiveValue`), column completeness, unique counts, and IQR numeric outlier detection.
6. **Deterministic Duplicate Candidate Detection (`duplicateDetector.ts`):**
   - Flags `EXACT_DUPLICATE`, `PROBABLE_DUPLICATE`, and `POSSIBLE_MATCH` across in-file records and existing organization DB rows using hashed normalized signals without auto-merging identities (prepared for Stage 4.3).
7. **Transaction-Safe Execution, Lifecycle Tracking & Recovery (`ingestionRepository.ts`, `orchestrator.ts`):**
   - Supports lifecycle `UPLOADED -> ANALYZING -> READY_FOR_REVIEW / NEEDS_ATTENTION -> APPROVED -> PROCESSING -> COMPLETED | PARTIALLY_COMPLETED | FAILED | CANCELLED`.
   - Routes approved entities safely into `projects`, `buildings`, `floors`, `properties`, `enquiries`, or curated `ingestion_records` within RLS-enforced transactions (`SAVEPOINT` per row in PostgreSQL so individual failures transition cleanly to `PARTIALLY_COMPLETED`/`FAILED` and support `/retry`).

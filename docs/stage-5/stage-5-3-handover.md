# VIYAAN AI — STAGE 5.3 HANDOVER REPORT
## Customer 360 & Relationship Intelligence

- **Branch:** `stage-2-foundation-stabilization`
- **Starting Checkpoint:** `9a8d7d1` (Stage 5.2)
- **PostgreSQL Migration Added:** `server/db/postgres/migrations/0014_stage53_customer_360_intelligence.sql` (`0001`–`0014`)
- **SQLite Migration Added:** Migration `021_stage53_customer_360_intelligence` (`001`–`021`)
- **Development Expenditure:** **₹0** (deterministic domain services, reused PostgreSQL/SQLite tables, zero paid AI or messaging activated)

---

## A. Executive Summary
Stage 5.3 completes a reusable, tenant-isolated **Customer 360 & Relationship Intelligence** foundation built directly on top of Stages 4.2, 4.3, 4.4, and 5.2 with **zero duplicate customer, entity-resolution, lifecycle, consent, or communication tables**.
- Reused `customer_aliases` (extended safely with `source_system` and `verification_status`) for multiple source-system identifiers rather than creating a redundant identity table.
- Added `customer_preferences` (PostgreSQL RLS `ENABLE` + `FORCE`, SQLite parity) for explicitly recorded customer preferences — zero fabricated intent.
- Implemented `server/services/customer/customer360Intelligence.ts` separating **Profile Completeness** (documented weighted formula) from **Data Trust** (`VERIFIED`, `SOURCE_BACKED`, `NORMALIZED`, `CONFLICTING`, `UNKNOWN`), projecting a paginated **Unified Relationship Timeline** across modules without duplicating storage, distinguishing `NO_RECORDED_INTERACTION` vs `NO_RECENT_INTERACTION` vs `CONFIRMED_INACTIVITY`, and generating strictly evidence-backed deterministic **Relationship Insights**.
- Added explicit `consentSummary` to segment previews so CRM segments are never conflated with marketing-eligible audiences.
- Upgraded `CustomerMasterWorkspace.tsx` with Edit/Archive/Restore controls, Profile Reliability & Trust, Communication Consents, Recorded Preferences, Source Identifiers, Relationship Insights, Unified Timeline, and `loadEpochRef` org-switch protection.

---

## B. Architecture & Database Changes
- **PostgreSQL (`0014_stage53_customer_360_intelligence.sql`):**
  - Extended `customer_aliases` with `source_system TEXT` and `verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED'` (`CHECK` constraint).
  - Created `customer_preferences` (`UNIQUE (organization_id, customer_id)`) with `ENABLE` + `FORCE ROW LEVEL SECURITY` and `SELECT, INSERT, UPDATE, DELETE` grants to `nova_app` and `nova_worker`.
- **SQLite (`021_stage53_customer_360_intelligence`):** Matching idempotent column extensions and `customer_preferences` table.
- **Preserved Historical Migrations:** `0001`–`0013` untouched and checksum-verified.

---

## C. Backend & API Changes
- `server/services/customer/customer360Intelligence.ts` (NEW): Pure, testable domain service (`computeCustomerDataReliability`, `buildUnifiedRelationshipTimeline`, `classifyInactivityState`, `buildRelationshipInsights`).
- `server/repositories/customerRepository.ts`: Upgraded `getCustomer360(ctx, customerId, timelinePagination)` to aggregate preferences, consents, communications, enquiries, reliability, timeline, inactivity state, and insights; added `addSourceIdentifier` and `upsertCustomerPreferences` with audit logging.
- `server/routes/customerApi.ts`: Added `timelineOffset`/`timelineLimit` query params on `GET /:customerId`, plus `POST /:customerId/identifiers` and `PUT /:customerId/preferences` (`properties:write`, Zod `.strict()`).
- `server/repositories/retentionRepository.ts`: Added `consentSummary` (`optedIn`, `optedOut`, `unspecified`, explicit non-marketing notice) to `previewSegment`.

---

## D. Frontend Changes
- `src/services/api.ts`: Widened `getCustomer360` return type and added `addCustomerSourceIdentifier` + `upsertCustomerPreferences`.
- `src/components/CRM/CustomerMasterWorkspace.tsx`: Added `loadEpochRef` org-switch stale-state protection, inline Edit/Archive/Restore customer controls, Profile Reliability & Trust card, Communication Consents display, Recorded Preferences form, Source Identifiers manager, Evidence-Backed Relationship Insights, and Unified Relationship Timeline.

---

## E. Security & NOVA Pilot Integrity
- **Security:** All new endpoints enforce `authenticateToken` + `withSaasTenant` + RBAC + Zod `.strict()`. Cross-tenant reads and writes on Customer 360, source identifiers, and preferences return `404`/`403` and are blocked at the PostgreSQL engine level by `FORCE ROW LEVEL SECURITY` under restricted `nova_app`.
- **NOVA Pilot Data Integrity (Verified on `nova_explorer.db`):**
  - `12` projects, `287` active properties, `19` historical imports, and owner `admin@novalifespace.in` preserved completely intact.
  - **Honest Limitation:** Local `nova_explorer.db` contains `0` historical NOVA customers and `0` historical NOVA purchases (`Nova Available List 18.7.26 (1).xlsx` is an inventory workbook). Zero fake NOVA customers were created. To validate NOVA Customer 360 against real historical customers, NOVA must supply authorized customer master and purchase/registration spreadsheets for ingestion via Stage 5.2.

---

## F. Verification Results
- **TypeScript + Vite Build (`npm run build`):** **PASS** (`0` errors).
- **Automated Suite (`npm test`, 28 groups incl. `tests/stage53Customer360Tests.ts`):** **349 PASSED, 0 FAILED**.
- **PostgreSQL (`0001`–`0014`, `postgres:verify`, `test:postgres` incl. `stage53PgTests.ts` under `nova_app`, `test:rls`):** **PASS** (all checksums match, `0` leftover test rows).
- **Live Headless Chrome E2E (`360, 390, 430, 768, 1024, 1280, 1440 px`):** **34 PASSED, 0 FAILED** (`0` overflow, `0` runtime exceptions).

---

## G. Evidence-Based Completion Dashboard

| Area | Completion | Basis |
|---|---:|---|
| **Stage 5.3 overall** | **92%** | Full universal Customer 360 & Relationship Intelligence implemented & verified; real NOVA historical customer data remains externally gated |
| Customer identity | **94%** | Master identity, contacts, extended `customer_aliases` multi-source IDs, normalization, and non-destructive merge history |
| Entity resolution | **90%** | Blocking buckets, Levenshtein/Jaccard signals, conflicts, human review, transactional merge & remediation verified |
| Customer 360 | **94%** | Unified profile aggregating identity, purchases, enquiries, consents, preferences, reliability, timeline & insights |
| Data provenance | **90%** | `source_provenance` + attribute-level trust indicators (`VERIFIED`/`SOURCE_BACKED`/`NORMALIZED`/`CONFLICTING`/`UNKNOWN`) |
| Relationship timeline | **92%** | Deterministic paginated cross-module projection handling missing timestamps safely without duplicating storage |
| Lifecycle intelligence | **92%** | Configurable universal/real-estate stages + explicit `NO_RECORDED_INTERACTION` / `NO_RECENT_INTERACTION` / `CONFIRMED_INACTIVITY` |
| Customer segmentation | **90%** | Allowlisted AND/OR rule evaluation, live preview, tenant-scoped members, and explicit `consentSummary` |
| Relationship intelligence | **92%** | 9 deterministic evidence-backed insight types with source references & basic next-best-action hints (zero fabricated intent) |
| Backend | **94%** | Dual PG RLS + SQLite parity across repositories, domain services, and Zod-validated routes |
| Frontend | **90%** | Customer 360 edit/archive/restore, preferences, source IDs, reliability, timeline & insights wired in `CustomerMasterWorkspace.tsx` |
| Database | **96%** | PostgreSQL `0001`–`0014` (`FORCE RLS` + `nova_app`/`nova_worker`) and SQLite `001`–`021` verified idempotent |
| Security | **95%** | Server-derived `TenantContext`, PG RLS penetration tests, cross-tenant rejection tests, consent/opt-out preservation |
| Integration | **90%** | Connected across Customers, Purchases, Quality, Retention, Communications, and Stage 5.2 Data Intelligence |
| Automated testing | **96%** | `349/349` unit/API tests, full `test:postgres` + `test:rls`, and `34/34` Chrome 7-viewport E2E |
| NOVA pilot validation | **60%** | Real-estate schema/preferences ready & NOVA inventory (`12`/`287`) preserved; **blocked by missing real NOVA customer/purchase spreadsheets** |

---

## H. Stage 5.4 Readiness (Real-Estate Plot Matching & Next-Best-Action Intelligence)
Stage 5.4 can safely reuse:
- Authoritative `projects` + `properties` (`NOVA Plot Explorer`) — zero second inventory database.
- `customer_preferences` (`preferred_cities`, `budget_min`/`budget_max`, `preferred_area_min_sqft`/`preferred_area_max_sqft`, `preferred_facing`).
- `customerRepository.getCustomer360`, `customer_purchases`, `enquiries`, `customer_comm_consents`, and `business_opportunities`.
- Remaining external prerequisite for live NOVA pilot validation: authorized NOVA historical customer and purchase spreadsheets.

# Stage 4.3 — Data Cleaning, Entity Resolution, Conflict Detection & Viyaan AI SaaS Handover

**Branch:** `stage-2-foundation-stabilization`  
**Previous Checkpoint:** `6ec7f1e` (Stage 4.2)  
**Platform Provider Identity:** `Viyaan AI` (using official asset `public/viyaan-ai-logo.png`)  
**Configurable Working Product Identity:** `Universal Data Intelligence Platform`  
**First Real-Estate Pilot Organization:** `NOVA Life Space` (`nova`)

---

## 1. What Was Implemented

1. **Database Migrations (PostgreSQL RLS + SQLite Parity):**
   - `server/db/postgres/migrations/0007_stage43_data_quality_entity_resolution.sql` (additive only; historical `0001`–`0006` untouched):
     - Extends `customers` with `merged_into_customer_id`, `normalized_name`, `quality_score`, and allows `customer_status = 'MERGED'`.
     - Creates 6 RLS-protected (`ENABLE` + `FORCE ROW LEVEL SECURITY`) tables granted to `nova_app` and `nova_worker`: `organization_cleaning_rules`, `data_quality_issues`, `entity_match_candidates`, `field_conflicts`, `entity_merge_history`, and `customer_aliases`.
   - `server/db/migrations.ts` Migration `12` (`012_stage43_data_quality_entity_resolution`) for local SQLite parity.
2. **Reusable Regional Data Cleaning Engine (`server/services/quality/dataCleaningEngine.ts`):**
   - Configurable regional preferences per company (`defaultCountryCode`, `phoneDialCode`, `defaultCurrency`, `dateFormat` `DMY`/`MDY`/`YMD`, and matching thresholds).
   - Non-destructive standardization preserving raw and normalized values separately, rule tracking, and structured `MISSING` / `INVALID` / `SUSPICIOUS` issue detection (names, phones, emails, disposable domains, addresses, dates, currency amounts).
3. **Explainable Entity Resolution & Conflict Detection (`server/services/quality/entityResolutionEngine.ts`):**
   - Candidate blocking buckets (normalized phone, normalized email, external customer code, purchase reference, normalized name prefix + city) to avoid quadratic full-table pairwise comparisons.
   - Transparent additive heuristic scoring (0–100; explicitly NOT claimed as statistically calibrated probabilities) classifying pairs into `EXACT`, `STRONG_PROBABLE`, `POSSIBLE`, and `UNCERTAIN`.
   - Safety guard: shared phone numbers with different customer names are explicitly flagged as a `customer_name` conflict and downgraded from `EXACT` so shared family/office phones are never blindly merged.
   - Detects field-level conflicts (`customer_name`, `phone`, `email`, `city`, `customer_status`) with original + standardized values and source references.
4. **Transactional Customer Merge & Controlled Remediation (`server/repositories/qualityRepository.ts` & `server/routes/qualityApi.ts`):**
   - Mounted at `/api/crm/quality` and `/crm/quality` behind `authenticateToken` + `withSaasTenant(permission)` (`org:read`, `properties:write`, `org:manage`).
   - Full review workflow: `DETECTED` → `PENDING_REVIEW` → `APPROVED` / `REJECTED` / `DEFERRED` → `MERGED` / `CLOSED`.
   - Transactional merge (`POST /api/crm/quality/merges`) with deterministic `FOR UPDATE` row locking in PostgreSQL, idempotency keys, full `snapshot_before`, reassignment of contacts, purchases, and provenance, preservation of `customer_aliases`, and audit logging.
   - Controlled merge remediation (`POST /api/crm/quality/merges/:mergeId/remediate`) restoring the merged profile and moving originally reassigned contacts, purchases, and provenance back cleanly.
   - Integrated into Customer 360 (`customerRepository.getCustomer360` now returns `aliases`, `mergeHistory`, and `qualityIssues`).
5. **Viyaan AI Branding & Business-Friendly SaaS Experience:**
   - Integrated official `/viyaan-ai-logo.png` across `index.html`, `SaasLandingView.tsx`, `SaasAuthOnboardingView.tsx`, and the company workspace attribution badge in `CrmDashboardView.tsx`.
   - Replaced technical vocabulary in public/workspace UI with clear business terminology (`Company Workspace`, `Record Quality`, `Customer Directory`, `Information Conflicts`, `Record History`, `Team Access`, `Company Settings`).
   - Built `src/components/CRM/RecordQualityWorkspace.tsx` (Overview + Regional Formatting Preferences, Duplicate Customers side-by-side review + merge confirmation modal, Information Conflicts, Record Issues, Merge History & Restore Merge).
   - Preserved NOVA Life Space storefront, CAD layouts, Plot/Apartment Explorer, and AskNovaAI.

---

## 2. Verification Summary

- `npm run build` (`tsc && vite build`): **PASS** (exit 0).
- `npm test` (`tests/runAllTests.ts` including Test Group 20 `tests/stage43QualityTests.ts`): **PASS** (exit 0).
- `npm run postgres:migrate` / `postgres:status` / `postgres:verify`: **PASS** (`0001`–`0007` all `applied: true, checksumMatches: true`).
- `npm run test:postgres` (including `tests/postgres/stage43PgTests.ts` under restricted `nova_app` role): **PASS** (exit 0).
- `npm run test:rls`: **PASS** (exit 0).
- Cleanliness check (`psql` on `nova-stage34-postgres-test`): `0` leftover rows across all checked tables.

---

## 3. Honest Completion Breakdown & Production Readiness

| Area | Local Completion | Status |
|---|---|---|
| **Backend** | **92%** | Data cleaning, entity resolution, conflict detection, transactional merge, remediation, and APIs implemented & verified. |
| **Database** | **95%** | Migration `0007` (RLS + `FORCE RLS` + grants) & SQLite Migration `12` verified locally. |
| **Frontend** | **88%** | Viyaan AI branding, business-friendly UI, Record Quality Workspace, and Customer 360 merge/alias views built cleanly. Automated browser E2E tests not yet executed. |
| **Integration** | **92%** | Full HTTP end-to-end tests passing on both SQLite and PostgreSQL 16. |
| **Security** | **92%** | RLS, restricted `nova_app` role, cross-company `403`, `VIEWER` merge `403`, idempotent/locked merges, and audit logs verified locally. |
| **Testing** | **88%** | Automated unit, HTTP integration, and PostgreSQL RLS suites passing; headless browser E2E pending. |
| **Overall Stage 4.3** | **91% (Local Verified)** | **Production deployment remains blocked** on external prerequisites (live Supabase read-only catalog discovery, SMTP email delivery, and private Supabase Storage bucket configuration). |

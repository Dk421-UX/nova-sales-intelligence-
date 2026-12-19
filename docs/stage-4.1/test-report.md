# Stage 4.1 — Verification & Test Report

**Test Date:** 2026-12-08  
**Environment Verified:** Local SQLite (`NODE_ENV=test`) + Isolated PostgreSQL (`nova-stage34-postgres-test` on `127.0.0.1:5433`, DB `nova_stage34_test`, restricted `nova_app` role active during HTTP tests)

---

## Executed Command Results

| Suite / Command | Scope Covered | Result |
|---|---|---|
| `npm run build` | `tsc` + Vite production build (`1815 modules transformed`) | **PASS** (exit 0) |
| `npm test` (`tests/runAllTests.ts`) | Test Groups 0–18 including 30 new Stage 4.1 unit, storage security, malicious file rejection, normalizer, classification, duplicate, template, idempotence, reanalysis, and UI contract assertions | **PASS — 135 PASSED, 0 FAILED** |
| `npm run postgres:status` | Migrations `0001`–`0005` on `nova_stage34_test` | **PASS** — all 5 `applied = true`, `checksumMatches = true` |
| `npm run postgres:verify` | Historical SQL migration SHA-256 verification (`0001`–`0005`) | **PASS** (`PostgreSQL migration verification passed.`) |
| `npm run test:postgres` (`tests/postgres/run.ts`) | Infrastructure, Stage 3.5, Stage 3.6, Stage 3.7, Stage 3.8 migration suite, and **Stage 4.1 multi-tenant HTTP + RLS ingestion suite** | **PASS** (exit 0) |
| `npm run test:rls` (`tests/postgres/runRls.ts`) | Stage 3.7 RLS penetration verification | **PASS** (exit 0) |
| `psql` cleanliness check (`nova_stage34_test`) | Synthetic teardown check | **PASS** — `orgs: 0, projects: 0, properties: 0, imports: 0, ing_records: 0` |

---

## Scenario Matrix Verified

1. Standard multi-sheet `.xlsx` customer & purchase workbooks
2. Unfamiliar column headers + reusable organization mapping templates (`ingestion_mapping_templates`)
3. Real-estate `PROPERTIES` / `PROJECTS` datasets + core table persistence
4. UTF-8 BOM CSV with semicolon `;` delimiter auto-detection
5. Missing required fields, invalid dates (`99/99/2026`), negative amounts, invalid emails/phones, INR/Lakhs currency parsing
6. Probable duplicate phone detection (`PROBABLE_DUPLICATE`) preserved without unsafe auto-merging
7. Conflicting / missing project dependency triggering clean `FAILED` state followed by project creation & `/retry` recovery to `COMPLETED`
8. Empty 0-byte upload, `>15MB` payload, `MZ` executable spoofed as `.xlsx`, HTML/script spoofed as `.csv`, directory traversal & cross-tenant storage keys rejected
9. Repeated source file upload SHA-256 detection + idempotent `/approve` replay (`idempotentReplay: true`)
10. Two-organization PostgreSQL RLS + HTTP isolation (`Org A` vs `Org B` + `VIEWER` HTTP `403` denial under `nova_app` role)

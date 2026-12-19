# VIYAAN AI — Stage 6.7 Testing & Verification Report

**Stage:** 6.7 — Final Business Capability, Customer Intelligence, Campaign Studio, Plot Management & Administration  
**Branch:** `stage-2-foundation-stabilization`  
**Starting Checkpoint:** `ba7c210`

---

## 1. Test Execution Summary (Actual Current-Session Results)

| Suite / Gate | Command / Script | Result | Notes |
|---|---|---|---|
| **TypeScript + Vite Production Build** | `npm run build` | **PASSED** (`0` TS errors, `0` Vite warnings, `2.40s`) | Main bundle `499.86 kB` (`141.47 kB` gzip) |
| **Full Automated Backend & Integration Suite (34 Groups)** | `npm test` | **496 PASSED, 0 FAILED** | Includes all 458 prior regression tests + **38 new Stage 6.7 unit/integration/security tests** (Test Group 34) |
| **Live Headless Chrome E2E & 7-Viewport Acceptance** | `chrome_e2e_s66.mjs` (isolated temp DB copy) | **33 PASSED, 0 FAILED** | `0` uncaught Chrome runtime errors; `0px` overflow at `360, 390, 430, 768, 1024, 1366, 1440px` |
| **SQLite Live DB Integrity** | `check_sqlite_s57.ts` | **PASSED** | Migration `026` applied; `12` NOVA projects, `287` active properties, `0` customers untouched |
| **Protected Stage 5.2 Files (4 files)** | `Get-FileHash -Algorithm SHA256` | **PASSED** | All 4 SHA-256 byte-identical and unstaged |
| **Live PostgreSQL + RLS Container Tests** | `test:postgres`, `test:rls` | **SKIPPED / BLOCKED** | Docker Desktop Linux engine stopped (`open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified`). SQLite tests are NOT substituted for PG/RLS proof. |
| **Official Live External Provider Sends (Stages 2–7)** | Meta WhatsApp / Email / SMS DLT / Telegram | **NOT EXECUTED / BLOCKED** | Zero live credentials provisioned; zero unauthorized external sends executed. |

---

## 2. Stage 6.7 Dedicated Coverage (`tests/stage67Tests.ts` — 38 Assertions, 38 Passed)
- **Purchase-Date Parser (6 assertions):** Excel serial `45458 → 2024-06-15`, Indian `24/06/2026`, month/year-only `Jun 2024` & `06/2024` preserving `precision='MONTH'` without inventing day `01`, ambiguous `03/04/2025` flagged `isAmbiguous=true`, `N/A` remaining `UNKNOWN`.
- **Configurable Cohorts (3 assertions):** `LATEST_PURCHASE` vs `FIRST_PURCHASE` transparency across multi-purchase customer (`p1` 2021 vs `p2` 2026), undated purchase remaining `UNCLASSIFIED_DATE_UNKNOWN`.
- **Explainable Relationship Priority (2 assertions):** 5-year historical repeat buyer receives `HIGH` priority independently of purchase recency; missing data yields `INSUFFICIENT_DATA` with `missingEvidence` (no fabricated wealth/scores).
- **Plot Polygon Geometry Validator (4 assertions):** Adjacent shared-border polygon allowed, overlapping sibling polygon rejected identifying `P-1`, out-of-bounds rejected, self-intersecting bowtie rejected.
- **Campaign Intelligence & Bounded Journeys (6 assertions):** Grounded strategy plan without fake conversion claims; individualized customer draft citing verified facts; bounded journey Step 1, `minHoursBetweenMessages` frequency cap (`WAIT_FREQUENCY_CAP`), immediate `EXIT_OPT_OUT`, and `EXIT_REPLIED` human handoff.
- **Full Repository & Security Integration (17 assertions):** Month-precision purchase persistence, enriched Customer 360 (`purchaseCohort` + `relationshipPriority`), customer intelligence summary metrics, rival-org tenant isolation, 4-channel (`SMS_DLT`) Campaign Studio parity, per-customer strategy generation & human-edited draft override, persisted journey enrollment & tick, layout calibration `unitsPerPixel = 0.2`, server-side overlap rejection on `savePropertyGeometry`, `restoreProperty`, `safeDeleteProperty` blocking purchased plot with `409 DEPENDENT_RECORDS_EXIST` while allowing confirmed deletion of unreferenced plot, transactional `rollbackLayoutVersion`, bulk admin preview/conflict separation & recovery checkpoint persistence, and zero QA leakage into NOVA org.

---

## 3. Defects Discovered & Fixed During Testing
1. `CommChannelType` in `channelAdapters.ts` needed `SMS_DLT` and `TELEGRAM_BOT` added to achieve full 4-channel parity with Campaign Studio and Stage 5.6 Execution Engine — **Fixed**.
2. Duplicate `TenantDomainError` import in `propertyService.ts` and `auditRepository.recordAuditLog` method naming in `campaignIntelligenceRepository.ts` / `adminBulkService.ts` caught by `tsc` — **Fixed**.
3. Main `index` bundle briefly crossed `500.08 kB` after adding Stage 6.7 API client helpers — trimmed concise helper signatures to bring `dist/assets/index-*.js` back down to `499.86 kB` (`0` Vite warnings) — **Fixed**.

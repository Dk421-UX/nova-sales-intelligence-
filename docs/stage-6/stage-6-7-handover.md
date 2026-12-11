# VIYAAN AI — Stage 6.7 Engineering Handover

**Stage:** 6.7 — Final Business Capability, Customer Intelligence, Advanced Campaign Studio, Official Communication, Plot Management & Administration  
**Branch:** `stage-2-foundation-stabilization`  
**Starting Checkpoint:** `ba7c210`  
**Product Identity:** VIYAAN AI — *Intelligence Beyond the Human Mind.*  
**First Tenant:** NOVA Life Space  

---

## 1. Architecture & Codebase Additions

### Additive Database Migrations (Historical Migrations `0001–0019` Untouched)
- **SQLite:** Migration `026_stage67_intelligence_campaigns_plots` in `server/db/migrations.ts`
- **PostgreSQL:** `server/db/postgres/migrations/0020_stage67_intelligence_campaigns_plots.sql` (full `ENABLE + FORCE ROW LEVEL SECURITY` policies & least-privilege grants to `nova_app` and `nova_worker`)
- **Schema Additions:**
  - `customer_purchases`: `purchase_date_raw`, `purchase_date_precision`, `purchase_year`, `purchase_month`
  - `layouts`: `calibration_json`
  - New tenant-isolated tables: `org_customer_intelligence_config`, `campaign_customer_strategies`, `campaign_journeys`, `campaign_journey_enrollments`, `admin_bulk_checkpoints`

### New Backend Services & Repositories
- `server/services/customer/purchaseAndCohortEngine.ts` — Deterministic purchase-date parser (Excel serial, ISO, Indian, month/year-only without inventing day `01`, ambiguity flag), configurable purchase-recency cohorts, and strictly separate explainable relationship-priority scoring.
- `server/services/campaigns/campaignIntelligenceEngine.ts` — Campaign Strategy Engine, individualized customer strategy & explainable draft generator, and bounded multi-step Journey state machine (`maxMessagesPerCustomer`, `minHoursBetweenMessages`, immediate `EXIT_OPT_OUT`, `EXIT_REPLIED`, `ESCALATE_HUMAN`).
- `server/repositories/campaignIntelligenceRepository.ts` — Dual SQLite/PostgreSQL tenant-scoped persistence for campaign strategies, per-customer drafts/human edits, and bounded journeys.
- `server/services/plotGeometryValidator.ts` — Server-side polygon validator (vertex integrity, non-degenerate area, canvas bounds, self-intersection check, sibling overlap detection).
- `server/services/adminBulkService.ts` — Pre-flight bulk preview, conflict detection, recovery snapshot checkpoints (`admin_bulk_checkpoints`), and transactional execution.

### Extended Existing Modules
- `server/repositories/customerRepository.ts` & `server/routes/customerApi.ts` — Purchase-date precision persistence, `/intelligence/config`, `/intelligence/summary`, `/intelligence/parse-date`, and enriched Customer 360 (`purchaseCohort` + `relationshipPriority`).
- `server/services/campaigns/campaignStudioEngine.ts`, `server/services/communications/channelAdapters.ts`, `server/routes/campaignStudioApi.ts` — 4-channel parity (`WHATSAPP_OFFICIAL`, `EMAIL_SMTP`, `SMS_DLT`, `TELEGRAM_BOT`), strategy/personalization/journey endpoints.
- `server/services/propertyService.ts` & `server/routes/crmApi.ts` — Server-side geometry validation in `savePropertyGeometry`, `restoreProperty`, `safeDeleteProperty` (`409 DEPENDENT_RECORDS_EXIST`), `saveLayoutCalibration`, `rollbackLayoutVersion`, and bulk admin endpoints.
- `src/components/CRM/LayoutMapperTool.tsx` — Raster PNG + SVG layout canvas, custom polygon + rectangle mode, ARIA dialog + Escape dismissal, server validation alerts.
- `src/components/CRM/CustomersHubWorkspace.tsx` & `src/components/CRM/CustomerMasterWorkspace.tsx` — Live Customer Intelligence Cohort & Priority KPI strip + Customer 360 Purchase Cohort & Explainable Relationship Priority card.
- `src/services/api.ts` — Typed client methods for all Stage 6.7 APIs.
- `tests/stage67Tests.ts` & `tests/runAllTests.ts` — Test Group 34 (38 automated assertions).

---

## 2. Complete Stage 6.7 Documentation Set
1. `docs/stage-6/stage-6-7-audit.md`
2. `docs/stage-6/stage-6-7-campaign-competitive-analysis.md`
3. `docs/stage-6/stage-6-7-official-communication-setup.md`
4. `docs/stage-6/stage-6-7-plot-layout-management.md`
5. `docs/stage-6/stage-6-7-administration-and-recovery.md`
6. `docs/stage-6/stage-6-7-testing-report.md`
7. `docs/stage-6/stage-6-7-handover.md`
8. `docs/stage-6/stage-6-7-final-acceptance-report.md`
9. `docs/stage-6/stage-6-7-execution-log.md`

---

## 3. Protected Files & Database Safety
- All 4 Stage 5.2 protected files verified SHA-256 byte-identical and unstaged.
- Live `nova_explorer.db` preserved (`12` projects, `287` active properties, `0` customers; zero synthetic data injected).
- Zero real external communications sent.

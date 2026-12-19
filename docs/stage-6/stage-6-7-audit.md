# VIYAAN AI — Stage 6.7 Phase A Audit Report
## Complete Repository, Architecture & NOVA Business-Data Audit

**Stage:** 6.7 — Phase A (Read-Only Audit)  
**Branch:** `stage-2-foundation-stabilization`  
**Verified Starting Checkpoint:** `ba7c210` (`stage-6.6: finalize accessibility, graceful shutdown, health telemetry, env docs, and local operational acceptance`)  
**Product Identity:** VIYAAN AI — *Intelligence Beyond the Human Mind.*  
**First Real-World Tenant:** NOVA Life Space  

---

## 1. Repository & Database Baseline Verification

### 1.1 Git & Protected-File Integrity
- **Active Branch:** `stage-2-foundation-stabilization`
- **Current HEAD:** `ba7c210`
- **4 Protected Stage 5.2 Files (Verified Untouched, Unstaged, SHA-256 Byte-Identical):**
  - `server/repositories/dataIntelligenceRepository.ts` — `C2707F666A139D499E30B22700D5675F0275EC4234E5B0A7344915B47AE2C2A8`
  - `server/routes/dataIntelligenceApi.ts` — `6E589BB1E8A62E31B648CD446D1E466F3B62EB91B40ACA8A15B4E358496E9E8B`
  - `server/services/ingestion/dataQualityAndReconciliation.ts` — `5CF48FFF9A4FAF2EF92AC4494AF7A382DC6C1410DFCDA8630E562AB0C113B3EF`
  - `src/components/CRM/DataIntelligenceHubPanel.tsx` — `7E38DF0EA2F94B8234BD84C06D87AC5801D7DBDD75194C46DA38586CA4D58CE0`
- **Untracked Local Runtime Folder Preserved:** `private_object_storage/`
- **PostgreSQL Migrations (`0001–0019`):** All 19 historical migrations intact and unmodified.

### 1.2 Live Local SQLite Database (`nova_explorer.db`)
Verified read-only via `check_sqlite_s57.ts`:
- **Latest SQLite Migrations:** `025_stage57_org_intelligence_config`, `024_stage56_communication_execution`, `023_stage55_intelligent_campaign_studio`
- **NOVA Projects:** `12`
- **NOVA Active Properties:** `287`
- **NOVA Customers:** `0`

### 1.3 Environment Variables Currently Present in `.env` (Names Only — Zero Secret Values)
`PORT`, `NODE_ENV`, `JWT_SECRET`, `JWT_EXPIRES_IN`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`, `GROQ_API_KEY`, `GROQ_API_URL`, `GROQ_MODEL`, `NOVA_OFFICIAL_WEBSITE_URL`.

> **Missing Credentials/Keys Observed:** `COMM_CREDENTIAL_MASTER_KEY` is not set in `.env` (local runtime uses an ephemeral dev key). No Meta WhatsApp, Email provider, India DLT SMS, or Telegram Bot credentials are provisioned in `.env` or org vault, and no public HTTPS webhook URL is configured.

---

## 2. Actual Available NOVA Source Files vs. Missing Business Assets

### 2.1 Spreadsheets Found on Disk (Inventory Only)
| File | Contents Inspected | Customer Master / Purchase Data? |
|---|---|---|
| `Nova Available List 18.7.26 (1).xlsx` | 11 project inventory sheets (`NOVA DIYA GARDENS`, `Nova Edens`, `NOVA AARDHIYA NAGAR`, `NOVA TEJAS`, `NOVA CITY`, `NOVA HI - TECH`, `KNT`, `NOVA VASANTHAM AVENUE`, `NOVA NCR`, `NOVA RAMALA`, `VR SQUARE`) | **No** — availability inventory only |
| `STOCK & AVAILABILITY 24-06-2026.xlsx` *(and duplicate space-named copy)* | 15 project sheets + `IMPORT FORMAT GUIDE` (`Plot No`/`Flat No`, `Area`, `Facing`, `Status`, `Saleable Area`, `UDS`; sheet `Nova Edens` has a `Names` column and `KNT- 3` has `Reg By`) | **No** — no customer master, no phones/emails, no registration/purchase dates, no purchase amounts |

### 2.2 Project Layout Drawings & Brochures Found on Disk
- **PDF Sources (6 files in project root):**
  - `Layout Scheme Plan - Option 03.pdf`
  - `SUB-DIVISION PLAN-Model.ALL (10).pdf`
  - `VASANTHAM AVENUE - FLOOR PLAN(1) (2).pdf`
  - `All Projects Brochure CTC 2026 (1).pdf`
  - `Nova brochure final_revised comp.pdf`
  - `03ab9e89-e3fc-4d1a-8758-6a433ea19633.pdf`
- **Rendered High-Resolution Layout PNGs (`public/layouts/`, 5 real assets):**
  - `kng_pudur_option_03_layout.png` (4.20 MB)
  - `nova_diya_gardens_layout.png` (1.00 MB)
  - `proj_nova_edens_layout_1787283289969.png` (952 KB)
  - `vasantham_avenue_floor_plan.png` (874 KB)
  - `nova_ncr_subdivision_layout.png` (226 KB)
- **Missing Layout Sources:** **0 CAD / DWG / DXF vector files** exist in the repository. Only raster PNGs and PDF drawings exist, meaning NOVA plot layouts must use controlled manual raster/PDF calibration & polygon validation (never invented survey coordinates), and layouts without verified polygon mappings must remain marked as awaiting source calibration.

### 2.3 Missing Authorized NOVA Assets (Cannot Be Fabricated)
1. **Authorized NOVA Historical Customer & Purchase Excel Workbook(s)** (customer names, phones/emails, registration/purchase dates, project/plot references, purchase amounts where applicable).
2. **Official External Communication Credentials** (Meta WhatsApp Cloud API WABA/Phone Number ID/System User Token/App Secret, verified Email provider credentials + SPF/DKIM/DMARC domain, TRAI DLT SMS PE/Header/Template IDs + aggregator key, Telegram Bot token) + **Public HTTPS Webhook Endpoint**.
3. **Docker Desktop Linux Engine** (currently stopped on this Windows machine — required for live PostgreSQL/RLS re-execution).

---

## 3. Existing Capabilities vs. Stage 6.7 Gaps

### 3.1 Customer & Purchase Intelligence (Phases B & C)
- **Existing Capabilities:**
  - `customers`, `customer_contacts`, `customer_aliases`, `customer_preferences`, `customer_purchases`, `customer_activities`, `customer_followups`, `customer_segments` (AND/OR), `customer_source_provenance`, `entity_match_candidates`, `entity_merge_history`, `customer_communications`, `communication_consents`.
  - Unified Customer 360 (`customer360Intelligence.ts` + `CustomersHubWorkspace.tsx`), Stage 5.3 completeness vs. trust model, Stage 5.4 matching history, Stage 5.5 campaign participation, Stage 5.6 inbound replies & opt-out status.
  - 5-step Guided Universal Data Hub (`DataHubShellWorkspace.tsx`) with multi-sheet analysis, leading-zero preservation, and human-reviewed duplicate resolution.
- **Missing Capabilities & Data-Model Gaps:**
  - **B3 — Purchase-Date Intelligence:** No dedicated parser supporting Excel serial dates, Indian `DD/MM/YYYY` / `DD-MMM-YYYY`, ISO dates, month/year-only values (`YYYY-MM` with `datePrecision: 'MONTH'` instead of fabricating day `01`), explicit ambiguity flagging (`03/04/2025`), and invalid/missing date diagnostics.
  - **B4 — Configurable Purchase-Recency Cohorts:** `retentionRepository.ts` tracks engagement lifecycle, not configurable purchase-recency cohorts (e.g., `Recent Buyers` 0–30d, `Existing Buyers` 31–365d, `Long-Term Buyers` >365d) with admin-configurable boundaries, inclusivity, `first_purchase` vs `latest_purchase` anchor date, timezone, and multi-purchase transparency.
  - **B5 — Explainable Relationship-Priority Scoring:** No configurable evidence-only relationship importance engine keeping *relationship priority* strictly separate from *purchase recency*, showing priority tier, score breakdown, supporting evidence, missing evidence, and configurable weights without inferring wealth/capacity.
  - **B6 — Customer Intelligence Summary & Filters:** `CustomersHubWorkspace.tsx` needs cohort/priority KPI filters (Recent/Existing/Long-Term cohorts, Repeat Buyers, Incomplete Purchase Records, Important Relationships, Follow-ups Due, No Recorded Interaction) wired to real records, plus displaying cohort + relationship priority breakdown inside Customer 360 (Phase C).

### 3.2 Advanced Personalized AI Campaign Intelligence (Phase D)
- **Existing Capabilities:**
  - Stage 5.5 `campaignStudioEngine.ts` + `campaignStudioRepository.ts` (campaign lifecycle state machine, audience eligibility preview, immutable audience snapshots, versioned templates, variable rendering, Groq draft assistance, separation-of-duties approvals).
  - Stage 5.6 `executionRepository.ts` + 4 official provider adapters + mock test adapter.
  - Stage 6.5 unified 6-tab `CampaignsHubWorkspace.tsx`.
- **Missing Capabilities & Gaps:**
  - **D1 — Competitive Analysis:** Official competitor identified via web search as **Webtrix24 CRM (`webtrix24.com`)** (Indian SMB CRM with WhatsApp/Email/SMS campaigns, lead capture, WhatsApp live chat/triggers, basic segmentation, and dashboards). Structured comparison & priority matrix (`docs/stage-6/stage-6-7-campaign-competitive-analysis.md`) not yet authored.
  - **D2 / D3 — Customer-Level Campaign Intelligence & Explainable Personalization:** Current studio substitutes template tokens but lacks per-customer individualized strategy recommendation, explainable personalization trace (why included, exact recorded facts used, populated vs missing variables, why draft was proposed, human-edit flag), and per-customer draft override persistence.
  - **D5 — Campaign Strategy Engine:** Missing structured campaign strategy generator (objective, segment rationale, recommended channel, message strategy, timing, operational outcome, risks, approval requirements — zero fake conversion numbers).
  - **D6 — Controlled Campaign Journey Automation:** Missing bounded multi-step journey definitions (initial step, scheduled follow-up, reply-based branch, no-response follow-up, opt-out exit, max communication frequency cap, human escalation, audit history — zero infinite loops).
  - **Channel Parity Gap:** `campaignStudioEngine.ts` restricts `CampaignChannelType` to `WHATSAPP_OFFICIAL | EMAIL_SMTP`, whereas Stage 5.6 Execution Engine already supports `SMS_DLT` and `TELEGRAM_BOT`.

### 3.3 Official Multi-Channel Communication Activation (Phase E)
- **Existing Capabilities:**
  - All 4 real adapters implemented in `server/services/communications/providers/adapters.ts` (`meta_whatsapp`, `configurable_email`, `india_dlt_sms`, `telegram_bot`) plus test-only `mock_*`.
  - AES-256-GCM vault with key-rotation support, secret redaction, HMAC webhook verification, replay protection, idempotent dispatch keys, timeout→`UNKNOWN`, stale lease recovery, reconciliation, `STOP` opt-out suppression.
- **Missing / Blocked Items:**
  - Missing `docs/stage-6/stage-6-7-official-communication-setup.md` with step-by-step official activation guide & 7-stage verification checklist.
  - **External Blocker:** Live external credentials, DLT registrations, Meta approved templates, and public HTTPS webhooks are not yet provisioned.

### 3.4 NOVA Plot Explorer & Project Layout Management (Phase F)
- **Existing Capabilities:**
  - `projects`, `properties`, `layouts`, `property_geometry` (`polygon_points`, `center_x`, `center_y`, `label_x`, `label_y`), `archiveProperty()`, `savePropertyGeometry()`, `LayoutMapperTool.tsx`, `TenantPlotExplorerWorkspace.tsx`.
- **Missing Capabilities & Gaps:**
  - **F2 / F3 — Raster Layout Display & Polygon Calibration:** `LayoutMapperTool.tsx` only renders `layout.svg_content` (ignoring raster `layout.image_url` PNGs like `nova_diya_gardens_layout.png` and `kng_pudur_option_03_layout.png`), supports only single fixed-axis rectangle clicks instead of validated polygon points & calibration reference metadata (`scale`, `orientation`, `calibrationStatus`).
  - **F2 / F4 — Server-Side Plot Geometry Validation:** Missing polygon validity check (≥3 vertices, non-zero area, within layout bounds), polygon overlap detection against sibling plots in the same layout, duplicate plot number validation within project/phase, and area sanity check.
  - **F4 / F5 — Plot Restore & Safe Deletion Protection:** `propertyService.ts` has `archiveProperty()` but lacks **`restoreProperty()`** and lacks **`safeDeleteProperty()`** checking dependent records (`customer_purchases`, customer/enquiry links, campaign references, historical status records) — blocking destructive deletion whenever dependent records exist and directing users to archive instead.
  - **F6 — Layout Version Rollback:** Missing explicit safe rollback action (`rollbackLayoutVersion`) to restore a prior published/archived layout version with full audit history.
  - Missing `docs/stage-6/stage-6-7-plot-layout-management.md`.

### 3.5 Administrative Data Management & Safe Recovery (Phase G)
- **Existing Capabilities:** Entity-level CRUD APIs, audit logs, customer archive/restore, project clear-inventory typed confirmation.
- **Missing Capabilities & Gaps:**
  - Missing reusable administrative **Pre-Flight Impact Preview + Safe Recovery Snapshot** endpoint/workflow before high-risk bulk operations (e.g., bulk status update / bulk archive) with transactional execution, per-record success/failure reporting, and recovery guidance.
  - Missing `docs/stage-6/stage-6-7-administration-and-recovery.md`.

---

## 4. Security & Integration Gaps Summary
- **Security Controls Already Strong:** Multi-tenant `TenantContext`, RBAC, PostgreSQL RLS (`0004–0019`), AES-256-GCM vault, HMAC webhooks, PII policies, `/uploads` `403`, prompt/SQL injection guards.
- **Stage 6.7 Security Requirements to Enforce on All New Code:**
  - Every new endpoint (cohorts, relationship priority, customer-level personalization, journeys, plot geometry validation, plot restore/safe-delete, layout rollback, bulk admin preview/execute) MUST enforce `authenticateToken` + `withSaasTenant(permission)` / `withCrmTenant(permission)`.
  - Safe-deletion guard MUST be enforced server-side (never frontend-only).
  - Journey execution MUST re-check consent, suppression, frequency cap, and campaign approval before every step.
  - Additive migrations only (SQLite `026_*`, PostgreSQL `0020_*` with RLS policies if new tables/columns are added); historical migrations `0001–0019` strictly untouched.

---

## 5. Phased Implementation Plan (Safe to Proceed Now vs. Blocked on External Assets)

### Can Safely Proceed Immediately (Zero Fabrication, 100% Reusable Universal Platform)
1. **Phase B + C:** Purchase-date intelligence parser (`purchaseDateParser.ts`), configurable purchase-recency cohorts + explainable relationship-priority scoring engine (`customerIntelligenceEngine.ts` + additive migration `026` / PG `0020` with RLS), APIs, Customer Intelligence summary/filters in `CustomersHubWorkspace`, and enriched Customer 360 Cohort + Relationship Priority card.
2. **Phase D:** Webtrix24 competitive analysis (`stage-6-7-campaign-competitive-analysis.md`), Customer-level campaign intelligence & explainable personalization service, Campaign Strategy Engine, Controlled Campaign Journey Automation (entry/exit/max-frequency/opt-out/human-escalation), channel parity (`SMS_DLT`, `TELEGRAM_BOT`) in Campaign Studio, and integrated UI inside existing `CampaignsHubWorkspace`.
3. **Phase E (Architecture + Docs):** Verify all 4 official provider adapters & status integrity end-to-end (unit/mocked) and author `stage-6-7-official-communication-setup.md` (explicitly marking live sending blocked on external credentials/webhooks).
4. **Phase F:** Server-side polygon geometry validator (bounds, self-intersection/overlap detection, duplicate plot validation), `restoreProperty()`, `safeDeleteProperty()` (blocking physical deletion when purchases/customers/campaigns/history exist), `rollbackLayoutVersion()`, raster PNG + polygon calibration upgrade in `LayoutMapperTool.tsx`, and `stage-6-7-plot-layout-management.md`.
5. **Phase G:** Administrative pre-flight impact preview + transactional bulk archive/status update with recovery checkpoint metadata + `stage-6-7-administration-and-recovery.md`.
6. **Phases H–L:** Full UX integration, negative security tests, comprehensive unit + integration + isolated QA end-to-end + plot management workflow tests, live 7-viewport Headless Chrome E2E, local operational acceptance, all remaining Stage 6.7 docs (`stage-6-7-testing-report.md`, `stage-6-7-handover.md`, `stage-6-7-final-acceptance-report.md`), and clean Git checkpoint.

### Explicitly Blocked Until External Assets / Services Are Provided
1. **Real NOVA Customer & Purchase Data Validation:** Blocked until authorized NOVA customer/purchase Excel workbook(s) are provided.
2. **Live External Communication Sends (Stages 2–7 of J6):** Blocked until Meta WhatsApp, Email (SPF/DKIM/DMARC), TRAI DLT SMS, or Telegram Bot credentials + public HTTPS webhook URL + explicit single-recipient test authorization are provided.
3. **Live PostgreSQL + RLS Container Test Execution:** Blocked until Docker Desktop Linux engine is started on this machine.

---

## 6. Risks & Dependencies
- **Risk 1 (Protected Files):** Stage 5.2's 4 protected files must remain byte-identical; all Phase B/C/D/F/G features will be implemented in additive new modules or non-protected existing files.
- **Risk 2 (Schema Parity):** Any additive schema change must ship matching SQLite (`026`) and PostgreSQL (`0020` + RLS) migrations so PostgreSQL production readiness never drifts behind SQLite.
- **Risk 3 (Honest Scope Discipline):** Never fabricate NOVA buyer records, never invent survey coordinates for uncalibrated layouts, never equate provider API submission with confirmed delivery, and never claim live provider/production readiness without verified external execution.

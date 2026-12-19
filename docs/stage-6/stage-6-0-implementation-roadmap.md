# VIYAAN AI — Stage 6 Implementation Roadmap
**Document 4 of 5 | Mode: Strictly Read-Only Planning Roadmap**

- **Execution Principle:** Incremental, low-risk stages prioritized by business value (₹0 additional development cost, zero stack rewrites, zero historical migration changes, full regression testing after every stage).

---

## Stage 6.1 — Core Shell, Navigation Simplification, Overview & Public Website *(Priority 1)*
- **Objective:** Replace the 15-tab horizontal bar with the clean collapsible sidebar (8 universal + 1 conditional industry item), refine Overview with First-Time Setup Checklist + Top Next Best Actions + Quick Ask AI, consolidate Settings, and sharpen the Public Website copy/hierarchy.
- **Files Likely Affected:**
  - `src/index.css` (design-token contrast & sidebar/drawer layout primitives)
  - `src/utils/appRouter.ts` (backward-compatible deep-link mapping to consolidated workspaces)
  - `src/views/CrmDashboardView.tsx` (sidebar shell + `React.lazy()` code splitting + friendly breadcrumbs)
  - `src/views/SaasLandingView.tsx` (clearer hero + 3-step visual workflow; preserve zero company directory)
  - New thin wrapper components: `OverviewWorkspace.tsx`, `SettingsHubWorkspace.tsx`
- **Backend Requirements:** None (100% existing APIs).
- **Dependencies:** Stage 6.0 Blueprint approval.
- **Acceptance Criteria:** Top-level nav reduced from 15 to 8 (+1 conditional Properties); all legacy URLs (`/purchases`, `/team`, `/activity`, `/ask-business`, `/plot-explorer`, etc.) resolve without 404; mobile drawer works cleanly at `360–768 px`; Overview displays Setup Checklist when empty and Top Next Best Actions when populated.
- **Regression Tests:** `npm run build`, `npm test` (458/458), live 7-viewport Chrome E2E (`360–1440 px`).
- **Risks:** Breaking existing E2E selectors that click old tab labels — update selectors only after confirming deep-link compatibility.
- **Definition of Completion:** Build green, 458+ tests green, 0 horizontal overflow across all 7 viewports, clean Git checkpoint.

---

## Stage 6.2 — Unified Customers & Real-Estate Properties Experience *(Priority 2)*
- **Objective:** Unify Customer Directory, Purchases, Follow-ups, and Segments into one **Customers** workspace with contextual Customer 360 actions; unify Inventory, Plot Explorer, Project Health, and Plot Matching into one industry-conditional **Properties** workspace.
- **Files Likely Affected:**
  - `src/components/CRM/CustomerMasterWorkspace.tsx` (contextual action bar inside Customer 360: *Log Follow-up*, *Find Matching Properties*, *Ask AI*)
  - `src/components/CRM/CustomerRetentionWorkspace.tsx` (embedded cleanly as *Follow-ups & Segments* sub-tab)
  - New thin wrapper: `PropertiesHubWorkspace.tsx` (wrapping `InventoryTable`, `TenantPlotExplorerWorkspace`, `RealEstateMatchingPanel`, Project Health)
- **Backend Requirements:** None (reuses `/api/crm/customers/*`, `/api/crm/retention/*`, `/api/crm/intelligence/*`, `/api/crm/projects/*`).
- **Dependencies:** Stage 6.1 shell.
- **Acceptance Criteria:** Sales employee can complete the entire NOVA retention workflow (Search customer → view 360° → log follow-up → run property matching → view timeline) without hunting across unrelated top-level tabs; non-real-estate tenants never see Plot Explorer.
- **Regression Tests:** `npm run build`, `npm test`, PostgreSQL RLS tests, NOVA workspace E2E check (`12` projects, `287` active properties, `0` synthetic customers).
- **Risks:** Customer 360 drawer cramped on `360px` mobile — implement tabbed mobile drawer layout.
- **Definition of Completion:** Complete NOVA retention journey verified in browser; all regression suites green.

---

## Stage 6.3 — Simplified Universal Data Hub *(Priority 3)*
- **Objective:** Unify `UniversalIngestionWorkspace`, `DataIntelligenceHubPanel`, and `RecordQualityWorkspace` into one plain-language **Data Hub** with a guided 4-step import stepper (*Upload → Inspect & Map → Review Quality & Duplicates → Import & Results*) and human-review duplicate/conflict queue.
- **Files Likely Affected:**
  - `src/components/CRM/UniversalIngestionWorkspace.tsx`
  - `src/components/CRM/RecordQualityWorkspace.tsx`
  - `src/components/CRM/DataIntelligenceHubPanel.tsx` *(coordinate carefully with the 4 preserved Stage 5.2 uncommitted files!)*
  - New thin wrapper: `DataHubWorkspace.tsx`
- **Backend Requirements:** None (reuses `/api/crm/ingestion/*`, `/api/crm/data-intelligence/*`, `/api/crm/quality/*`).
- **Dependencies:** Stage 6.1 shell; user confirmation on how to handle the 4 preserved Stage 5.2 working-tree files before editing `DataIntelligenceHubPanel.tsx`.
- **Acceptance Criteria:** Ordinary business user can upload Excel/CSV, understand warnings/missing values, map fields in plain language, review duplicates/conflicts without auto-merging uncertain records, and view import history.
- **Regression Tests:** `npm run build`, `npm test` (including Stage 4.1, 4.3, 5.2, 5.8 workbook/quality tests), Chrome E2E.
- **Risks:** Modifying `DataIntelligenceHubPanel.tsx` while uncommitted Stage 5.2 edits exist — inspect diff and get explicit user confirmation first.
- **Definition of Completion:** Guided 4-step Data Hub workflow verified end-to-end on isolated QA workbook; zero data-quality guardrails weakened.

---

## Stage 6.4 — Elevated Ask AI & Unified Insights Workspace *(Priority 4)*
- **Objective:** Turn **Ask AI** into a clean, distraction-free conversational workspace (Chat + Knowledge Docs + Private History) with contextual launch from Customer 360 / Properties, move Analytics + Next Best Actions + Opportunities into **Insights**, and add reverse project-to-customer matching & recommendation-explanation tools.
- **Files Likely Affected:**
  - `src/components/CRM/AiBusinessIntelligenceWorkspace.tsx` (focused **Ask AI**)
  - New thin wrapper: `InsightsWorkspace.tsx` (6-domain Analytics + Next Best Actions + Opportunities)
  - `server/services/aiBi/unifiedTools.ts` & `orchestrator.ts` (add permission-checked `project_to_customers_match` and `explain_recommendation` allowlisted tools)
- **Backend Requirements:** Small, additive read-only tool additions in `unifiedTools.ts` (no DB migrations required; reuses existing Groq Llama 3.3 70B + PII redaction + deterministic fallback).
- **Dependencies:** Stage 6.1 & 6.2.
- **Acceptance Criteria:** Ask AI answers *"Which previous customers may be relevant to this new project?"* and *"Why did the platform recommend this action?"* with verified evidence citations, respects RBAC/PII policies, and falls back deterministically when Groq is unavailable; Insights shows all 6 honest analytics domains cleanly.
- **Regression Tests:** `npm run build`, `npm test` (add Stage 6.4 AI tool assertions), `npm run test:postgres`, `npm run test:rls`.
- **Risks:** Over-fetching customers in reverse matching — enforce strict tenant scope, independent `projects:read` + `properties:read` permissions, and result limits.
- **Definition of Completion:** All Ask AI & Insights flows verified with zero hallucinated metrics and zero cross-tenant leakage.

---

## Stage 6.5 — Streamlined Campaigns & Communications Operations *(Priority 5)*
- **Objective:** Promote Stage 5.5 **Campaigns** to top-level navigation, retire the duplicate legacy Stage 5.0 `CAMPAIGNS` UI sub-tab, add one-click handoff from approved Campaign → Communications Delivery Monitor, and replace distributed-systems jargon (`DLQ`, `UNKNOWN`, `Worker Tick`) with clear business language.
- **Files Likely Affected:**
  - `src/components/CRM/CampaignStudioWorkspace.tsx`
  - `src/components/CRM/CommunicationsWorkspace.tsx`
  - `src/components/CRM/CommunicationExecutionWorkspace.tsx`
- **Backend Requirements:** None (preserves all Stage 5.5 & 5.6 routes, 20-point pre-dispatch checks, AES-256-GCM vault, and raw-body HMAC webhooks).
- **Dependencies:** Stage 6.1 shell.
- **Acceptance Criteria:** Clear linear flow from Campaign Planning → Two-Person Approval → Preflight → Mock Delivery Monitor → Inbox & Opt-Outs; zero unapproved sends; admin-only Channel/Provider setup hidden from non-admins.
- **Regression Tests:** `npm run build`, `npm test` (Stages 5.5, 5.6, 5.8), `npm run test:postgres`, Chrome E2E.
- **Risks:** Losing access to historical legacy Stage 5.0 campaign data — keep backend endpoints intact and surface read-only history if records exist.
- **Definition of Completion:** End-to-end mock campaign lifecycle verified cleanly in browser and automated suites.

---

## Stage 6.6 — Design Polish, Accessibility, Performance & Final UAT *(Priority 6)*
- **Objective:** Unify remaining inline styles onto `src/index.css` tokens, achieve WCAG AA contrast & keyboard accessibility (`role="tablist"`, `:focus-visible`, modal `Escape`/focus), verify code-split bundle reduction, and complete final multi-viewport + NOVA pilot readiness acceptance.
- **Files Likely Affected:** `src/index.css`, targeted polish across Stage 6.1–6.5 components.
- **Backend Requirements:** None.
- **Dependencies:** Stages 6.1–6.5.
- **Acceptance Criteria:** Main JS bundle reduced via `React.lazy()`; WCAG AA contrast verified on muted labels; keyboard navigation works across sidebar, tabs, and modals; 0 console/runtime errors across `360, 390, 430, 768, 1024, 1366, 1440 px`.
- **Regression Tests:** Full `npm run build`, `npm test`, `npm run test:postgres`, `npm run test:rls`, `postgres:verify`, SQLite NOVA integrity check, live 7-viewport Chrome E2E.
- **Definition of Completion:** Stage 6 final handover signed off; platform ready for real NOVA Life Space pilot onboarding.

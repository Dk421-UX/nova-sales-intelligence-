# VIYAAN AI — Stage 6 UX & Product Simplification Audit
**Prepared during Stage 5.8 (Read-Only UX Audit — Zero Visual Redesign Applied Yet)**

---

## 1. Executive UX Assessment

Stages 1 through 5.8 built a deep, secure, multi-tenant, enterprise-grade backend and functional workspace across 10 intelligence domains. However, because each stage added its own functional workspace to preserve existing workflows without breaking prior stages, the authenticated workspace (`src/views/CrmDashboardView.tsx`) now exposes **15 top-level navigation tabs** plus multiple nested sub-tab bars (4–7 sub-tabs inside several screens).

Before commercial onboarding or broad business-user adoption, **Stage 6** should simplify the navigation architecture, remove technical jargon, consolidate overlapping screens, and introduce guided onboarding — **without removing any verified underlying capability**.

---

## 2. Specific UX & Usability Issues Identified

### A. Unnecessary Top-Level Navigation (15 Tabs)
Currently `CrmDashboardView.tsx` renders 15 top-level tabs:
`Overview`, `NOVA Plot Explorer`, `Communications`, `Ask Your Business`, `Business Intelligence`, `Customer Insights`, `Customer Directory`, `Record Quality`, `Data Ingestion & Records`, `Purchases`, `Inventory`, `Project Health`, `Team Access`, `Company Settings`, `Activity History`.
- **Impact:** First-time business users face decision paralysis; related workflows (e.g., `Customer Directory` vs `Purchases` vs `Customer Insights` vs `Record Quality`) are scattered across 4 separate top-level tabs.

### B. Duplicate / Overlapping Entry Points
1. **Customer & Purchase Management:** `Customers` and `Purchases` mount the exact same component (`CustomerMasterWorkspace`) with different `initialSubTab` props (`CUSTOMERS` vs `PURCHASES`), while `Customer Insights` (`CustomerRetentionWorkspace`) and `Record Quality` (`RecordQualityWorkspace`) operate on the same customer records in separate tabs.
2. **Analytics & Intelligence Overlap:** `Overview` KPIs, `Business Intelligence` (`BusinessIntelligenceWorkspace`), and `Ask Your Business -> Business Analytics / Executive Summary` (`AiBusinessIntelligenceWorkspace`) all show overlapping summaries of customers, projects, and inventory.
3. **Real-Estate Property Views:** `Inventory`, `Project Health`, `NOVA Plot Explorer`, and `Business Intelligence -> Inventory Explorer` split project/property management across 4 places.
4. **Administration Split:** `Team Access` and `Company Settings` mount the exact same component (`TeamSettingsWorkspace`) with different `initialView` props (`TEAM` vs `SETTINGS`), while `Activity History` (`AuditLogViewer`) and `Intelligence Config` live in two other places.

### C. Confusing / Overly Technical Terminology
Terms currently visible in the UI that intimidate non-technical business owners and sales teams:
- `AI_BI` / `Ask Your Business` vs `Business Intelligence` (unclear difference).
- `Data Ingestion & Records` / `Schema Drift` / `Cataloged Datasets` (data-engineering jargon instead of "Import Data" / "Data Sources").
- `Record Quality` / `Entity Resolution` / `Field Conflicts` (database jargon instead of "Clean & Merge Duplicates").
- `UNKNOWN reconciliation`, `Dead-Letter Queue (DLQ)`, `Idempotency`, `Preflight`, `Provider Mode` (distributed-systems terminology in Communication Execution).
- `Retention Intelligence` / `Lifecycle Classification` (CRM jargon instead of "Follow-ups & Segments").

### D. Overcomplicated Multi-Step Workflows
1. **Data Import Experience:** Users currently navigate between `ExcelImportWizard` (inside Inventory), `UniversalIngestionWorkspace` (Upload -> Map -> Preview -> Approve), and `DataIntelligenceHubPanel` (Workbook Inspection -> Quality -> Drift). A single guided 3-step wizard ("Upload File -> Review & Map -> Import") should unify these behind the scenes.
2. **Campaign-to-Execution Handoff:** Creating a campaign (`Campaign Studio`) and executing it (`Execution Engine`) live in two separate sub-tabs inside `Communications`, requiring users to remember to validate -> submit -> approve -> mark ready -> switch tab -> preflight -> create execution -> start -> process batch.

### E. Missing First-Time Workspace Onboarding
- When a new organization (like a fresh company workspace) has `0` projects and `0` customers, it sees empty-state banners on each tab, but lacks a single **Guided Setup Checklist** ("1. Upload your customers or properties -> 2. Connect a messaging channel -> 3. Invite your team -> 4. Ask your first business question").

### F. Visual Hierarchy & Performance Observations
- Dark high-density card grids with uniform borders make primary actions compete with secondary filters and status badges.
- All 15 workspaces are eagerly imported into the main Vite bundle (`1,220 kB` JS chunk); Stage 6 should apply `React.lazy()` route-level code splitting for faster initial paint.

---

## 3. Stage 6 Consolidation Matrix (Keep / Simplify / Rename / Combine / Remove)

| Current Screen / Feature | Decision | Recommended Stage 6 Destination & Name |
|---|---|---|
| **Overview** | **Simplify** | **Home / Executive Overview** — clean KPI strip + First-Time Setup Checklist + Top Next Best Actions + Quick Ask bar. |
| **Ask Your Business** (`AI_BI`) | **Keep & Elevate** | **AI Assistant** — primary conversational hub with cross-module answers, evidence drawer, and saved history. |
| **Customer Directory** + **Purchases** + **Customer Insights** + **Record Quality** | **Combine** | **Customers** (single top-level item) with clean internal tabs: *Directory & 360*, *Purchases*, *Follow-ups & Segments*, *Duplicates & Cleanup*. |
| **Inventory** + **Project Health** + **Tenant Plot Explorer** + **Plot Matching** | **Combine** | **Properties / Projects** (industry-labeled via org terminology) with internal tabs: *Projects & Inventory*, *Plot Explorer*, *Property Matching*, *Health & Layouts*. |
| **Data Ingestion & Records** + **Data Intelligence Hub** + **ExcelImportWizard** | **Combine & Simplify** | **Data & Imports** — unified 3-step import wizard + Connected Sources & History (hide technical schema-drift details behind an "Advanced" drawer). |
| **Communications** (Overview, Consent, Templates, Campaign Studio, Execution Engine) | **Simplify** | **Campaigns & Messaging** — guided flow: *Campaigns* (Plan -> Approve -> Launch), *Inbox & Replies*, *Consent & Opt-Outs*, *Channel Setup*. |
| **Business Intelligence** + **Unified Business Analytics** | **Combine** | **Analytics** — single 6-domain analytics dashboard + Opportunity Centre (eliminating duplicate KPI summaries). |
| **Team Access** + **Company Settings** + **Activity History** + **Intelligence Config** | **Combine** | **Settings** — clean tabbed admin area: *Company Profile & Branding*, *Team & Roles*, *AI & Privacy Policies*, *Activity Log*. |
| Duplicate top-level `Purchases` & `Team Access` nav buttons | **Remove (Nav Entry Only)** | Keep 100% of underlying functionality inside **Customers -> Purchases** and **Settings -> Team & Roles**; reduce top-level sidebar from **15 items -> 7 clear items** (*Home, AI Assistant, Customers, Properties/Projects, Campaigns, Data & Imports, Analytics, Settings*). |

---

## 4. Stage 6 Guardrails

- **Preserve 100% of Verified Backend & Security Architecture:** Do not alter PostgreSQL RLS, RBAC (`PERMISSION_CATALOG`), tenant-scoped repositories, AES-256-GCM credential vault, or PII policies during the Stage 6 UI redesign.
- **Maintain Deep-Link Backward Compatibility:** Keep existing `/workspaces/:orgId/:slug` URLs redirecting cleanly to the consolidated Stage 6 tabs so bookmarks and tests never break.
- **Zero NOVA Hardcoding:** Keep industry labels and Plot Explorer strictly conditional on organization configuration.

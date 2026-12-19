# VIYAAN AI — Stage 6.0 Comprehensive UX & Design Audit
**Document 2 of 5 | Mode: Strictly Read-Only Audit**

- **Target Files Inspected:** `src/views/CrmDashboardView.tsx`, `src/views/SaasLandingView.tsx`, `src/views/SaasAuthOnboardingView.tsx`, `src/index.css`, `src/utils/appRouter.ts`, `src/components/CRM/*.tsx`
- **Basis:** Direct source-code inspection + Stage 5.8 live 7-viewport Chrome E2E verification (`360–1440 px`, 37/37 passing, 0 horizontal overflows).

---

## 1. Current Navigation Assessment

`src/views/CrmDashboardView.tsx` (lines 920–949) currently renders a flat horizontal wrapping button bar with **15 top-level tabs**:
1. `Overview`
2. `NOVA Plot Explorer` *(conditional on `plotExplorerEnabled`)*
3. `Communications` *(contains 6 nested sub-tabs)*
4. `Ask Your Business` *(contains 7 nested sub-tabs)*
5. `Business Intelligence` *(contains 6 nested sub-tabs)*
6. `Customer Insights` *(contains 4 nested sub-tabs)*
7. `Customer Directory` *(contains 2 nested sub-tabs)*
8. `Record Quality` *(contains 4 nested sub-tabs)*
9. `Data Ingestion & Records` *(contains 4 nested sub-tabs)*
10. `Purchases` *(duplicate mount of `CustomerMasterWorkspace`)*
11. `Inventory`
12. `Project Health`
13. `Team Access` *(duplicate mount of `TeamSettingsWorkspace`)*
14. `Company Settings` *(duplicate mount of `TeamSettingsWorkspace`)*
15. `Activity History`

**Critical UX Diagnosis:**
- **Two-level tab explosion:** 15 top-level tabs × 3–7 sub-tabs = **45+ navigable panes** with no left sidebar hierarchy, no role-based simplification, and no visual distinction between daily operational tools (Customers, Ask AI) and rare admin screens (Activity History, Company Settings, Schema Drift).
- **Breadcrumb Leak:** Line 890 renders `activeTab.replace('_', ' ')`, showing raw internal enum keys like `AI BI` or `PLOT EXPLORER` instead of friendly display names.

---

## 2. Screen-by-Screen UX Audit

| Screen / Component | Observed UX Strengths | Observed UX Problems |
|---|---|---|
| **Public Website (`SaasLandingView.tsx`)** | Clean dark header, official Viyaan AI logo, strict zero-company-directory privacy, working contact form with honeypot, responsive layout. | Default brand name `"Universal Data Intelligence Platform"` feels generic; dense text blocks; mixes Solutions, Pricing, Docs, and Contact on one long scroll without a sharp 5-second visual workflow diagram ("Upload → Understand → Act"). |
| **Auth & Onboarding (`SaasAuthOnboardingView.tsx`)** | Clear 2-action entry (Sign In / Create Company Workspace), password show/hide, optional logo upload with preview, clean multi-workspace selector. | After creating a new company workspace, user lands on an empty Overview with 15 tabs and no step-by-step Setup Checklist. |
| **Overview (`CrmDashboardView.tsx`)** | Accurate organization-scoped KPIs, clear empty-state welcome card when 0 projects exist. | Does not surface **Next Best Actions**, **Overdue Follow-ups**, or a **Quick Ask AI** input; KPIs overlap with `Business Intelligence` and `Business Analytics`. |
| **Customers & Purchases (`CustomerMasterWorkspace.tsx`)** | Rich Customer 360 drawer with completeness vs trust, preferences, timeline, matching history, and campaign participation. | Split across `Customer Directory`, `Purchases`, `Customer Insights`, and `Record Quality`; 360 drawer is long and vertically stacked without quick action buttons ("Log Follow-up", "Find Matching Plots", "Ask AI about Customer"). |
| **Data Hub (`UniversalIngestionWorkspace.tsx` + `DataIntelligenceHubPanel.tsx` + `ExcelImportWizard.tsx`)** | Powerful workbook parser (hidden sheets, leading zeros, formulas, 5-dim quality, drift detection, templates). | **3 separate import interfaces** (`ExcelImportWizard` modal in Inventory, `UniversalIngestionWorkspace` main flow, and `DataIntelligenceHubPanel` sub-tab). Non-technical users see jargon like *"Canonical Field"*, *"Schema Drift"*, *"Cataloged Assets"*, and *"Reconciliation"*. |
| **Ask AI (`AiBusinessIntelligenceWorkspace.tsx`)** | Strong evidence badges, answer type labels (`Verified Fact`, `Calculated Summary`), context pickers, private history. | Overloaded with 7 sub-tabs because Stage 5.7 placed `Business Analytics`, `Next Best Actions`, and `Intelligence Config` inside the Ask AI workspace to avoid adding more top-level tabs. |
| **Communications & Campaigns (`CommunicationsWorkspace.tsx` + `CampaignStudioWorkspace.tsx` + `CommunicationExecutionWorkspace.tsx`)** | Complete compliance guardrails (consent, two-person approval, masked credentials, preflight, mock mode). | Exposes **two campaign builders** (legacy `CAMPAIGNS` sub-tab + Stage 5.5 `Campaign Studio`). `Execution Engine` uses distributed-systems language (`DLQ`, `UNKNOWN Reconciliation`, `Worker Batch Tick`, `Idempotency Key`) instead of plain business language ("Failed Messages", "Needs Status Check", "Send Batch"). |
| **Real-Estate Properties (`InventoryTable.tsx`, `TenantPlotExplorerWorkspace.tsx`, `BusinessIntelligenceWorkspace.tsx`)** | Strong Plot Explorer, layout mapper, freshness badges, and deterministic matching. | Split across 4 top-level tabs (`NOVA Plot Explorer`, `Inventory`, `Project Health`, `Business Intelligence`). |
| **Settings & Admin (`TeamSettingsWorkspace.tsx`, `AuditLogViewer.tsx`)** | Solid role management, invitations, branding, logo upload, audit logs. | Split across 4 places (`Team Access`, `Company Settings`, `Activity History`, `Ask Your Business -> Intelligence Config`). |

---

## 3. Terminology & Plain-Language Audit

| Current Technical Label | Recommended Business Label |
|---|---|
| `AI_BI` / `Ask Your Business` | **Ask AI** |
| `Data Ingestion & Records` | **Data Hub** (action: *Import Data*) |
| `Record Quality` / `Entity Resolution` | **Data Cleanup** (*Duplicates & Conflicts*) |
| `Customer Retention` / `Customer Insights` | **Follow-ups & Segments** (inside **Customers**) |
| `Schema Drift` | **File Format Changes** (under Advanced) |
| `Canonical Field` | **Standard Field** |
| `Dead-Letter Queue (DLQ)` | **Failed Messages (Needs Retry)** |
| `UNKNOWN Reconciliation` | **Unconfirmed Deliveries** |
| `Process Worker Batch` | **Send Queued Batch** |
| `Intelligence Config` | **AI & Privacy Settings** (inside **Settings**) |

---

## 4. Visual, Design System, Responsive & Accessibility Audit

- **Color & Surface Tokens (`src/index.css`):** Obsidian Slate (`#0a0d12`, `#121720`, `#18202c`) + Warm Gold (`#d4af37`) + semantic status colors (`#10b981`, `#f59e0b`, `#ef4444`). Strong foundation, **but** inline styles across components frequently hardcode `#0f172a`, `#cbd5e1`, `#94a3b8`, and `#64748b` instead of CSS variables — creating subtle contrast and spacing drift.
- **Contrast & Accessibility Risks:**
  - `--text-muted: #546a82` on `--bg-surface: #121720` has a contrast ratio below WCAG AA `4.5:1` for small `0.72rem–0.78rem` labels. Stage 6 should lighten muted text to `#8fa3bc` / `#94a3b8`.
  - Several icon-only buttons and custom tabs lack `aria-label`, `role="tablist"` / `aria-selected`, and visible `:focus-visible` outlines for keyboard navigation.
  - Modals lack focus trapping and `Escape`-key dismissal in several CRM components.
- **Responsive Design:** Verified `0` horizontal overflow at `360, 390, 430, 768, 1024, 1366, 1440 px`, **but** the 15-button wrapping tab bar consumes 3–4 vertical rows on mobile (`360–390 px`), pushing actual content below the fold. Moving to a collapsible left sidebar (desktop) + bottom/drawer navigation (mobile) will dramatically improve mobile usability.
- **Bundle Performance:** Main JS bundle is `1,220.93 kB` (`259.82 kB` gzip) because all 19 CRM components load eagerly in `CrmDashboardView.tsx`. Route-level `React.lazy()` splitting will cut initial load significantly.

---

## 5. Complete Feature Simplification Decisions

| Feature / Screen | Decision | Target Location & Rationale |
|---|---|---|
| **Workspace Overview** | **SIMPLIFY** | **Overview** — Executive KPIs + First-Time Setup Checklist + Top Next Best Actions + Quick Ask AI bar. |
| **Customer Directory + Customer 360** | **KEEP & SIMPLIFY** | **Customers** (primary nav) — unified directory + tabbed 360 drawer with contextual "Add Follow-up", "Find Matching Properties", and "Ask AI" actions. |
| **Purchases (`PURCHASES` tab)** | **COMBINE** | Merge into **Customers → Purchases** (remove duplicate top-level tab; keep `/purchases` URL redirect). |
| **Customer Insights (`RETENTION` tab)** | **COMBINE** | Merge into **Customers → Follow-ups & Segments** so sales staff manage customers and follow-ups in one place. |
| **Record Quality (`QUALITY` tab)** | **COMBINE & RENAME** | Merge into **Data Hub → Review Duplicates & Conflicts** (with contextual badge in **Customers**). |
| **Universal Ingestion + Data Intelligence Hub** | **COMBINE & SIMPLIFY** | **Data Hub** (primary nav) — single guided 4-step workflow (*Upload → Inspect & Map → Review Quality → Import & History*); move Schema Drift & Catalog into *Connected Sources*. |
| **Legacy `ExcelImportWizard` modal** | **HIDE FROM PRIMARY NAVIGATION** | Keep behind Inventory quick-import or route into **Data Hub** pre-selected to the current project. |
| **Unified Analytics + Business Intelligence + Next Best Actions** | **COMBINE** | **Insights** (primary nav) — 6-domain Business Analytics + Next Best Actions + Opportunities (eliminates duplicate dashboards). |
| **Real-Estate Properties, Plot Explorer, Project Health & Plot Matching** | **COMBINE & RELOCATE** | **Properties** (conditional industry module in primary nav for real-estate tenants like NOVA; hidden for non-real-estate orgs!) with sub-tabs: *Projects & Inventory*, *Plot Explorer*, *Property Matching*, *Project Health*. |
| **Campaign Studio** | **KEEP & SIMPLIFY** | **Campaigns** (primary nav) — guided Plan → Audience → Content → Approval flow. |
| **Legacy Stage 5.0 Campaign Builder (`CAMPAIGNS` sub-tab)** | **REMOVE (UI Only)** | Retire duplicate legacy campaign builder UI in favor of Stage 5.5 Campaign Studio (preserve backend tables/data). |
| **Communication Execution, Inbox, Consent & Channel Setup** | **SIMPLIFY & RENAME** | **Communications** (primary nav) — plain-language tabs: *Delivery Monitor*, *Inbox & Replies*, *Consent & Opt-Outs*, *Channels* (hide technical DLQ/reconciliation controls behind "Needs Attention"). |
| **Ask Your Business (`AI_BI`)** | **RENAME & ELEVATE** | **Ask AI** (primary nav) — focused conversational assistant + Knowledge Docs + Private History (move Analytics, Next Best Actions, and Settings out to their proper homes). |
| **Team Access + Company Settings + Activity History + Intelligence Config** | **COMBINE** | **Settings** (primary nav) — clean admin hub: *Company Profile*, *Team & Roles*, *AI & Privacy*, *Integrations*, *Activity Log* (role-gated for non-admins). |
| **First-Time Guided Onboarding Checklist** | **BUILD** | Lightweight checklist card on **Overview** for new organizations (`0` customers / `0` imports). |
| **Reverse Property-to-Customer Matching in Ask AI** | **BUILD** | Allow *"Which previous customers match this new project?"* directly in **Ask AI** using existing matching engine. |

# VIYAAN AI — Stage 6.0 Future Product Blueprint
**Document 3 of 5 | Mode: Strictly Read-Only Planning Blueprint**

> **Core Philosophy:** Powerful intelligence underneath. Simple interaction on the surface. Real business value.

---

## 1. Product Vision
**VIYAAN AI** is a universal, multi-tenant AI-powered Business Intelligence & Customer Relationship Platform that helps growing organizations turn fragmented spreadsheets and disconnected customer histories into trusted profiles, actionable insights, and compliant customer outreach.

**NOVA Life Space** is the flagship real-estate pilot operating cleanly as one tenant organization via industry configuration — never hardcoded into the universal core.

## 2. Target Users
1. **Business Owners & Management:** Need instant daily clarity on customers, inventory/projects, retention risks, campaign outcomes, and high-priority actions without opening 6 dashboards.
2. **Sales & CRM Employees:** Need a calm, non-technical workspace to search customers, view 13-year purchase & interaction histories, log follow-ups, find matching opportunities, and communicate safely.
3. **Organization Administrators:** Need one structured Settings area for team roles, branding, AI/PII policies, messaging channels, and audit history — kept out of ordinary sales workflows.

## 3. Core Value Proposition
- **Unify:** Bring scattered Excel/CSV customer, purchase, and inventory files into one trusted company database without losing original values.
- **Understand:** See every customer's complete 360° relationship history, preferences, consent, and reliability — plus honest 6-domain analytics.
- **Act:** Ask plain-language questions via **Ask AI** (powered by Groq Llama 3.3 70B with deterministic fallback), review evidence-backed Next Best Actions, and launch human-approved, consent-verified campaigns.

---

## 4. Proposed Information Architecture & Navigation

Replacing the current 15-tab horizontal bar with a clean **left sidebar navigation (8 universal items + 1 conditional industry item)** on desktop and a **responsive bottom/drawer menu** on mobile:

| # | Primary Nav | Audience | Replaces / Consolidates |
|---|---|---|---|
| 1 | **Overview** | All roles | `Overview` + top Next Best Actions + First-Time Setup Checklist + Quick Ask AI |
| 2 | **Customers** | Sales, CRM, Mgmt | `Customer Directory` + `Purchases` + `Customer Insights` (Follow-ups & Segments) |
| 3 | **Properties** *(conditional: real-estate orgs; configurable label)* | Sales, Inventory, Mgmt | `NOVA Plot Explorer` + `Inventory` + `Project Health` + `Plot Matching` |
| 4 | **Data Hub** | Admins, Analysts, Editors | `Data Ingestion & Records` + `Data Intelligence Hub` + `Record Quality` (Duplicates & Conflicts) |
| 5 | **Insights** | Mgmt, Analysts | `Business Intelligence` + `Unified Business Analytics` + `Next Best Actions` + `Opportunities` |
| 6 | **Campaigns** | Marketing, Mgmt | `Campaign Studio` (Plan, Audience, Templates, Approvals) |
| 7 | **Communications** | CRM, Ops, Admins | `Execution Engine` + `Inbox & Replies` + `Consent & Opt-Outs` + `Channels` |
| 8 | **Ask AI** | All authorized roles | `Ask Your Business` (Focused Chat + Knowledge Docs + Private History) |
| 9 | **Settings** *(admin-focused)* | Owners, Admins | `Company Settings` + `Team Access` + `Intelligence Config` + `Activity History` |

*Backward-Compatible Deep Links:* All existing `/workspaces/:orgId/:slug` URLs (`purchases`, `insights`, `record-quality`, `team`, `activity`, `ask-business`, `plot-explorer`, etc.) continue working by routing directly to the matching consolidated workspace + internal tab!

---

## 5. Detailed Workspace Blueprints

### 5.1 Overview
- **Purpose:** 30-second daily business command center and guided entry for new organizations.
- **Primary User:** Business Owner, Manager, Sales Employee.
- **Main Information Displayed:** 4 clean KPI cards (Customers, Active Projects/Inventory, Overdue Follow-ups, Pending Actions), First-Time Setup Checklist (auto-collapses once data exists), Top 3 Next Best Actions, Quick Ask AI bar.
- **Primary Actions:** Ask a question, jump to top Next Best Action, import first file, add customer.
- **Secondary Actions:** Switch organization workspace, open public showcase (if enabled).
- **Existing Backend Dependencies:** `GET /api/crm/customers/analytics/summary`, `GET /api/crm/ai-bi/recommendations`, `GET /api/crm/projects`.
- **Existing Frontend Components to Reuse:** Overview KPI cards in `CrmDashboardView.tsx`, Next Best Action cards from `AiBusinessIntelligenceWorkspace.tsx`.
- **Required Changes:** Extract `OverviewWorkspace.tsx` from `CrmDashboardView.tsx`; add Setup Checklist and Quick Ask AI launcher.
- **Potential Risks:** Overcrowding Overview again — enforce a strict 4-section cap.

### 5.2 Customers
- **Purpose:** Complete customer master, 360° relationship view, purchases, follow-ups, and segments in one place.
- **Primary User:** Sales / CRM Employee, Manager.
- **Main Information Displayed:** Searchable customer directory (with lifecycle & completeness badges), Customer 360 slide-over drawer (Identity, Source IDs, Completeness vs Trust, Purchases, Preferences, Follow-ups, Matching History, Campaign Participation, Communications/Replies, Chronological Timeline), plus internal tabs: *Directory*, *Purchases*, *Follow-ups*, *Segments*.
- **Primary Actions:** Search/filter customers, add/edit customer, log interaction, schedule/complete follow-up, record purchase, launch "Find Matching Properties" or "Ask AI about this customer".
- **Secondary Actions:** Archive/restore customer, add source identifier, view consent status.
- **Existing Backend Dependencies:** `/api/crm/customers/*`, `/api/crm/retention/*`, `/api/crm/intelligence/matching/*`.
- **Existing Frontend Components to Reuse:** `CustomerMasterWorkspace.tsx`, `CustomerRetentionWorkspace.tsx`.
- **Required Changes:** Unify `CustomerMasterWorkspace` and `CustomerRetentionWorkspace` under clean internal tabs; add contextual action bar inside Customer 360 drawer.
- **Potential Risks:** Drawer height on mobile — use clean tabbed sections inside Customer 360 on `<768px`.

### 5.3 Properties *(Industry Module — Enabled for Real-Estate Tenants like NOVA)*
- **Purpose:** Manage projects, plot/unit inventory, interactive layouts, project readiness, and customer-to-property matching.
- **Primary User:** Sales Employee, Inventory Editor, Real-Estate Manager.
- **Main Information Displayed:** Sub-tabs: *Inventory & Projects*, *Plot Explorer* (interactive map/layout), *Property Matching*, *Project Health & Drafts*.
- **Primary Actions:** Filter/search available units, update unit status (with draft/publish bar), run deterministic customer matching, compare units side-by-side.
- **Secondary Actions:** Create/edit project, map layout polygons, view inventory status history.
- **Existing Backend Dependencies:** `/api/crm/projects/*`, `/api/crm/properties/*`, `/api/crm/intelligence/*`.
- **Existing Frontend Components to Reuse:** `InventoryTable.tsx`, `TenantPlotExplorerWorkspace.tsx`, `RealEstateMatchingPanel.tsx`, `PublishBar.tsx`, `LayoutMapperTool.tsx`.
- **Required Changes:** Group the 4 real-estate views under one industry-conditional workspace using organization terminology labels (`Project` / `Property` / `Unit`).
- **Potential Risks:** Breaking NOVA Plot Explorer deep links — preserve `/plot-explorer` and `/inventory` URL aliases.

### 5.4 Data Hub
- **Purpose:** Turn messy Excel/CSV spreadsheets into clean, validated, duplicate-checked company records without data-engineering jargon.
- **Primary User:** Organization Admin, Analyst, Inventory Editor.
- **Main Information Displayed:** Guided 4-step import stepper (**1. Upload → 2. Inspect & Map → 3. Review Quality & Duplicates → 4. Import & Results**) + internal tabs: *Import Data*, *Review Duplicates & Conflicts* (formerly Record Quality), *Connected Sources & History* (formerly Data Intelligence Hub).
- **Primary Actions:** Drag-and-drop Excel/CSV, verify auto-mapped fields, review warnings/invalid rows, resolve potential duplicates/conflicts with human approval, approve import.
- **Secondary Actions:** Save mapping template, download validation CSV report, inspect file format changes ("Advanced").
- **Existing Backend Dependencies:** `/api/crm/ingestion/*`, `/api/crm/data-intelligence/*`, `/api/crm/quality/*`.
- **Existing Frontend Components to Reuse:** `UniversalIngestionWorkspace.tsx`, `DataIntelligenceHubPanel.tsx`, `RecordQualityWorkspace.tsx`.
- **Required Changes:** Wrap existing components in a clear 4-step plain-language stepper; replace jargon (*Canonical Field* → *Standard Field*, *Schema Drift* → *File Format Changes*); hide raw technical JSON behind an "Advanced Details" toggle.
- **Potential Risks:** Accidentally weakening duplicate/conflict human-review gates — never auto-merge uncertain matches.

### 5.5 Insights
- **Purpose:** Honest, executive 6-domain analytics and advisory Next Best Actions in one unified analytics hub.
- **Primary User:** Business Owner, Manager, Analyst.
- **Main Information Displayed:** 6-domain Unified Business Analytics (Customer, Properties/Real-Estate, Relationships, Campaigns, Communications, Data Health — clearly distinguishing `0` vs `Unavailable` vs `Restricted`), Evidence-Backed Next Best Actions, and Open Business Opportunities.
- **Primary Actions:** Refresh analytics, inspect supporting evidence, navigate to the recommended screen for human action, discover/review opportunities.
- **Secondary Actions:** Filter opportunities by priority/status.
- **Existing Backend Dependencies:** `GET /api/ai-bi/analytics`, `GET /api/ai-bi/recommendations`, `GET /api/crm/intelligence/overview`, `/api/crm/intelligence/opportunities`.
- **Existing Frontend Components to Reuse:** Analytics & Recommendations views from `AiBusinessIntelligenceWorkspace.tsx`, Opportunity Centre from `BusinessIntelligenceWorkspace.tsx`.
- **Required Changes:** Consolidate into `InsightsWorkspace.tsx`; eliminate duplicate summary cards.
- **Potential Risks:** Manufacturing decorative charts for empty data — keep strict honest `Unavailable` badges.

### 5.6 Campaigns
- **Purpose:** Plan, personalize, validate, and approve compliant customer campaigns.
- **Primary User:** Marketing Manager, CRM Lead, Owner.
- **Main Information Displayed:** Guided 4-stage campaign flow (*1. Details & Audience → 2. Message & Templates → 3. Compliance Validation → 4. Two-Person Approval*), campaign list with clear status badges.
- **Primary Actions:** Create campaign, preview consent-filtered audience snapshot, draft/translate message with Groq Content Studio (human review required), validate, submit/approve, hand off approved campaign to Communications.
- **Secondary Actions:** Manage versioned templates, duplicate template, configure campaign policy.
- **Existing Backend Dependencies:** `/api/crm/campaign-studio/*`.
- **Existing Frontend Components to Reuse:** `CampaignStudioWorkspace.tsx`.
- **Required Changes:** Promote `CampaignStudioWorkspace` to top-level **Campaigns**; retire duplicate legacy Stage 5.0 `CAMPAIGNS` UI sub-tab; add one-click "Launch in Communications" button for `READY_FOR_EXECUTION` campaigns.
- **Potential Risks:** Breaking approval separation-of-duties — preserve strict self-approval block.

### 5.7 Communications
- **Purpose:** Safely execute approved campaigns, monitor deliveries, answer customer replies, and enforce opt-outs/consents.
- **Primary User:** CRM Operations, Admin.
- **Main Information Displayed:** Clean sub-tabs: *Delivery Monitor* (Active runs, Delivered, Queued, Needs Attention), *Inbox & Replies*, *Consent & Opt-Outs*, *Channels* (Admin only).
- **Primary Actions:** Run preflight check, launch approved campaign, pause/resume, view customer replies, record/revoke customer consent.
- **Secondary Actions:** Retry failed messages, reconcile unconfirmed deliveries (`UNKNOWN`), configure encrypted provider credentials (WhatsApp, Email, India DLT SMS, Telegram, Mock).
- **Existing Backend Dependencies:** `/api/crm/execution/*`, `/api/crm/communications/consents`, `/api/webhooks/communications/*`.
- **Existing Frontend Components to Reuse:** `CommunicationExecutionWorkspace.tsx`, consent/channel panels from `CommunicationsWorkspace.tsx`.
- **Required Changes:** Plain-language labels (`Needs Attention` instead of `DLQ / UNKNOWN`), clear Mock vs Live mode banner, hide provider credential setup from non-admin roles.
- **Potential Risks:** Exposing secrets or allowing unapproved sends — preserve AES-256-GCM masking and 20-point pre-dispatch checks.

### 5.8 Ask AI
- **Purpose:** Focused, conversational, evidence-grounded AI business assistant powered by existing Groq Llama 3.3 70B + allowlisted domain tools.
- **Primary User:** All authorized employees.
- **Main Information Displayed:** Clean chat thread with evidence citations, answer-type badges (`Verified Fact`, `Calculated Summary`, `Reviewable Recommendation`), optional Customer/Project context bar, suggested plain-language prompts, plus secondary tabs for *Company Knowledge Docs* and *My History*.
- **Primary Actions:** Ask cross-module questions, ask follow-up questions, inspect cited records, start new conversation.
- **Secondary Actions:** Upload/manage company policy/FAQ documents (for editors/admins), open/delete private conversation history.
- **Existing Backend Dependencies:** `/api/crm/ai-bi/ask`, `/conversations`, `/documents`.
- **Existing Frontend Components to Reuse:** Chat, Docs, and History sections of `AiBusinessIntelligenceWorkspace.tsx`.
- **Required Changes:** Remove Analytics, Recommendations, and Config tabs (relocated to **Insights** and **Settings**); add contextual entry points ("Ask AI about this customer"); add backend support for reverse *"Which customers match this project?"* and *"Why was this recommended?"* questions.
- **Potential Risks:** PII leakage or hallucination — preserve `MASK_BEFORE_EXTERNAL_AI` / `BLOCK_EXTERNAL_IF_PII` and deterministic fallback.

### 5.9 Settings
- **Purpose:** Unified organization administration hub cleanly separated from daily sales workflows.
- **Primary User:** Organization Owner / Administrator.
- **Main Information Displayed:** Sub-tabs: *Company Profile & Branding*, *Team & Roles*, *AI & Privacy Policies* (Groq opt-in, PII redaction, enabled modules, recommendation policies), *Activity Log*.
- **Primary Actions:** Edit company details/logo/terminology, invite/manage team roles, configure AI/PII & module toggles, review immutable audit trail.
- **Secondary Actions:** Manage public storefront toggle.
- **Existing Backend Dependencies:** `/api/organizations/*`, `/api/saas/*`, `/api/crm/ai-bi/config`, `/api/crm/audit-logs`.
- **Existing Frontend Components to Reuse:** `TeamSettingsWorkspace.tsx`, `AuditLogViewer.tsx`, Settings form from `AiBusinessIntelligenceWorkspace.tsx`.
- **Required Changes:** Consolidate 4 scattered admin screens into 1 role-gated **Settings** workspace.
- **Potential Risks:** Non-admin confusion — hide admin-only sub-tabs when user lacks `org:manage` / `members:read` / `audit:read`.

---

## 6. Cross-Cutting Product Standards (Items 7, 14–20)

- **Simplified Terminology:** Enforce the Stage 6.0 plain-language glossary across all labels, breadcrumbs, empty states, and tooltips (no raw enum strings like `AI_BI`).
- **Organization Onboarding:** Add a dismissible 4-step **Getting Started Checklist** on Overview (*1. Upload customer/property data → 2. Review records → 3. Invite team → 4. Ask AI a question*).
- **Tenant-Specific Configuration:** Preserve 100% universal core — industry modules (like **Properties / Plot Explorer**), terminology labels, branding/logo, AI/PII policies, and enabled modules are driven strictly by organization settings.
- **Public Website (`SaasLandingView.tsx`):** Sharpen hero around *"AI-Powered Business Intelligence & Customer Relationships"*, add a concise 3-step visual flow (*Upload Data → Understand Customers → Grow Relationships*), keep zero company directory privacy, and preserve the 2 primary CTAs (*Sign In* / *Create Company Workspace*).
- **Design System Direction:** Standardize on existing Obsidian Slate + Warm Gold CSS tokens in `src/index.css`; eliminate hardcoded inline hex overrides; raise muted text contrast to WCAG AA (`>= 4.5:1`); establish strict spacing scale (`4/8/12/16/24px`), 3-level button hierarchy (Primary, Secondary, Ghost/Danger), and clean table density.
- **Mobile Experience (`360–768 px`):** Collapsible navigation drawer + sticky compact header (replacing the 4-row wrapping tab bar); responsive card-stacks for dense tables; touch targets `>= 40px`.
- **Accessibility:** Full keyboard navigation, `:focus-visible` rings, semantic `role="tablist"` / `aria-selected`, `aria-label` on icon buttons, `Escape` key & focus management on modals.
- **Missing Functionality / Integration Requirements for Stage 6:**
  1. Guided First-Time Setup Checklist on Overview.
  2. Contextual "Ask AI" & "Find Matching Properties" triggers inside Customer 360.
  3. Reverse *"Which customers match this project?"* + *"Why did you recommend this?"* tool handlers in `server/services/aiBi/unifiedTools.ts`.
  4. Route-level `React.lazy()` code splitting in `CrmDashboardView.tsx` to reduce initial JS chunk size.

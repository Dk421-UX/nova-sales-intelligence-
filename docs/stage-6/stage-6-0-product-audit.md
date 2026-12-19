# VIYAAN AI — Stage 6.0 Complete Product & Architecture Audit
**Document 1 of 5 | Mode: Strictly Read-Only Audit**

- **Project:** VIYAAN AI — Universal AI-Powered Business Intelligence Platform
- **First Business Implementation:** NOVA Life Space (Real Estate)
- **Git Branch:** `stage-2-foundation-stabilization`
- **Verified HEAD Commit:** `8b7f264` (`stage-5.8: full platform integration acceptance tests, P2 fixes, 7-viewport E2E verification, and Stage 6 UX audit`)
- **Preserved Uncommitted Stage 5.2 Working-Tree Files (Untouched):**
  - `server/repositories/dataIntelligenceRepository.ts`
  - `server/routes/dataIntelligenceApi.ts`
  - `server/services/ingestion/dataQualityAndReconciliation.ts`
  - `src/components/CRM/DataIntelligenceHubPanel.tsx`

---

## 1. Executive Summary

VIYAAN AI already possesses a mature, secure, multi-tenant backend and database foundation built incrementally from Stage 1 through Stage 5.8 (16 Express route groups, 20 domain repositories, 19 PostgreSQL migrations with `ENABLE` + `FORCE ROW LEVEL SECURITY`, 25 SQLite compatibility migrations, AES-256-GCM credential vault, raw-body HMAC webhooks, and a provider-independent Groq Llama 3.3 70B AI orchestration layer with PII redaction and deterministic fallback).

**Core Architectural Finding:**
The platform's primary limitation is **not missing backend capability** — it is **frontend architectural fragmentation and cognitive overload** caused by appending one new UI tab/panel per engineering stage. Ordinary business employees (such as NOVA Life Space sales and CRM staff) currently encounter **15 top-level workspace tabs**, overlapping screens, and engineering terminology (`AI_BI`, `Record Quality`, `Data Ingestion`, `UNKNOWN reconciliation`, `Schema Drift`).

---

## 2. Current Product Architecture (Verified in Source Code)

### 2.1 Technology Stack (Keep — Do Not Replace)
- **Frontend:** React 19, TypeScript, Vite 8 (`src/` — 41 source files, 6 top-level views, 19 CRM components, 7 customer storefront components, 1 global stylesheet `src/index.css` at 1,344 lines).
- **Backend:** Node.js, Express 5, TypeScript (`server/index.ts`, 16 routers in `server/routes/`, 20 repositories in `server/repositories/`, 50+ domain service modules in `server/services/`).
- **Database:** PostgreSQL (Supabase-compatible, migrations `0001–0019`, restricted roles `nova_app` & `nova_worker`, `FORCE RLS`) + SQLite local/test compatibility (`nova_explorer.db`, migrations `001–025`).
- **AI Integration:** OpenAI-compatible provider layer (`server/services/aiBi/providerLayer.ts`) configured for **Groq Llama 3.3 70B (`llama-3.3-70b-versatile`)** via `GROQ_API_KEY` / `GROQ_API_URL` / `GROQ_MODEL` (all three confirmed `SET` in local `.env` — values never exposed), with deterministic fallback and configurable PII redaction.

### 2.2 Multi-Tenant & Security Foundation
- **RBAC:** 13 canonical permissions in `server/services/tenant/rbacCatalog.ts` (`org:read`, `org:manage`, `members:read`, `members:manage`, `roles:read`, `roles:manage`, `projects:read`, `projects:write`, `properties:read`, `properties:write`, `imports:apply`, `drafts:publish`, `audit:read`) across 6 system role templates (`OWNER`, `ADMIN`, `INVENTORY_EDITOR`, `SALES`, `ANALYST`, `VIEWER`).
- **Tenant Derivation:** Server-derived `TenantContext` via `withSaasTenant` / `withCrmTenant` + `runScopedRead` / `runScopedWrite`; never trusts client-supplied `organizationId` alone.
- **Data Privacy:** Complete company privacy (no public company directory); `/uploads/*` and `/layouts/*` direct static access blocked (`403`), served through authenticated routes; AES-256-GCM credential encryption at rest (`server/services/communications/providers/credentialVault.ts`).

---

## 3. Complete Module & Feature Inventory (Classified)

| # | Module / Capability | Key Files (Frontend / Backend) | Evidence Status | Classification |
|---|---|---|---|---|
| 1 | **Public Viyaan AI Website** | `src/views/SaasLandingView.tsx`, `server/routes/publicApi.ts` | Verified in code + Stage 5.8 E2E | **3 — Implemented but unnecessarily complicated** (dense feature cards; needs sharper business-value storytelling) |
| 2 | **Auth, Registration, Invites & Workspace Switcher** | `src/views/SaasAuthOnboardingView.tsx`, `server/routes/saasApi.ts`, `server/services/tenant/saasAuthService.ts` | Verified in code + automated tests | **1 — Fully implemented and accessible** (missing guided first-time workspace setup checklist) |
| 3 | **Workspace Overview Dashboard** | `src/views/CrmDashboardView.tsx` (`OVERVIEW`), `server/routes/customerApi.ts` | Verified in code + E2E | **3 — Implemented but unnecessarily complicated** (duplicates KPIs shown in BI & Analytics; lacks Next Best Actions & Quick Ask) |
| 4 | **Customer Master & Customer 360** | `src/components/CRM/CustomerMasterWorkspace.tsx`, `server/repositories/customerRepository.ts`, `server/routes/customerApi.ts` | Verified in code + Stage 5.3/5.7/5.8 tests | **2 — Implemented but difficult to discover** (split across `Customer Directory`, `Purchases`, `Customer Insights`, and `Record Quality`) |
| 5 | **Purchases Ledger** | `CustomerMasterWorkspace.tsx` (`initialSubTab="PURCHASES"`) | Verified in code | **7 — Duplicate functionality** (mounts same component as `Customer Directory` as a separate top-level tab) |
| 6 | **Customer Retention, Lifecycle, Follow-ups & Segments** | `src/components/CRM/CustomerRetentionWorkspace.tsx`, `server/repositories/retentionRepository.ts`, `server/routes/retentionApi.ts` | Verified in code + Stage 4.4/5.3 tests | **2 — Implemented but difficult to discover** (separated from Customer Directory; sales reps must switch tabs to log follow-ups) |
| 7 | **Record Quality, Duplicates & Field Conflicts** | `src/components/CRM/RecordQualityWorkspace.tsx`, `server/repositories/qualityRepository.ts`, `server/routes/qualityApi.ts` | Verified in code + Stage 4.3 tests | **3 — Implemented but unnecessarily complicated** (technical terminology; isolated from Data Hub & Customer Directory) |
| 8 | **Universal Data Ingestion & Data Intelligence Hub** | `src/components/CRM/UniversalIngestionWorkspace.tsx`, `DataIntelligenceHubPanel.tsx`, `ExcelImportWizard.tsx`, `server/routes/ingestionApi.ts`, `dataIntelligenceApi.ts` | Verified in code + Stage 4.1/5.2/5.8 tests | **3 — Implemented but unnecessarily complicated** (3 overlapping import entry points; technical jargon like Schema Drift & Cataloged Assets) |
| 9 | **Real-Estate Projects, Inventory & Layout Mapper** | `CrmDashboardView.tsx` (`INVENTORY`, `HEALTH`), `InventoryTable.tsx`, `LayoutMapperTool.tsx`, `TenantPlotExplorerWorkspace.tsx`, `server/routes/crmApi.ts` | Verified in code + Stage 1–5.8 tests | **3 — Implemented but unnecessarily complicated** (spread across 4 separate tabs: `NOVA Plot Explorer`, `Inventory`, `Project Health`, `Business Intelligence`) |
| 10 | **Real-Estate Property Matching & Freshness** | `src/components/CRM/RealEstateMatchingPanel.tsx`, `server/services/intelligence/realEstateMatchingEngine.ts`, `server/routes/intelligenceApi.ts` | Verified in code + Stage 5.4/5.8 tests | **2 — Implemented but difficult to discover** (buried as a sub-tab inside `Business Intelligence` instead of accessible directly from Customer 360 and Properties) |
| 11 | **Unified AI Assistant (Groq Llama 3.3 70B + Tools)** | `src/components/CRM/AiBusinessIntelligenceWorkspace.tsx`, `server/services/aiBi/orchestrator.ts`, `unifiedTools.ts`, `providerLayer.ts`, `server/routes/aiBiApi.ts` | Verified in code + Stage 4.7/5.7/5.8 tests | **1 — Fully implemented and accessible** (strong backend; needs elevated primary navigation as **Ask AI** and contextual entry points) |
| 12 | **Unified 6-Domain Business Analytics** | `AiBusinessIntelligenceWorkspace.tsx` (`ANALYTICS`), `server/services/analytics/unifiedAnalyticsService.ts` | Verified in code + Stage 5.7/5.8 E2E | **2 — Implemented but difficult to discover** (buried inside `Ask Your Business` sub-tab while `Business Intelligence` sits separately) |
| 13 | **Next Best Action Engine** | `AiBusinessIntelligenceWorkspace.tsx` (`RECOMMENDATIONS`), `server/services/intelligence/nextBestActionEngine.ts` | Verified in code + Stage 5.7/5.8 E2E | **2 — Implemented but difficult to discover** (should appear directly on **Overview** and **Insights** for immediate daily action) |
| 14 | **Intelligent Campaign Studio** | `src/components/CRM/CampaignStudioWorkspace.tsx`, `server/repositories/campaignStudioRepository.ts`, `server/routes/campaignStudioApi.ts` | Verified in code + Stage 5.5 tests | **3 — Implemented but unnecessarily complicated** (nested inside `Communications` alongside a legacy Stage 5.0 campaign builder) |
| 15 | **Legacy Stage 5.0 Campaign Builder** | `CommunicationsWorkspace.tsx` (`CAMPAIGNS` sub-tab), `server/routes/communicationApi.ts` | Verified in code | **7 — Duplicate functionality** (superseded in UX by Stage 5.5 `CampaignStudioWorkspace`; backend consent/template tables remain shared) |
| 16 | **Multi-Channel Communication Execution Engine** | `src/components/CRM/CommunicationExecutionWorkspace.tsx`, `server/repositories/executionRepository.ts`, `server/routes/executionApi.ts`, `webhookApi.ts` | Verified in code + Stage 5.6/5.8 tests | **9 — Requires external credentials or services** for live dispatch (mock/automated execution 100% verified; UI exposes distributed-systems jargon like DLQ/UNKNOWN reconciliation to general users) |
| 17 | **Team Access, Company Settings & Activity History** | `src/components/CRM/TeamSettingsWorkspace.tsx`, `AuditLogViewer.tsx`, `server/routes/organizationApi.ts` | Verified in code | **7 — Duplicate functionality** (`Team Access` and `Company Settings` mount the same component in 2 top-level tabs; `Activity History` & `Intelligence Config` live in 2 other places) |
| 18 | **Public Tenant Storefront (NOVA Showcase)** | `src/views/CustomerHomeView.tsx`, `CustomerProjectView.tsx`, `AskNovaAI.tsx` | Verified in code + Stage 5.8 E2E | **1 — Fully implemented and accessible** (cleanly separated from private staff workspace; zero Staff CRM exposure) |

---

## 4. User-Role & Business Workflow Analysis

### 4.1 Business Owner / Administrator (e.g., NOVA Management)
- **Current Journey Friction:** Needs 4–6 tab switches (`Overview` → `Business Intelligence` → `Customer Insights` → `Ask Your Business -> Business Analytics` → `Ask Your Business -> Next Best Actions` → `Communications -> Execution Engine`) to get a complete daily executive picture.
- **Root Cause:** Executive insights, 6-domain analytics, opportunities, and Next Best Actions are scattered across 3 different top-level tabs.

### 4.2 Sales / CRM Employee (NOVA Customer-Retention Journey)
- **Intended NOVA Retention Workflow:** Find a past customer (from 13 years of history) → view purchases & preferences → check follow-up history → see matching plots in a new project → log interaction or send an approved update.
- **Current Journey Friction:** Requires jumping across `Customer Directory` (profile) → `Customer Insights` (follow-ups & activities) → `Business Intelligence -> Plot Matching` (matching) → `Communications -> Consent` (check opt-in). Even though Customer 360 backend already aggregates all of these, the UI forces tab hopping.
- **Verdict:** **Backend 100% supports the NOVA retention journey; frontend UX requires consolidation into a unified Customers workspace with contextual actions.**

### 4.3 Technical Administrator
- **Current Journey Friction:** Admin controls are split across `Team Access`, `Company Settings`, `Activity History`, `Ask Your Business -> Intelligence Config`, `Communications -> Channel Setup`, and `Communications -> Execution Engine -> Providers`.
- **Root Cause:** No unified **Settings** hub separating business configuration from technical/admin controls (and ordinary sales employees currently see technical tabs they don't need).

---

## 5. AI Integration & Groq Assessment (Verified Evidence)

- **Configuration Evidence:**
  - `server/config.ts` wires `GROQ_API_KEY`, `GROQ_API_URL` (default `https://api.groq.com/openai/v1`), and `GROQ_MODEL` (default `llama-3.3-70b-versatile`).
  - Local `.env` confirms `GROQ_API_KEY=SET`, `GROQ_API_URL=SET`, `GROQ_MODEL=SET` (values never read or exposed).
  - *Note:* Live outbound Groq API latency/quota behavior is **not** claimed as verified during this read-only audit; automated tests verify Groq HTTP 200, HTTP 429, timeout, invalid payload, and PII redaction deterministically via mock transports.
- **Implemented AI Strengths:**
  - 7 allowlisted, typed, permission-checked cross-module tools (`server/services/aiBi/unifiedTools.ts`).
  - Prompt-injection & arbitrary-SQL guards (`server/services/aiBi/orchestrator.ts`).
  - Organization-configurable PII protection (`MASK_BEFORE_EXTERNAL_AI`, `BLOCK_EXTERNAL_IF_PII`) in `server/services/aiBi/providerLayer.ts`.
  - Clean deterministic fallback when `externalAiEnabled === false` or Groq fails/times out/429s.
  - Private per-user conversation persistence (`ai_bi_conversations`, `ai_bi_messages`) and org knowledge docs (`ai_knowledge_documents`).
- **AI Gaps for Stage 6:**
  1. **UX Visibility:** Buried under `"Ask Your Business"` tab with 7 sub-tabs; needs promotion to a clean, dedicated **Ask AI** workspace + contextual "Ask AI about this customer / project" quick-launch buttons.
  2. **Follow-up Question Coverage:** Supports property comparison follow-ups (`"Why is the first one better?"`) and conversation context; adding explicit follow-up handlers for *"Why did the platform recommend this action?"* and *"Which previous customers match this new project?"* (reverse property-to-customer lookup) will elevate real-world NOVA utility.
  3. **Groq Default Clarity:** Organizations default to `deterministic_only` (safe privacy default); Settings should clearly show whether Groq Llama 3.3 70B is configured server-side and let admins opt in with one clear toggle + PII policy explanation.

---

## 6. Security, Database & External Dependencies

- **Database Baseline (Historical Verified Evidence from Stage 5.8, unchanged at `8b7f264`):**
  - PostgreSQL: Migrations `0001–0019`, `ENABLE` + `FORCE ROW LEVEL SECURITY`, restricted `nova_app` / `nova_worker` roles.
  - SQLite (`nova_explorer.db`): Migration `025`, `12` NOVA projects, `287` active properties, `0` customers (real NOVA customer dataset not yet ingested).
- **External Dependencies (Distinguished from ₹0 Local Development):**
  - **Groq API:** `GROQ_API_KEY` set locally; production requires rate-limit/usage budgeting.
  - **Communication Providers:** WhatsApp Cloud API (Meta Business + approved templates), Email (SPF/DKIM/DMARC domain + SMTP/API), India TRAI DLT SMS (PE ID + Header + Template + aggregator), Telegram Bot (BotFather token) — all require external business registration and credentials.
  - **Production Secrets & Ops:** `COMM_CREDENTIAL_MASTER_KEY`, production `JWT_SECRET`, managed PostgreSQL, HTTPS webhook ingress, and dedicated `nova_worker` process.

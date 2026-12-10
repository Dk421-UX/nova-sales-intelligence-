# VIYAAN AI — STAGE 5.0
# MASTER PRODUCT AUDIT, ARCHITECTURE REVIEW & IMPROVEMENT BLUEPRINT

- **Audit Date:** 2026-12-10
- **Repository:** `c:\Users\acer\OneDrive - ELCOT\Desktop\nova plot viewer project`
- **Verified Git Branch:** `stage-2-foundation-stabilization`
- **Verified HEAD Commit:** `75dc900` (`feat(nova-os): implement personalized communications, consent enforcement, official WhatsApp/Email adapters, customer edit/archive, and PG RLS 0012`)
- **Working Tree Status at Audit Start:** Clean (`0` modified, `0` staged, `0` untracked files)
- **Audit Mode:** Strictly read-only inspection (no features implemented, no migrations created, no data modified, no messages sent, no services purchased)

---

## A. Executive Assessment

### 1. Actual State of VIYAAN AI (Universal Platform)
VIYAAN AI has evolved from a single-tenant real-estate plot viewer into a **credible, multi-tenant Universal Data Intelligence Platform foundation** with a clean React 19 + Vite 8 frontend, Express 5 + TypeScript backend, and dual PostgreSQL (RLS-enforced, 12 migrations `0001`–`0012`) + SQLite (19 migrations `001`–`019`) persistence layer.

Verified universal capabilities already working locally:
- Multi-tenant individual user accounts, organization onboarding, invitations, RBAC (`OWNER`, `ADMIN`, `INVENTORY_EDITOR`, `SALES`, `ANALYST`, `VIEWER`), and strict server-side `TenantContext`.
- Strict company privacy: new organizations (e.g., `Viyaan AI`) receive clean empty workspaces with zero NOVA branding, zero NOVA projects, and zero NOVA KPIs.
- Universal ingestion (`.xlsx`, `.xls`, `.csv`), dataset classification, field mapping templates, data quality/cleaning, entity resolution/merge, Customer Master + Customer 360, customer lifecycle/activities/segments/follow-ups, inventory & opportunity discovery with configurable industry labels, evidence-grounded AI BI (Stage 4.7), and consent-enforced communications (Migration `0012`).

Key universal gaps remaining before commercial launch:
- Public website lacks dedicated Industry Solutions, Pricing, Documentation, and Contact pages plus SEO metadata.
- No VIYAAN AI Platform Admin control plane (separate from tenant `OWNER`).
- Legacy `/uploads` and `/layouts` static mounts lack tenant authorization, and legacy `POST /api/crm/auth/login` still coexists with SaaS auth.
- Communications execution runs synchronously inside HTTP requests rather than a persistent, rate-controlled, pauseable background queue.

### 2. Actual State of NOVA Life Space (First Pilot Customer)
NOVA Life Space (`00000000-0000-4000-8000-000000000001`, `slug: nova`) is preserved and operational as an isolated real-estate tenant inside VIYAAN AI:
- Existing verified owner (`admin@novalifespace.in`, `email_verified: 1`, `must_change_password: 1`, `["OWNER","ADMIN"]`).
- All `12` NOVA projects, `287` active inventory properties, and `19` historical imports are intact and strictly scoped to NOVA.
- Dedicated `NOVA Plot Explorer` module renders inside NOVA's authenticated workspace (`/workspaces/:novaId/plot-explorer`) while the public storefront (`/showcase/nova`) exposes public discovery only with zero Staff CRM links.

Key NOVA gaps remaining for daily real-estate operations:
- **Plot-level intelligence gap:** Opportunity discovery matches at the *project* level only, not by Plot Explorer attributes (`area_sqft`, `facing`, `price`, `city`, past plot dimensions, or structured customer preferences).
- **Plot Explorer ↔ Customer Intelligence disconnect:** Plot Explorer does not yet surface matching customers per plot or one-click targeted campaign creation from a project/plot.
- **Customer edit/archive UI gap:** Backend `PATCH /api/crm/customers/:customerId` is tested and working, but `CustomerMasterWorkspace.tsx` has no Edit/Archive/Restore UI controls wired to it yet.
- **NOVA customer/purchase data pending:** Local `nova_explorer.db` holds `0` customer and `0` purchase records; real NOVA customer spreadsheets still need controlled ingestion.

---

## B. Architecture Map

| Layer | Actual Implementation in Repository | Tenant Boundary Mechanism |
|---|---|---|
| **Frontend SPA** | React 19 + TypeScript + Vite 8 (`src/App.tsx`, `src/utils/appRouter.ts`, `src/views/*`, `src/components/CRM/*`, `src/components/Customer/*`, `src/services/api.ts`) | History API URLs (`/workspaces/:orgId/:section`), `X-Organization-Id` header, `loadEpochRef` cache invalidation on org switch |
| **Backend API** | Express 5 + TypeScript (`server/index.ts`, 12 route modules under `server/routes/`) | `authenticateToken` (HS256 JWT) + `resolveTenantContext` / `withSaasTenant` / `withCrmTenant` + `requirePermission` + Zod `.strict()` |
| **Domain Services** | `server/services/tenant/`, `ingestion/`, `quality/`, `retention/`, `intelligence/`, `aiBi/`, `communications/`, `storage/objectStorage.ts`, plus legacy `projectService.ts`, `propertyService.ts`, `ai/` | Immutable `TenantContext` passed into every repository; `objectStorage.ts` prefixes private objects by `organizationId` |
| **Repositories** | 16 modules under `server/repositories/` (`customerRepository`, `communicationRepository`, `aiBiRepository`, `intelligenceRepository`, `retentionRepository`, `qualityRepository`, `ingestionRepository`, `projectRepository`, `propertyRepository`, etc.) | Dual PostgreSQL (`runScopedRead`/`runScopedWrite` -> `withTenantTransaction` -> `SET LOCAL app.current_org_id`) + SQLite (`WHERE organization_id = ?`) |
| **Databases** | PostgreSQL 16 (authoritative SaaS target, migrations `0001`–`0012`, `ENABLE` + `FORCE ROW LEVEL SECURITY`, restricted `nova_app` & `nova_worker` roles) + SQLite (`nova_explorer.db`, migrations `001`–`019`) + legacy `supabaseSync.ts` | PostgreSQL RLS enforced at DB engine level under non-superuser `nova_app`; SQLite enforces `organization_id` in repository SQL |
| **Testing** | `tests/runAllTests.ts` (25 test groups, 306 assertions), `tests/postgres/run.ts` + `runRls.ts` (Stage 3.4–4.7 + Migration `0012` under `nova_app`), headless Chrome CDP E2E (`32` checks across `360px`–`1440px`) | Disposable temporary SQLite DBs + isolated `nova-stage34-postgres-test` container (`127.0.0.1:5433`) |

---

## C. Feature Inventory

| Feature | Existing Implementation | Actual Working Status | Missing Functionality | Dependencies | Reusability | Classification |
|---|---|---|---|---|---|---|
| **Public Landing & Auth** | `SaasLandingView.tsx`, `SaasAuthOnboardingView.tsx`, `saasApi.ts`, `saasAuthService.ts` | Working locally (sign-in, onboarding, invite, password reset, force password change) | Solutions/Pricing/Docs/Contact pages, SEO meta tags, email delivery for verification/reset in prod | SMTP/email provider in prod | High | Universal |
| **Organization & RBAC** | `0002`, `organizationApi.ts`, `saasApi.ts`, `TeamSettingsWorkspace.tsx`, `rbacCatalog.ts` | Working (6 system roles, 13 permissions, invitations, branding, logo upload) | Platform-level admin control plane, custom role editor UI | None | High | Universal |
| **Universal Data Ingestion** | `0005`, `ingestionApi.ts`, `services/ingestion/*`, `UniversalIngestionWorkspace.tsx` | Working locally (`.xlsx`/`.xls`/`.csv`, multi-sheet, classifier, mapping templates, validation, approval) | Streaming parser for very large files (>15 MB), scheduled recurring sync | `xlsx`, `objectStorage.ts` | High | Universal |
| **Data Cleaning & Entity Resolution** | `0007`, `qualityApi.ts`, `services/quality/*`, `RecordQualityWorkspace.tsx` | Working (regional phone/email normalization, conflict detection, transactional merge, merge history) | Undo/split merge workflow, automated post-import quality trigger | Customer Master | High | Universal |
| **Customer Master & 360** | `0006`, `customerApi.ts`, `customerRepository.ts`, `CustomerMasterWorkspace.tsx` | Backend complete (create, list, 360, contacts, purchases, edit/archive/restore); UI missing edit/archive/restore controls | UI Edit/Archive/Restore modal, structured customer preferences, CSV export | Ingestion, Quality | High | Universal |
| **Lifecycle, Segments & Follow-Ups** | `0009`, `retentionApi.ts`, `lifecycleAndRetentionEngine.ts`, `CustomerRetentionWorkspace.tsx` | Working (configurable universal + real-estate stages, activity dedupe, rule segments, follow-ups) | Automated reminder notifications, direct "Launch Campaign from Segment" button | Customer Master | High | Universal (w/ industry config) |
| **Inventory & Opportunity Engine** | `0010`, `intelligenceApi.ts`, `inventoryAndOpportunityEngine.ts`, `BusinessIntelligenceWorkspace.tsx` | Working (project summaries, inventory health/history, 9 opportunity types, industry terminology) | Plot-attribute matching (area/facing/price/budget), next-best-action scoring, 1-click campaign handoff | Projects, Properties, Customers | High core / RE matching adapter | Hybrid (Universal + RE Module) |
| **NOVA Plot Explorer** | `TenantPlotExplorerWorkspace.tsx`, `InteractiveLayoutViewer.tsx`, `ApartmentExplorer.tsx`, `LayoutMapperTool.tsx` | Working (12 projects, 287 properties, CAD layouts, draft/publish, tenant-scoped) | Customer-match panel per plot, plot-level price history UI, direct enquiry/campaign triggers | Projects, Properties, Layouts | Reusable for all real-estate orgs | Industry Module (NOVA Pilot) |
| **Public Storefront** | `CustomerHomeView.tsx`, `CustomerProjectView.tsx`, `publicApi.ts`, `Header.tsx` | Working (zero Staff CRM links, tenant-scoped catalog, public enquiries) | Multi-tenant custom domains, public storefront SEO | `public_catalog_enabled` | Reusable for opting-in orgs | Industry Module |
| **Communications & Consent** | `0012`, `communicationApi.ts`, `communicationRepository.ts`, `channelAdapters.ts`, `personalizer.ts`, `CommunicationsWorkspace.tsx` | Working locally & PG RLS verified (consent gate, templates, drafts, approve, execute, idempotency, auto-STOP) | Persistent queue/worker, rate throttling, retry/backoff, pause, segment/plot picker, Meta HMAC webhooks, Telegram/SMS adapters, org-switch reload fix | Official Meta WABA / SMTP creds for live send | High | Universal |
| **Evidence-Grounded AI BI** | `0011`, `aiBiApi.ts`, `services/aiBi/*`, `AiBusinessIntelligenceWorkspace.tsx` | Working (provider-independent layer, deterministic fallback, RAG docs, prompt-injection guard, campaign-reply queries) | Streaming responses, scheduled executive digests, workflow triggers | Optional cloud/local LLM | High | Universal |
| **Legacy Public Ask Nova AI** | `aiApi.ts`, `services/ai/*`, `AskNovaAI.tsx` | Working for NOVA storefront | Still separate from Stage 4.7 `aiBi` engine; NOVA-specific copy | Optional Groq/LLM | Low | NOVA-Specific (consolidate later) |

---

## D. Website & UX Audit (Page-by-Page)

| Page / Screen | File(s) | Verified Working | Concrete Issues / Improvement Priorities |
|---|---|---|---|
| **Public Landing (`/`)** | `src/views/SaasLandingView.tsx` | Clean Viyaan AI branding, 2 primary actions (`Sign In`, `Create Company Workspace`), responsive (`360px`–`1440px`), zero NOVA leakage | Missing Industry Solutions, Pricing, Documentation, Contact sections; missing SEO OpenGraph/meta description tags |
| **Auth & Onboarding (`/auth/*`)** | `src/views/SaasAuthOnboardingView.tsx` | Email/password login, show/hide password, Forgot Password + Reset, atomic company registration + optional logo upload, invite acceptance, force password change | Needs clearer first-time onboarding checklist after workspace creation; email verification link delivery pending SMTP |
| **Workspace Selector (`/workspaces`)** | `src/App.tsx` | Shows only authorized organizations, never redirects to landing, blocks unauthorized org URLs | Add quick workspace metadata (industry badge, role badge, last active) |
| **Overview (`/overview`)** | `src/views/CrmDashboardView.tsx` | Tenant-scoped KPIs (Viyaan AI: `0/0`, NOVA: `12/287`), quick action cards, empty state with Create Project CTA | Add Next-Best-Action summary widget & recent campaign performance card |
| **NOVA Plot Explorer (`/plot-explorer`)** | `src/components/CRM/TenantPlotExplorerWorkspace.tsx` | Interactive layout viewer, apartment explorer, filters, property detail sheet, strictly scoped to real-estate tenants | Does not show matching interested customers for a selected plot or 1-click "Message Matching Customers" |
| **Customer Directory (`/customers`)** | `src/components/CRM/CustomerMasterWorkspace.tsx` | Search, status filter, Customer 360 drawer, add customer, add contact, record purchase | **P1:** Missing Edit / Archive / Restore UI (backend `PATCH` already exists); technical heading `"Transaction Provenance"` should use plain business wording |
| **Customer Insights (`/insights`)** | `src/components/CRM/CustomerRetentionWorkspace.tsx` | Lifecycle evaluation, activity timeline, segment builder, follow-ups | Missing 1-click "Create Campaign from Segment" handoff into Communications Centre |
| **Business Intelligence (`/intelligence`)** | `src/components/CRM/BusinessIntelligenceWorkspace.tsx` | Project intelligence, inventory filtering, opportunity discovery & human review, industry labels | Opportunity cards lack direct "Draft Personalized Message" action |
| **Communications Centre (`/communications`)** | `src/components/CRM/CommunicationsWorkspace.tsx` | 4 tabs (Campaigns, Consent & Opt-Outs, Templates, Channel Setup), draft editor, approve/execute/cancel | **P0:** Missing `organizationId` prop/reload on org switch; **P1:** no segment/customer picker, no plot recommendation selector, uses browser `window.confirm`, no pause/progress bar for queued sends |
| **Ask Your Business (`/ask-business`)** | `src/components/CRM/AiBusinessIntelligenceWorkspace.tsx` | Grounded answers, evidence citations, honest `Insufficient Records` state, private conversations, knowledge docs | Add suggested real-estate & retention prompts (e.g., *"Which previous buyers match available plots in Nova Diya Gardens?"*) |
| **Team & Settings (`/team`, `/settings`)** | `src/components/CRM/TeamSettingsWorkspace.tsx` | Invitations, role management, branding, logo upload, module settings | Add clear permission-denied explanatory banners for `VIEWER`/`SALES` roles |

---

## E. NOVA Complete Real-Estate Operating System Audit

1. **Verified Data Integrity:** `12` projects, `287` properties, `19` imports owned 100% by `00000000-0000-4000-8000-000000000001`. Zero duplicates or cross-tenant leaks.
2. **Retention Intelligence Readiness Check:**
   - *Inactive relationships?* **Yes** (`lifecycleAndRetentionEngine.ts` + `INACTIVE_CUSTOMER_REVIEW`).
   - *Unresolved enquiries?* **Yes** (`UNRESOLVED_ENQUIRY` + `AVAILABLE_INVENTORY_MATCH` at project level).
   - *Customers who responded to earlier campaigns?* **Yes** (`comm_messages.reply_text` + Stage 4.7 `communications_and_campaigns_summary`).
   - *Previous buyers interested in a newly launched project / specific matching plots?* **Partial** — currently matches only by project-level enquiry or prior purchase in another project; does **not** yet match by **plot area (`area_sqft`), facing, verified price band, city/corridor, or explicit customer preference profile**!
3. **Plot Explorer Integration Requirement:** All inventory reads already query the single authoritative `projects` + `properties` tables (no second inventory database exists). Stage 5.3 must build a deterministic, evidence-citing **Plot Matching & Next-Best-Action Engine** directly over `projects`, `properties`, `customers`, `customer_purchases`, `enquiries`, and a new `customer_preferences` table.

---

## F. Communication & One-Click Campaign Audit

| Pipeline Stage | Current Status | Audit Finding |
|---|---|---|
| 1. Audience Selection | Partial | Backend supports `customerIds` & `segmentId` (param accepted, though `segmentId` filtering is not yet evaluated inside `createCampaignWithPersonalizedDrafts`!), UI lacks segment/customer picker |
| 2. Eligibility & Consent | **Strong** | Strictly enforces `OPTED_IN` + valid channel address; blocks `OPTED_OUT` and `UNSPECIFIED` as `BLOCKED_CONSENT` even for `OWNER` |
| 3. Duplicate Prevention | **Strong** | Deduplicates customer IDs at creation + `UNIQUE (organization_id, campaign_id, customer_id)` + idempotent `COMPLETED` replay |
| 4. Personalization | Partial | Grounded deterministic personalizer works for 7 purposes with opt-out notice; lacks `FESTIVAL_GREETING`, `REFERRAL_INVITATION`, verified plot attributes (`property_number`, `area_sqft`, `facing`, `price`), and optional AI wording variation |
| 5. Preview & Human Approval | **Strong** | Individual draft editing + explicit `DRAFT -> APPROVED` gate + `confirmed: true` execution gate |
| 6. Provider Validation | **Strong** | Refuses fake sends; returns `CHANNEL_NOT_CONFIGURED` or `CHANNEL_DISABLED`; blocks unapproved WhatsApp templates |
| 7. Persistent Queue & Rate-Controlled Execution | **Missing (P1)** | `executeCampaign` loops synchronously inside the Express request handler; no persistent queue table, no worker batching/rate limiting, no retry/backoff, no emergency pause |
| 8. Delivery, Replies & Opt-Outs | Partial | DB recording + automatic `STOP`/`UNSUBSCRIBE`/`OPT OUT` opt-out works; **missing** public Meta webhook `GET` verify challenge & `POST` `X-Hub-Signature-256` HMAC verification |
| 9. Multi-Channel Adapters | Partial | Official WhatsApp Cloud API (`WHATSAPP_OFFICIAL`) & Email relay (`EMAIL_SMTP`) exist; official **Telegram Bot API** & **SMS** adapters not yet built |

---

## G. Security, Tenant Isolation & Data Integrity Audit

### Verified Strengths
- PostgreSQL `0001`–`0012`: `ENABLE` + `FORCE ROW LEVEL SECURITY` verified under non-superuser `nova_app` role; `test:postgres` and `test:rls` pass with `0` cross-tenant leaks.
- Server-derived `TenantContext` rejects spoofed `X-Organization-Id` headers with HTTP `403`.
- Private company logos and ingestion files use tenant-prefixed `objectStorage.ts` with path-traversal protection.
- Passwords hashed with `bcrypt`; reset tokens stored as SHA-256 hashes with expiry; no secrets committed to Git.

### Concrete Security & Integrity Issues Found
1. **P0-1 — Unauthenticated Static `/uploads` and `/layouts` Mounts (`server/index.ts:76-78`):** Layout files on disk are served via `express.static` without organization authorization. Must migrate layout reads behind tenant-scoped authenticated (or public-catalog-verified) endpoints.
2. **P0-2 — Legacy Dual Auth Fallback (`server/routes/crmApi.ts:116,138`):** Legacy `POST /api/crm/auth/login` + `requireRole` fallback allows legacy `users` rows without `saas_memberships` to operate without `req.tenantContext` in SQLite mode. Must deprecate/consolidate into unified SaaS auth with mandatory `TenantContext`.
3. **P0-3 — Missing `organizationId` Reload Dependency in `CommunicationsWorkspace.tsx:62-64`:** Switching organizations while on `/communications` can temporarily display the previous organization's campaigns/consents until manual refresh.
4. **P1-1 — Unscoped NOVA Official Site Sync (`server/routes/crmApi.ts:343`):** `POST /api/crm/projects/:slug/sync-official` invokes `officialWebsiteService` (hardcoded to `novalifespace.in`) without restricting to NOVA or org-configured official domains.
5. **P1-2 — Missing HTTP Security Headers (`server/index.ts`):** Add `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, and safe `CSP`.
6. **P1-3 — External Webhook Authentication (`server/routes/communicationApi.ts:239`):** Separate internal admin simulation endpoint from public provider webhook endpoints guarded by cryptographic HMAC (`X-Hub-Signature-256`) and verify token.

---

## H. Cost Report (₹0 Development Budget & Commercial Breakdown)

Designed for **8 GB RAM / Intel i5** workstation with **₹0 development expenditure**:

| Component | Development / Local Testing | Cost Classification | Free Option / Adapter Strategy | Unavoidable Commercial Cost (Production) |
|---|---|---|---|---|
| **Frontend + Backend Runtime** | Vite + Express + TypeScript (`tsx`) | **Free** | Local Node.js; free-tier Render/Fly/Railway for staging (sleep/RAM limits) | Paid small VPS / managed container (₹500–₹2,000/mo) for 24/7 uptime |
| **Database (PostgreSQL + RLS)** | Local Docker `postgres:16` / SQLite | **Free** (dev) / **Free-tier limited** (cloud) | Supabase Free Tier (500 MB DB, pauses on inactivity) or self-hosted Postgres | Supabase Pro (~$25/mo) or managed Postgres for production SLA & backups |
| **Private Object Storage** | Local private directory (`objectStorage.ts`) | **Free** (dev) / **Free-tier limited** (cloud) | Supabase Storage Free (1 GB) / Cloudflare R2 Free (10 GB) | Usage-based storage & egress |
| **Background Job Queue** | PostgreSQL-backed queue table (`FOR UPDATE SKIP LOCKED`) | **Free** | Reuses existing PostgreSQL — zero Redis/RabbitMQ RAM or cost! | Included in PostgreSQL |
| **AI Business Intelligence** | Deterministic engine (always works at ₹0) + mock tests | **Free** (core) / **Optional usage-based paid** | Deterministic BI + optional free-tier Groq/Gemini API keys via `providerLayer.ts` | Usage-based LLM API tokens only when org enables cloud AI synthesis |
| **WhatsApp Business Platform** | Mock `fetchImpl` in automated tests | **Usage-based paid (production)** | Zero cost in dev/test; adapter validates credentials without sending | Official Meta conversation-based pricing (marketing/utility templates per recipient) |
| **Email Delivery (SMTP/Relay)** | Mock `fetchImpl` in automated tests | **Free-tier limited / Usage-based paid** | Brevo / Resend / Zoho Mail free tiers (100–300 emails/day) | Paid transactional email plan for higher volume |
| **Telegram Bot API** | Mock `fetchImpl` in automated tests | **Free** | Official Telegram Bot API is free for opted-in subscribers | ₹0 API fee (requires user opt-in) |
| **SMS (India DLT)** | Mock `fetchImpl` in automated tests | **Production paid** | Optional adapter only when org registers DLT + SMS gateway | DLT registration + per-SMS gateway fee |

---

## I. Prioritized Improvement Roadmap

### P0 — Security, Data Integrity & Critical Functional Defects
- **P0-1:** Replace unauthenticated `/uploads` and `/layouts` static mounts with tenant-authorized / public-catalog-verified file serving.
- **P0-2:** Remove legacy `withCrmTenant` fallback without `TenantContext`; unify auth onto `saas_users` / `platform_users`.
- **P0-3:** Pass `organizationId` into `CommunicationsWorkspace.tsx` and reset/reload all communication state immediately on org switch.
- **P0-4:** Evaluate `segmentId` inside `communicationRepository.createCampaignWithPersonalizedDrafts` (currently accepted in payload/DB but not filtering recipients).

### P1 — Core Product Workflows
- **P1-1:** Wire Customer Edit, Archive, and Restore UI in `CustomerMasterWorkspace.tsx` to `PATCH /api/crm/customers/:customerId`.
- **P1-2:** Guard `POST /api/crm/projects/:slug/sync-official` to NOVA / org-configured official site URLs and add HTTP security headers.
- **P1-3:** Build **NOVA Plot Matching & Next-Best-Action Engine** (`customer_preferences` + deterministic matching against Plot Explorer `area_sqft`, `facing`, `price`, `city`, purchase history) and embed it in Plot Explorer & Customer 360.
- **P1-4:** Upgrade Communications Centre to **Campaign Studio** (segment/customer picker, plot-recommendation attachment, `FESTIVAL_GREETING` & `REFERRAL_INVITATION`, rich in-app confirmation modal, and 1-click handoff from Segments/Opportunities/Plot Explorer).
- **P1-5:** Build **PostgreSQL-backed Persistent Dispatch Queue & Rate-Controlled Worker** (`comm_dispatch_jobs`, batch rate limits, retry/backoff, emergency pause/resume, concurrency locking, and official Meta HMAC webhook verification).

### P2 — Important Intelligence & UX Improvements
- **P2-1:** Complete Public VIYAAN AI Website (Industry Solutions, Pricing, Documentation, Contact, SEO meta tags) + guided first-time workspace onboarding checklist.
- **P2-2:** Add official **Telegram Bot API** and **SMS** channel adapters under the provider-independent interface.
- **P2-3:** Optional grounded AI wording variation in Campaign Studio (strictly locked to verified property/customer facts) + AI BI natural-language retention & plot-matching prompts.
- **P2-4:** Add dedicated VIYAAN AI Platform Admin control plane (strictly separate from tenant `OWNER`).

### P3 — Advanced Capabilities & Future Enhancements
- **P3-1:** Scheduled automated follow-up & retention digest workflows (PostgreSQL-backed scheduler).
- **P3-2:** Multi-industry vertical packs (Retail, Healthcare, Education) using the same universal engine.
- **P3-3:** Production Supabase cutover, NOVA real customer spreadsheet ingestion, and live WABA/SMTP pilot activation.

---

## J. Stage 5 Implementation Plan (Workstreams 5.0–5.7)

| Workstream | Scope & Components to Reuse | Required Changes (DB / Backend / Frontend) | Security & External Deps | Acceptance Criteria & Complexity | Cost Impact |
|---|---|---|---|---|---|
| **5.0 (Current)** | Master audit, architecture review & blueprint | Read-only inspection + `docs/stage-5/stage-5-master-audit.md` | No mutations, no live sends | Complete evidence-backed audit signed off by operator (**Low**) | ₹0 |
| **5.1 — Universal SaaS Website, Onboarding & Workspace Hardening** | Reuse `SaasLandingView`, `SaasAuthOnboardingView`, `CrmDashboardView`, `objectStorage.ts`, `saasApi.ts` | **DB:** None (or optional `platform_admins` table). **BE:** Close P0-1/P0-2/P1-1/P1-2 (secured layout serving, remove legacy auth fallback, HTTP security headers, org-scoped official sync). **FE:** Add Solutions/Pricing/Docs/Contact sections, SEO meta, first-time onboarding checklist, plain-language copy polish, `CommunicationsWorkspace` org-switch fix (P0-3). | Zero tenant leak; security headers verified; no NOVA branding on generic orgs. External: none. | Security regression tests + Chrome E2E across `360px`–`1440px` pass; `0` unauthenticated private file leaks (**Medium**) | ₹0 |
| **5.2 — Universal Customer & Relationship Intelligence** | Reuse `customerRepository`, `retentionRepository`, `CustomerMasterWorkspace`, `CustomerRetentionWorkspace` | **DB:** Additive migration (`customer_preferences` table w/ RLS + SQLite parity). **BE:** Customer preferences CRUD, CSV export (formula-safe), evaluate `segmentId` cleanly in shared helper. **FE:** Wire Edit/Archive/Restore customer modal, preferences panel in Customer 360, 1-click "Create Campaign from Segment" button. | RLS `ENABLE`+`FORCE` on `customer_preferences`; CSV formula injection escaping. External: none. | Unit + PG RLS tests for preferences & edit/archive; UI E2E edits/archives/restores customer cleanly (**Medium**) | ₹0 |
| **5.3 — NOVA Real-Estate Matching & Next-Best-Action Engine** | Reuse `inventoryAndOpportunityEngine.ts`, `TenantPlotExplorerWorkspace.tsx`, `projects` + `properties` tables (zero inventory duplication) | **DB:** Optional match-audit cache or compute deterministically on-read/on-run into `business_opportunities`. **BE:** Plot-level matching (`area_sqft`, `facing`, `price`, `city`, past project/plot profile) + ranked Next-Best-Action with source record IDs & explanations. **FE:** "Matching Customers" drawer inside NOVA Plot Explorer + "Matching Plots" card in Customer 360. | Strictly read-only over authorized tenant records; never fabricates intent. External: none. | Deterministic unit + PG RLS tests verify exact plot matches & evidence citations; zero hallucinated prices (**Medium-High**) | ₹0 |
| **5.4 — Intelligent Campaign Studio & Personalization** | Reuse `personalizer.ts`, `communicationRepository.ts`, `CommunicationsWorkspace.tsx`, `providerLayer.ts` | **DB:** Optional `recommended_property_ids` JSONB on `comm_messages`/`comm_campaigns`. **BE:** Implement `segmentId` audience resolution (P0-4), add `FESTIVAL_GREETING` & `REFERRAL_INVITATION`, embed verified plot details (`property_number`, `area_sqft`, `facing`, `price`) into personalizer, optional grounded AI wording variation. **FE:** Segment/customer selector, plot recommendation picker, rich confirmation dialog with recipient count & sample preview. | Consent gate & verified-fact guardrails enforced before preview & send. External: optional LLM key for wording variation (deterministic default ₹0). | Automated tests confirm segment targeting, plot-grounded copy, zero invented offers, and consent blocking (**Medium-High**) | ₹0 dev / Optional LLM tokens |
| **5.5 — Reliable Multi-Channel Communication Execution** | Reuse `channelAdapters.ts`, `communicationRepository.ts`, `communicationApi.ts` | **DB:** Additive migration (`comm_dispatch_jobs` queue table w/ RLS, retry counts, `PAUSED` campaign state). **BE:** PostgreSQL-backed rate-controlled batch worker (`SKIP LOCKED`), exponential backoff retry, emergency Pause/Resume endpoints, official Meta `GET` verify + `POST` `X-Hub-Signature-256` HMAC webhook handler, Telegram Bot API & SMS adapters. **FE:** Live queue progress bar, Pause/Resume button, failure breakdown & retry action. | Cryptographic webhook HMAC verification; strict concurrency & idempotency; no unofficial automation. External: live Meta WABA / SMTP / Telegram / SMS creds only for prod. | Mock-adapter concurrency, retry, pause/resume, idempotency, and HMAC signature tests pass in SQLite + PG RLS (**High**) | ₹0 dev / Usage-based WhatsApp & SMS in prod |
| **5.6 — AI Business Intelligence & Workflow Automation** | Reuse `services/aiBi/*`, `AiBusinessIntelligenceWorkspace.tsx` | **DB:** Additive `automation_rules` / `automation_runs` (RLS-enforced) for safe human-reviewed suggestions (never silent marketing blasts). **BE:** Add plot-matching & retention query intents to `orchestrator.ts`; add read-only scheduled digest / follow-up reminder rules. **FE:** Suggested NOVA retention/plot prompts + Automation Rules review screen. | AI remains strictly read-only; automations only create drafts/reminders, never auto-send marketing messages. External: optional LLM. | Prompt-injection, cross-tenant, and deterministic fallback tests pass (**Medium**) | ₹0 dev / Optional LLM tokens |
| **5.7 — Retention Analytics, NOVA Pilot & End-to-End Validation** | Reuse `novaMigrationTool.ts`, `UniversalIngestionWorkspace`, `chrome_e2e.mjs` | **DB:** Controlled production Supabase migration dry-run (`0001`–latest). **BE:** Retention & campaign attribution analytics endpoints. **FE:** Executive Retention & Campaign ROI view. **QA:** Full regression, PG RLS audit, multi-viewport Chrome E2E, and NOVA real-data pilot rehearsal. | Explicit operator approval before any production DB change; real customer consent records required before live sends. | 100% automated, PG RLS, and Chrome E2E pass; operator pilot sign-off checklist complete (**Medium**) | ₹0 dev / Prod hosting + messaging usage |

---

## K. Risks & External Dependencies

1. **NOVA Real Customer Data:** Actual NOVA customer & purchase spreadsheets must be provided and ingested before NOVA can run live retention campaigns (`0` local customer records today).
2. **Official Meta WhatsApp Business Platform Approval:** Requires Meta Business verification, WABA ID, Phone Number ID, permanent access token, approved message templates, and HTTPS webhook endpoint before any live WhatsApp send.
3. **Customer Opt-In Consent Records:** Live marketing/announcement messages cannot legally or technically be dispatched until explicit `OPTED_IN` consent is recorded per customer/channel.
4. **Production Hosting & Supabase Cutover:** Requires operator-approved production migration run (`0001`–`0012`+) and restricted `nova_app` role provisioning on production PostgreSQL.
5. **Hardware Envelope (8 GB RAM / i5):** All proposed Stage 5.1–5.7 designs deliberately avoid Redis, Kafka, microservices, and mandatory local LLMs—keeping total local RAM footprint lightweight using PostgreSQL + Node.js.

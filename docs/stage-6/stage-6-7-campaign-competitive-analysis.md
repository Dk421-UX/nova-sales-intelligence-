# VIYAAN AI — Stage 6.7 Campaign Competitive Analysis
## Comparative Evaluation: Webtrix24 CRM vs. VIYAAN AI

**Competitor Evaluated:** **Webtrix24 CRM** (`https://webtrix24.com`, developed by Webtrix Solutions)  
**Evaluation Policy:** Based strictly on verified publicly documented capabilities of Webtrix24 (`webtrix24.com` and official product channels). Capabilities that cannot be verified publicly are marked **Unknown / Not publicly verified**. No proprietary code, branding, or UI is copied. No unsupported superiority claims are made.

---

## 1. Competitor Profile (Verified Public Scope)
Webtrix24 is an India-focused all-in-one SMB CRM and business management platform serving sales teams and verticals (e.g., insurance agents, IT rentals, service SMBs). Verified public capabilities include:
- Multi-source lead capture (Facebook, Instagram, IndiaMART, JustDial, WhatsApp) into a unified sales pipeline.
- Coordinated multi-channel marketing across **WhatsApp, Email, and SMS**.
- Deep WhatsApp CRM integration: live chat from CRM, automated replies, document/invoice sharing, and automated follow-up / renewal / payment reminder triggers.
- Audience segmentation for targeted outreach (birthday wishes, renewal reminders, cross-selling).
- Custom dashboards and reporting for team productivity, sales pipeline, cash flow, and campaign tracking.

---

## 2. Capability Comparison Matrix

| Capability | Webtrix24 Verified Public Position | VIYAAN AI Current Position (Post-Stage 6.7) | Identified Gap | Priority |
|---|---|---|---|---|
| **Multi-Tenant Enterprise Isolation (RLS + RBAC)** | Unknown / Not publicly verified at PostgreSQL RLS level (SMB-oriented SaaS) | Implemented: PostgreSQL RLS (`NOBYPASSRLS` roles `nova_app`/`nova_worker`), TenantContext, RBAC, AES-256-GCM org vault | Live Docker RLS re-verification pending Docker start | P1 (Ops) |
| **Lead Capture Integrations (Meta Ads / IndiaMART / JustDial)** | Verified: Built-in native lead capture from Facebook, Instagram, IndiaMART, JustDial, WhatsApp | Not implemented as native ad/portal connectors; ingests via Universal Data Hub (Excel/CSV) & APIs | Missing native portal webhook lead connectors | P2 (Post-6.7) |
| **Purchase-Date Intelligence & Recency Cohorts** | Basic renewal/date triggers verified; month-only date precision unknown | Implemented (Stage 6.7): Excel serial/Indian/ISO/Month-only parser (no day `01` fabrication), configurable purchase-recency cohorts (`Recent`/`Existing`/`Long-Term`) | Needs real NOVA customer workbook validation | P1 (Data) |
| **Explainable Historical Relationship Priority** | Unknown / Not publicly verified | Implemented (Stage 6.7): Evidence-only weighted priority strictly separated from purchase recency, showing breakdown + missing evidence | Admin tuning with NOVA team in UAT | P1 (UAT) |
| **Customer 360 & Data Provenance** | Unified CRM timeline verified; row-level spreadsheet provenance unknown | Implemented: Full Customer 360 with source filename/sheet/row provenance, entity merge audit, matching history, inbound replies, cohorts & priority | Requires real customer data for UAT | P1 (Data) |
| **Audience Segmentation** | Verified: Basic audience grouping for reminders & cross-selling | Implemented: AND/OR dynamic segments, consent/suppression pre-check, inclusion/exclusion explanations, immutable approval snapshots | Nested UI query builder can be enriched further | P2 |
| **Customer-Level Personalized Strategy & Drafts** | Template broadcasts & reminder triggers verified; explainable per-customer AI strategy briefs unknown | Implemented (Stage 6.7): Per-customer context brief, strategy angle, recorded facts used, populated vs missing vars, human-edit override, Groq + deterministic fallback | Requires UAT feedback on copy quality | P1 |
| **Multi-Channel Official Execution (WhatsApp / Email / SMS / Telegram)** | Verified: Live WhatsApp, Email, SMS operational for paying customers | Implemented: All 4 official adapters (`meta_whatsapp`, `configurable_email`, `india_dlt_sms`, `telegram_bot`), DLT checks, HMAC webhooks, timeout→`UNKNOWN` reconciliation | **Blocked on live external credentials & HTTPS webhooks** | P0 (External) |
| **WhatsApp Live Two-Way Agent Chat Inbox** | Verified: Live WhatsApp chat & document/invoice sharing inside CRM | Partial: Inbound replies & opt-out `STOP` handling recorded in Customer 360 & Delivery Activity; real-time bidirectional live chat UI not built | Missing live two-way conversational chat workspace | P2 (Post-6.7) |
| **Bounded Campaign Journey Automation** | Verified: Triggered follow-ups & renewal reminders | Implemented (Stage 6.7): Bounded multi-step journeys with entry/exit rules, max message frequency cap, reply/no-response branching, opt-out exit, human escalation | Requires persistent cron/worker scheduler in production | P1 (Prod) |
| **Approval Governance & Separation of Duties** | Unknown / Not publicly verified | Implemented: Explicit pre-execution validation, two-person approval option, immutable audience snapshots, audit trail | Strong differentiator — keep simple for SMBs | Verified |
| **Honest Delivery & Performance Analytics** | Sales/conversion dashboards verified; explicit delivery vs submission distinction unknown | Implemented: Explicit denominators, `Unavailable` vs `0%`, separates `SUBMITTED`/`DELIVERED`/`READ`/`REPLIED`/`UNKNOWN`, Honest Attribution Policy | Requires live webhook events to validate real rates | P1 (External) |
| **Industry-Specific Real-Estate Intelligence (Plot Matching & Layouts)** | Not a real-estate plot/layout platform | Implemented: Deterministic property matching, inventory freshness, calibrated raster/polygon Plot Explorer, safe deletion guard | Needs NOVA layout calibration with real plots | P1 (Data) |

---

## 3. Feature Priority Matrix for VIYAAN AI

| Priority | Action | Business Rationale |
|---|---|---|
| **P0 (Immediate External Activation)** | Provision official WhatsApp Cloud API & verified Email credentials + public HTTPS webhook | Webtrix24's biggest practical advantage today is live out-of-the-box WhatsApp/Email execution; VIYAAN AI's adapters are built and ready once credentials are activated. |
| **P1 (Delivered in Stage 6.7)** | Customer-level explainable strategy & drafts, purchase-recency cohorts, explainable relationship priority, 4-channel Campaign Studio parity, bounded journey automation | Differentiates VIYAAN AI for 13-year historical customer bases (like NOVA) where generic blast broadcasts fail. |
| **P2 (Next Product Roadmap)** | Two-way live WhatsApp conversation inbox & native lead portal webhooks (Meta Lead Ads, IndiaMART, JustDial) | Closes the top operational gap vs. Indian SMB CRMs like Webtrix24 without compromising governance or multi-tenancy. |

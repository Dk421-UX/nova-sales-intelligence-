# VIYAAN CONNECT — Master Architecture & Architecture Decision Record (ADR)

**Project:** VIYAAN CONNECT (Integrated into VIYAAN AI)  
**Phase:** Phase 1 — Master Architecture, Research & System Audit  
**Baseline Verified:** Branch `stage-2-foundation-stabilization` @ `93fa366` (Stage 6.7 complete; `496/496` tests passing)  
**Target Pattern:** **Modular Monolith (Option A + Selective Permissive Components / Option D)** — Native React 19 + Express 5 + PostgreSQL 16 + `ws` (MIT) / SSE + Nodemailer (MIT-0), with optional Valkey (BSD-3) and Caddy (Apache 2.0) in production.

---

## 1. Executive Architectural Decision (ADR-001)

### Question Evaluated
Should VIYAAN CONNECT be built using:
- **Option A:** Native React + Express + PostgreSQL communication modules inside VIYAAN AI.
- **Option B:** Matrix Synapse (`element-hq/synapse`) + Element Web.
- **Option C:** Chatwoot Community Edition (`chatwoot/chatwoot`).
- **Option D:** Carefully justified combination (Native Modular Monolith + permissive open-source transport/infra).
- **Option E:** Another open-source messaging platform.

### Decision: **Adopt Option D (Native Modular Monolith inside VIYAAN AI + Permissive Open-Source Transport & Infrastructure)**

**Do NOT deploy Matrix Synapse, Element Web, Chatwoot, Redis (RSALv2/SSPLv1), or MinIO (AGPLv3).**

### Why This Decision Wins on Architecture, Security, Licensing & Cost
1. **Reuses ~75% of VIYAAN AI's Verified Communication Stack:** VIYAAN AI already implements `customers`, `customer_comm_consents`, `comm_provider_configs` (AES-256-GCM vault), `comm_executions`, `comm_execution_items`, `comm_delivery_events`, `comm_inbound_messages`, `comm_suppressions`, `campaign_customer_strategies`, `campaign_journeys`, all 4 external provider adapters (`meta_whatsapp`, `configurable_email`, `india_dlt_sms`, `telegram_bot`), `TenantContext`, RBAC, and PostgreSQL RLS (`0001–0020`). Adding Matrix or Chatwoot would duplicate customers, contacts, auth, and databases.
2. **Zero Forced Customer App Install:** Real-estate and SMB customers will not install Element or register Matrix IDs (`@user:domain`). A lightweight authenticated **Web Customer Portal** (mobile-first PWA/web view with magic-link / OTP login + Web Push / Email fallback) gives customers instant zero-friction two-way messaging with zero per-message WhatsApp fees when they engage in-portal.
3. **Zero AGPL / Enterprise License Traps:** Matrix Synapse (`AGPLv3`), Element Web (`AGPLv3`), MinIO (`AGPLv3`), and Chatwoot Enterprise (`proprietary enterprise/` directory) impose viral copyleft or paid-feature gates. Our chosen stack uses strictly permissive licenses (`PostgreSQL License`, `MIT`, `MIT-0`, `BSD-3-Clause`, `Apache 2.0`).
4. **8 GB RAM Local Dev Friendly:** Running Synapse (~1–2 GB) or Chatwoot Rails + Sidekiq + Redis + separate Postgres (~2–3 GB) alongside Vite + Express + Chrome on Windows 11 i5 / 8 GB RAM causes heavy swapping. Our native modular monolith adds **~15–30 MB RAM** locally (zero extra Docker services required in dev!).

---

## 2. System Architecture Diagram

```mermaid
flowchart TB
  subgraph Clients["Clients (HTTPS / WSS)"]
    StaffWeb["Staff Workspace (React 19 + Vite)\nShared Inbox, Team Chat, Campaigns, CRM"]
    CustPortal["Customer Web Portal (React 19 PWA)\nZero-App-Install Messaging, Docs, Preferences"]
    ExtUsers["External Customers\nEmail / WhatsApp / SMS / Telegram"]
  end

  subgraph Edge["Edge / Reverse Proxy (Production Only)"]
    Caddy["Caddy 2 (Apache 2.0)\nAuto TLS 1.3, HSTS, HTTP/2, WSS Proxy"]
  end

  subgraph Monolith["VIYAAN AI + VIYAAN CONNECT Modular Monolith (Express 5 + Node.js)"]
    Auth["Auth + TenantContext + RBAC\nJWT / Refresh / Portal Magic-Link & OTP"]
    RT["Realtime Gateway (ws MIT + SSE)\nTenant-Scoped Rooms & Presence"]
    Hub["Communication Hub & Shared Inbox\nThreads, Assignments, SLAs, Internal Notes"]
    Team["Internal Team Messaging\nChannels, DMs, @Mentions, Record Links"]
    Notif["Notification Engine\nIn-App, Web Push (MIT), Email Digest"]
    Email["Email Adapter\nNodemailer SMTP/IMAP + HTTP API"]
    Camp["Existing Stage 5.5/6.7 Campaigns & Journeys"]
    Exec["Existing Stage 5.6 Execution Queue & Adapters\nWhatsApp / Email / SMS DLT / Telegram"]
    AI["Existing Stage 5.7 AI Assistant\nPII Redaction + Groq + Deterministic Fallback"]
  end

  subgraph Data["Authoritative Data & Storage"]
    PG["PostgreSQL 16 (Single DB + RLS)\nNOBYPASSRLS nova_app / nova_worker\nLISTEN/NOTIFY for Single-Node Realtime"]
    Valkey["Optional Valkey (BSD-3)\nProduction Multi-Node Pub/Sub & Rate Limit"]
    Obj["Private Tenant Storage\nLocal Encrypted Dir (Dev) / RustFS S3 Apache 2.0 (Prod)"]
  end

  StaffWeb --> Caddy
  CustPortal --> Caddy
  ExtUsers --> Exec
  Caddy --> Auth
  Caddy --> RT
  Auth --> Hub
  Auth --> Team
  Auth --> Camp
  Hub --> RT
  Team --> RT
  Hub --> Notif
  Hub --> AI
  Hub --> Exec
  Exec --> Email
  Hub --> PG
  Team --> PG
  Notif --> PG
  Camp --> PG
  Exec --> PG
  RT --> PG
  RT -. "Prod Horizontal Scale" .-> Valkey
  Hub --> Obj
```

---

## 3. Existing VIYAAN AI Assets Audited & Reused vs. New VIYAAN CONNECT Modules

| Capability | Existing VIYAAN AI State (`93fa366`) | VIYAAN CONNECT Action |
|---|---|---|
| Multi-tenant Auth, RBAC, `TenantContext`, PostgreSQL RLS (`0001–0020`) | **Verified & Production-Aligned** | **Reuse**; add dedicated Customer Portal session scope (`source: 'portal_customer'`) |
| Customer Master, Customer 360, Cohorts, Relationship Priority | **Verified (Stage 6.7)** | **Reuse** directly as single customer source of truth |
| Consent & Suppression Engine (`customer_comm_consents`, `comm_suppressions`) | **Verified (Stage 5.6)** | **Reuse & extend** with `PORTAL_CHAT`, `IN_APP`, `WEB_PUSH` channels & quiet hours |
| Campaign Studio, Strategy, Per-Customer Drafts, Bounded Journeys | **Verified (Stage 6.7)** | **Reuse**; connect campaign replies directly into Shared Inbox threads |
| Outbound Execution Queue, Retries, Timeout→`UNKNOWN`, Reconciliation | **Verified (Stage 5.6)** | **Reuse**; add lightweight in-process / standalone worker loop in production |
| 4 External Adapters (`meta_whatsapp`, `configurable_email`, `india_dlt_sms`, `telegram_bot`) | **Implemented (Adapters ready; creds external)** | **Reuse** + add native SMTP/IMAP support via `nodemailer` (MIT-0) |
| Webhooks (`POST /api/webhooks/communications/:provider` raw-byte HMAC) | **Verified (Stage 5.6)** | **Reuse**; route inbound webhooks directly into Unified Shared Inbox threads |
| AI Orchestrator (`aiBiRepository`, Groq + Deterministic Fallback, PII Policies) | **Verified (Stage 5.7)** | **Reuse** for inbox reply drafting, thread summarization & sentiment/intent tagging |
| **Customer Portal (Authenticated Web Messaging & Document View)** | **Missing** (public storefront only) | **Build natively** (Phase 2) |
| **Unified Conversation Threads & Shared Business Inbox (Real-Time)** | **Partial** (`comm_inbound_messages` flat log only) | **Build natively** (Phase 2–3) |
| **Internal Team Messaging (Channels, DMs, Record Mentions)** | **Missing** | **Build natively** (Phase 4) |
| **Notification Engine (In-App Bell, Web Push, Email Fallback)** | **Missing** | **Build natively** (Phase 3) |

---

## 4. Detailed Design of All 15 Required Product Modules

### Module 1 — Communication Hub (`connectHubService`)
- **Responsibilities:** Single orchestration entry point unifying customer portal threads, external channel threads (Email, WhatsApp, SMS, Telegram), and campaign replies onto one canonical `connect_conversations` / `connect_messages` timeline.
- **APIs:** `GET /api/connect/hub/summary`, `GET /api/connect/conversations`, `POST /api/connect/conversations`.
- **Entities:** `connect_conversations`, `connect_messages`, `connect_participants`.
- **Permissions:** `connect:read`, `connect:write` (mapped cleanly onto existing RBAC roles).
- **Events:** `conversation.created`, `message.received`, `message.sent`, `conversation.assigned`, `conversation.resolved`.
- **Failure Handling:** Transactional DB write first; real-time WebSocket push is best-effort with client catch-up via `?afterMessageId=` cursor.

### Module 2 — Customer Messaging (`customerMessagingService`)
- **Responsibilities:** Real-time two-way messaging between an authenticated customer (in Customer Portal) or external channel contact and organization staff; supports text, sanitized attachments, read receipts, and typing indicators.
- **APIs:** `GET /api/connect/portal/conversations`, `POST /api/connect/portal/conversations/:id/messages`, `WS /ws/connect`.
- **Entities:** `connect_conversations`, `connect_messages`, `connect_attachments`, `connect_read_receipts`.
- **Permissions:** Portal customers strictly scoped to `customer_id = portalCtx.customerId AND organization_id = portalCtx.organizationId`.
- **Failure Handling:** Idempotency `clientMessageId` prevents duplicate sends on flaky mobile networks; offline messages queued in IndexedDB/retry.

### Module 3 — Shared Business Inbox (`sharedInboxService`)
- **Responsibilities:** Multi-agent team inbox with unassigned queue, agent assignment, priority/status (`OPEN`, `PENDING_CUSTOMER`, `SNOOZED`, `RESOLVED`), internal staff-only whisper notes (never visible to customers!), SLA target tracking, collision detection (live agent viewing presence), and Customer 360 side drawer.
- **APIs:** `GET /api/connect/inbox`, `PATCH /api/connect/conversations/:id/assign`, `PATCH /api/connect/conversations/:id/status`, `POST /api/connect/conversations/:id/internal-notes`, `POST /api/connect/conversations/:id/reply`.
- **Entities:** `connect_conversations`, `connect_messages` (`visibility: 'PUBLIC' | 'INTERNAL_NOTE'`), `connect_sla_policies`.
- **Permissions:** `connect:read`, `connect:reply`, `connect:assign`.
- **Failure Handling:** Optimistic concurrency (`updated_at` check) prevents double-assignment races; internal notes strictly filtered out at SQL/RLS + serializer layers for portal queries.

### Module 4 — Customer Portal (`customerPortalService`)
- **Responsibilities:** Tenant-branded, zero-app-install web portal (`/portal/:orgSlug`) where verified customers view their conversations, shared property/project updates, purchase/document records (if org enables), and self-manage communication preferences & channel opt-in/opt-out.
- **APIs:** `POST /api/connect/portal/:orgSlug/auth/request-link`, `POST /api/connect/portal/auth/verify`, `GET /api/connect/portal/me`, `GET/PUT /api/connect/portal/preferences`, `GET/PUT /api/connect/portal/consents`.
- **Entities:** `portal_auth_tokens`, `portal_sessions`, `customers`, `connect_conversations`.
- **Permissions:** Isolated `PortalCustomerContext` (zero access to staff CRM APIs, other customers, or internal notes).
- **Failure Handling:** Single-use hashed OTP / magic-link tokens (10-minute TTL, strict rate limit, brute-force lockout).

### Module 5 — Team Inbox (`teamInboxService`)
- **Responsibilities:** Role/department-scoped queues (e.g., Sales, Documentation, Support, Billing) allowing routing rules to assign incoming conversations to teams before individual pickup.
- **APIs:** `GET/POST /api/connect/teams`, `PUT /api/connect/teams/:id/members`, `PATCH /api/connect/conversations/:id/team`.
- **Entities:** `connect_teams`, `connect_team_members`.
- **Permissions:** `org:manage` (manage teams), `connect:read` (view assigned team queues).
- **Failure Handling:** Deleting a team reassigns open conversations safely to `UNASSIGNED` inside a transaction.

### Module 6 — Notification Engine (`notificationService`)
- **Responsibilities:** Delivers timely alerts across in-app notification center, optional browser Web Push (`web-push` MIT VAPID), and fallback Email digest for unread portal messages (with quiet-hours and rate-limit deduplication).
- **APIs:** `GET /api/connect/notifications`, `PATCH /api/connect/notifications/:id/read`, `POST /api/connect/notifications/push-subscribe`.
- **Entities:** `connect_notifications`, `connect_push_subscriptions`.
- **Permissions:** Scoped strictly to authenticated recipient (`user_id` or `customer_id`) within tenant.
- **Failure Handling:** Expired Web Push endpoints (`410 Gone`) auto-pruned; email fallback respects consent & quiet hours.

### Module 7 — Email Adapter (`emailChannelAdapter`)
- **Responsibilities:** Extends existing `configurable_email` adapter with open-source direct SMTP outbound (`nodemailer`, MIT-0) + inbound email-to-thread ingestion (webhook or optional IMAP polling) with `Message-ID` / `In-Reply-To` thread stitching, SPF/DKIM/DMARC readiness verification, bounce/complaint handling, and one-click `List-Unsubscribe`.
- **APIs:** Reuses `/api/crm/execution/channels`, `/api/webhooks/communications/configurable_email`, plus `POST /api/connect/email/test-smtp`.
- **Entities:** `comm_provider_configs` (AES-256-GCM vault), `connect_conversations`, `connect_messages`.
- **Permissions:** `org:manage` (credentials), `connect:reply` (send replies).
- **Failure Handling:** Distinguishes SMTP acceptance (`SUBMITTED`) from bounce/delivery webhooks; bounded retry with exponential backoff.

### Module 8 — Internal Messaging (`internalChatService`)
- **Responsibilities:** Lightweight organization-scoped internal team channels (e.g., `#general`, `#sales`, project channels) and 1:1 staff DMs with `@mentions`, file attachments, and contextual CRM record links (link a Customer 360 or Plot directly inside a staff thread).
- **APIs:** `GET/POST /api/connect/internal/channels`, `GET/POST /api/connect/internal/channels/:id/messages`, `POST /api/connect/internal/dm`.
- **Entities:** `connect_internal_channels`, `connect_internal_members`, `connect_internal_messages`.
- **Permissions:** Authenticated staff members of the organization only; private channels strictly enforce membership check.
- **Failure Handling:** Real-time delivery via `ws` room `org:<orgId>:internal:<channelId>`; full message history persisted in PostgreSQL.

### Module 9 — Customer Consent Management (Reused & Extended)
- **Responsibilities:** Single authoritative per-channel opt-in/opt-out ledger (`WHATSAPP_OFFICIAL`, `EMAIL_SMTP`, `SMS_DLT`, `TELEGRAM_BOT`, `PORTAL_CHAT`, `WEB_PUSH`) with timestamped source proof, revocation, expiry, and instant `STOP`/unsubscribe enforcement.
- **APIs:** Existing `/api/crm/communications/consents/*` + Customer Portal self-service `/api/connect/portal/consents`.
- **Entities:** Existing `customer_comm_consents` + `comm_suppressions` + additive `consent_audit_events`.
- **Permissions:** Staff `properties:write`; Portal Customer self-only.

### Module 10 — Communication Preferences (`commPreferencesService`)
- **Responsibilities:** Stores customer-chosen preferred channel, preferred language (`en`, `ta`, configurable), quiet hours / DND window, and notification frequency (instant vs daily digest).
- **APIs:** `GET/PUT /api/crm/customers/:id/preferences`, `GET/PUT /api/connect/portal/preferences`.
- **Entities:** Existing `customer_preferences` (extended with `quiet_hours_json`, `preferred_language`, `notification_frequency`).
- **Permissions:** Staff `properties:write`; Portal Customer self-only.

### Module 11 — Campaign Engine (Reused from Stages 5.5, 6.5, 6.7)
- **Responsibilities:** Campaign planning, audience snapshots, strategy engine, per-customer drafts, approvals, execution, and routing customer campaign replies automatically into Shared Inbox threads.
- **APIs:** Existing `/api/crm/campaign-studio/*` & `/api/crm/execution/*`.
- **Integration Boundary:** Inbound reply webhook matches `provider_message_id` / customer phone/email → creates/appends `connect_conversations` thread linked to `campaign_id`.

### Module 12 — Workflow Automation (`connectWorkflowEngine`)
- **Responsibilities:** Bounded, event-driven routing & communication rules (e.g., auto-assign new portal enquiry to Sales team, auto-notify assigned staff on customer reply, escalate SLA breach to admin, trigger existing bounded `campaign_journeys`).
- **APIs:** `GET/POST/PATCH /api/connect/workflows`, `GET /api/connect/workflows/:id/runs`.
- **Entities:** `connect_workflows`, `connect_workflow_runs`.
- **Permissions:** `org:manage`.
- **Failure Handling:** Strict loop guard (`maxDepth = 3`, idempotency key per `(workflowId, eventId)`, never auto-sends unbounded customer replies).

### Module 13 — AI Communication Assistant (Reused from Stage 5.7)
- **Responsibilities:** Inside Shared Inbox, summarizes long threads, drafts suggested staff replies grounded in Customer 360 + property availability, flags urgency/intent, and enforces org PII redaction (`MASK_BEFORE_EXTERNAL_AI` / `BLOCK_EXTERNAL_IF_PII`) + deterministic fallback when Groq is unavailable.
- **APIs:** `POST /api/connect/conversations/:id/ai-summarize`, `POST /api/connect/conversations/:id/ai-draft-reply`.
- **Safety Boundary:** AI **never** auto-sends customer replies; human agent always reviews and clicks Send.

### Module 14 — Communication Analytics (`connectAnalyticsService`)
- **Responsibilities:** Honest operational telemetry: First Response Time (median/p90), Resolution Time, open/unassigned backlog by team/channel, SLA compliance rate, portal adoption rate vs external channel volume, and campaign delivery/reply rates (always with explicit denominators and `Unavailable` vs `0%`).
- **APIs:** `GET /api/connect/analytics/overview`.
- **Entities:** SQL aggregations over `connect_conversations`, `connect_messages`, `comm_execution_items`, `comm_delivery_events`.
- **Permissions:** `org:read`.

### Module 15 — Audit & Administration (Reused & Extended)
- **Responsibilities:** Immutable audit log of every portal login, channel config change, consent update, message deletion/redaction, team change, and workflow change; data retention & privacy export/erasure tools.
- **APIs:** Existing `/api/crm/audit-logs`, `/api/crm/admin/bulk/*`, plus `POST /api/connect/admin/retention/run` & `POST /api/connect/admin/privacy/export/:customerId`.
- **Entities:** Existing `audit_logs`, `admin_bulk_checkpoints`, plus `connect_retention_policies`.
- **Permissions:** `org:manage`, `audit:read`.

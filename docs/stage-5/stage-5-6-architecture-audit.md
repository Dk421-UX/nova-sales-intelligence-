# VIYAAN AI — Stage 5.6A Architecture Audit & Implementation Plan
## Multi-Channel Communication Execution Engine

**Date:** 2026-12-10  
**Branch:** `stage-2-foundation-stabilization`  
**Verified Starting Checkpoint:** `869da6f` (Stage 5.5 Intelligent Campaign Studio)  
**Unrelated Working-Tree Files Preserved Untouched:** 4 pre-existing Stage 5.2 trailing-newline files (`dataIntelligenceRepository.ts`, `dataIntelligenceApi.ts`, `dataQualityAndReconciliation.ts`, `DataIntelligenceHubPanel.tsx`).

---

## 1. Actual Current Architecture

- **Frontend:** React 19, TypeScript, Vite 8, modular CRM workspaces inside `src/components/CRM/` (`CommunicationsWorkspace.tsx`, `CampaignStudioWorkspace.tsx`, `CustomerMasterWorkspace.tsx`, `BusinessIntelligenceWorkspace.tsx`, `AiBusinessIntelligenceWorkspace.tsx`).
- **Backend:** Express 5 (`server/index.ts`), Zod `.strict()` validation, JWT + `withSaasTenant` / `resolveTenantContext` + RBAC (`13` fixed permissions in `PERMISSION_CATALOG`), rate limiting, and security headers.
- **Database:** Dual persistence — PostgreSQL (`0001–0016`, `ENABLE` + `FORCE ROW LEVEL SECURITY` via `app_current_organization_id()`, least-privilege `nova_app` & `nova_worker` roles, advisory-locked migrations with SHA-256 checksum verification) and local SQLite (`001–023`).
- **Real NOVA Baseline (`nova_explorer.db`):** `12` projects, `287` active properties, `19` historical imports, `0` customer records (never fabricate synthetic customers in `nova_explorer.db`).

## 2. Existing Reusable Components

- **Stage 5.5 Campaign Studio (`campaignStudioRepository.ts`, `campaignStudioEngine.ts`, `campaignStudioApi.ts`):** `campaign_studio_campaigns` (`READY_FOR_EXECUTION` state), immutable `campaign_audience_snapshots`, versioned `campaign_template_versions`, `campaign_approval_history`, and `organization_campaign_policies`.
- **Stage 5 Consent & Templates (`communicationRepository.ts`, `0012_stage5_communications_and_consent.sql`):** Authoritative `customer_comm_consents`, `comm_templates`, `organization_comm_channels` (retained intact so all existing Stage 5 tests stay green).
- **Stage 5.3 Customer 360 (`customerRepository.ts`, `customer360Intelligence.ts`):** `buildUnifiedRelationshipTimeline` already merges `communications` and `consents`; we will seamlessly project Stage 5.6 outbound execution items & inbound replies into Customer 360 without creating a second customer profile system.
- **Stage 4.7/5.4 Groq Provider Layer (`providerLayer.ts`):** Shared AI adapter preserved untouched (zero duplicate Groq integration).

## 3. Existing Communication Functionality vs. Missing Stage 5.6 Capabilities

| Area | Existing (Stage 5 / 5.5) | Missing (Stage 5.6 Scope) |
|---|---|---|
| Channels | Basic `WHATSAPP_OFFICIAL` & `EMAIL_SMTP` synchronous call in `channelAdapters.ts` | Provider-independent `CommunicationProvider` interface, tenant-aware `ProviderRegistry`, encrypted credential vault, WhatsApp Cloud API v25+, Email, India-DLT SMS, Telegram Bot API, realistic Mock Providers |
| Execution | Stage 5.5 deliberately stops at `READY_FOR_EXECUTION` | Durable DB-backed execution runs, recipient queue items, atomic lease claiming, crash/stale-lease recovery, bounded exponential backoff + jitter retries, dead-letter queue, uncertain-submission (`UNKNOWN`) reconciliation |
| Revalidation | Checked at Stage 5.5 snapshot creation | Mandatory **20-point pre-dispatch revalidation** per recipient right before provider call (catches post-approval opt-outs, revoked approvals, disabled providers, suppression) |
| Webhooks & Inbound | Simple authenticated webhook stub | Raw-body HMAC-SHA256 `X-Hub-Signature-256` (Meta), `X-Telegram-Bot-Api-Secret-Token`, Email/SMS webhook verification, idempotent delivery event dedupe, inbound replies, automatic STOP/UNSUBSCRIBE opt-out & suppression updates, unresolved contact review queue |
| Analytics & UI | Planning-only metrics in Stage 5.5 | Persisted operational delivery/retry/dead-letter/opt-out/reply analytics (Accepted ≠ Delivered ≠ Read) + Execution Workspace UI |

## 4. Security Gaps Addressed in Stage 5.6

1. **Credential Protection:** Introduce server-side AES-256-GCM authenticated encryption (`credentialVault.ts`) keyed from environment-managed `COMM_CREDENTIAL_MASTER_KEY` (with dev/test fallback explicitly flagged and key-ID versioning for rotation); secrets are never returned to browsers, logged, or stored in plaintext.
2. **Webhook Integrity:** Raw request body capture on `/api/webhooks/communications/*` for constant-time HMAC-SHA256 signature verification, replay timestamp window checks, idempotent `provider_event_id` uniqueness, and tenant lookup strictly from verified provider configuration (never trusting body-supplied `organizationId`).
3. **Consent Authority & Suppression:** Extend consent enforcement with channel-specific suppression checks (`comm_suppressions` + live `customer_comm_consents` revalidation) before every dispatch.
4. **Permission Separation:** Reuse existing `PERMISSION_CATALOG` strictly without altering the 13-permission catalog: `org:manage` for provider admin & execution start/pause/resume/cancel/retry/reconcile; `properties:write` for execution creation & inbound resolution; `org:read` + `projects:read` + `properties:read` for preflight, message inspection, and analytics.

## 5. Proposed Database Design (PG Migration `0017` + SQLite Migration `024`)

Six additive tenant-scoped tables (all with `ENABLE` + `FORCE ROW LEVEL SECURITY` and `nova_app`/`nova_worker` grants; historical `0001–0016` untouched):
1. `comm_provider_configs` — per-org channel/provider config, sender identity, verification status, encrypted secret blob + key ID + masked hint, capabilities JSONB, rate limit per minute, DLT/WhatsApp/Telegram metadata.
2. `comm_executions` — execution run referencing `campaign_studio_campaigns`, `campaign_audience_snapshots`, approval reference, lifecycle status (`CREATED | PREFLIGHT_PASSED | RUNNING | PAUSED | COMPLETED | CANCELLED | FAILED`), concurrency & rate limits, operator timestamps.
3. `comm_execution_items` — durable queue rows with 13-state lifecycle (`PENDING | SCHEDULED | CLAIMED | PROCESSING | SUBMITTED | RETRY_WAIT | DELIVERED | READ | FAILED | DEAD_LETTER | SKIPPED | CANCELLED | UNKNOWN`), unique `(organization_id, idempotency_key)`, lease columns (`claimed_by`, `lease_expires_at`), attempt count, `next_retry_at`, provider message ID, masked recipient, error classification.
4. `comm_delivery_events` — normalized provider delivery/bounce/complaint/read events with unique `(organization_id, provider_name, provider_event_id)` for strict webhook idempotency.
5. `comm_inbound_messages` — normalized inbound replies & opt-out commands, customer resolution state (`MATCHED | UNRESOLVED`), opt-out classification, review status.
6. `comm_suppressions` — channel-specific hard bounces, spam complaints, and STOP/unsubscribe suppressions checked alongside `customer_comm_consents` on every pre-dispatch check.

(Consequential execution audit events reuse existing `audit_logs` + `comm_delivery_events` so audit storage is unified and non-duplicative.)

## 6. Proposed Provider, Queue & Worker Architecture

- **Provider Layer (`server/services/communications/providers/`):**
  - `types.ts`: Strongly typed `CommunicationProvider`, `ProviderConfigInput`, `SubmitMessageRequest`, `SubmitMessageResponse`, `NormalizedWebhookEvent`, `ProviderFailureClass` (`RETRYABLE | NON_RETRYABLE | UNCERTAIN`).
  - `credentialVault.ts`: AES-256-GCM authenticated encryption, secret masking, key rotation metadata, log redaction helper.
  - `adapters.ts`: Official `MetaWhatsAppProvider` (Graph API v25+, template mapping enforcement, `X-Hub-Signature-256`), `ConfigurableEmailProvider` (transactional/marketing separation, bounce/complaint/unsubscribe handling), `IndiaDltSmsProvider` (E.164 normalization, GSM/UCS-2 length awareness, TRAI DLT `peId`/`headerId`/`dltTemplateId`), `TelegramBotProvider` (official Bot API, explicit `chat_id` requirement — never guesses phone numbers), and `MockCommunicationProvider` suite (simulating success, transient failure, permanent rejection, HTTP 429, timeout, ambiguous uncertain submission, delayed/duplicate callbacks without ever sending real messages).
  - `providerRegistry.ts`: Tenant-aware registry resolving active provider, validating configuration/sender/capabilities, enforcing safe dev/test mock defaults (never live-sending in `NODE_ENV=test`).
- **Durable Queue & Worker (`server/services/communications/executionWorker.ts`):**
  - Database-backed atomic claiming (`FOR UPDATE SKIP LOCKED` on PostgreSQL; transactional atomic claim on SQLite) with `lease_expires_at` stale-lease recovery.
  - Per-tenant & per-provider rate-limit window checks + fair round-robin tenant claiming.
  - Bounded exponential backoff with jitter (`min(maxDelay, base * 2^attempt) + jitter`).
  - Strict uncertain-submission safety: timeouts/network drops *after* provider request dispatch transition item to `UNKNOWN` (requiring manual or status-callback reconciliation) rather than blindly resending!
  - Dead-letter transition once max attempts exhausted or failure is `NON_RETRYABLE`.

## 7. API & Frontend Integration Plan

- **Authenticated Execution APIs (`/api/crm/execution/*`):** Provider administration, preflight validation, execution CRUD/start/pause/resume/cancel, worker tick/recovery trigger (for deterministic testing & admin ops), message inspector, retry/reconcile/dead-letter actions, inbound messages & unresolved contact linking, suppression list, operational analytics & health.
- **Public Provider Webhook Routes (`/api/webhooks/communications/:provider`):** Raw-body capture (`express.raw`) with cryptographic signature verification, challenge handshake (`GET` for WhatsApp), replay protection, idempotent delivery event ingestion, and automatic STOP/UNSUBSCRIBE opt-out + suppression updates.
- **Frontend (`src/components/CRM/CommunicationExecutionWorkspace.tsx`):** Integrated as **Execution Engine** tab inside `CommunicationsWorkspace.tsx`, providing Overview & Analytics, Provider Config (masked credentials), Campaign Preflight & Launch, Execution Monitor & Controls (Start/Pause/Resume/Cancel), Message Inspector & Dead-Letter/Reconciliation actions, and Inbound Replies & Opt-Outs.

## 8. Risks & Mitigations

| Risk | Mitigation |
|---|---|
| Accidental live sends during dev/tests | Safe default: `NODE_ENV=test` forces mock providers and rejects live external URLs unless explicitly injected `fetchImpl` mock is supplied |
| Duplicate dispatch on concurrent workers or crash | Unique `(organization_id, idempotency_key)`, atomic `SKIP LOCKED` leasing, `UNKNOWN` state on uncertain timeout instead of blind retry |
| Post-approval opt-out ignored | Mandatory 20-point pre-dispatch check reads live `customer_comm_consents` + `comm_suppressions` right before calling provider |
| Forged or cross-tenant webhooks | Raw-body HMAC-SHA256 / secret-token verification + tenant resolved strictly from verified provider sender/phone-number ID |
| Breaking historical migrations or Stage 5.5 | Purely additive `0017` (PG) + `024` (SQLite); `0001–0016` byte-identical; all existing Stage 5/5.5 routes untouched |

## 9. Exact Files Expected to Create / Modify

- **New:** `docs/stage-5/stage-5-6-architecture-audit.md`, `server/db/postgres/migrations/0017_stage56_communication_execution.sql`, `server/services/communications/providers/types.ts`, `server/services/communications/providers/credentialVault.ts`, `server/services/communications/providers/adapters.ts`, `server/services/communications/providers/providerRegistry.ts`, `server/services/communications/executionEngine.ts`, `server/repositories/executionRepository.ts`, `server/routes/executionApi.ts`, `server/routes/webhookApi.ts`, `src/components/CRM/CommunicationExecutionWorkspace.tsx`, `tests/stage56ExecutionTests.ts`, `tests/postgres/stage56PgTests.ts`, `docs/stage-5/stage-5-6-handover.md`.
- **Modified:** `server/db/migrations.ts`, `server/index.ts`, `server/repositories/customerRepository.ts` (include Stage 5.6 execution items & inbound messages in Customer 360 timeline), `src/services/api.ts`, `src/components/CRM/CommunicationsWorkspace.tsx`, `tests/runAllTests.ts`, `tests/postgres/run.ts`, `tests/postgres/stage35Tests.ts`.

## 10. Implementation Sequence

`5.6A` Audit (Done) → `5.6B` Provider Layer, Credential Vault & 4 Adapters + Mocks → `5.6C` PG `0017` RLS + SQLite `024` + Execution Repository → `5.6D–5.6J` Durable Queue, Worker, 20-Point Consent/Approval Revalidation, Webhooks, Inbound & Customer 360 Integration → `5.6K` Execution & Webhook APIs + Operational Analytics → `5.6L` Frontend Execution Workspace → `5.6M–5.6N` Dedicated Acceptance Testing (Unit, Integration, Worker Crash/Recovery, Security, PG RLS `nova_app`, SQLite NOVA Integrity, Live 7-Viewport Chrome E2E) & Handover.

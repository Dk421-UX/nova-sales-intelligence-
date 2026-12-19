# VIYAAN AI — Stage 5.6 Handover Document
## Enterprise-Grade Multi-Channel Communication Execution Engine

- **Project:** VIYAAN AI — Universal Multi-Tenant Business Intelligence & Automation Platform
- **First Industry Pilot:** NOVA Life Space (Real Estate)
- **Stage:** 5.6 — Reliable Multi-Channel Communication Execution
- **Branch:** `stage-2-foundation-stabilization`
- **Previous Checkpoint:** `869da6f` (Stage 5.5 — Intelligent Campaign Studio)
- **Architecture Audit:** `docs/stage-5/stage-5-6-architecture-audit.md`

---

## 1. Executive Summary

Stage 5.6 transforms approved Stage 5.5 campaign plans into a reliable, auditable, tenant-isolated, provider-independent multi-channel communication execution engine inside the existing VIYAAN AI platform.

All core backend, database, worker, webhook, Customer 360, frontend, and test requirements have been implemented and verified at **₹0 direct expenditure**, using deterministic local/mock providers for automated testing while implementing real protocol-compliant HTTP adapters for **Meta WhatsApp Business Platform Cloud API (Graph API v25+)**, **Configurable Email**, **India TRAI DLT Commercial SMS**, and **Telegram Bot API**.

Key verified outcomes:
- **Production build:** `npm run build` (`tsc && vite build`) **PASSED** (0 errors).
- **Automated unit & integration suite:** `npm test` — **427 PASSED, 0 FAILED** across 31 test groups (27 new Stage 5.6 assertions).
- **PostgreSQL migrations & RLS verification:** Migrations `0001–0018` applied and checksum-verified; `npm run test:postgres` (15 suites including concurrent `FOR UPDATE SKIP LOCKED` worker claiming and signed webhooks under restricted `nova_app` role) **PASSED**; `npm run test:rls` **PASSED**.
- **SQLite compatibility:** Additive Migration `024_stage56_communication_execution` verified on `nova_explorer.db` with all existing NOVA records preserved (`12` projects, `287` active properties, `19` imports, `0` customers — zero synthetic customer records injected).
- **Live multi-viewport browser QA:** Headless Chrome E2E across 7 viewports (`360, 390, 430, 768, 1024, 1280, 1440 px`) — **34 PASSED, 0 FAILED**, `0` horizontal overflows, `0` uncaught runtime errors.
- **Honest External Scope Boundary:** Live third-party provider sandboxes (Meta WhatsApp, SMTP/Email API, TRAI DLT SMS aggregator, Telegram Bot) have **not** been connected because real business credentials, verified domains, DLT registrations, and bot tokens are external prerequisites. All adapters are structurally implemented, unit-tested via mock transports, and ready for credential onboarding.

---

## 2. System Architecture

Stage 5.6 extends the existing Stage 5.5 Campaign Studio and Stage 5.3 Customer 360 architecture without duplicating tenant, consent, or customer subsystems:

```
Stage 5.5 Approved Campaign (comm_campaigns + comm_campaign_recipients + comm_campaign_approvals)
       │
       ▼
Pre-flight & Execution Creation (POST /api/crm/executions/preflight & /executions)
  - Idempotent per (organization_id, idempotency_key)
  - Validates APPROVED campaign state & active provider configuration
  - Enqueues durable comm_execution_items (one per eligible recipient)
       │
       ▼
Durable DB-Backed Worker (POST /api/crm/executions/worker/process-batch or background worker)
  - Atomic lease claiming (PostgreSQL FOR UPDATE SKIP LOCKED / SQLite immediate claim)
  - Stale-lease crash recovery (CLAIMED -> PENDING, PROCESSING -> UNKNOWN)
  - 20-point Pre-Dispatch Revalidation (live approval, live consent, suppression, template, recipient)
  - Provider Adapter Dispatch via ProviderRegistry (Mock / Meta WhatsApp / Email / India DLT SMS / Telegram)
  - Bounded exponential backoff + jitter retries; Dead-Letter Queue; explicit UNKNOWN reconciliation
       │
       ▼
Signed Provider Webhooks (GET/POST /api/webhooks/communications/:channelType)
  - Raw-body HMAC-SHA256 / secret-token verification mounted BEFORE express.json()
  - Tenant resolution via narrow SECURITY DEFINER function resolve_comm_webhook_config()
  - Idempotent comm_delivery_events deduplication
  - Inbound reply capture (comm_inbound_messages) + automatic STOP opt-out & comm_suppressions
       │
       ▼
Customer 360 Unified Timeline & Operational Analytics
  - customerRepository projects comm_execution_items & comm_inbound_messages into Customer 360
  - Frontend CommunicationExecutionWorkspace (Analytics, Providers, Preflight/Launch, Monitor, Inbound/Suppressions)
```

Universal platform neutrality is preserved: no NOVA names, templates, phone numbers, domains, or provider assumptions exist in the execution engine.

---

## 3. Provider Adapter Architecture

Implemented under `server/services/communications/providers/`:

- `types.ts`: Channel types (`WHATSAPP_CLOUD`, `EMAIL_CONFIGURABLE`, `SMS_DLT`, `TELEGRAM_BOT`), normalized provider status codes (`QUEUED`, `ACCEPTED`, `SENT`, `DELIVERED`, `READ`, `FAILED_RETRYABLE`, `FAILED_PERMANENT`, `TIMEOUT_UNCERTAIN`, `OPTED_OUT`, `SUPPRESSED`, `BLOCKED`), dispatch request/response contracts, webhook normalization contracts, and `CommunicationProviderAdapter` interface.
- `credentialVault.ts`: AES-256-GCM authenticated credential vault, key-ID rotation metadata, secret masking, and log/payload redaction (`redactSecretsFromObject`).
- `adapters.ts`:
  - `MetaWhatsAppProvider`
  - `ConfigurableEmailProvider`
  - `IndiaDltSmsProvider`
  - `TelegramBotProvider`
  - `MockCommunicationProvider` (realistic zero-cost simulator for all 4 channels supporting deterministic success, retryable failure, permanent failure, timeout/uncertain dispatch, and signed webhook generation).
- `providerRegistry.ts`: Resolves the active adapter from tenant `comm_provider_configs` (decrypting credentials strictly in-memory during execution/verification). Blocks live external network dispatch automatically when `NODE_ENV === 'test'` unless `providerMode === 'MOCK'` or an explicit mock `fetchImpl` is injected.

---

## 4. Database Schema

Six new organization-owned tables (both PostgreSQL and SQLite):

| Table | Purpose |
|---|---|
| `comm_provider_configs` | Tenant-scoped provider settings, `channel_type`, `provider_key`, `provider_mode` (`MOCK`/`SANDBOX`/`LIVE`), `sender_identifier`, `encrypted_credentials_json` (AES-256-GCM), `key_id`, `rate_limit_per_minute`, `dlt_metadata_json`, health/last-verified timestamps. |
| `comm_executions` | Execution run header tied to `campaign_id`, `provider_config_id`, `channel_type`, `execution_mode`, `idempotency_key` (`UNIQUE (organization_id, idempotency_key)`), status lifecycle (`DRAFT`, `PREFLIGHT_PASSED`, `QUEUED`, `RUNNING`, `PAUSED`, `COMPLETED`, `COMPLETED_WITH_ERRORS`, `CANCELLED`, `FAILED`), aggregate counters, and audit timestamps. |
| `comm_execution_items` | Durable per-recipient delivery queue item with 13-state machine (`PENDING`, `CLAIMED`, `PROCESSING`, `SENT`, `DELIVERED`, `READ`, `RETRY_SCHEDULED`, `FAILED_PERMANENT`, `DEAD_LETTER`, `SKIPPED_CONSENT`, `SKIPPED_SUPPRESSED`, `CANCELLED`, `UNKNOWN`), `idempotency_key` (`UNIQUE (organization_id, idempotency_key)`), lease ownership (`worker_id`, `lease_expires_at`), retry counters, `next_attempt_at`, `provider_message_id`, rendered snapshot, pre-dispatch check results, and reconciliation state. |
| `comm_delivery_events` | Append-only audit log of dispatch attempts, state transitions, and webhook callbacks with idempotency uniqueness on `(organization_id, provider_event_id)` where present. |
| `comm_inbound_messages` | Captured customer replies from provider webhooks linked to `customer_id`, `execution_id`, `execution_item_id`, opt-out keyword detection (`is_opt_out`), and review status. |
| `comm_suppressions` | Tenant-scoped hard suppression list (`channel_type`, `contact_value`, `reason`, `source`, `active`, `customer_id`) enforcing immediate block on opt-out, hard bounce, complaint, or admin suppression. |

In addition, PostgreSQL `customer_comm_consents` check constraint was widened to allow `SMS_DLT` and `TELEGRAM_BOT` alongside legacy channel names.

---

## 5. Migrations (PostgreSQL `0017`, `0018` & SQLite `024`)

- **Historical Migrations Preserved:** PostgreSQL migrations `0001–0016` and SQLite migrations `001–023` remain **100% byte-identical**.
- **PostgreSQL `0017_stage56_communication_execution.sql`:** Creates all 6 tables, indexes (including partial queue index for pending/retryable items and unique idempotency constraints), widens `customer_comm_consents_channel_type_check`, enables and forces Row Level Security (`ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`) with `organization_id = public.app_current_organization_id()` policies on all 6 tables, and grants `SELECT, INSERT, UPDATE, DELETE` ONLY to `nova_app` and `nova_worker`.
- **PostgreSQL `0018_stage56_webhook_resolver_fn.sql`:** Adds narrow `SECURITY DEFINER` resolver `public.resolve_comm_webhook_config(p_channel_type TEXT, p_sender_identifier TEXT, p_provider_message_id TEXT)` with `SET search_path = pg_catalog, public`, `REVOKE ALL FROM PUBLIC`, and `GRANT EXECUTE TO nova_app, nova_worker`. Allows unauthenticated provider webhooks to identify the target organization and provider config without relaxing `FORCE ROW LEVEL SECURITY` on any table.
- **SQLite `024_stage56_communication_execution` (`server/db/migrations.ts`):** Creates all 6 tables and corresponding indexes additively and idempotently in local SQLite mode.

---

## 6. Queue Architecture

- Durable, database-backed queue using `comm_execution_items` (zero external broker cost, transactional consistency with campaign/consent/suppression state).
- **PostgreSQL Concurrency:** Worker claiming executes inside a tenant-scoped transaction using `SELECT ... FROM comm_execution_items WHERE ... ORDER BY next_attempt_at ASC, created_at ASC LIMIT $batch FOR UPDATE SKIP LOCKED`, guaranteeing multiple concurrent workers never double-claim the same item.
- **SQLite Concurrency:** Claiming updates candidate rows atomically with `worker_id` and `lease_expires_at` within a transaction.
- **Per-Tenant / Per-Provider Throttling:** Respects `rate_limit_per_minute` configured on `comm_provider_configs` and batch size caps.

---

## 7. Worker Lifecycle & Crash Recovery

- **Lifecycle States:** Execution transitions cleanly through `QUEUED -> RUNNING -> PAUSED / COMPLETED / COMPLETED_WITH_ERRORS / CANCELLED / FAILED`.
- **Item States (13-state machine):** `PENDING -> CLAIMED -> PROCESSING -> SENT -> DELIVERED -> READ`, with explicit branches for `RETRY_SCHEDULED`, `FAILED_PERMANENT`, `DEAD_LETTER`, `SKIPPED_CONSENT`, `SKIPPED_SUPPRESSED`, `CANCELLED`, and `UNKNOWN`.
- **Lease-Based Crash Recovery:** Every claimed batch checks for expired leases (`lease_expires_at < NOW()`):
  - Expired `CLAIMED` items (crashed before network call) safely return to `PENDING` for immediate retry.
  - Expired `PROCESSING` items (crashed mid-dispatch with uncertain remote outcome) transition to **`UNKNOWN`** rather than blindly re-sending, preventing duplicate customer messages until reconciled via webhook or operator reconciliation.

---

## 8. Idempotency Strategy

1. **Execution Creation:** `UNIQUE (organization_id, idempotency_key)` on `comm_executions` returns the existing execution rather than spawning duplicate runs on retried HTTP requests.
2. **Per-Item Dispatch:** Each `comm_execution_items` row stores a deterministic `idempotency_key` (`UNIQUE (organization_id, idempotency_key)`) passed to provider adapters as a provider/request idempotency reference.
3. **Webhook Deduplication:** `comm_delivery_events` deduplicates repeated provider callbacks via `(organization_id, provider_event_id)` and enforces monotonic delivery status progression (`SENT < DELIVERED < READ`) so out-of-order webhooks never regress status.

---

## 9. Retry Strategy

Implemented in `server/services/communications/executionEngine.ts` (`computeRetryBackoffMs`):
- Bounded exponential backoff with jitter: `min(maxDelayMs, baseDelayMs * 2^(attempt - 1)) + jitter`.
- Only `FAILED_RETRYABLE` outcomes (e.g., HTTP 429, 5xx, transient network errors) schedule a retry up to `max_attempts`.
- `FAILED_PERMANENT` errors (invalid recipient, unapproved template, auth failure, invalid DLT template) never waste retries and transition immediately to `FAILED_PERMANENT`.
- `TIMEOUT_UNCERTAIN` responses transition to `UNKNOWN` (not auto-retried blindly) to avoid duplicate messaging when the provider may have accepted the payload.

---

## 10. Dead-Letter Handling & `UNKNOWN` Reconciliation

- Items exhausting `max_attempts` transition to `DEAD_LETTER` with full error code, sanitized error message, and attempt history preserved in `comm_delivery_events`.
- Authorized operators can inspect failed/dead-lettered items and trigger **Retry Dead-Letter** (`POST /api/crm/executions/items/:itemId/retry`), which resets the item to `PENDING` (subject again to full 20-point pre-dispatch revalidation).
- Items in `UNKNOWN` state require explicit operator reconciliation (`POST /api/crm/executions/items/:itemId/reconcile` with resolution `CONFIRMED_SENT`, `CONFIRMED_FAILED_RETRY`, or `CANCELLED`) or matching provider webhook confirmation before any re-dispatch occurs.

---

## 11. Consent Enforcement

- Every item undergoes **live pre-dispatch consent revalidation** at send time (not just at campaign build time).
- If a customer revokes consent or sends an inbound `STOP` opt-out between campaign approval and worker dispatch, the worker immediately marks the item `SKIPPED_CONSENT` or `SKIPPED_SUPPRESSED` without calling the external provider.
- Channel-specific consent is checked strictly (no fallback from marketing email consent to WhatsApp/SMS/Telegram; no assuming CRM record existence implies consent).

---

## 12. Approval Enforcement

- Execution creation and worker pre-dispatch both enforce live campaign approval checks from Stage 5.5 (`comm_campaigns.status === 'APPROVED'` and non-revoked approval record).
- If a campaign is paused, cancelled, archived, or its approval is revoked mid-run, remaining queued items are halted and never dispatched.
- **20-Point Pre-Dispatch Revalidation (`evaluatePreDispatchChecks`):** Verifies organization match, execution active state, campaign approved state, approval integrity, provider active/enabled state, credential presence, channel match, recipient existence, non-empty contact address, channel-specific contact validity (E.164 / email / Telegram numeric `chat_id`), DLT metadata presence for India SMS, template/content validity, live suppression list check, live channel consent check, consent expiry check, opt-out check, attempt budget check, idempotency key presence, rate-limit window, and test-environment live-send safety guard.

---

## 13. Provider Configuration & AES-256-GCM Credential Vault

Implemented in `server/services/communications/providers/credentialVault.ts`:
- Encrypts provider secrets (WhatsApp permanent access token, Meta App Secret, webhook verify token, SMTP/API keys, DLT SMS API key, Telegram Bot Token) using **AES-256-GCM** with random 96-bit IVs and 128-bit authentication tags.
- Master key sourced from `COMM_CREDENTIAL_MASTER_KEY` environment variable (supports key-ID tracking via `key_id` for rotation; deterministic dev/test fallback strictly disallowed in production deployments).
- API responses and UI views **never** return plaintext secrets — only masked summaries (e.g., `****1234`) and boolean presence indicators.
- `redactSecretsFromObject` scrubs tokens, passwords, and authorization headers before persisting error details or audit logs.

---

## 14. WhatsApp Integration Design (`MetaWhatsAppProvider`)

- Targets **Meta WhatsApp Business Platform Cloud API** (`https://graph.facebook.com/{apiVersion}/{phoneNumberId}/messages`, configurable via `apiVersion` / `WHATSAPP_GRAPH_API_VERSION`, defaulting to `v25.0`).
- Supports approved template messages (`type: "template"`, language code, named/positional parameters) and session-window text replies.
- Webhook verification:
  - `GET /api/webhooks/communications/WHATSAPP_CLOUD`: Validates `hub.mode === 'subscribe'` and `hub.verify_token` using constant-time comparison, returning raw `hub.challenge`.
  - `POST /api/webhooks/communications/WHATSAPP_CLOUD`: Verifies `X-Hub-Signature-256` HMAC-SHA256 over exact raw request bytes using the tenant's decrypted Meta App Secret.

---

## 15. Email Integration Design (`ConfigurableEmailProvider`)

- Tenant-configurable transactional/campaign email adapter supporting HTTPS Email API / configurable relay endpoints with sender address, sender name, reply-to, custom tracking headers (`X-Viyaan-Execution-Item-Id`), and unsubscribe header readiness.
- Parses delivery, bounce (hard bounce -> automatic `comm_suppressions` entry), complaint, and reply webhook callbacks verified by tenant webhook secret signature.

---

## 16. SMS / India DLT Integration Design (`IndiaDltSmsProvider`)

- Built specifically for **India TRAI DLT commercial SMS compliance readiness**:
  - Validates presence of Principal Entity ID (`peId`), 6-character sender Header ID (`headerId`), and approved `dltTemplateId` (`{#var#}` variable alignment).
  - Detects UCS-2 / Unicode scripts (e.g., Tamil / Hindi / regional languages) and calculates accurate SMS segment counts (70/67 chars for UCS-2 vs 160/153 chars for GSM-7).
  - **Compliance Note:** Storing and passing DLT metadata provides technical integration readiness only; each organization remains responsible for completing its own TRAI DLT entity, header, template, and PE-TM chain registration with an Indian telecom operator.

---

## 17. Telegram Integration Design (`TelegramBotProvider`)

- Integrates with Telegram Bot API (`https://api.telegram.org/bot{token}/sendMessage`).
- Enforces Telegram platform policy: bots can only message contacts with an explicit numeric `chat_id` (collected when the user starts a chat with the organization's bot). Raw phone numbers are rejected cleanly as `FAILED_PERMANENT` without silently falling back to SMS or WhatsApp.
- Webhook `POST /api/webhooks/communications/TELEGRAM_BOT` verifies `X-Telegram-Bot-Api-Secret-Token` using constant-time comparison and captures inbound messages and `/stop` / `STOP` opt-outs.

---

## 18. Webhook Architecture

- Mounted in `server/index.ts` via `server/routes/webhookApi.ts` with `express.raw({ type: '*/*' })` **before** global `express.json()` so HMAC signatures are always verified against exact raw HTTP payload bytes.
- Signature verification uses `crypto.timingSafeEqual` and rejects unsigned or tampered payloads with `401` before any state mutation.
- In PostgreSQL mode, tenant lookup calls `public.resolve_comm_webhook_config(...)` (`SECURITY DEFINER`, `0018`) to retrieve only the matching `organization_id` and `provider_config_id` by `sender_identifier` or `provider_message_id`, then opens a tenant-scoped transaction (`source: 'system'`, `app.organization_id`, `app.tenant_mode = 'system'`) so every downstream write remains governed by `FORCE ROW LEVEL SECURITY`.

---

## 19. Inbound Reply & Automatic Opt-Out Processing

- Inbound messages parsed from provider webhooks are stored in `comm_inbound_messages` linked to the matched customer and execution item where available.
- Standard opt-out keywords (`STOP`, `UNSUBSCRIBE`, `CANCEL`, `END`, `QUIT`, `OPTOUT`, `OPT OUT`, `/stop`) trigger:
  1. Marking the inbound message `is_opt_out = true`.
  2. Upserting an active entry into `comm_suppressions` for `(organization_id, channel_type, contact_value)`.
  3. Recording/revoking channel consent in `customer_comm_consents` where customer is matched.
  4. Immediately preventing future dispatches (including already-queued items in active executions) via live pre-dispatch checks.

---

## 20. Customer 360 Integration

Updated `server/repositories/customerRepository.ts` (both PostgreSQL and SQLite paths):
- Customer 360 `communications` aggregates Stage 5.6 `comm_execution_items` (outbound deliveries, status, provider message ID, timestamps) and `comm_inbound_messages` (replies, opt-out flags) alongside existing CRM communication logs.
- `buildUnifiedRelationshipTimeline` surfaces outbound campaign deliveries (`COMM_EXECUTION_SENT`, `COMM_EXECUTION_DELIVERED`, `COMM_EXECUTION_FAILED`, etc.) and inbound customer replies/opt-outs in deterministic chronological order with provenance links.

---

## 21. Frontend Communication Execution Workspace

Implemented `src/components/CRM/CommunicationExecutionWorkspace.tsx` (15 new API methods in `src/services/api.ts`), mounted as the **Execution Engine** tab in `src/components/CRM/CommunicationsWorkspace.tsx`:
- **Analytics & Queue Health Header:** Real-time counts for queued, sent, delivered, failed, dead-letter, unknown, inbound replies, and active suppressions.
- **Provider Configuration Panel:** Configure all 4 channels (WhatsApp Cloud, Email, India DLT SMS, Telegram Bot) with `MOCK`/`SANDBOX`/`LIVE` mode selection, masked credential updates, DLT metadata fields, rate limits, and connection validation.
- **Campaign Preflight & Launch:** Select any approved Stage 5.5 campaign, run dry-run Preflight (inspecting eligible vs skipped consent/suppressed counts), and launch idempotent executions.
- **Execution Monitor & Controls:** Live execution list with Start, Pause, Resume, Cancel, and Run Worker Batch controls; drill-down Message Inspector with per-item 20-point pre-dispatch reasons, Retry Dead-Letter, and explicit `UNKNOWN` Reconciliation actions.
- **Inbound Replies & Suppressions:** View captured customer replies, opt-out badges, and manage tenant suppression entries.
- Responsive across mobile (`360–430 px`), tablet (`768 px`), and desktop (`1024–1440 px`) with zero horizontal overflow.

---

## 22. Security Controls

- **Multi-Tenant Isolation:** Every route derives tenant scope from authenticated `TenantContext` + RBAC (`requirePermission` reusing the existing 13-permission catalog without altering `PERMISSION_CATALOG`).
- **PostgreSQL RLS:** All 6 new tables have `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`, verified under restricted `nova_app` and `nova_worker` roles with zero cross-tenant reads or writes.
- **Credential Protection:** AES-256-GCM encryption at rest, masked API output, secret redaction in logs/events.
- **Webhook Security:** Raw-body constant-time signature verification, narrow `SECURITY DEFINER` config resolver with `REVOKE ALL FROM PUBLIC`, idempotent event processing.
- **Test Safety Guard:** `ProviderRegistry` prevents accidental live external API calls during automated test runs (`NODE_ENV=test`).

---

## 23. Actual Testing Results

Every command below was executed directly against the repository after final edits:

| Verification Check | Command / Target | Result |
|---|---|---|
| TypeScript + Vite Production Build | `npm run build` | **PASSED** (`dist/` clean, 0 errors) |
| Full Automated Test Suite (31 Groups) | `npm test` | **427 PASSED, 0 FAILED** (27 new Stage 5.6 assertions in Group 31) |
| SQLite Migration `024` on Real Local DB | `verify_sqlite_mig19.ts` on `nova_explorer.db` | **PASSED** (`12` NOVA projects, `287` active properties, `19` imports, `0` customers, `admin@novalifespace.in` ACTIVE) |
| PostgreSQL Migrations (`0001–0018`) | `npm run postgres:migrate` (×2 idempotency), `postgres:status`, `postgres:verify` on `127.0.0.1:5433` | **PASSED** (all 18 migrations `applied: true, checksumMatches: true`) |
| PostgreSQL Integration Suite (15 Suites) | `npm run test:postgres` (`POSTGRES_ENABLED=true`) | **PASSED** (includes Stage 5.6 concurrent `FOR UPDATE SKIP LOCKED` worker claiming + signed webhooks under restricted `nova_app` role) |
| PostgreSQL RLS Security Verification | `npm run test:rls` + `psql` inspection on `nova-stage34-postgres-test` | **PASSED** (all 6 tables `relrowsecurity=t`, `relforcerowsecurity=t`, `nova_app` & `nova_worker` have `SELECT/INSERT/UPDATE/DELETE` only, `0` leftover test rows) |
| Live Multi-Viewport Browser E2E QA | `chrome_e2e.mjs` across `360, 390, 430, 768, 1024, 1280, 1440 px` | **34 PASSED, 0 FAILED** (`0` horizontal overflow, `0` uncaught runtime errors) |

---

## 24. Performance Observations

- Partial index on `comm_execution_items (organization_id, status, next_attempt_at)` keeps worker batch polling fast without scanning historical delivered rows.
- PostgreSQL `FOR UPDATE SKIP LOCKED` verified under concurrent worker claims with zero lock contention deadlocks and zero duplicate dispatches.
- Production Vite bundle compiled cleanly; existing bundle size warning for large chunks remains unchanged from prior stages and can be optimized via route-level code splitting in a later hardening pass.

---

## 25. Known Limitations

1. **External Provider Sandboxes Not Verified Live:** Meta WhatsApp Cloud API, live SMTP/Email relay, India TRAI DLT SMS gateway, and Telegram Bot API have not been exercised against real external accounts because no paid or live business credentials exist in this environment.
2. **In-Process / API-Triggered Worker Execution:** The durable queue and worker engine are ready for a dedicated background worker process (`nova_worker` role), while local development currently triggers batch processing via the authenticated worker endpoint or scheduled runner.
3. **Production Master Key Management:** Production deployment requires provisioning a cryptographically random 32-byte `COMM_CREDENTIAL_MASTER_KEY` via a secret manager (and rotating `key_id` as needed).
4. **NOVA Customer Dataset Pending:** `nova_explorer.db` currently holds `12` real projects, `287` active properties, `19` imports, and `0` customer records (no synthetic customer data was fabricated).

---

## 26. External Credential Requirements (For Production / Sandbox Go-Live)

To enable live external dispatch for any tenant (including NOVA Life Space):
- **Platform Secret:** `COMM_CREDENTIAL_MASTER_KEY` (32-byte base64/hex key in secret store).
- **WhatsApp Cloud API:** Meta Business Account, WhatsApp Business Phone Number ID, Permanent System User Access Token, Meta App Secret (for `X-Hub-Signature-256`), Webhook Verify Token, and Meta-approved message templates.
- **Email:** Verified sending domain (SPF, DKIM, DMARC), Email provider API/SMTP credentials, and webhook signing secret.
- **India DLT SMS:** TRAI DLT Principal Entity ID (`peId`), approved 6-character Header ID (`headerId`), approved DLT Template IDs (`dltTemplateId`), PE-TM chain binding, and SMS aggregator API key/endpoint.
- **Telegram Bot:** BotFather Bot Token, webhook secret token, and customer-initiated bot opt-in flow to capture numeric `chat_id`.

---

## 27. Production Deployment Requirements

1. Run PostgreSQL migrations `0001–0018` using privileged migration credentials; run application servers strictly under `nova_app` and background queue workers under `nova_worker`.
2. Configure HTTPS public webhook ingress pointing to `/api/webhooks/communications/:channelType` ensuring raw request bodies reach Express unmodified.
3. Set `COMM_CREDENTIAL_MASTER_KEY` in environment/secret manager before creating any live provider configuration.
4. Run a dedicated worker loop invoking the Stage 5.6 batch processor on an interval with graceful shutdown handling.
5. Configure alerting on `DEAD_LETTER`, `UNKNOWN`, webhook `401` signature spikes, and provider failure rates.

---

## 28. NOVA Pilot Readiness

- **Technical Platform Readiness:** NOVA's workspace (`admin@novalifespace.in`) has full access to Stage 5.5 Campaign Studio and Stage 5.6 Execution Engine, with zero regression to its existing 12 projects, 287 active properties, Plot Explorer, or Customer 360.
- **Operational Pilot Prerequisites (External):**
  1. Ingest NOVA's real authorized customer master dataset & verifiable channel consents via Stage 4.1 / Stage 5.2 ingestion.
  2. Register NOVA's live Meta WhatsApp Business, Email domain, and/or TRAI DLT SMS accounts and enter credentials into NOVA's tenant-scoped Provider Configuration screen.
  3. Complete small-batch sandbox verification against internal NOVA staff contacts before live customer outreach.

---

## 29. Stage 5.7 Integration Notes

Stage 5.7 (**AI BI, Analytics & NOVA Pilot**) can build directly on Stage 5.6's structured tables without schema rework:
- Query `comm_executions`, `comm_execution_items`, `comm_delivery_events`, `comm_inbound_messages`, and `comm_suppressions` via tenant-scoped repositories for campaign ROI, delivery funnel conversion, channel response rate, and opt-out trend analytics.
- Expose read-only, allowlisted Stage 5.6 operational metrics to the Stage 5.4/4.7 Groq-powered Ask Assistant with full evidence citations (never exposing raw encrypted credentials or cross-tenant records).
- Reuse `CommunicationExecutionWorkspace` analytics endpoints as data feeds for executive BI dashboards during the NOVA pilot.

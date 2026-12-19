# VIYAAN AI — Phase 6 Universal Intelligence & Notification Ecosystem Guide

## 1. Communication Priority Model
- **Priority 1 — Native Browser Notifications (Built-In):** Standards-based Web Push (VAPID, `/sw.js`) combined with a persistent in-app Notification Center for both customers (`/r/:token`) and staff (`/api/v1/notifications`). Works with zero external messaging vendor fees and degrades cleanly to in-app notifications whenever browser push is unsupported or denied.
- **Priority 2 — Optional External Integrations:** WhatsApp (Meta Cloud API), SMS (gateway + India DLT), Email (unified SMTP/HTTP Relay), and Telegram remain completely optional under **Model A (Company-Owned Provider Account)** or **Model B (VIYAAN-Managed where contracted)**. External provider delivery fees apply when used.

## 2. Provider-Independent AI Gateway
- Supported providers: `deterministic_only`, `groq` (Llama 3.3 / configurable), `openai_compatible`, `ollama`, and `lm_studio`.
- Built-in safeguards: per-tenant circuit breaker (opens after 3 consecutive provider failures with 60s cooldown), timeout & retries, deterministic fallback, SSE streaming (`/api/crm/ai-bi/ask/stream`), daily token quota enforcement (`AI_TENANT_DAILY_TOKEN_LIMIT`), usage/cost ledger (`ai_usage_ledger`), prompt-injection sanitization, and secret redaction.

## 3. Customer AI Companion vs Staff Business AI Assistant
- **Customer AI Companion (`/api/r/:token/assistant/*`):** Requires verified `PORTAL_CUSTOMER` JWT bound to the customer's Relationship Space. Uses only allowlisted verified purchases/bookings, published documents, public company knowledge, and customer-scoped memory. Internal notes, internal margins, and other customers' records are strictly inaccessible. Includes one-click human representative escalation (`/handoff`).
- **Staff Business AI Assistant (`/api/crm/ai-bi/*`):** Permission-filtered context retrieval (`businessContextEngine.ts`) separating verified facts, recorded events, customer-provided info, system predictions, knowledge citations, and unknown fields.

## 4. Conversational Memory Governance
- Stored in `ai_memory_items` with tenant ownership, scope (`CUSTOMER` | `STAFF` | `ORGANIZATION`), provenance, confidence, and optional retention expiry.
- AI-generated items (`sourceIsAiGenerated: true`) can never be stored as `VERIFIED_FACT`. Staff can inspect, correct, and delete memory items via `/api/crm/ai-bi/memory`.

## 5. Notification Intelligence Engine
- Unified event-to-notification pipeline (`notificationIntelligenceService.ts`) with deterministic priority rules (`CRITICAL`, `IMPORTANT`, `RELEVANT`, `INFORMATIONAL`), `dedupe_key` deduplication, `group_key` grouping, quiet-hours deferral, opt-out enforcement, and strict separation of `CUSTOMER` vs `STAFF` audiences.

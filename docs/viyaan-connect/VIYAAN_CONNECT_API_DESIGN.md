# VIYAAN CONNECT — REST & Real-Time WebSocket API Design

**Phase:** Phase 1 — API Design  
**Base Paths:** Mounted alongside existing Express 5 routers at `/api/connect/*` (staff & admin), `/api/connect/portal/*` (authenticated Customer Portal), and `WS /ws/connect` (real-time gateway).  
**Conventions:** Strict Zod `.strict()` validation on every request body, parameterized DB queries, server-derived `TenantContext` or `PortalCustomerContext`, idempotency keys on message creation, consistent `{ success, data | error: { code, message } }` JSON envelopes.

---

## 1. Realtime WebSocket & Ticket API

| Method & Path | Auth Scope | Purpose |
|---|---|---|
| `POST /api/connect/ws-ticket` | Staff JWT **or** Portal JWT | Issues a single-use 30-second handshake ticket (never exposes long-lived JWT in WebSocket URLs). |
| `WS /ws/connect?ticket=<one-time-ticket>` | Single-use ticket | Upgrades to WebSocket; server binds socket strictly to verified tenant rooms (`org:<id>:inbox`, `org:<id>:internal:<ch>`, or `org:<id>:portal_customer:<custId>`). |

**Standard Server-to-Client Events:**
- `message.created` (`{ conversationId, message }`) — filtered so `INTERNAL_NOTE` is NEVER emitted to portal sockets.
- `message.read` (`{ conversationId, readerType, lastReadMessageId, readAt }`)
- `conversation.updated` (`{ conversationId, status, assignedUserId, assignedTeamId, priority }`)
- `presence.viewing` (`{ conversationId, staffUsers: [...] }`) — staff collision prevention only.
- `notification.created` (`{ notification }`)

---

## 2. Shared Business Inbox & Communication Hub APIs (Staff)

| Method & Path | Permission | Purpose |
|---|---|---|
| `GET /api/connect/hub/summary` | `connect:read` | Real counts: open, unassigned, pending customer, SLA at risk, unread notifications (explicit denominators). |
| `GET /api/connect/inbox` | `connect:read` | Paginated unified conversation list filtered by `status`, `channelType`, `assignedTo` (`me`/`unassigned`/`userId`), `teamId`, `priority`, `q`. |
| `POST /api/connect/conversations` | `connect:reply` | Creates a new conversation thread linked to an existing `customerId` and channel (`PORTAL_CHAT`, `EMAIL_SMTP`, `WHATSAPP_OFFICIAL`, `SMS_DLT`, `TELEGRAM_BOT`). |
| `GET /api/connect/conversations/:id` | `connect:read` | Returns conversation metadata, paginated messages (including `INTERNAL_NOTE`), linked Customer 360 summary & consents. |
| `POST /api/connect/conversations/:id/reply` | `connect:reply` | Sends a `PUBLIC` customer-facing reply (`clientMessageId` idempotent); persists to `connect_messages` and dispatches via Portal WebSocket or external Stage 5.6 adapter. |
| `POST /api/connect/conversations/:id/internal-notes` | `connect:read` | Adds a staff-only `INTERNAL_NOTE` (`visibility = 'INTERNAL_NOTE'`) with optional `@userId` mentions. |
| `PATCH /api/connect/conversations/:id/assign` | `connect:assign` | Assigns conversation to a verified org member or team (optimistic lock on `expectedUpdatedAt`). |
| `PATCH /api/connect/conversations/:id/status` | `connect:reply` | Transitions status (`OPEN`, `PENDING_CUSTOMER`, `SNOOZED`, `RESOLVED`) with audit event. |
| `POST /api/connect/conversations/:id/attachments` | `connect:reply` | Magic-byte validated file upload (max 10 MB, no HTML/SVG/EXE) stored in tenant private vault. |
| `GET /api/connect/attachments/:attachmentId` | Staff `connect:read` **or** owning Portal Customer | Streams attachment with `Content-Disposition: attachment` & `X-Content-Type-Options: nosniff`. |

---

## 3. Customer Portal APIs (Zero-App-Install Web Experience)

| Method & Path | Auth Scope | Purpose |
|---|---|---|
| `GET /api/connect/portal/:orgSlug/branding` | Public (rate-limited) | Returns safe public org name, logo endpoint, and enabled portal features (never exposes customer data). |
| `POST /api/connect/portal/:orgSlug/auth/request-link` | Public (strict rate limit) | Sends single-use 10m magic link / 6-digit OTP to verified customer email/channel; always returns generic `200` to prevent enumeration. |
| `POST /api/connect/portal/auth/verify` | Public (max 5 tries) | Verifies hashed token/OTP and issues `PortalCustomerContext` session (`15m` access JWT + `HttpOnly` refresh cookie). |
| `POST /api/connect/portal/auth/logout` | Portal Session | Revokes persistent portal session cleanly. |
| `GET /api/connect/portal/me` | Portal Session | Returns the authenticated customer's own profile, linked projects/purchases (if enabled by org), and unread count. |
| `GET /api/connect/portal/conversations` | Portal Session | Lists ONLY conversations where `customer_id = portalCtx.customerId`. |
| `GET /api/connect/portal/conversations/:id/messages` | Portal Session | Lists ONLY `visibility = 'PUBLIC'` messages for that customer's own thread. |
| `POST /api/connect/portal/conversations/:id/messages` | Portal Session | Customer sends reply (`clientMessageId` idempotent, Zod-validated text/attachment). |
| `GET/PUT /api/connect/portal/preferences` | Portal Session | Customer self-manages preferred channel, language, quiet hours, and email digest cadence. |
| `GET/PUT /api/connect/portal/consents` | Portal Session | Customer self-manages explicit opt-in/opt-out per channel (writes immediately to `customer_comm_consents` + `comm_suppressions`). |

---

## 4. Team Inboxes, Internal Messaging & Notifications APIs (Staff)

| Method & Path | Permission | Purpose |
|---|---|---|
| `GET/POST /api/connect/teams` | `org:read` / `org:manage` | Manage department queues (Sales, Support, Documentation) and member rosters (`PUT /teams/:id/members`). |
| `GET/POST /api/connect/internal/channels` | `connect:read` | List/create org-scoped internal channels (`PUBLIC_STAFF` or `PRIVATE_STAFF`) and 1:1 staff DMs (`POST /internal/dm`). |
| `GET/POST /api/connect/internal/channels/:id/messages` | Verified channel member | Read/post internal team messages with optional `linkedEntityType` (`CUSTOMER` / `PROJECT` / `PROPERTY` / `CAMPAIGN`) and `linkedEntityId`. |
| `GET /api/connect/notifications` | Authenticated Staff / Portal | Paginated notification feed + `PATCH /notifications/:id/read` + `POST /notifications/push-subscribe` (VAPID Web Push). |

---

## 5. AI Assistant, Workflows, Email SMTP, Analytics & Privacy Admin APIs

| Method & Path | Permission | Purpose |
|---|---|---|
| `POST /api/connect/conversations/:id/ai-summarize` | `connect:read` | Summarizes thread using existing Stage 5.7 PII policy + Groq/deterministic fallback. |
| `POST /api/connect/conversations/:id/ai-draft-reply` | `connect:reply` | Suggests grounded reply citing Customer 360 & availability; **returns draft only (never auto-sends)**. |
| `POST /api/connect/email/test-smtp` | `org:manage` | Verifies encrypted SMTP credentials via `nodemailer.verify()` without sending customer emails. |
| `GET/POST/PATCH /api/connect/workflows` | `org:manage` | Manage bounded event-driven routing/escalation workflows (`maxDepth = 3`, audit-logged). |
| `GET /api/connect/analytics/overview` | `org:read` | First Response Time, Resolution Time, SLA attainment, channel/portal mix, explicit denominators (`Unavailable` vs `0%`). |
| `GET/PUT /api/connect/admin/retention` | `org:manage` | Configure per-org message/attachment retention windows and run scheduled cleanup. |
| `POST /api/connect/admin/privacy/export/:customerId` | `org:manage` | Exports complete customer communication & consent data bundle (DPDP/GDPR readiness). |
| `POST /api/connect/admin/privacy/erase/:customerId` | `org:manage` | Anonymizes customer PII in messages/profiles while preserving immutable org financial & audit integrity. |

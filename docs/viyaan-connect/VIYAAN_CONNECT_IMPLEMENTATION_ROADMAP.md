# VIYAAN CONNECT — Phased Implementation Roadmap

**Phase:** Phase 1 — Master Implementation Roadmap  
**Strategy:** Incremental, phase-gated modular monolith extension inside VIYAAN AI. Every phase delivers working, tested, tenant-isolated value without breaking Stages 1–6.7 or modifying the 4 protected Stage 5.2 files.

---

## Phase Sequence & Deliverables

### Phase 1 — Master Architecture, Research & System Audit *(COMPLETE)*
- Verified VIYAAN AI codebase (`93fa366`), open-source licences, security gaps, resource budget, and produced all 10 architecture deliverables in `docs/viyaan-connect/`.

### Phase 2 — Core Schema, Persistent Sessions, Realtime Gateway & Unified Shared Inbox *(Estimated: 1.5–2 Weeks)*
1. Additive SQLite (`027`) & PostgreSQL (`0021`, `FORCE RLS`) migrations for `connect_conversations`, `connect_messages`, `connect_attachments`, `connect_teams`, `staff_refresh_sessions`, and `portal_sessions`.
2. Persistent revocable session layer (15m Access JWT + DB-backed `HttpOnly` Refresh Token) + tightened CSP (`script-src 'self'`).
3. Native WebSocket gateway (`ws`, MIT) sharing Express HTTP server + single-use `/api/connect/ws-ticket` handshake + PostgreSQL `LISTEN/NOTIFY` single-node event fanout.
4. Shared Business Inbox backend & UI inside existing `Communications` / `Campaigns` workspace: unified thread list, agent assignment, status transitions, `INTERNAL_NOTE` whisper notes, Customer 360 side drawer, and live inbound webhook stitching (WhatsApp/Email/SMS/Telegram replies automatically create/update inbox threads!).
5. Automated unit + integration + negative cross-tenant & `INTERNAL_NOTE` non-leakage tests.

### Phase 3 — Zero-App-Install Customer Web Portal & Notification Engine *(Estimated: 1.5–2 Weeks)*
1. Branded tenant web portal (`/portal/:orgSlug`) with passwordless Magic Link / 6-digit OTP login (`PortalCustomerContext` strictly isolated from staff CRM).
2. Real-time customer messaging, magic-byte-validated attachment sharing, read receipts, and self-service Preferences & Consent management (syncing directly to `customer_comm_consents` & `comm_suppressions`).
3. Notification Engine: in-app notification bell, optional browser Web Push (`web-push` MIT VAPID), and quiet-hours-aware unread Email digest fallback.
4. Optional TOTP MFA for Organization `OWNER` / `ADMIN` accounts.

### Phase 4 — Official SMTP/IMAP Email Adapter & Internal Team Messaging *(Estimated: 1–1.5 Weeks)*
1. Extend existing `configurable_email` adapter with open-source `nodemailer` (MIT-0) SMTP transport, `POST /api/connect/email/test-smtp`, `Message-ID`/`In-Reply-To` thread stitching, SPF/DKIM/DMARC readiness checker, and one-click `List-Unsubscribe`.
2. Internal Team Messaging: org-scoped staff channels (`#general`, project channels), 1:1 staff DMs, `@mentions`, and clickable CRM record links (Customer 360 / Plot Explorer).

### Phase 5 — AI Communication Assistant, Bounded Workflows & Analytics *(Estimated: 1–1.5 Weeks)*
1. Reuse Stage 5.7 AI orchestrator inside Shared Inbox for thread summarization & grounded suggested replies (respecting PII policies + deterministic fallback; human agent always clicks Send).
2. Bounded Workflow Automation engine (auto-route by channel/team, SLA breach escalation, connect to existing Stage 6.7 bounded `campaign_journeys`, strict `maxDepth = 3` loop guard).
3. Honest Communication Analytics dashboard (First Response Time, Resolution Time, SLA compliance, Portal vs External channel mix, explicit denominators).
4. Data retention runner & DPDP/GDPR privacy export + safe anonymization tools.

### Phase 6 — Production Packaging, Docker Compose, Live RLS & Pilot Cutover *(Estimated: 1 Week)*
1. Production `Dockerfile` (multi-stage Node 22 Alpine), `docker-compose.prod.yml` (Caddy 2 + VIYAAN App + Persistent Worker + PostgreSQL 16 + optional Valkey/RustFS), encrypted daily `pg_dump` backup script, and Prometheus `/metrics` endpoint.
2. Start Docker Desktop & run full live PostgreSQL migration (`0001–0021`) + `nova_app`/`nova_worker` RLS verification suite.
3. NOVA Life Space real pilot UAT (real customer workbook import + NOVA Customer Portal pilot + 1st official email/WhatsApp channel activation).

# VIYAAN CONNECT — Operations, Security, Deployment & NOVA Pilot Guide (Phases 2–6)

## 1. Final Modular Monolith Architecture

VIYAAN CONNECT operates inside the existing VIYAAN AI React 19 + Express 5 + TypeScript + PostgreSQL 16 modular monolith (zero Kubernetes, zero Redis/Valkey overhead for single-node operation, optimized for 4–8 GB RAM infrastructure).

```
Browser (Staff CRM / Customer Portal /portal/:orgSlug)
        │ HTTPS & WSS (TLS 1.3 via Caddy 2, Apache-2.0)
        ▼
┌────────────────────────────────────────────────────────────────┐
│ VIYAAN AI + VIYAAN CONNECT Modular Monolith (Express 5 + ws)  │
│  • Staff Auth (/api/saas/auth/*)  — 15m JWT + Rotating Refresh │
│  • Portal Auth (/api/portal/:slug/auth/*) — Scoped Customer JWT│
│  • Shared Inbox & Team Chat (/api/connect/*) — RBAC + Zod      │
│  • Private Attachments — Magic-Byte Verified Private Storage   │
│  • Realtime Gateway (/ws/connect) — Single-Use 30s Tickets     │
│  • Transactional SMTP (Nodemailer MIT-0) — Encrypted Vault     │
│  • AI Conversation Assistant — Grounded + Human Approval Gate  │
│  • Bounded Workflows + Live DB Analytics + Privacy Governance  │
└───────────────────────────────┬────────────────────────────────┘
                                │ Restricted role: nova_app / nova_worker
                                │ FORCE ROW LEVEL SECURITY + LISTEN/NOTIFY
                                ▼
                    PostgreSQL 16 (Internal Network Only)
```

### Horizontal Scaling Threshold (When Redis/Valkey Becomes Necessary)
- Single-node PostgreSQL `LISTEN/NOTIFY` handles cross-process realtime fan-out cleanly up to ~1,000–2,500 concurrent WebSockets and 8 KB event payloads.
- Introduce Redis/Valkey Pub/Sub ONLY if sustained traffic exceeds 2,500 concurrent WebSockets, multiple stateless app replicas require sticky presence state, or notification throughput exceeds PostgreSQL `LISTEN/NOTIFY` capacity.

---

## 2. Database Schema & Additive Migrations (0021–0025 / SQLite 027–030)

Historical PostgreSQL migrations `0001–0020` remain untouched with verified checksums.

| PG Migration | SQLite Migration | Tables & Controls Added |
|---|---|---|
| `0021_viyaan_connect_core.sql` | `027_viyaan_connect_core` | `staff_refresh_sessions`, `revoked_access_tokens`, `connect_teams`, `connect_team_members`, `connect_conversations`, `connect_messages`, `connect_attachments` + `FORCE RLS` + `nova_app`/`nova_worker` grants |
| `0022_viyaan_connect_rbac_permissions.sql` | *(catalog in app)* | Seeds `connect:read`, `connect:reply`, `connect:assign`, `connect:manage` into `permissions` and backfills system roles |
| `0023_viyaan_connect_customer_portal.sql` | `028_viyaan_connect_customer_portal` | `portal_customer_accounts`, `portal_customer_sessions`, `portal_auth_tokens` + `FORCE RLS` |
| `0024_viyaan_connect_phase4_email_team_notifications.sql` | `029_viyaan_connect_phase4_email_team_notifications` | `connect_team_channels`, `connect_team_channel_members`, `connect_team_messages`, `connect_notifications` (deduped unique index), `connect_notification_preferences`, `connect_email_logs` + `FORCE RLS` |
| `0025_viyaan_connect_phase5_ai_workflows_privacy.sql` | `030_viyaan_connect_phase5_ai_workflows_privacy` | `connect_ai_suggestions`, `connect_workflows`, `connect_workflow_runs` (idempotent unique index), `connect_privacy_requests` + `FORCE RLS` |

---

## 3. REST API & WebSocket Event Reference

### Staff Endpoints (`/api/connect/*` — requires Staff JWT + `X-Organization-Id` + RBAC)
- `POST /api/connect/ws-ticket` — issues 30s single-use WebSocket handshake ticket.
- `GET /api/connect/hub/summary`, `GET/POST /api/connect/teams`
- `GET /api/connect/inbox`, `POST /api/connect/conversations`, `GET /api/connect/conversations/:id`
- `POST /api/connect/conversations/:id/reply`, `POST /api/connect/conversations/:id/internal-notes`
- `PATCH /api/connect/conversations/:id/assign` (optimistic locking via `expectedUpdatedAt`), `PATCH /api/connect/conversations/:id/status`
- `GET/POST /api/connect/conversations/:id/attachments`, `GET /api/connect/attachments/:attachmentId/download`
- `GET/POST /api/connect/team-channels`, `GET/POST /api/connect/team-channels/:channelId/messages`, `PATCH/DELETE /api/connect/team-messages/:messageId`
- `GET /api/connect/notifications`, `PATCH /api/connect/notifications/:id/read`, `GET/PATCH /api/connect/notification-preferences`
- `POST /api/connect/email/test-connection`, `GET /api/connect/email/logs`
- `POST /api/connect/conversations/:id/ai-analyze`, `GET /api/connect/conversations/:id/ai-suggestions`, `POST /api/connect/ai-suggestions/:id/approve-send`, `POST /api/connect/ai-suggestions/:id/dismiss`
- `GET/POST /api/connect/workflows`, `PATCH /api/connect/workflows/:id`, `POST /api/connect/workflows/:id/execute`, `GET /api/connect/workflow-runs`
- `GET /api/connect/analytics`
- `POST /api/connect/privacy/customers/:customerId/export`, `POST /api/connect/privacy/customers/:customerId/anonymize`

### Customer Portal Endpoints (`/api/portal/:orgSlug/*` — isolated `PORTAL_CUSTOMER` JWT)
- `GET /api/portal/:orgSlug/branding` (public safe display metadata only)
- `POST /api/portal/:orgSlug/auth/{register,login,refresh,logout,request-reset,confirm-reset}`
- `GET/PATCH /api/portal/:orgSlug/me` (profile & notification preferences)
- `POST /api/portal/:orgSlug/ws-ticket` (`PORTAL_CUSTOMER` single-use ticket)
- `GET/POST /api/portal/:orgSlug/conversations`, `GET /api/portal/:orgSlug/conversations/:id`, `POST /api/portal/:orgSlug/conversations/:id/messages`
- `POST /api/portal/:orgSlug/conversations/:id/attachments`, `GET /api/portal/:orgSlug/attachments/:attachmentId/download`

### WebSocket Gateway (`/ws/connect?ticket=<single-use-ticket>`)
- Rejects `?token=` / `?jwt=` with HTTP `401`, invalid/replayed tickets with `401`, unrecognized production `Origin` with `403`, and cross-tenant spoofing frames with WS close `4003`.
- Events emitted: `connected`, `message.created`, `conversation.updated`, `presence.viewing`, `notification.created`.
- `STAFF_ONLY` events (`INTERNAL_NOTE`, `TEAM_CHAT`, staff notifications) are never routed to `PORTAL_CUSTOMER` sockets.

---

## 4. Email Deliverability & Security Setup (SMTP + SPF/DKIM/DMARC)

1. Configure SMTP credentials either via **Communications → Channel Setup (`EMAIL_SMTP`)** (AES-256-GCM encrypted in `comm_provider_configs` using `COMM_CREDENTIAL_MASTER_KEY`) or server environment (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`).
2. Configure DNS records on your sending domain before enabling live production email:
   - **SPF (TXT):** `v=spf1 include:<your-smtp-provider-spf> ~all`
   - **DKIM (TXT/CNAME):** Provider-issued DKIM selector public key (2048-bit RSA recommended)
   - **DMARC (TXT at `_dmarc.yourdomain.com`):** `v=DMARC1; p=quarantine; rua=mailto:dmarc@yourdomain.com; adkim=s; aspf=s`
3. Verify connectivity via **Communications → Team Chat & Alerts → Test SMTP Connection** (`POST /api/connect/email/test-connection`). Do not treat email deliverability as production-ready until a live provider test succeeds and bounces/suppressions are monitored.

---

## 5. Production Deployment Steps (Docker + Caddy + PostgreSQL 16)

1. Copy `.env.production.example` to `.env.production` (`chmod 600 .env.production`) and populate strong generated secrets (`openssl rand -hex 32`).
2. Provision PostgreSQL and run migrations:
   ```bash
   docker compose -f docker-compose.production.yml up -d postgres
   docker compose -f docker-compose.production.yml run --rm viyaan-app npm run postgres:migrate
   docker compose -f docker-compose.production.yml run --rm viyaan-app npm run postgres:verify
   ```
3. Enable login passwords for restricted roles `nova_app` and `nova_worker` (see `server/db/postgres/roles/local-development-roles.sql`) matching `DATABASE_APP_URL`.
4. Start the full stack:
   ```bash
   docker compose -f docker-compose.production.yml up -d --build
   ```
5. Verify liveness & readiness: `curl -fsS https://$VIYAAN_DOMAIN/api/health` and `https://$VIYAAN_DOMAIN/api/ready`.

---

## 6. Backup & Restore Runbook

- **Automated Backup:** `BACKUP_REQUIRE_ENCRYPTION=true BACKUP_ENCRYPTION_PASSPHRASE="..." ./deploy/viyaan-connect/backup-postgres.sh` (schedule daily via host cron + sync `.dump.enc` offsite to object storage).
- **Restore rehearsal:** `BACKUP_ENCRYPTION_PASSPHRASE="..." RESTORE_CONFIRM_TARGET=viyaan_staging ./deploy/viyaan-connect/restore-postgres.sh <file.dump.enc> viyaan_staging`. The script rejects system databases and non-test/non-staging targets by default. A production restore requires both an exact target confirmation and an explicit, approved `ALLOW_PRODUCTION_RESTORE=true` break-glass flag.
- **Target RPO / RTO:** Daily encrypted backups give RPO ≤ 24h (or ≤ 1h with hourly WAL/dump cron); full restore RTO ~5–15 minutes on a standard VPS.

---

## 7. Software Licence Inventory & Honest Cost Breakdown

### Permissive Software Licences (₹0 Licence Cost)
- `ws` (MIT), `nodemailer` (MIT-0), `express` (MIT), `react` (MIT), `pg` (MIT), `zod` (MIT), `bcryptjs` (MIT), `caddy` (Apache-2.0), `postgresql` (PostgreSQL License). Zero AGPL/SSPL dependencies introduced.

### Unavoidable Operational Costs (External Infrastructure)
1. **Software Licences:** ₹0 / month (100% permissive open-source).
2. **Hosting (VPS 2 vCPU / 4–8 GB RAM + SSD):** ~₹500–₹1,800 / month ($6–$22 USD).
3. **Domain Registration:** ~₹800–₹1,200 / year.
4. **Offsite Encrypted Backups:** ~₹50–₹250 / month (Backblaze B2 / S3 / R2).
5. **SMTP Transactional Email:** Free tier (Brevo/Resend/Postmark/Amazon SES) up to ~3,000–9,000 emails/mo; ~$0.10–$1.00 per 1,000 emails thereafter.
6. **AI Inference:** Optional Groq free/pay-as-you-go tier; deterministic grounded assistant operates at ₹0 when no external LLM key is configured.
7. **External Messaging (WhatsApp/SMS):** Optional; Meta WhatsApp Cloud API conversation fees and Indian DLT SMS fees apply only if a tenant opts in. Customer Portal + Internal Team Chat operate with ₹0 per-message fees.

---

## 8. NOVA Life Space Pilot Setup & UAT Checklist

NOVA Life Space operates as an ordinary tenant (`slug: nova`, zero hardcoded core rules):
1. **Branding & Portal URL:** Customers access `/portal/nova` directly from any mobile or desktop browser without app installation.
2. **Staff Onboarding:** NOVA Owner invites sales & support staff under `SALES`, `INVENTORY_EDITOR`, or `VIEWER` roles; staff operate in **Communications → Shared Inbox** and **Team Chat & Alerts**.
3. **Optional SMTP:** Configure NOVA's verified domain SMTP in **Channel Setup** and click **Test SMTP Connection**.
4. **Pre-Go-Live UAT:** Execute all 5 acceptance journeys (Customer Portal → Staff Inbox → Internal Note → Reply, Team Chat & RBAC, AI Summary & Human Approval, Customer Privacy Export, Cross-Tenant Isolation) on staging before inviting real NOVA customers.

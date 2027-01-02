# Production Deployment Guide — Nova Communication, OpenWA Gateway & Meta Cloud API

## 1. Architecture Overview

```text
Browser (Vercel SPA)
  |
  v  /api/* proxy (same-origin)
Nova Express API (Render Web Service — ENABLE_IN_PROCESS_COMM_WORKER=false)
  |
  +---> Supabase PostgreSQL (RLS + FORCE RLS, nova_app / nova_worker roles)
  |
  +---> Dedicated Render Background Worker (`npm run worker:comm` — SINGLE instance)
          |
          +---> Manual WhatsApp (`wa.me` click-to-chat, zero API keys, operator confirmed)
          +---> Official Meta WhatsApp Cloud API (`https://graph.facebook.com/v25.0/...`)
          +---> Isolated OpenWA Self-Hosted Gateway (`rmyndharis/OpenWA`, MIT, v0.43.1 pinned)
          +---> Web Push (VAPID RFC 8291/8292) & Firebase Cloud Messaging (FCM)
```

> **Critical Isolation Guarantee:** OpenWA is **never** embedded inside the Express API process. If OpenWA is unavailable or disconnected, Nova CRM, Customer Relationship Space, Meta Cloud API, and Manual WhatsApp continue operating without disruption.

---

## 2. Database Migration (`0050`)

Before deploying code using `WHATSAPP_OPENWA`:
1. Back up Supabase PostgreSQL.
2. Apply [`server/db/postgres/migrations/0050_openwa_provider_and_campaign_platform.sql`](../server/db/postgres/migrations/0050_openwa_provider_and_campaign_platform.sql) (additive & reversible; historical `0001`–`0049` untouched).
3. Verify constraints:
   - `comm_provider_configs.channel_type` accepts `'WHATSAPP_OPENWA'`.
   - `comm_provider_configs.provider_name` accepts `'openwa_gateway'`.
   - `comm_distribution_batches.channel` accepts `'WHATSAPP_OPENWA'`.
   - `public.resolve_comm_webhook_config(TEXT, TEXT, TEXT)` resolves via `comm_provider_configs`, `comm_execution_items`, `comm_outbox_messages`, and `comm_distribution_items`.

**Rollback SQL** is included in the header comment of migration `0050`.

---

## 3. Single-Worker Guarantee (Prevent Duplicate Workers)

On **Render**:
- **Web Service (`nova-property-explorer`):** Set `ENABLE_IN_PROCESS_COMM_WORKER=false` when the dedicated worker service is running.
- **Worker Service (`viyaan-connect-comm-worker`):**
  - Command: `npm run worker:comm`
  - Scaling: `1` instance (multi-instance safe via `FOR UPDATE SKIP LOCKED`, but start with `1` for conservative throughput).
  - Restricted DB credentials (`nova_worker` via `DATABASE_APP_URL`, `POSTGRES_ENFORCE_RESTRICTED_ROLE=true`).

---

## 4. Isolated OpenWA Gateway Deployment (`rmyndharis/OpenWA`, MIT, v0.43.1)

> Do **not** confuse `rmyndharis/OpenWA` (MIT, REST gateway) with `open-wa/wa-automate-nodejs`.

1. On a private VM / Docker host / private Render service:
   - Copy `deploy/openwa/.env.openwa.example` → `deploy/openwa/.env.openwa`
   - Generate strong random values for `OPENWA_API_KEY` (64 hex chars) and `OPENWA_WEBHOOK_SECRET`.
   - Mount persistent encrypted volume `openwa_data:/app/data` (never ephemeral storage).
   - Bind port `2785` **strictly** to private network / loopback (`127.0.0.1:2785:2785`).
   - Run: `docker compose -f deploy/openwa/docker-compose.openwa.yml up -d`.
2. In **Nova Admin → Communications → Channel Setup → OpenWA Gateway**:
   - Enter private Gateway URL (e.g., `http://openwa.internal:2785` or private HTTPS URL), Session ID, API Key, Webhook Secret, and conservative rate limit (`1–60 msgs/min`, recommended `15–20/min`).
   - Click **Save Encrypted Config** (stored AES-256-GCM encrypted in `comm_provider_configs`).
   - Click **Connect / Start**, then **Show QR Code** (admin-only!) and scan from an **authorized test phone**.
3. Register OpenWA webhook pointing to:
   - `https://nova-property-explorer.onrender.com/api/webhooks/communications/openwa`
   - Events: `message.ack`, `message.received`, `session.status`
   - Signing secret: same `OPENWA_WEBHOOK_SECRET` saved above (`X-OpenWA-Signature: sha256=<hex>`).

---

## 5. Official Meta WhatsApp Cloud API Setup

1. Create a Meta Business App with **WhatsApp** product.
2. Obtain **WABA ID**, **Phone Number ID**, **Permanent System User Access Token**, and **App Secret**.
3. Configure in **Nova Admin → Channel Setup → WhatsApp (Official Meta Cloud API)** (encrypted server-side).
4. Set Meta Webhook Callback URL:
   - `https://nova-property-explorer.onrender.com/api/webhooks/communications/whatsapp`
   - Verify Token: `WHATSAPP_WEBHOOK_VERIFY_TOKEN` env var on Render.
   - Subscribe to `messages` (covers inbound replies & `statuses`).
5. Submit and obtain Meta approval for outbound marketing/utility templates before launching campaigns.

---

## 6. Environment Variables Summary

| Service | Variable | Purpose |
| :--- | :--- | :--- |
| Render Web/Worker | `COMM_CREDENTIAL_MASTER_KEY` | AES-256-GCM master key for encrypting tenant provider secrets |
| Render Web/Worker | `WHATSAPP_WEBHOOK_VERIFY_TOKEN` | Timing-safe Meta GET webhook verification token |
| Render Web/Worker | `OPENWA_ALLOW_PRIVATE_NETWORK` | Allow private RFC1918/`.internal` HTTP OpenWA URLs (`true` default; metadata IPs always blocked) |
| Render Web | `ENABLE_IN_PROCESS_COMM_WORKER` | `false` when dedicated worker service is active |
| OpenWA Container | `OPENWA_API_KEY` | Backend-to-backend `X-API-Key` secret (never expose to frontend) |
| OpenWA Container | `OPENWA_WEBHOOK_SECRET` | HMAC-SHA256 webhook signing secret |

---

## 7. Health Checks, Backup & Recovery

- **Nova API Health:** `GET /api/health`
- **OpenWA Readiness / Liveness:** `GET /api/health/ready`, `GET /api/health/live` (internal network)
- **Backup Scope:** Supabase daily backups cover `comm_provider_configs` (encrypted metadata), `comm_distribution_batches`, `comm_distribution_items`, `comm_outbox_messages`, `comm_outbox_events`, `comm_suppressions`, `business_updates`, and `business_update_deliveries`. Back up the OpenWA `openwa_data` volume separately with restricted encryption (contains WhatsApp session auth material).
- **Restart & Recovery:** On crash, `DurableCommunicationWorker.recoverExpiredLeases()` safely reclaims expired `PROCESSING` leases. On OpenWA disconnection (`session.status=disconnected`), Nova trips the per-tenant circuit breaker and automatically pauses active `WHATSAPP_OPENWA` batches without switching providers or deleting Relationship Space updates.

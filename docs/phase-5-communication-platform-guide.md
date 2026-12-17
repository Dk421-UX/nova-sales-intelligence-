# VIYAAN AI — Phase 5 Universal Communication & Notification Platform Guide

## 1. Communication Architecture & Responsibility Split

| Layer | What VIYAAN AI Handles (Open-Source / Platform Core) | What Your Company Configures | External Provider Requirements & Fees |
|---|---|---|---|
| **Outbox & Worker** | Transactional PostgreSQL outbox (`comm_outbox_messages`), `SKIP LOCKED` durable worker (`viyaan-comm-worker`), retries with jitter, dead-lettering, crash lease recovery | Environment variables & Docker Compose scaling | Self-hosted on your server (no Kafka/Redis required) |
| **Security & Policy** | AES-256-GCM HKDF credential vault, PostgreSQL RLS, RBAC, SHA-256 tenant API keys, HMAC webhook verification, consent/suppression/quiet-hours/frequency enforcement | Admin policies in **Settings → Integrations & Channels** | None |
| **WhatsApp** | Official Meta Cloud API adapter, approved-template gate, webhook receipt processing | Phone Number ID, WABA ID, Permanent Token, App Secret | Meta Business verification + Meta per-conversation messaging fees |
| **SMS** | Provider-independent SMS adapter + India TRAI DLT metadata support | Gateway URL, API Key, Sender ID, DLT Entity/Template IDs | Authorized SMS gateway account + per-SMS carrier fees + India DLT registration |
| **Telegram** | Official Telegram Bot API adapter + webhook secret verification | Bot Token (from `@BotFather`), Webhook Secret | Free Telegram Bot account (users must initiate `/start` first) |
| **Email** | Unified SMTP (`nodemailer`, MIT-0) & HTTP Relay adapter, header injection guard | SMTP host/port/user/pass OR HTTP relay URL + API key; SPF/DKIM/DMARC DNS | Company mail server or email relay service fees |
| **Web Push** | Standards VAPID (RFC 8292) ECDSA P-256 signing, `/sw.js` service worker, multi-device cleanup | `VAPID_PUBLIC_KEY` & `VAPID_PRIVATE_KEY_PEM` | Free browser push services (FCM/Mozilla/Apple Push) |

---

## 2. WhatsApp Setup Guide (Official Meta Cloud API)
1. Create a Meta Business App at [developers.facebook.com](https://developers.facebook.com) and add the **WhatsApp** product.
2. Note your **Phone Number ID** and **WhatsApp Business Account ID**.
3. Create a **System User** in Meta Business Settings and generate a **Permanent Access Token** with `whatsapp_business_messaging`.
4. In VIYAAN AI, open **Settings → Integrations & Channels → WhatsApp**, enter credentials, and click **Test Connection**.
5. In Meta Developers, set Webhook Callback URL to `https://<your-domain>/api/webhooks/communications/whatsapp` and subscribe to `messages` and `message_statuses`.
6. **Policy:** Marketing messages require Meta-approved templates. Unofficial WhatsApp Web automation is never used.

## 3. SMS Setup Guide (Provider-Independent & India TRAI DLT)
1. For India: register your **Entity ID**, **Sender ID (Header)**, and **Content Templates** on a TRAI DLT portal (Jio/Airtel/Vilpower/BSNL).
2. Obtain your authorized SMS gateway's HTTP endpoint and API key.
3. Configure them in **Settings → Integrations & Channels → SMS** and set delivery receipt webhook to `https://<your-domain>/api/webhooks/communications/sms`.

## 4. Telegram Setup Guide
1. Message `@BotFather` in Telegram and run `/newbot`.
2. Copy the Bot Token into **Settings → Integrations & Channels → Telegram** and test connectivity.
3. Register webhook `https://<your-domain>/api/webhooks/communications/telegram` with your secret token (`X-Telegram-Bot-Api-Secret-Token`).
4. Customers must explicitly start a chat with your bot before the bot can message them.

## 5. Email Setup Guide (Unified SMTP / HTTP Relay)
1. Open **Settings → Integrations & Channels → Email**.
2. Choose **SMTP** (host, port `587` STARTTLS or `465` TLS, username, password) OR **HTTP Relay** (endpoint URL + API key).
3. Enter your verified **Sender Name** and **Sender Address**, then click **Test Connection**.
4. **Deliverability Note:** SMTP acceptance (`SENT`) confirms mail-server handoff, not inbox placement. Configure DNS records below.

## 6. Web Push Setup Guide (VAPID)
1. Generate a persistent VAPID key pair once and store `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY_PEM` in `.env.production`.
2. VIYAAN AI serves `/sw.js` automatically.
3. Customers opt in explicitly after reading the notification benefit prompt; denied permissions are never re-prompted.

## 7. Credential Configuration & Rotation
- All provider secrets are encrypted at rest with AES-256-GCM (HKDF-SHA256 v2) using `COMM_CREDENTIAL_ENCRYPTION_KEY`.
- Secrets are never returned in plaintext after saving and never logged.
- Rotate credentials anytime via **Settings → Integrations & Channels** without downtime.

## 8. Webhook Configuration & Replay Protection
| Channel | Endpoint | Verification Header |
|---|---|---|
| WhatsApp | `/api/webhooks/communications/whatsapp` | `X-Hub-Signature-256` (HMAC-SHA256) |
| SMS | `/api/webhooks/communications/sms` | `X-Webhook-Signature` (HMAC-SHA256) |
| Telegram | `/api/webhooks/communications/telegram` | `X-Telegram-Bot-Api-Secret-Token` |
| Email | `/api/webhooks/communications/email` | `X-Webhook-Signature` (HMAC-SHA256) |

Duplicate webhooks are blocked via the unique `(organization_id, provider_event_id)` constraint in `comm_outbox_events`.

## 9. Domain & DNS Configuration (Email Deliverability)
- **SPF:** `v=spf1 include:_spf.yourprovider.com ~all`
- **DKIM:** Publish the 2048-bit DKIM TXT record from your mail provider.
- **DMARC:** Start with `v=DMARC1; p=none; rua=mailto:dmarc@yourdomain.com`, then move to `p=quarantine` / `p=reject`.

## 10. Customer Consent, Suppression & Quiet Hours
- Every send (including AI-assisted drafts) passes deterministic checks for `comm_suppressions`, `customer_comm_consents`, per-channel toggles, `opted_out_all`, quiet hours (`HH:MM–HH:MM`), and `max_messages_per_day`.
- Blocked sends are recorded as `SUPPRESSED` with an auditable reason in `comm_outbox_events`.

## 11. Background Worker Deployment
- Run standalone: `npm run worker:comm`
- In Docker Compose (`docker-compose.production.yml`): service `viyaan-comm-worker` runs independently of `viyaan-app`, polls PostgreSQL using `FOR UPDATE SKIP LOCKED`, recovers expired leases after crashes, and drains active jobs cleanly on `SIGTERM` (`stop_grace_period: 30s`).
- Monitor via `GET /api/v1/communications/worker/health`.

## 12. Production Deployment
1. Configure `.env.production` (never commit secrets): `POSTGRES_PASSWORD`, `JWT_SECRET`, `COMM_CREDENTIAL_ENCRYPTION_KEY`, `VIYAAN_DOMAIN`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY_PEM`.
2. Run database migrations: `npm run postgres:migrate`.
3. Start stack: `docker compose -f docker-compose.production.yml up -d --build`.

## 13. Troubleshooting
- **Messages stuck in `PENDING`:** Verify `viyaan-comm-worker` is running (`GET /api/v1/communications/worker/health`).
- **Messages `SUPPRESSED`:** Inspect `errorCode` (`CONSENT_OPTED_OUT`, `QUIET_HOURS_ACTIVE`, `FREQUENCY_LIMIT_EXCEEDED`, `UNAPPROVED_WHATSAPP_TEMPLATE`).
- **Messages `FAILED` (dead-lettered):** Check provider credentials, sender verification, and recipient format in **Delivery Logs**.

## 14. Backup & Recovery
- Schedule daily `pg_dump` backups of PostgreSQL (`./deploy/viyaan-connect/backups`) and back up `COMM_CREDENTIAL_ENCRYPTION_KEY` in an external secrets manager. Without the encryption key, stored provider secrets must be re-entered after restore.

## 15. Versioned API Integration Examples (`/api/v1/communications`)

### Create a Tenant API Key (Admin JWT)
```bash
curl -X POST https://your-domain/api/v1/communications/api-keys \
  -H "Authorization: Bearer <ADMIN_JWT>" \
  -H "X-Organization-Id: <ORG_UUID>" \
  -H "Content-Type: application/json" \
  -d '{"name":"ERP Booking Notifier","scopes":["comm:send","comm:read","comm:analytics"]}'
```

### Send a Message Using Tenant API Key
```bash
curl -X POST https://your-domain/api/v1/communications/send \
  -H "X-API-Key: vyk_your_generated_key" \
  -H "Content-Type: application/json" \
  -d '{
    "customerId": "cust_123",
    "channel": "EMAIL",
    "recipientAddress": "customer@example.com",
    "subject": "Booking Confirmed",
    "bodyText": "Your booking is confirmed. View details in your permanent relationship space.",
    "idempotencyKey": "booking-confirm-101"
  }'
```

# VIYAAN AI — Official Multi-Channel Communication Setup & Activation Guide

**Stage:** 6.7 Phase E  
**Important Honesty Policy:** A mock provider (`mock_*`) is strictly for isolated local/CI testing and is **never** presented as an officially connected or live communication channel. Official communication is marked **ACTIVATED** only after real external credentials, sender verification, public HTTPS webhooks, and one explicitly authorized single-recipient end-to-end test succeed.

---

## 1. Prerequisites & Encryption Vault Setup

### 1.1 Master Credential Encryption Key (`COMM_CREDENTIAL_MASTER_KEY`)
All organization provider secrets are encrypted at rest with **AES-256-GCM** (`server/services/communications/providers/credentialVault.ts`).
1. Generate a high-entropy 32+ character secret and set `COMM_CREDENTIAL_MASTER_KEY` in your server environment (`.env` locally; managed Secret Manager in production). Never commit `.env`.
2. Optional key rotation: set `COMM_CREDENTIAL_KEY_ID` (e.g., `v2`) alongside `COMM_CREDENTIAL_MASTER_KEY_V1` for zero-downtime rotation.
3. Verify `GET /api/health` reports `communications.masterEncryptionKeyConfigured: true`.

### 1.2 Public HTTPS Webhook Base URL
Delivery receipts, read receipts, bounces, inbound replies, and `STOP` opt-outs arrive asynchronously via HTTPS webhooks mounted **before** `express.json()` so HMAC signatures verify exact raw request bytes:
- `POST https://<your-domain>/api/webhooks/communications/:providerName` (and `GET` for Meta WhatsApp challenge verification).
- Local testing requires an HTTPS tunnel (e.g., Cloudflare Tunnel or ngrok) strictly during explicit authorized testing.

---

## 2. Channel-by-Channel Official Activation Instructions

### 2.1 Priority 1 — WhatsApp Business Platform (`meta_whatsapp` / `WHATSAPP_OFFICIAL`)
- **Adapter:** `MetaWhatsAppProvider` (`server/services/communications/providers/adapters.ts`)
- **Required Official Credentials (stored in Settings → Integrations & Channels):**
  1. Meta Business Account & **WABA ID** (`businessAccountId`).
  2. **Phone Number ID** (`senderIdentifier`).
  3. Permanent **System User Access Token** (encrypted in org vault).
  4. **Meta App Secret** (used to verify `X-Hub-Signature-256` HMAC-SHA256 on every webhook).
  5. **Webhook Verify Token** (used for Meta `hub.challenge` verification).
- **Compliance Rules Enforced by VIYAAN AI:**
  - Strict E.164 phone validation; Meta-approved template name & language required.
  - Zero unofficial browser automation or personal WhatsApp hacks.
  - Network/provider timeouts transition to `UNKNOWN` (requiring explicit reconciliation, never blind retry).
  - Inbound `STOP` / opt-out keywords automatically opt out customer consent and add a suppression record.

### 2.2 Priority 2 — Official Email (`configurable_email` / `EMAIL_SMTP`)
- **Adapter:** `ConfigurableEmailProvider` (`server/services/communications/providers/adapters.ts`)
- **Required Official Credentials & DNS Readiness:**
  1. Verified sending domain with valid **SPF**, **DKIM**, and **DMARC** DNS records.
  2. Provider HTTP API submission endpoint URL (e.g., Resend / Postmark / SendGrid / SES relay).
  3. Verified **Sender Email** (`senderIdentifier`) and **API Key/Token** (encrypted in vault).
  4. **Webhook Signing Secret** for delivery, bounce, complaint, and unsubscribe events.
- **Status Integrity:** Distinguishes API acceptance (`SUBMITTED`) from verified delivery (`DELIVERED`), bounces (`FAILED`), and unsubscribes (`SUPPRESSED`).

### 2.3 Priority 3 — India TRAI DLT SMS (`india_dlt_sms` / `SMS_DLT`)
- **Adapter:** `IndiaDltSmsProvider` (`server/services/communications/providers/adapters.ts`)
- **Required Regulatory & Aggregator Credentials:**
  1. Registered **TRAI DLT Principal Entity (PE) ID**.
  2. **PE-TM Chain Binding** with your India SMS aggregator.
  3. Approved **6-character Sender Header** and **DLT Template ID(s)** matching exact template text.
  4. Aggregator HTTP API URL, API Key (encrypted), and DLR Webhook Signing Secret.
- **Compliance:** VIYAAN AI blocks SMS dispatch if PE ID, Sender Header, or DLT Template ID is missing. Never bypasses DLT or DND rules.

### 2.4 Priority 4 — Telegram Bot API (`telegram_bot` / `TELEGRAM_BOT`)
- **Adapter:** `TelegramBotProvider` (`server/services/communications/providers/adapters.ts`)
- **Required Official Credentials:**
  1. **BotFather Bot Token** (encrypted in vault).
  2. **Webhook Secret Token** (`X-Telegram-Bot-Api-Secret-Token`).
  3. Explicit customer **`chat_id`** recorded after customer opt-in (VIYAAN AI strictly refuses to guess phone → `chat_id`).

---

## 3. Mandatory 7-Stage Activation Checklist (Per Provider)

| Stage | Verification Gate | Current Status (All 4 Providers) |
|---|---|---|
| **Stage 1** | Configuration validation (`Check Config` in Campaigns Hub / Settings) | **VERIFIED** (offline/unit + live local UI) |
| **Stage 2** | Live provider authentication & sender identity check | **BLOCKED — Credentials Not Provisioned** |
| **Stage 3** | Public HTTPS webhook challenge & HMAC signature test | **BLOCKED — Public HTTPS Webhook Pending** |
| **Stage 4** | Approved internal test recipient & explicit `OPTED_IN` consent | **PENDING** |
| **Stage 5** | One explicitly user-authorized single-recipient live test message | **PENDING (Zero live sends executed)** |
| **Stage 6** | Verified asynchronous provider `DELIVERED` webhook event | **PENDING** |
| **Stage 7** | Inbound reply + `STOP` opt-out suppression verification | **PENDING** |

---

## 4. Operational Cost Transparency
- **VIYAAN AI Development Cost:** ₹0 incremental platform cost (all 4 official adapters, AES-256-GCM vault, queue, and webhook handlers are built into the codebase).
- **Unavoidable Third-Party Production Costs (Paid Directly by Tenant to Providers):**
  - Meta WhatsApp Business API conversation/template charges.
  - Email provider sending tier (free starter tiers exist, paid at volume).
  - TRAI DLT entity/header/template registration & per-SMS aggregator credits.
  - Cloud HTTPS hosting & managed PostgreSQL hosting.

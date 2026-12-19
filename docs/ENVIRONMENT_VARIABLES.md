# VIYAAN AI — Environment Variables & Local Startup Reference

> **Security Notice:** Never commit `.env` files or secret values to version control. This reference documents variable **names, scope, and purpose only**.

---

## 1. Local Quick-Start Procedure (Windows / Local Development)

1. Install dependencies once:
   ```powershell
   npm install
   ```
2. Verify `.env` exists in the project root with at least `JWT_SECRET` set (see Section 2).
3. Start both backend Express API (`http://127.0.0.1:3001`) and Vite frontend (`http://localhost:5173`):
   ```powershell
   npm run dev
   ```
4. For production-style single-server local startup (serves compiled `dist/` + API on `PORT`):
   ```powershell
   npm run build
   npm start
   ```
5. Verify runtime health & readiness:
   - `GET /api/health` — reports database, storage, Groq AI fallback status, and credential vault encryption key status.
   - `GET /api/ready` — confirms database hydration/readiness before serving workspace requests.
6. Graceful shutdown: Press `Ctrl+C` (`SIGINT`) or send `SIGTERM`; the server drains active HTTP requests and closes PostgreSQL/SQLite handles cleanly.

---

## 2. Required Configuration

| Variable Name | Scope | Purpose |
|---|---|---|
| `JWT_SECRET` | Local & Production | Signing key for authentication JWTs (production requires cryptographically random string ≥ 32 chars). |
| `NODE_ENV` | Local & Production | Runtime mode (`development`, `test`, or `production`). |

---

## 3. Production-Only Required Configuration

| Variable Name | Scope | Purpose |
|---|---|---|
| `POSTGRES_ENABLED` | Production (`true`) | Enables direct PostgreSQL multi-tenant persistence with RLS. |
| `DATABASE_APP_URL` | Production | Restricted `NOBYPASSRLS` application role connection string (`nova_app`). |
| `DATABASE_SSL` | Production (`true`) | Enforces TLS connections to PostgreSQL. |
| `POSTGRES_ENFORCE_RESTRICTED_ROLE` | Production (`true`) | Fails fast on startup if connected as a superuser or `BYPASSRLS` role. |
| `CORS_ALLOWED_ORIGINS` | Production | Comma-separated allowlist of explicit HTTPS frontend origins. |
| `COMM_CREDENTIAL_MASTER_KEY` | Production (≥ 16 chars) | Master secret used to derive the AES-256-GCM key for encrypting tenant communication provider credentials. |
| `TRUST_PROXY` | Production (`true` behind reverse proxy) | Enables Express `trust proxy` for accurate client IP rate limiting. |

---

## 4. Optional Core & Database Tuning Variables

| Variable Name | Default | Purpose |
|---|---|---|
| `PORT` | `3001` | HTTP server port. |
| `JWT_EXPIRES_IN` | `7d` | JWT session expiry window. |
| `DB_PATH` | `./nova_explorer.db` | Local SQLite database path when `POSTGRES_ENABLED` is not `true`. |
| `DATABASE_URL` | *(unset)* | PostgreSQL connection string (also used by migration scripts). |
| `DATABASE_MIGRATION_URL` | *(unset)* | Privileged migration-owner PostgreSQL URL used strictly by `npm run postgres:migrate`. |
| `DATABASE_WORKER_URL` | *(unset)* | Restricted worker PostgreSQL role URL (`nova_worker`). |
| `DATABASE_POOL_MAX` | `5` | Maximum PostgreSQL pool connections. |
| `DATABASE_CONNECTION_TIMEOUT` | `5000` | PostgreSQL connection timeout (ms). |
| `DATABASE_IDLE_TIMEOUT` | `10000` | PostgreSQL idle connection timeout (ms). |
| `DATABASE_STATEMENT_TIMEOUT` | `15000` | PostgreSQL statement timeout (ms). |
| `PUBLIC_RATE_LIMIT` | `120` | Requests per minute on public storefront endpoints. |
| `COMM_EXEC_RATE_LIMIT` | `30` | Requests per minute on campaign execution creation endpoints. |

---

## 5. AI Provider Configuration (Optional — Deterministic Fallback Built In)

| Variable Name | Default | Purpose |
|---|---|---|
| `GROQ_API_KEY` | *(unset → deterministic fallback)* | Server-side Groq API key for natural-language synthesis & campaign draft assistance. Never exposed to the browser. |
| `GROQ_API_URL` | `https://api.groq.com/openai/v1` | Groq OpenAI-compatible base URL. |
| `GROQ_MODEL` | `llama-3.3-70b-versatile` | Default Groq model identifier. |

---

## 6. Encryption Key Requirements (Communication Credential Vault)

| Variable Name | Scope | Purpose |
|---|---|---|
| `COMM_CREDENTIAL_MASTER_KEY` | Recommended locally; **Required in production** | Master secret (≥ 16 chars) used with HKDF-SHA256 (per-secret 16-byte random salt) for AES-256-GCM `v2` encryption (backward-compatible with legacy `v1` SHA-256 envelopes). If unset locally, an ephemeral per-process key is used. |
| `COMM_CREDENTIAL_KEY_ID` | Optional (default `v1`) | Active key version identifier for zero-downtime key rotation. |
| `COMM_CREDENTIAL_MASTER_KEY_<KEY_ID>` | Optional (key rotation) | Historical key material allowing decryption of older envelopes during rotation. |

---

## 7. Communication Provider Credentials (Stored Per-Organization in Encrypted Vault)

Provider tokens, secrets, and webhook signing secrets are **NOT** global environment variables. Each organization configures its own credentials inside **Settings → Integrations & Channels** (encrypted at rest via AES-256-GCM in `org_channel_configs`):

- **WhatsApp Official (`meta_whatsapp`):** WABA ID, Phone Number ID, Meta System User Access Token, Webhook Verify Token, Meta App Secret (HMAC `X-Hub-Signature-256`).
- **Email (`configurable_email`):** Provider HTTP API Endpoint URL, Verified Sender Email/Domain (SPF/DKIM/DMARC), API Token/Key, Webhook Signing Secret.
- **India DLT SMS (`india_dlt_sms`):** Aggregator API Endpoint URL, API Key, TRAI DLT Principal Entity (PE) ID, Approved Sender Header, PE-TM Chain ID, Approved DLT Template IDs, Webhook Signing Secret.
- **Telegram Bot (`telegram_bot`):** BotFather Bot Token, Webhook Secret Token (`X-Telegram-Bot-Api-Secret-Token`).

---

## 8. Legacy / Optional Supabase & Storefront Compatibility Variables

| Variable Name | Scope | Purpose |
|---|---|---|
| `SUPABASE_URL` | Optional | Supabase project URL for legacy cloud storage / hydration fallback. |
| `SUPABASE_ANON_KEY` / `SUPABASE_PUBLISHABLE_KEY` | Optional | Supabase public client key. |
| `SUPABASE_SERVICE_ROLE_KEY` / `SUPABASE_SECRET_KEY` | Optional | Supabase server-side administrative key. |
| `NOVA_OFFICIAL_WEBSITE_URL` | Optional (default `https://novalifespace.in`) | Legacy alias for `PILOT_TENANT_WEBSITE_URL` (used by the explicit pilot tenant adapter). |

---

## 9. Phase 1 Ingestion, Embedded Analytics, Rate-Limit & Tenant Adapter Variables

| Variable Name | Default | Purpose |
|---|---|---|
| `INGESTION_MAX_FILE_BYTES` | `15728640` (15 MB) | Maximum allowed spreadsheet/CSV upload size in bytes. |
| `INGESTION_MAX_ROWS` | `25000` | Default maximum rows per uploaded dataset (overridable per tenant/policy). |
| `INGESTION_MAX_COLUMNS` | `150` | Maximum populated columns per worksheet. |
| `INGESTION_MAX_UNCOMPRESSED_BYTES` | `67108864` (64 MB) | ZIP-bomb decompression safety ceiling for OOXML `.xlsx` archives. |
| `INGESTION_PARSE_TIMEOUT_MS` | `60000` | Maximum parsing timeout (ms) before aborting streaming workbook/CSV parsing. |
| `DUCKDB_MEMORY_LIMIT` | `256MB` | In-process DuckDB memory cap so analytical workloads never starve Node.js. |
| `DUCKDB_THREADS` | `2` | Worker thread count for embedded DuckDB columnar profiling & Parquet queries (`1..4`). |
| `RATE_LIMIT_MAX_BUCKETS` | `20000` | Hard cap on in-memory rate-limit buckets before LRU/expired eviction runs. |
| `PILOT_TENANT_ORG_ID` / `PILOT_TENANT_SLUG` / `PILOT_TENANT_NAME` / `PILOT_TENANT_WEBSITE_URL` | NOVA pilot defaults | Explicit configuration for the optional first-tenant pilot adapter (`server/services/tenant/adapters/pilotTenantAdapter.ts`). |

# VIYAAN CONNECT — Production Release & Deployment Guide

This guide is the authoritative release reference for moving from `viyaan-connect/phase-2-to-6-unified` into `main` and running VIYAAN CONNECT in production with minimal manual intervention.

**Workflow:** `Development branch → GitHub PR → CI passes → Merge into main → Release migration step → Deploy → Smoke verification`

---

## 1. Architecture Summary

| Layer | Technology | Entrypoint / Config |
|---|---|---|
| Frontend SPA | React 19 + TypeScript + Vite 8 | `dist/` (built by `npm run build`), uses relative `/api` |
| Backend API & Static SPA | Express 5 + Node.js 20 + `tsx` + WebSocket (`ws`) | `server/index.ts` (port `3001`, binds `0.0.0.0`) |
| Background Worker | Durable Queue Worker (`FOR UPDATE SKIP LOCKED`) | `server/workers/commWorker.ts` (`npm run worker:comm`) |
| Primary Database | PostgreSQL 16 (restricted `nova_app` role + RLS) | `server/db/postgres/migrations/0001–0039` |
| Reverse Proxy / TLS | Caddy 2 (automatic HTTPS, HSTS, WSS forwarding) | `deploy/viyaan-connect/Caddyfile` |
| Container Stack | Multi-stage Dockerfile + Docker Compose | `Dockerfile`, `docker-compose.production.yml` |
| Optional Serverless SPA/API | Vercel | `vercel.json`, `api/index.ts` |

> **Single-origin parity:** The Express server serves both `/api/*` and the compiled SPA (`dist/index.html`) including public Relationship Space routes (`/r/:token`). No hardcoded production domain is baked into source code or frontend assets.

---

## 2. Canonical Domain & Relationship Space Configuration

Supply your real HTTPS domain in **one place** (backend environment only):

```env
VIYAAN_DOMAIN=portal.yourcompany.com
PUBLIC_APP_URL=https://portal.yourcompany.com
CORS_ALLOWED_ORIGINS=https://portal.yourcompany.com
```

- Production startup **rejects** `localhost`, `127.0.0.1`, plain `http://`, or malformed `PUBLIC_APP_URL` values.
- Customer links resolve to `https://portal.yourcompany.com/r/<opaque-token>`.
- Tokens are stored as cryptographic hashes only; restarts and deployments **never** invalidate existing links as long as `RELATIONSHIP_LINK_SECRET` and database records remain intact.
- **Zero development-only strings** (`PUBLIC_APP_URL`, `Local testing`, `Local development mode`) appear to production employees or customers.

---

## 3. Production Environment Variables

Copy [`.env.production.example`](../.env.production.example) to `.env.production` on the production host (`chmod 600 .env.production`) or configure the same keys in your host's secret manager.

### Required for Production Boot
| Variable | Purpose |
|---|---|
| `NODE_ENV=production` | Enables strict security headers, cookie flags, and startup validation |
| `PORT=3001` | HTTP server port |
| `TRUST_PROXY=true` | Required behind Caddy / reverse proxy for HTTPS protocol & client IP |
| `VIYAAN_DOMAIN` | Bare domain for Caddy TLS (`portal.yourcompany.com`) |
| `PUBLIC_APP_URL` | Canonical HTTPS origin for permanent `/r/:token` customer links |
| `CORS_ALLOWED_ORIGINS` | Explicit HTTPS origin allowlist |
| `POSTGRES_ENABLED=true` | Enables direct multi-tenant PostgreSQL persistence |
| `POSTGRES_ENFORCE_RESTRICTED_ROLE=true` | Refuses superuser/`BYPASSRLS` connections for runtime traffic |
| `DATABASE_URL` | Migrator connection (used **only** for migration scripts) |
| `DATABASE_APP_URL` | Restricted `nova_app` role connection for app & worker |
| `DATABASE_SSL=true` | Enforces verified TLS to PostgreSQL in production |
| `JWT_SECRET` | 32+ char random secret (generate with `openssl rand -hex 32`) |
| `RELATIONSHIP_LINK_SECRET` | 32+ char permanent secret for short link HMAC hashing (**do not rotate silently**) |
| `COMM_CREDENTIAL_MASTER_KEY` | 32+ char AES-256-GCM master key for encrypted per-tenant provider secrets (**do not rotate silently**) |

### Optional (Graceful Degradation When Omitted)
- **AI:** `GROQ_API_KEY`, `GROQ_API_URL`, `GROQ_MODEL`, `GROK_API_KEY`, `GROK_API_URL`, `GROK_MODEL`, `OPENAI_API_KEY`, `AI_BI_*` (falls back to verified deterministic tool execution).
- **WhatsApp Cloud API:** `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_BUSINESS_ACCOUNT_ID`, `WHATSAPP_GRAPH_API_VERSION`, `WHATSAPP_WEBHOOK_VERIFY_TOKEN`, `META_APP_SECRET`.
- **SMS / Email / Telegram / Push:** `SMS_*`, `SMTP_*`, `EMAIL_*`, `TELEGRAM_*`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY_PEM`.
- **Worker & Limits:** `COMM_WORKER_*`, `*_RATE_LIMIT`, `INGESTION_*`, `DUCKDB_*`.

> **Security:** Never commit `.env` or `.env.production`. Zero secrets exist in `VITE_*` variables.

---

## 4. Database Migration Package (PostgreSQL `0001–0039`)

PostgreSQL migrations are **not** run automatically by the Express runtime container (which connects as the restricted `nova_app` role). Run them as an explicit, idempotent release step using the migrator connection (`DATABASE_URL`).

- All **39** migrations (`0001_postgres_infrastructure_only.sql` → `0039_viyaan_connect_rls_token_resolver.sql`) run inside per-migration transactions protected by `pg_advisory_lock`.
- Checksums are tracked in `app_schema_migrations`; any accidental edit to an applied historical migration fails loudly before altering data.
- **No destructive schema changes** exist in `0031–0039` (additive columns/tables/indexes/SECURITY DEFINER resolver preserving customers, purchases, tokens, and communication history).

### Exact Migration Commands
```bash
# 1. Backup production PostgreSQL first (recommended before any release)
./deploy/viyaan-connect/backup-postgres.sh

# 2. Check current migration status (read-only)
npm run postgres:status

# 3. Apply pending migrations in version order (idempotent, transactional, advisory-locked)
npm run postgres:migrate

# 4. Verify checksum integrity across all applied migrations
npm run postgres:verify
```

When deploying via Docker Compose:
```bash
docker compose -f docker-compose.production.yml --env-file .env.production run --rm viyaan-app npm run postgres:status
docker compose -f docker-compose.production.yml --env-file .env.production run --rm viyaan-app npm run postgres:migrate
docker compose -f docker-compose.production.yml --env-file .env.production run --rm viyaan-app npm run postgres:verify
```

> **Note on `DATABASE_SSL=true` with self-hosted Docker Postgres:** The repository's production validator strictly requires `DATABASE_SSL=true` in production. Use either a managed PostgreSQL 16 provider with TLS enabled (recommended: RDS/Supabase/Neon/Render/DigitalOcean) or configure TLS certificates on your self-hosted Postgres container before starting `viyaan-app`.

---

## 5. Build, Startup & Automated CI/CD Commands

### CI Verification (`.github/workflows/ci.yml`)
Runs automatically on every pull request to `main` and push to `main` / `viyaan-connect/**`:
1. `npm ci`
2. `npx tsc --noEmit`
3. `npm run build`
4. `npm test`
5. Scans `dist/assets/` to confirm zero hardcoded `localhost:3001` API references
6. Verifies `docker build -f Dockerfile` (no push)

### Local Build & Startup
```bash
npm ci
npm run build
npm run dev
```

### Production Build & Startup (Docker Compose + Caddy 2)
```bash
docker compose -f docker-compose.production.yml --env-file .env.production up -d --build
```
- **API & SPA:** `viyaan-app` (`npm start` → `tsx server/index.ts`, port `3001` internal)
- **Worker:** `viyaan-comm-worker` (`npm run worker:comm`, `healthcheck.disable: true`)
- **HTTPS Proxy:** `caddy` (`80`/`443` public, automatic TLS, HSTS, WSS `/ws/connect`, private path blocking)

---

## 6. Post-Deployment Production Smoke-Test Checklist

1. **Health & HTTPS Origin:**
   ```bash
   curl -fsS https://portal.yourcompany.com/api/health
   ```
   Verify `status === "healthy"`, `publicOrigin.mode === "PUBLIC_HTTPS"`, and `publicOrigin.externalShareSafe === true`.
2. **Authentication & Tenant Isolation:** Sign in as an authorized employee; confirm private workspace loads with zero cross-tenant records and refreshing the browser preserves the route.
3. **New Customer Sync & Navigation:** Create a test customer; confirm immediate appearance at top of directory (`RECENT`), KPI counter increment, and Prev/Next switching in Customer 360.
4. **Customer 360 UI:** Verify More Actions menu opens completely unclipped near viewport edges and tabs wrap cleanly on desktop & mobile widths.
5. **Relationship Space Permanent URL:** Generate/retrieve a test customer link, verify it starts with `https://portal.yourcompany.com/r/`, open it in an incognito window (no login), confirm only allowlisted customer data displays (no internal notes, no `token_hash`), and confirm it still loads after `docker compose restart viyaan-app`.
6. **WhatsApp Composer:** Click **Insert Permanent Customer Link**; verify the HTTPS URL inserts cleanly without duplicating or erasing custom text. *(Do NOT send test messages to real customers.)*
7. **Bulk Distribution:** Run **Validate Recipients & Preview Links** in Communication Center; confirm each eligible recipient gets their own unique HTTPS URL.
8. **Logs Check:** Run `docker compose -f docker-compose.production.yml logs --tail=100 viyaan-app viyaan-comm-worker` and confirm zero raw tokens, passwords, or API keys appear.

---

## 7. Reproducible Local PostgreSQL 16 Verification Environment

An isolated local PostgreSQL 16 verification stack is defined in [`docker-compose.pg-verify.yml`](../docker-compose.pg-verify.yml) with least-privilege role bootstrap in [`deploy/pg-verify/init-roles.sh`](../deploy/pg-verify/init-roles.sh) and template [`.env.pg-verify.example`](../.env.pg-verify.example):

```bash
cp .env.pg-verify.example .env.pg-verify
# Fill strong local-only passwords in .env.pg-verify (gitignored; NEVER use prod credentials)
docker compose -f docker-compose.pg-verify.yml --env-file .env.pg-verify up -d --wait

# Load .env.pg-verify into shell, then run:
npm run postgres:status
npm run postgres:migrate
npm run postgres:verify
npm run test:rls
npm run test:postgres
```

- Binds strictly to `127.0.0.1:5442`, enforces SCRAM-SHA-256 auth, revokes `CREATE ON SCHEMA public FROM PUBLIC`, and isolates `viyaan_migrator` (migrations only) from `nova_app` and `nova_worker` (`NOSUPERUSER`, `NOBYPASSRLS`).

---

## 8. Supabase Connection Pooling & Render Upgrade / Rollback Guide

### Supabase Connection Architecture (`https://nova-property-explorer.onrender.com/`)
- **`DATABASE_URL` (Migrator role):** MUST use the **Direct / Session connection (port `5432`, `sslmode=require`)** because `migrationRunner.ts` acquires `pg_advisory_lock`.
- **`DATABASE_APP_URL` (Restricted `nova_app` role, `NOSUPERUSER`, `NOBYPASSRLS`):**
  - Transaction-scoped `set_config(..., true)` RLS is compatible with Supabase Transaction Pooler (`6543`), **except** VIYAAN CONNECT real-time `LISTEN/NOTIFY` requires a **Session Pooler / Direct (`5432`)** connection for persistent notification listeners. Recommended for Render: use Supabase Session Pooler (IPv4-compatible, port `5432`) with `DATABASE_SSL=true`.
- **`POSTGRES_ENABLED=true`**, **`POSTGRES_ENFORCE_RESTRICTED_ROLE=true`**, **`DATABASE_SSL=true`**, **`TRUST_PROXY=true`**, **`PUBLIC_APP_URL=https://nova-property-explorer.onrender.com`**, **`CORS_ALLOWED_ORIGINS=https://nova-property-explorer.onrender.com`**.

### Controlled Render Upgrade & Rollback
1. **Backup first:** Take a Supabase snapshot/backup before running `0001–0039`.
2. **Apply migrations before switching traffic:** Run `npm run postgres:status` → `npm run postgres:migrate` → `npm run postgres:verify` against Supabase using `DATABASE_URL` (never automatically inside app boot).
3. **Provision `nova_app` & `nova_worker` in Supabase:** Create restricted `NOSUPERUSER NOBYPASSRLS` login roles and re-verify grants (or execute `0001–0039` after creating `nova_app` & `nova_worker` so all migration `DO $$ IF EXISTS ... GRANT` blocks apply automatically).
4. **Migrate existing tenant data (if applicable):** Export/reconcile any live NOVA inventory/customer records before enabling `POSTGRES_ENABLED=true`.
5. **Render Web Service (`nova-property-explorer`):** Build `npm run build`, Start `npm start`, Health Check `/api/health`.
6. **Optional Render Background Worker:** Separate Render Background Worker service running `npm run worker:comm` for automated outbound queues (`WEB_PUSH`, `WHATSAPP_CLOUD_API`, `SMS`, `EMAIL`).
7. **Rollback:** Because migrations `0001–0039` are strictly additive (zero destructive DDL), if an application regression occurs after cutover, roll back the Render deploy to the previous Git commit / release in Render Dashboard without dropping schema or losing committed customer rows.


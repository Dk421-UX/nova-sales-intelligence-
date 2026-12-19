# VIYAAN CONNECT — Local Development & Production Deployment Guide

This guide documents the exact environment parity between local development and production for VIYAAN AI / VIYAAN CONNECT. Both environments run the exact same Relationship Space token service, SHA-256 hash-only token persistence, customer/tenant isolation, communication orchestration, and SPA frontend.

---

## 1. Architecture & Port Map

| Component | Local Development (`npm run dev`) | Production (`Dockerfile` + `docker-compose.production.yml`) |
|---|---|---|
| Frontend SPA | Vite 8 dev server on `http://localhost:5173` (proxies `/api`, `/uploads`, `/layouts` -> `http://localhost:3001`) | Built static bundle (`dist/`) served directly by Express `server/index.ts` behind Caddy 2 HTTPS reverse proxy (`80/443`) |
| Backend API & WebSocket | Express 5 (`tsx watch server/index.ts`) on `http://localhost:3001` | Express 5 (`./node_modules/.bin/tsx server/index.ts`) on internal `viyaan-app:3001` |
| Communication Worker | Optional `npm run worker:comm` | Dedicated `viyaan-comm-worker` container (`npm run worker:comm`) |
| Database | SQLite (`nova_explorer.db`) or local PostgreSQL 16 (`POSTGRES_ENABLED=true`) | PostgreSQL 16 (`postgres:16-alpine`) on internal Docker bridge network (`viyaan_internal`), RLS enforced with `nova_app` |
| Public Customer Route | `http://localhost:5173/r/<token>` -> SPA -> `GET /api/r/<token>` | `https://<PUBLIC_APP_URL>/r/<token>` -> Caddy -> Express SPA fallback -> `GET /api/r/<token>` |

---

## 2. Environment Variable Ownership

**Security Rule:** Zero secrets belong in frontend (`VITE_*`) environment variables. All configuration below is consumed strictly by the backend server and background worker.

### Local Development (`.env`)
```env
NODE_ENV=development
PORT=3001
PUBLIC_APP_URL=http://localhost:5173
CORS_ALLOWED_ORIGINS=http://localhost:5173
TRUST_PROXY=false
JWT_SECRET=<32+ char local secret>
RELATIONSHIP_LINK_SECRET=<independent 32+ char secret>
POSTGRES_ENABLED=false
```
- When `NODE_ENV=development`, local Relationship Space URLs resolve to `http://localhost:5173/r/<token>` (or an explicitly configured LAN origin such as `http://192.168.1.50:5173` for local device testing).
- Local links are explicitly labelled **Local Development Mode** and are never misrepresented as externally accessible production links.

### Production (`.env.production`, `chmod 600`)
Copy `.env.production.example` to `.env.production` and set:
```env
NODE_ENV=production
PORT=3001
TRUST_PROXY=true
VIYAAN_DOMAIN=portal.yourcompany.com
PUBLIC_APP_URL=https://portal.yourcompany.com
CORS_ALLOWED_ORIGINS=https://portal.yourcompany.com
JWT_SECRET=<openssl rand -hex 32>
RELATIONSHIP_LINK_SECRET=<openssl rand -hex 32>
COMM_CREDENTIAL_MASTER_KEY=<openssl rand -hex 32>
POSTGRES_ENABLED=true
POSTGRES_ENFORCE_RESTRICTED_ROLE=true
DATABASE_SSL=true
DATABASE_URL=postgresql://viyaan_migrator:<strong-password>@postgres:5432/viyaan_prod
DATABASE_APP_URL=postgresql://nova_app:<strong-app-password>@postgres:5432/viyaan_prod
```
- In `production`, startup validation (`server/utils/envValidator.ts`) rejects `localhost`, non-HTTPS (`http://`), or malformed `PUBLIC_APP_URL` values immediately so customer-facing links can never leak localhost addresses.
- `RELATIONSHIP_LINK_SECRET` MUST remain stable across restarts and deploys so permanent customer Relationship Space URLs remain valid indefinitely until rotated or revoked.

---

## 3. Exact Local Startup & Verification Commands

```powershell
# 1. Install dependencies
npm ci

# 2. Run full automated test suite (Groups 0-51)
npm test

# 3. Verify production TypeScript check + Vite bundle
npm run build

# 4. Start local Vite frontend (5173) + Express API backend (3001)
npm run dev

# 5. (Optional) Start durable communication outbox worker
npm run worker:comm
```

Health & Readiness Probes:
- `GET http://localhost:3001/api/health` — returns database status, `publicOrigin` status/mode, and WebSocket stats.
- `GET http://localhost:3001/api/ready` — returns `200 ready` once database hydration is complete.

---

## 4. Exact Production Deployment Workflow (Docker Compose + Caddy 2 + PostgreSQL 16)

1. **DNS:** Point an `A`/`AAAA` record for `portal.yourcompany.com` to your server's public IP (ports `80` and `443` open for automatic Caddy TLS).
2. **Environment:** Create `.env.production` from `.env.production.example` with unique generated secrets (`openssl rand -hex 32`) and `chmod 600 .env.production`.
3. **Build & Start Infrastructure:**
   ```bash
   docker compose -f docker-compose.production.yml up -d postgres
   ```
4. **Run PostgreSQL Migrations (0001–0038) & Verify RLS:**
   ```bash
   docker compose -f docker-compose.production.yml run --rm viyaan-app npm run postgres:migrate
   docker compose -f docker-compose.production.yml run --rm viyaan-app npm run postgres:status
   ```
5. **Start Application, Worker & Caddy Reverse Proxy:**
   ```bash
   docker compose -f docker-compose.production.yml up -d --build viyaan-app viyaan-comm-worker caddy
   ```
6. **Verify Live Production Readiness:**
   ```bash
   curl -fsS https://portal.yourcompany.com/api/health
   ```
   Confirm `publicOrigin.status === "VALID_HTTPS"` and `publicOrigin.externalShareSafe === true`.
7. **Backups & Recovery:**
   - Backup: `./deploy/viyaan-connect/backup-postgres.sh`
   - Restore: `./deploy/viyaan-connect/restore-postgres.sh <backup-file.sql.gz>`

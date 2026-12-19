# VIYAAN CONNECT — Local Development & Production Deployment Design

**Phase:** Phase 1 — Deployment & Resource Design  
**Local Dev Hardware Constraint:** Windows 11 · Intel i5 · **8 GB RAM** · Docker available (currently stopped).

---

## 1. Local Development Configuration (8 GB RAM Optimized — Zero Extra Heavy Containers)

| Component | Local Dev Mode | Estimated RAM | Notes |
|---|---|---:|---|
| Vite 8 Frontend Dev Server | Native Node (`npm run dev:client`) | ~180 MB | Fast HMR |
| Express 5 + `ws` Realtime + Worker | Native Node (`npm run dev:server`) | ~140 MB | Runs SQLite (`nova_explorer.db`) + in-process event bus |
| PostgreSQL 16 (Optional RLS Verification) | Single `postgres:16-alpine` Docker container — **started ONLY when running `test:postgres` / `test:rls`** | ~120 MB (when running) / **0 MB (stopped)** | Keeps daily dev under 350 MB total! |
| Valkey / Caddy / Prometheus / Grafana / RustFS | **OFF in local dev** | **0 MB** | Not needed on localhost; prevents Windows 8 GB RAM swapping |
| Private Attachments Storage | Existing local `private_object_storage/` directory | ~0 MB | Enforces magic-byte & tenant auth checks identically |

**Total Local Dev Footprint:** **~320–450 MB RAM** (leaves >7 GB headroom for Windows 11, IDE, and Chrome!).

---

## 2. Why Serverless (`vercel.json`) Alone Is Insufficient for VIYAAN CONNECT
- Existing `vercel.json` serves REST APIs via serverless functions, which **cannot maintain persistent WebSocket connections (`WS /ws/connect`)** or run continuous queue/journey worker loops (`comm_execution_items` & `campaign_journey_enrollments`).
- **Recommended Production Topology:** Persistent Docker Compose stack on a single modest Linux VPS (or Kubernetes later when scale warrants), keeping the modular monolith simple, predictable, and low-cost.

---

## 3. Production Architecture (Tier 1: Single VPS — Up to ~20–50 Active Tenant Orgs)

```mermaid
flowchart LR
  Internet["HTTPS / WSS Traffic"] --> Caddy["Caddy 2 (Apache 2.0)\nTLS 1.3 · Auto Let's Encrypt\n~45 MB RAM"]
  Caddy --> App["VIYAAN AI + CONNECT\nNode 22 Express + ws\n~250 MB RAM"]
  Worker["VIYAAN Worker Process\nQueue Ticks, Journeys, Retention\n~120 MB RAM"] --> PG
  App --> PG["PostgreSQL 16\nRLS nova_app / nova_worker\n~512 MB–1 GB RAM"]
  App --> Storage["Tenant Private Storage\nEncrypted Disk / RustFS S3 (Apache 2.0)"]
  Backup["Cron: Encrypted pg_dump\n(age / AES-256)"] --> Offsite["Offsite S3 Backup Bucket"]
  PG --> Backup
```

### Production Sizing Tiers

| Tier | Workload | Recommended VM | Services Enabled |
|---|---|---|---|
| **Tier 1 — Pilot / Launch (NOVA + first 10–30 orgs)** | 1 Node instance (`PG LISTEN/NOTIFY`) | **2 vCPU / 4 GB RAM / 80 GB NVMe** | Caddy 2 + App + Worker + PostgreSQL 16 + Encrypted Local Volume + Offsite Backup |
| **Tier 2 — Growing SaaS (30–200 orgs)** | 2+ App replicas behind Caddy | **4 vCPU / 8 GB RAM** + Managed PostgreSQL | Adds **Valkey 8 (BSD-3)** (~50 MB) for cross-node WS Pub/Sub & shared rate limiting + **RustFS (Apache 2.0)** or Managed S3 + **Prometheus (Apache 2.0)** & internal **Grafana (AGPLv3 unmodified)** |

---

## 4. Production Deployment Security Checklist
- `NODE_ENV=production`, `POSTGRES_ENABLED=true`, `POSTGRES_ENFORCE_RESTRICTED_ROLE=true`, `DATABASE_SSL=true`.
- Dedicated restricted roles: `nova_app` (`NOBYPASSRLS`) for HTTP/WS server, `nova_worker` (`NOBYPASSRLS`) for background queue/journey worker, `nova_migrator` ONLY during CI/release migration jobs.
- Firewall (`ufw`): allow ONLY ports `80` (ACME redirect) and `443` (Caddy TLS 1.3); PostgreSQL (`5432`), Valkey (`6379`), and Prometheus (`9090`) bound strictly to internal Docker bridge network (`127.0.0.1` / private VLAN — never exposed publicly).
- Automated daily encrypted `pg_dump` uploaded offsite + quarterly restore drill.
- Graceful shutdown (`SIGINT`/`SIGTERM`, already implemented in Stage 6.6 `server/index.ts`) extended to drain WebSocket connections cleanly on rolling deploys.

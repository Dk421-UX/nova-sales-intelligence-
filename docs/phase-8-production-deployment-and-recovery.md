# VIYAAN AI — Production Deployment, PostgreSQL Verification & Disaster Recovery Guide

## 1. Required Production Environment Variables (`.env.production`)

| Variable | Purpose |
|---|---|
| `NODE_ENV=production` | Enables strict production security checks & HTTPS enforcement |
| `JWT_SECRET` | Strong random 64+ char signing secret (never default) |
| `DATABASE_URL` | PostgreSQL migrator connection URL (used only for `pg:migrate`) |
| `DATABASE_APP_URL` | Restricted `nova_app` role URL (RLS enforced, `NOBYPASSRLS`) |
| `DATABASE_WORKER_URL` | Restricted `nova_worker` role URL for background workers |
| `POSTGRES_ENABLED=true` | Activates direct PostgreSQL tenant persistence |
| `POSTGRES_ENFORCE_RESTRICTED_ROLE=true` | Fails closed on startup if connected as superuser/BYPASSRLS |
| `COMM_CREDENTIAL_MASTER_KEY` | 32+ char master secret for HKDF-SHA256 / AES-256-GCM vault |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | Standards Web Push notifications |
| `VIYAAN_DOMAIN` | Public HTTPS domain for Caddy automatic TLS |
| `CORS_ORIGINS` | Exact allowed frontend origins (comma-separated) |

## 2. Live PostgreSQL 16 + RLS Verification Procedure

When Docker Desktop (or a staging PostgreSQL 16 instance) is available, execute these exact non-destructive commands:

```bash
# 1. Start an isolated PostgreSQL 16 verification container (do NOT touch production or unrelated containers)
docker run --name viyaan-phase8-pg-verify -d \
  -e POSTGRES_DB=viyaan_verify \
  -e POSTGRES_USER=postgres \
  -e POSTGRES_PASSWORD=verify_local_pw \
  -p 127.0.0.1:5435:5432 \
  postgres:16-alpine

# 2. Apply all migrations 0001 through 0035 and verify checksums & idempotency
DATABASE_URL=postgres://postgres:verify_local_pw@127.0.0.1:5435/viyaan_verify npm run pg:migrate
DATABASE_URL=postgres://postgres:verify_local_pw@127.0.0.1:5435/viyaan_verify npm run pg:status

# 3. Run PostgreSQL integration & RLS tests under restricted roles
DATABASE_URL=postgres://postgres:verify_local_pw@127.0.0.1:5435/viyaan_verify npm run test:pg

# 4. Clean up disposable verification container
docker rm -f viyaan-phase8-pg-verify
```

## 3. Production Docker Build & Startup

```bash
# Build production images and start PostgreSQL, App, Communication Worker, and Caddy
docker compose -f docker-compose.production.yml up -d --build

# Verify health and readiness
curl -fsS https://${VIYAAN_DOMAIN}/api/health
curl -fsS https://${VIYAAN_DOMAIN}/api/ready
```

## 4. Backup & Controlled Restore Verification

```bash
# Run scheduled backup (PostgreSQL custom dump + private_object_storage + SHA256SUMS.txt)
./scripts/backup-postgres-and-storage.sh

# Verify recoverability in an isolated temporary database (NEVER overwrites production)
./scripts/restore-verify-postgres.sh ./deploy/viyaan-connect/backups/<TIMESTAMP>
```

## 5. Rollback Procedure

1. Never run destructive `DROP` migrations on rollback; all migrations `0001–0035` are strictly additive.
2. Stop the new app/worker container image and revert to the previous tagged Docker image.
3. If data restoration is required, restore the verified `postgres.dump` and `private_object_storage.tar.gz` from the latest passing backup manifest during a maintenance window.

## 6. Measured Architecture Envelope & Known Limitations

- **Hardware target:** Designed for modest single-node VPS / VM hosting (`2 vCPU / 4–8 GB RAM`) with PostgreSQL 16, Node.js modular monolith, one `viyaan-comm-worker` (`SKIP LOCKED`), and Caddy 2 TLS proxy — no Kafka, Kubernetes, or Redis required.
- **Concurrency:** `viyaan-comm-worker` uses lease-based `SKIP LOCKED` polling (`COMM_WORKER_CONCURRENCY=4` default) so scaling workers safely avoids duplicate sends.
- **Rate limits & pagination:** Public `/api/v1/*` endpoints enforce per-route rate limits and `limit <= 100` pagination to prevent unbounded memory spikes.
- **External providers:** WhatsApp, SMS, Email, Telegram, and external LLM latency/quotas depend on tenant-supplied provider accounts; deterministic fallback and retry queues protect core workspace operations.

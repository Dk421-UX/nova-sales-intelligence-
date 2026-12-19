# VIYAAN CONNECT — Open-Source Technology Evaluation

**Phase:** Phase 1 — Research & System Audit  
**Evaluation Constraints:** Windows 11 / Intel i5 / 8 GB RAM local dev workstation; commercial multi-tenant SaaS reuse; strict PostgreSQL RLS tenant isolation; zero unnecessary microservices; ₹0 additional software license cost target.

---

## 1. Candidate Evaluation Matrix

| Technology | Official Repo | Verified Current Licence | Commercial SaaS Permitted? | Maintenance & Security | RAM Footprint (Local/Prod) | Docker Support | Integration & Upgrade Complexity | Verdict for VIYAAN CONNECT |
|---|---|---|---|---|---|---|---|---|
| **PostgreSQL 16** | `postgres/postgres` | PostgreSQL License (Permissive) | **Yes (Unrestricted)** | Tier-1 active; exemplary security response | ~80–150 MB (dev) / 512 MB+ (prod) | Official `postgres:16-alpine` | **Already in VIYAAN AI** (RLS migrations `0001–0020`) | **ADOPT (Core DB + `LISTEN/NOTIFY`)** |
| **`ws` (Node WebSocket)** | `websockets/ws` | **MIT** | **Yes (Unrestricted)** | Very active; minimal attack surface | ~5–15 MB inside Express | Native in Node container | Trivial (shares Express HTTP server & JWT auth) | **ADOPT (Core Realtime Transport)** |
| **Nodemailer** | `nodemailer/nodemailer` | **MIT-0** | **Yes (Unrestricted)** | Mature, widely audited, actively maintained | ~5 MB inside Express | Native in Node container | Low (plugs directly into `configurable_email` adapter) | **ADOPT (SMTP Email Adapter)** |
| **`web-push`** | `web-push-libs/web-push` | **MIT** | **Yes (Unrestricted)** | Stable VAPID standard implementation | ~2 MB inside Express | Native in Node container | Low (zero-cost browser push notifications) | **ADOPT (Optional Web Push)** |
| **Caddy 2** | `caddyserver/caddy` | **Apache 2.0** | **Yes (Unrestricted)** | Very active; memory-safe Go; auto-HTTPS TLS 1.3 | ~30–60 MB | Official `caddy:2-alpine` | Very Low (10-line `Caddyfile`, auto Let's Encrypt) | **ADOPT (Production Edge Proxy)** |
| **Valkey 8** | `valkey-io/valkey` | **BSD-3-Clause** (Linux Foundation) | **Yes (Unrestricted)** | Very active (AWS/Google/Oracle/Linux Foundation) | ~30–60 MB | Official `valkey/valkey:8-alpine` | Low (drop-in Redis protocol; **optional prod-only**) | **ADOPT OPTIONAL (Prod Multi-Node Only)** |
| **Prometheus** | `prometheus/prometheus` | **Apache 2.0** | **Yes (Unrestricted)** | CNCF Graduated; industry standard | ~150–300 MB | Official `prom/prometheus` | Low (scrape `/metrics` in prod; off in local dev) | **ADOPT OPTIONAL (Prod Observability)** |
| **Grafana** | `grafana/grafana` | **AGPLv3** | **Yes if unmodified & internal-only** | Very active; watch CVE patches | ~200–400 MB | Official `grafana/grafana` | Low as standalone internal ops dashboard only | **CONDITIONAL (Internal Ops Only — Never Embed)** |
| **RustFS** | `rustfs/rustfs` | **Apache 2.0** | **Yes (Unrestricted)** | Active modern Rust S3-compatible MinIO replacement | ~60–120 MB | Official Docker image | Low (standard S3 API; dev uses local private dir) | **RECOMMENDED PROD S3 (Over MinIO)** |
| **Redis (7.4+ / 8+)** | `redis/redis` | **RSALv2 / SSPLv1 / AGPLv3** | **Restricted / Copyleft Risk** | Active, but 2024 license change broke OSI trust | ~40–80 MB | Official image | Drop-in replaced by Valkey (BSD-3) | **REJECT (Use Valkey BSD-3 Instead)** |
| **MinIO** | `minio/minio` | **AGPLv3** | **AGPLv3 Copyleft + Restricted Community UI** | Active, but aggressive compliance & stripped community console | ~200–500 MB | Official image | Unnecessary legal friction vs RustFS / S3 | **REJECT (Use Local Vault / RustFS Apache 2.0)** |
| **Matrix Synapse** | `element-hq/synapse` | **AGPLv3** (changed from Apache 2.0 in 2023) | **AGPLv3 Copyleft or Paid Element License** | Active Python homeserver; complex federation CVEs | **1.0–2.5 GB RAM** | Official Docker image | **Very High** (duplicate users/rooms, separate DB, no RLS, protocol mismatch) | **REJECT** |
| **Element Web** | `element-hq/element-web` | **AGPLv3 / GPLv3** | **Copyleft / Paid Commercial License** | Active | Browser + build pipeline | Docker image | High (forces Matrix UX, breaks VIYAAN AI branding & CRM links) | **REJECT** |
| **Chatwoot CE** | `chatwoot/chatwoot` | **MIT** (core) + **Proprietary Enterprise License** (`enterprise/`) | **Core MIT only** (audit logs, custom roles, SLA, SAML locked to paid EE) | Active Ruby on Rails + Vue | **2.0–3.5 GB RAM** (Rails + Sidekiq + Redis + PG) | Docker Compose | **High** (duplicates CRM customers, contacts, campaigns, channels; 2nd stack to patch) | **REJECT** |

---

## 2. Deep-Dive Architectural Rejections (Evidence-Based)

### 2.1 Why Matrix Synapse + Element Web Is Rejected
1. **Protocol Mismatch:** Matrix is a federated chat network for Matrix users, NOT an omnichannel CRM inbox or WhatsApp replacement. Customers on WhatsApp/Email/SMS cannot natively chat on Matrix without fragile, unofficial or paid bridges.
2. **Customer Friction:** Asking real-estate buyers to install Element or manage Matrix accounts kills adoption compared to a one-click web Customer Portal.
3. **AGPLv3 Commercial Risk:** Element relicensed Synapse to AGPLv3 in 2023. Modifying Synapse for multi-tenant SaaS triggers AGPLv3 source-disclosure obligations unless a paid Element Commercial License is purchased.
4. **Heavy Resource Cost:** Synapse requires 1–2.5 GB RAM + its own PostgreSQL schema + federation workers — unsuitable for an 8 GB RAM dev laptop and redundant with VIYAAN AI's existing PostgreSQL database.

### 2.2 Why Chatwoot Community Edition Is Rejected
1. **Massive Duplication with Existing VIYAAN AI:** Chatwoot maintains its own `contacts`, `accounts`, `campaigns`, `inboxes`, and `webhooks` in a separate Ruby on Rails + PostgreSQL + Sidekiq + Redis stack. VIYAAN AI already has verified `customers`, `customer_purchases`, Customer 360, Campaign Studio, 4 provider adapters, AES-256-GCM vault, and PostgreSQL RLS (`0001–0020`).
2. **Enterprise Feature Wall:** Chatwoot's audit logs, custom RBAC roles, SLA policies, and SSO live in `enterprise/` under a proprietary license — capabilities VIYAAN AI **already owns natively** in MIT/first-party TypeScript!
3. **Dual-Stack Maintenance Burden:** Maintaining both Node.js/React/TypeScript AND Ruby on Rails/Vue/Sidekiq doubles security patching, onboarding friction, and RAM requirements (2–3.5 GB just to boot Chatwoot locally).

### 2.3 Why Native Modular Monolith + `ws` + Nodemailer + PostgreSQL Is Optimal
- **Single database & single source of truth:** Zero customer sync bugs, native PostgreSQL RLS across every conversation/message/attachment table.
- **Zero extra local containers required:** Runs comfortably inside existing `npm run dev` (~15–30 MB incremental RAM on Windows 11 / 8 GB RAM).
- **100% permissive license posture:** Zero AGPLv3 or SSPLv1 code inside VIYAAN AI's application bundle or runtime dependencies.
- **Horizontal scale path ready:** Single-node production uses PostgreSQL `LISTEN/NOTIFY` for real-time fanout; multi-node production adds one lightweight **Valkey (BSD-3)** instance (`~40 MB RAM`) for Pub/Sub and distributed rate limiting.

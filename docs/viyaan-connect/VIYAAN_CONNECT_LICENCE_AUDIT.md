# VIYAAN CONNECT — Open-Source Licence Audit & Compliance Policy

**Phase:** Phase 1 — Licence Audit  
**Legal Disclaimer:** This is an engineering licence audit based on verified official upstream repository licence terms as of 2026. Before enterprise commercial distribution or M&A diligence, have qualified legal counsel review final third-party attribution notices.

---

## 1. Licence Classification Framework for Commercial Multi-Tenant SaaS

| Licence Tier | Examples | SaaS Commercial Risk | Policy for VIYAAN CONNECT |
|---|---|---|---|
| **Tier 1 — Permissive OSI** | MIT, MIT-0, ISC, BSD-2/3-Clause, Apache 2.0, PostgreSQL License | **Minimal** (keep copyright & licence notices; Apache 2.0 includes explicit patent grant) | **APPROVED** for application code, libraries, and core infrastructure |
| **Tier 2 — Weak Copyleft** | LGPLv3, MPL-2.0 | **Low–Medium** (modifications to the library itself must be shared; dynamically linked app stays proprietary) | **CONDITIONAL** (avoid unless no Tier 1 equivalent exists) |
| **Tier 3 — Network Copyleft** | **AGPLv3** (Matrix Synapse, Element Web, MinIO, Grafana, Redis 8 AGPL option) | **HIGH** if modified or embedded in SaaS (network users gain full source-code rights!) | **PROHIBITED** in application code/runtime; allowed ONLY as unmodified, isolated internal DevOps tooling (e.g., internal Grafana) |
| **Tier 4 — Source-Available / Dual Proprietary** | RSALv2, SSPLv1 (Redis 7.4+), Chatwoot `enterprise/` | **HIGH** (not OSI Open Source; restricts SaaS/cloud offering or requires commercial fees) | **PROHIBITED** |

---

## 2. Complete Component Licence Register

### 2.1 Existing VIYAAN AI Stack (Verified from `package.json`)
| Package / Component | Licence | Commercial SaaS Safe? | Notes |
|---|---|---|---|
| React 19 / React DOM | MIT | Yes | Retain MIT notice |
| TypeScript | Apache 2.0 | Yes | Dev/build tool |
| Vite 8 | MIT | Yes | Build tool |
| Express 5 | MIT | Yes | Core HTTP API |
| `pg` (node-postgres) | MIT | Yes | PostgreSQL client |
| `better-sqlite3` | MIT | Yes | Local dev/test DB |
| `zod` | MIT | Yes | Strict schema validation |
| `bcryptjs` | MIT | Yes | Password hashing |
| `jsonwebtoken` | MIT | Yes | HS256 JWT tokens |
| `multer` | MIT | Yes | Multipart upload handling |
| `lucide-react` | ISC | Yes | UI icons |
| `xlsx` (SheetJS CE 0.18.5) | Apache 2.0 | Yes *(watch CVE alerts — plan migration to `exceljs` MIT in future hardening)* | Existing dependency |
| PostgreSQL 16 | PostgreSQL License | Yes | Core production database |

### 2.2 Proposed VIYAAN CONNECT Additions (All Tier 1 Permissive)
| Component | Licence | Purpose | Commercial SaaS Safe? |
|---|---|---|---|
| `ws` | **MIT** | Real-time WebSocket gateway inside Express | **Yes** |
| `nodemailer` | **MIT-0** | Official direct SMTP email submission adapter | **Yes (zero attribution even required)** |
| `web-push` | **MIT** | Standards-based VAPID browser push notifications | **Yes** |
| `otplib` or native Node `crypto` TOTP | **MIT** / Built-in Node | Optional TOTP MFA for Admin/Owner accounts | **Yes** |
| **Caddy 2** | **Apache 2.0** | Production HTTPS / TLS 1.3 / WSS reverse proxy | **Yes** |
| **Valkey 8** *(optional prod)* | **BSD-3-Clause** | Multi-node WebSocket Pub/Sub & shared rate limiting | **Yes** |
| **RustFS** *(optional prod S3)* | **Apache 2.0** | Self-hosted S3-compatible tenant attachment storage | **Yes** |
| **Prometheus** *(optional prod)* | **Apache 2.0** | Metrics scraping & alerting | **Yes** |

### 2.3 Explicitly Rejected / Restricted Candidates (Licence Reasons)
| Candidate | Licence | Rejection / Restriction Reason |
|---|---|---|
| **Matrix Synapse** | AGPLv3 | Network copyleft risk for modified SaaS + heavy RAM + protocol mismatch |
| **Element Web** | AGPLv3 / GPLv3 | Copyleft restriction on custom branded client + poor customer UX |
| **Redis (7.4+ / 8+)** | RSALv2 / SSPLv1 / AGPLv3 | Non-OSI source-available or AGPLv3; replaced cleanly by **Valkey (BSD-3-Clause)** |
| **MinIO** | AGPLv3 | Network copyleft + community feature restrictions; replaced by local vault (dev) / **RustFS (Apache 2.0)** or managed S3 (prod) |
| **Chatwoot Enterprise** | Proprietary (`enterprise/`) | Locks audit logs, custom roles, SLA, SSO behind paid Enterprise License |
| **Grafana** | AGPLv3 | **Allowed strictly unmodified for internal ops monitoring only** — NEVER embed Grafana panels into VIYAAN AI customer-facing UI |

---

## 3. Mandatory Licence Hygiene Controls
1. Maintain a `THIRD_PARTY_LICENSES.txt` generated during production builds listing all MIT/BSD/Apache notices.
2. Add CI licence gate (e.g., `license-checker` check) blocking accidental introduction of `AGPL`, `GPL`, `SSPL`, or `RSAL` packages into `package.json`.
3. Never copy code snippets from AGPLv3 repositories (Synapse, Element, MinIO, Grafana) into VIYAAN AI.

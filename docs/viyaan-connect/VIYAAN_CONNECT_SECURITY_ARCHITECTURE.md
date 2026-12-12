# VIYAAN CONNECT — Security Architecture Specification

**Phase:** Phase 1 — Security Architecture  
**Honest Security Principle:** No software system can claim "100% security." VIYAAN CONNECT follows defense-in-depth across identity, database RLS, transport, cryptographic storage, input validation, operational isolation, and continuous auditing — preserving and hardening every control already built in VIYAAN AI (`93fa366`).

---

## 1. Security Audit of Existing VIYAAN AI Baseline & Required Hardening

| Security Domain | Existing VIYAAN AI Control (`93fa366`) | Identified Gap for VIYAAN CONNECT | Stage 2+ Remediation |
|---|---|---|---|
| **Tenant Isolation** | Frozen `TenantContext`, server-resolved membership, cross-tenant `403` | Must enforce identical isolation on WebSocket rooms, Customer Portal sessions, and internal team channels | Add `PortalCustomerContext` (`source: 'portal_customer'`) + PostgreSQL RLS on all `connect_*` tables |
| **PostgreSQL RLS** | `ENABLE + FORCE ROW LEVEL SECURITY` on all 20 migrations; `NOBYPASSRLS` roles `nova_app`, `nova_worker` | Live Docker RLS run pending Docker startup; new `connect_*` tables need RLS | Every `connect_*` table ships with `FORCE ROW LEVEL SECURITY` using `app_current_organization_id()` |
| **RBAC** | Organization roles (`OWNER`, `ADMIN`, `MANAGER`, `STAFF`, `VIEWER`) + granular `PermissionKey`s | Needs granular Connect permissions (`connect:read`, `connect:reply`, `connect:assign`, `connect:manage`) | Extend `rbacCatalog.ts` additively without weakening existing permissions |
| **Authentication & Sessions** | HS256 JWT (`7d`), `bcryptjs`, in-memory `revokedTokenHashes` map | **Gap:** In-memory revocation resets on server restart; `7d` bearer token is long for admin/portal | Move to short-lived Access JWT (`15m`) + DB/Valkey-backed revocable Refresh Token (`HttpOnly`, `Secure`, `SameSite=Lax`) |
| **Customer Portal Auth** | Not implemented | Customers must never share staff credentials or enumerate other tenants' portals | Tenant-scoped passwordless **Magic Link / 6-digit OTP** (hashed SHA-256, 10m TTL, single-use, max 5 attempts, strict IP+identifier rate limit) |
| **MFA Strategy** | Not implemented | High-privilege `OWNER`/`ADMIN` accounts accessing provider vaults & customer PII need MFA | Phase 3: Native RFC-6238 TOTP MFA (`crypto` HMAC-SHA1) + 10 hashed single-use recovery codes (optional initially, enforceable per org policy) |
| **Password Security** | `bcryptjs` (min 8 chars) | Enforce min 10–12 chars for new staff/admin accounts + breached-password blocklist + per-account lockout | Harden `saasAuthService.ts` password policy + exponential login backoff |
| **Rate Limiting** | In-memory `Map` (`server/middleware/security.ts`) | **Gap:** Resets on restart; not shared across multiple production nodes; needs WebSocket message throttle | Keep memory store for local dev; pluggable PostgreSQL/Valkey store in prod + per-socket token bucket (`20 msgs / 10s`) |
| **CSRF Protection** | Bearer JWT in `Authorization` header (immune to cookie CSRF) | When Refresh Token uses `HttpOnly` cookie, CSRF defense is mandatory | Strict `SameSite=Lax`, explicit `Origin`/`Referer` check against `CORS_ALLOWED_ORIGINS`, double-submit CSRF token on cookie refresh |
| **XSS Prevention & CSP** | Security headers in `security.ts`; React auto-escaping | **Gap:** Current CSP allows `script-src 'unsafe-inline'` | Remove `'unsafe-inline'` from `script-src`; render all chat/email bodies as plain text or strictly sanitized HTML (`DOMPurify` allowlist in sandboxed iframe for HTML emails only) |
| **SQL Injection Prevention** | Parameterized SQL queries across SQLite/PostgreSQL + AI SQL-injection guard | Maintain zero string concatenation in queries | Enforce parameterized queries + static code review on every new `connect_*` repository |
| **Input Validation** | `zod` `.strict()` schemas via `validateBody` | Must validate WebSocket JSON frames & attachment metadata too | Strict Zod schema validation on every REST body AND every incoming WebSocket frame (max 16 KB frame) |
| **File Upload Security** | `fileSecurity.ts` magic-byte verification, canonical path resolution, `/uploads` blocked (`403`) | Portal & inbox chat attachments increase malware/XSS risk | Strict MIME allowlist (PDF, PNG, JPG, WEBP, DOCX, XLSX — **NO HTML/SVG/EXE/JS**), max 10 MB, magic-byte check, random UUID filename, `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, tenant-authorized signed download endpoint, optional ClamAV hook in prod |
| **Encryption in Transit** | HSTS header ready in `security.ts` | Local HTTP only; production needs mandatory TLS | Production Caddy 2 enforces **TLS 1.3 / 1.2**, HSTS preload, `wss://` for WebSockets, `DATABASE_SSL=true` for PostgreSQL |
| **Encryption at Rest** | AES-256-GCM (`credentialVault.ts`) for provider secrets with key rotation (`COMM_CREDENTIAL_MASTER_KEY`) | Encrypt sensitive SMTP/IMAP/webhook secrets + disk-level encryption for DB & backups | Use existing `credentialVault.ts` for all channel/SMTP secrets; enable OS/cloud volume encryption (LUKS/BitLocker/Cloud KMS) + encrypted `pg_dump` backups (`age` or `gpg` AES-256) |
| **Webhook Security** | Raw-byte `express.raw` HMAC-SHA256 verification before `express.json()` + DB tenant resolution (`webhookApi.ts`) | Preserve strictly; add timestamp freshness window (`<= 5 min`) where provider headers support it | Zero regression to existing `webhookApi.ts`; add replay nonce/timestamp checks for email/SMS webhooks |
| **Message Access Permissions** | Staff vs Public separation | **Critical:** Internal staff notes (`INTERNAL_NOTE`) must NEVER leak to Customer Portal | Dual defense: SQL predicate `visibility = 'PUBLIC'` + dedicated serializer allowlist + negative automated security tests |
| **Audit Logging** | `audit_logs` table + `auditRepository` | Must log portal logins, internal-note access, message redactions, consent changes, privacy exports | Append-only audit events with sensitive field redaction (`redactSecretsFromObject`) |
| **Data Retention & Deletion** | Soft archive + safe deletion guards | Privacy laws (India DPDP Act 2023 / GDPR) require retention limits, data export & erasure | Configurable per-org retention policy (`connect_retention_policies`), Customer Data Export JSON, and anonymized PII erasure preserving immutable financial/audit integrity |
| **Dependency Scanning** | Manual `npm audit` | Needs repeatable automated vulnerability gate | Add `npm audit --omit=dev --audit-level=high` + GitHub Dependabot / Trivy container scan in CI |

---

## 2. WebSocket Security Protocol (`WS /ws/connect`)
1. **No JWT in URL Query String:** Never pass long-lived JWT in `?token=` (leaks into proxy/access logs). Use a **30-second single-use WebSocket handshake ticket** issued via `POST /api/connect/ws-ticket` (authenticated over HTTPS) OR `Sec-WebSocket-Protocol` / first-frame auth with 5-second timeout.
2. **Server-Derived Room Subscription:** Clients NEVER specify `organizationId` to subscribe to. The server binds the socket strictly to:
   - Staff: `org:<orgId>:inbox`, `org:<orgId>:user:<userId>`, and verified team/internal channel rooms.
   - Portal Customer: `org:<orgId>:portal_customer:<customerId>` ONLY.
3. **Heartbeat & Connection Limits:** Ping/pong every 30s, terminate dead sockets, max 5 concurrent connections per user/customer, max 16 KB message payload, per-socket rate limit.

---

## 3. Backup Encryption & Disaster Recovery
- **Daily Automated `pg_dump` (custom format `-Fc`)** encrypted with `age` (X25519 / ChaCha20-Poly1305) or `openssl`/`gpg` AES-256 before offsite upload to separate object storage bucket.
- **RPO / RTO Targets (Production):** RPO ≤ 15 minutes (WAL archiving / managed PITR) or ≤ 24 hours (initial VPS daily snapshot); RTO ≤ 2 hours tested quarterly via restore drill into disposable staging container.
- **Secret Recovery:** `COMM_CREDENTIAL_MASTER_KEY` and `JWT_SECRET` backed up separately in offline/encrypted password vault — never stored alongside database backups.

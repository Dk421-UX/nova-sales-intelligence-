# Security and risk assessment

## Method and limitations

Static source review only. Production configuration, database policies, deployed headers, bucket ACLs and dependency advisories were not inspected. “Confirmed” means observable in repository code; it does not assert exploitation or production exposure.

## Confirmed findings

| Severity | Finding | Evidence / impact | Priority remediation |
|---|---|---|---|
| Critical | Predictable fallback JWT signing secret | `server/config.ts` supplies a hard-coded default when `JWT_SECRET` is absent. Tokens could be forged in any deployment launched without a real secret. | Fail startup outside test for missing/weak secret; rotate secret and invalidate active tokens as an operational change. |
| Critical | Seeded administrative credentials in repository code | `server/db/seed.ts` creates named admin/staff accounts with fixed passwords. The exact values are intentionally not reproduced here. If seed runs beyond controlled local setup, compromise is likely. | Remove production-capable defaults; require bootstrap secret/one-time admin creation; rotate any deployed matching accounts. |
| High | No tenant boundary | Schemas, JWT claims, services and storage keys have no organization identifier. Every authenticated CRM user shares global records. | Implement tenant context/policy/RLS before onboarding a second company. |
| High | Asynchronous non-atomic cloud replication | Mutations frequently ignore Supabase sync failures (`.catch(() => {})`); local SQLite may differ from cloud truth. | Direct PostgreSQL transactions plus outbox/retry/reconciliation. |
| High | Missing rate limiting / brute-force protection | Login and public/AI endpoints have no visible rate limiter, lockout, CAPTCHA or abuse quota. | Edge + API limits, login throttling, per-tenant/user AI quotas and security telemetry. |
| High | Arbitrary browser origins accepted | `app.use(cors())` permits default permissive CORS behavior. | Explicit production origins/methods/headers; environment-specific configuration. |
| Medium | JWT in localStorage | `src/services/api.ts` exposes token to XSS theft; client view check is only UX. | Prefer short-lived httpOnly secure SameSite cookies or a deliberately protected token approach; add CSP and XSS controls. |
| Medium | Upload controls are incomplete | `crmApi.ts` uses in-memory Multer with no middleware limits/file filter; layout checks extension not authoritative MIME/content; 50 MB JSON parser is global. | Route limits, magic-byte/type validation, AV/quarantine, private storage, streaming, filename-independent handling. |
| Medium | Input contracts uneven | Request bodies are often passed to services directly; Zod is installed but not consistently used. | Per-route schemas, allowlists, max lengths, normalized errors. |
| Medium | Sensitive operational logs | AI observability is process-memory only; console errors may contain provider/error details. No retention/redaction policy is evident. | Structured redacted logging and durable, access-controlled audit/AI telemetry. |
| Medium | Static local layouts public | `/uploads` and `/layouts` are served without authorization in `server/index.ts`; fallback file duplication exists. | Make originals private and explicitly publish only approved public derivatives. |
| Low | Dependency posture unverified | Lockfile exists but no evidence of CI vulnerability scanning/SBOM. | Run locked scans in CI and patch under change control. |

## Potential risks requiring verification

- Supabase RLS/policies and Storage bucket visibility are unknown; the service-role client bypasses RLS by design.
- TLS/security headers, WAF, backups, secret rotation, email/SMS providers and production logging retention are not represented in this repository.
- `layoutAnalysisService.ts` has static “verified” data; validate governance and provenance before treating it as commercial evidence.
- LLM provider requests can carry user input and retrieved records. Confirm DPA, retention and regional/privacy commitments for the selected provider.

## Tenant-isolation threat model

Today, cross-company leakage would be possible through every global query (`projects`, `properties`, audit logs, imports, AI retrieval), predictable public routes, static layout URLs, startup snapshot hydration, service-role storage/database calls and in-memory caches. A future tenant implementation must protect database rows, storage object prefix, cache key, queue payload, full-text/vector index, audit record, AI context and metering record. Test both direct-ID and indirect/search/list leakage.

## Remediation order

1. Address critical secrets/bootstrap credentials and introduce deployment fail-closed checks.
2. Block multi-company launch until tenant-scoped authorization/RLS/storage/job context exist.
3. Replace split persistence and harden auth/rate limits/CORS/uploads/validation.
4. Establish logging, monitoring, backup/restore and incident procedures.
5. Add recurring dependency and security testing in CI.

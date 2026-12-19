# Stage 3.8 — Production Security Readiness Assessment

**Status:** Code & Test Controls Verified Locally; Live Production Controls = **UNKNOWN / BLOCKED (Pending Phase B Discovery)**

---

## 1. Database Security Architecture Verified Locally (`0004` + Stage 3.7 Tests)

| Control | Local / Test Status | Live Production Status |
|---|---|---|
| Restricted runtime role (`nova_app`: `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`) | Verified in `nova_stage34_test` (`test:rls`) | **UNKNOWN** — must verify `pg_roles` after discovery |
| Background role (`nova_worker`: `NOBYPASSRLS`, scoped grants) | Verified in `nova_stage34_test` (`0004`) | **UNKNOWN** |
| Separate migration owner role (`DATABASE_URL`) vs app role (`DATABASE_APP_URL`) | Enforced by [`assertRestrictedApplicationRole`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/db/postgres/pool.ts) & [`validateEnvironment`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/utils/envValidator.ts#L20-L87) | **UNKNOWN** — `DATABASE_APP_URL` must be provisioned |
| `ENABLE` + `FORCE ROW LEVEL SECURITY` on all 16 domain tables | Verified in `0004_postgresql_rls_policies.sql` | **UNKNOWN** |
| Fail-closed `app.organization_id` / `app.tenant_mode` validation | Verified: missing/malformed GUCs return 0 rows and reject writes | **UNKNOWN** |
| Cross-tenant SELECT / INSERT / UPDATE / DELETE denial | Verified via Stage 3.7 & Stage 3.8 integration tests | Pending production rollout |

---

## 2. Application & Secrets Hardening Checklist

1. **Production Env Guardrails (`server/utils/envValidator.ts`):**
   - Rejects startup if `NODE_ENV=production` and `JWT_SECRET` < 32 characters.
   - Rejects startup if `NODE_ENV=production` and `CORS_ALLOWED_ORIGINS` is empty.
   - Rejects startup if `NODE_ENV=production`, `POSTGRES_ENABLED=true`, and `DATABASE_SSL=false`.
   - Rejects startup if `NODE_ENV=production`, `POSTGRES_ENABLED=true`, and neither `DATABASE_APP_URL` nor `POSTGRES_ENFORCE_RESTRICTED_ROLE=true` is set.
2. **Storage & Public Assets:**
   - **Blocker / Production Check Required:** `vercel.json` routes `/uploads/(.*)` to serverless `api/index.ts`, which relies on ephemeral local filesystem `uploads/` unless migrated to durable object storage (e.g., private Supabase Storage buckets / signed URLs for tenant-private assets vs public CDN for published brochures/covers). Live `storage.buckets` configuration is **UNKNOWN** until Phase B runs.
3. **Secret Hygiene:**
   - `.env` is ignored by Git and never printed by migration tooling or test scripts.
   - Do not reuse legacy JWT secrets or Supabase service-role keys as `DATABASE_APP_URL` credentials.

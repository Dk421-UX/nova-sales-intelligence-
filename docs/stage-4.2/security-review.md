# Stage 4.2 — Security & Multi-Tenant Isolation Review

## 1. Security Model Verification Summary

Stage 4.2 preserves all Stage 3.5–4.1 security boundaries and extends database-enforced Row-Level Security (RLS) to every new SaaS identity, invitation, cross-dataset, and Customer Master table.

---

## 2. Database-Level Controls (Migration `0006_stage42_saas_customer_master.sql`)

All 6 new tables carry `organization_id UUID NOT NULL REFERENCES organizations(id)`, `ENABLE ROW LEVEL SECURITY`, and `FORCE ROW LEVEL SECURITY`, with grants restricted to `nova_app` and `nova_worker` (never `PUBLIC`):

| Table | RLS Policy Enforcement |
|---|---|
| `organization_invitations` | `(app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id()) OR (token_hash = current_setting('app.invitation_token_hash', true))` |
| `dataset_relationships` | `app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id()` |
| `customers` | `app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id()` |
| `customer_contacts` | `app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id()` |
| `customer_purchases` | `app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id()` |
| `source_provenance` | `app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id()` |

### Fail-Closed Invitation Token RLS
- Invitation tokens are generated using 32 bytes of cryptographically secure randomness (`crypto.randomBytes(32).toString('hex')`).
- Only the **SHA-256 hash** (`token_hash`) is persisted in `organization_invitations`. Raw tokens are never stored in the database or operational logs.
- During unauthenticated invitation inspection (`/api/saas/invitations/inspect`) or acceptance (`/api/saas/invitations/accept`), the server sets the transaction-local setting `SET LOCAL app.invitation_token_hash = <sha256>`. PostgreSQL RLS therefore reveals **only** the single row matching that exact secret hash, preventing cross-tenant invitation enumeration.

---

## 3. Application-Layer Authentication & Authorization Controls

1. **Individual User Accounts**: Passwords are hashed with `bcryptjs` (cost factor 10+). Shared company passwords are not supported.
2. **Server-Derived `TenantContext`**: Every workspace-scoped API (`/api/saas/workspaces/:organizationId/*`, `/api/crm/customers/*`, `/api/crm/ingestion/*`) resolves `TenantContext` on the server from the verified JWT subject and live `organization_memberships` status (`ACTIVE`). Client-supplied organization IDs or role claims are never trusted as authorization.
3. **Immediate Revocation Enforcement**: Suspending or revoking a member (`PATCH /api/saas/workspaces/:organizationId/members/:membershipId`) immediately invalidates subsequent tenant API requests (`403 Forbidden`) even while the user's JWT remains unexpired.
4. **Invitation Lifecycle Security**:
   - Invitations expire strictly (`expires_at`).
   - Revoked invitations cannot be accepted (`status = 'REVOKED'`).
   - Single-use enforcement prevents replay (`status = 'ACCEPTED'`).
   - Acceptance enforces strict recipient email match (`LOWER(invited_email) === LOWER(authenticated_user.email)`).
   - Acceptance runs atomically inside a transaction.
5. **Atomic Company Onboarding**: Duplicate organization slugs are checked before user creation so failed onboarding never leaves orphaned user accounts.
6. **Non-Auto-Merge Customer Integrity**: Customer ingestion never automatically merges ambiguous customer matches across records, preventing silent cross-customer data corruption.
7. **PII & Secret Hygiene**: Operational logs, error messages, and audit payloads avoid printing raw passwords, tokens, database URLs, or full customer PII.
8. **CORS Safety**: Production origins require explicit `ALLOWED_ORIGINS` allowlisting; local loopback development origins (`localhost` / `127.0.0.1`) are permitted only in non-production development mode.

---

## 4. Residual Risks & Production Hardening Checklist

1. **Live Production Supabase Discovery**: Production Supabase catalog, roles, grants, and existing RLS policies have not yet been audited because read-only production credentials are not present in this environment.
2. **Outbound Email Delivery**: Verification and password reset tokens require a production SMTP/transactional email provider before public self-serve registration is enabled in production.
3. **Rate Limiting Persistence**: Express in-memory rate limiting should be backed by Redis/Upstash or edge WAF before multi-instance production scaling.
4. **Serverless File Storage**: Configure `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and a private Storage bucket so uploaded spreadsheets never rely on ephemeral local disk.

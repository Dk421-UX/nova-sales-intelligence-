# Stage 4.2 — SaaS Authentication, Onboarding & Invitations Architecture

**Service:** [`server/services/tenant/saasAuthService.ts`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/services/tenant/saasAuthService.ts)  
**Router:** [`server/routes/saasApi.ts`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/routes/saasApi.ts) (`/api/saas/*`)

---

## User Journeys Implemented

1. **Individual Identity:** Registration (`/api/saas/auth/register`), bcrypt password hashing (never plaintext), login (`/api/saas/auth/login`), email verification (`/api/saas/auth/verify-email`), password recovery (`/api/saas/auth/forgot-password` -> `/api/saas/auth/reset-password`).
2. **Atomic Company Onboarding (`/api/saas/onboarding`):** Validates organization slug uniqueness *before* creating a new user account (zero partial orphan accounts), creates organization + `organization_settings` + system roles + active `OWNER` membership in one transaction.
3. **Secure Employee Invitations:** `32`-byte cryptographically random token stored strictly as SHA-256 `token_hash`, expiry (`expires_at`), revocation (`POST .../revoke`), and transactional one-time acceptance (`/api/saas/invitations/accept`) enforcing strict recipient email match (`403 INVITATION_EMAIL_MISMATCH`).
4. **Workspace Selection & Revocation:** Users with 1 active membership enter directly; users with multiple memberships select via Workspace Selector; suspended/revoked memberships immediately receive `HTTP 403` on backend endpoints.

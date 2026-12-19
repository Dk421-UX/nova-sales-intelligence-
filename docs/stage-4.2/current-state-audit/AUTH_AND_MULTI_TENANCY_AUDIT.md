# Authentication and Multi-Tenancy Audit

## Verified implementation

- JWT validation and rate limiting: `server/middleware/auth.ts`, `server/middleware/security.ts`; current tests cover valid, expired, and invalid HS256 JWTs.
- Legacy NOVA login: `server/routes/crmApi.ts` authenticates legacy SQLite `users`.
- Individual SaaS registration/login/reset/verification: uncommitted `server/services/tenant/saasAuthService.ts` and `server/routes/saasApi.ts`; bcrypt hashes and token hashes are used.
- Organization/membership/RBAC model: PostgreSQL `0002_organizations_memberships_rbac.sql`; tenant context services under `server/services/tenant/`.
- Invitations: service/API implementation supports hashed tokens, expiry, revocation, one-time acceptance, email match, and membership creation.
- Local acceptance tests in `tests/stage42SaasTests.ts` passed for registration, login, multi-workspace membership, invitations, revocation/expiry, and manipulated workspace denial.

## Limitations

- The public UI remains legacy CRM login; there is no SaaS sign-up, invite acceptance, workspace selection, or logout UX.
- SQLite compatibility duplicates identity concepts (`users` and `saas_users`; `saas_organizations` vs PostgreSQL `organizations`).
- New PostgreSQL service flows and RLS enforcement were not run during this audit against a restricted application role: **UNVERIFIED**.
- Combined account/workspace onboarding pre-checks a duplicate slug locally, but race-safe full transactional account creation in PostgreSQL needs dedicated integration verification.

## Conclusion

The backend has a credible multi-tenant foundation, but the running product is not yet demonstrably multi-tenant end-to-end.

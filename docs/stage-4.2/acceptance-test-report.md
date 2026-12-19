# Stage 4.2 Acceptance Test Report

Date: 2026-12-09

## Executed locally

`npm test` completed with **149 passed, 0 failed**.

New Stage 4.2 acceptance assertions exercise the SQLite compatibility path in an isolated temporary database:

- Individual registration, password hashing, duplicate email handling, valid login, and invalid credentials.
- Organization onboarding, owner membership creation, and one user belonging to two organizations.
- Duplicate-slug combined onboarding leaves no local account behind.
- Invitation token hashes are stored instead of raw tokens.
- Invitation acceptance, one-time use, revocation, and expiry.
- Server-side membership-based tenant context and rejection of an authenticated user's manipulated organization ID.

## Not represented by this result

- The suite does not yet execute customer CRUD HTTP endpoints because those endpoints are not implemented.
- The suite does not yet execute a browser end-to-end flow.
- This run does not verify the Stage 4.2 PostgreSQL migration/RLS policies; a dedicated, disposable PostgreSQL test database is required.
- No production database, Supabase project, or production data was contacted.

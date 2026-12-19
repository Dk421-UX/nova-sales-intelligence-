# Stage 4.2 Implementation Status

Last verified: 2026-12-09 (local development environment)

## Completed and verified locally

- Mounted the existing SaaS router at `/api/saas` and `/saas` without altering legacy NOVA CRM routes.
- Repaired the PostgreSQL customer-promotion implementation so SQLite-only statements are not executed through a PostgreSQL executor.
- Corrected local workspace summaries to return membership identifiers and versions.
- Added local acceptance coverage for registration, secure password persistence, login failures, two-workspace membership, owner creation, invitation hashing, invitation acceptance, single use, revocation, expiry, tenant-context resolution, and cross-workspace rejection.
- Prevented a known duplicate workspace slug from leaving a partial local account during combined onboarding.

## Verification

- `npm test`: 149 passed, 0 failed.
- `npm run build`: passed. Vite reports a non-blocking bundle-size warning.
- `git diff --check`: passed.

## In progress / not yet verified

- PostgreSQL execution of the new `0006_stage42_saas_customer_master.sql` migration and genuine RLS coverage for the new customer and invitation tables.
- Customer HTTP APIs (list/detail/create/update/search/pagination) and corresponding UI.
- Customer-purchase/provenance HTTP API and Customer 360 interface.
- Public SaaS landing, registration, sign-in, invitation acceptance, organization selector, and organization workspace UI integration.
- Browser end-to-end journeys and visual evidence.
- Production schema discovery, backups, staging deployment, and production approval.

## Next implementation slice

Implement the tenant-scoped customer repository/API surface with test coverage, then connect a customer directory and Customer 360 UI to those actual APIs. Do not treat the current normalized ingestion promotion as a complete customer product until those paths are available and verified.

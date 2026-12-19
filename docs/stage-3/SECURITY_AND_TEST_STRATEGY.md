# Tenant security and test strategy

## Required test matrix

Build isolated PostgreSQL tests with two organizations (A/B), two users/memberships, distinct projects/properties/layouts/imports and a worker fixture. Execute API and direct-RLS tests using a non-bypass application role.

| Scenario | Required assertion |
|---|---|
| Project/property read | A list/search/get never returns B rows; direct B ID returns indistinguishable not-found/forbidden policy response. |
| Mutation | A cannot update/archive/publish/delete B property, project, layout or import, including guessed IDs and cross-tenant FK IDs. |
| Parameter tampering | Body/query/header/slug `organization_id` cannot override membership-derived context. |
| Multiple memberships | Valid user can select only active memberships; selection changes context only after authorization. |
| Revocation | Revoke A membership; existing and newly minted A access attempts fail immediately or after documented short session-version window. |
| RLS | Direct SQL with A context cannot select/insert/update/delete B records; missing context fails closed. |
| Public catalogue | Each workspace returns only its published records/assets; unlisted/private assets and drafts never appear. |
| Import | A preview/apply cannot attach to B project/import; imported rows/audit records retain A ownership. |
| Storage | A cannot sign/read B private original; public URL only resolves published asset for its intended workspace. |
| AI | A’s planner, tools, cross-project search, cache and logs cannot retrieve B content; prompts/provenance remain scoped. |
| Jobs | Worker reconstitutes context from persisted job ownership; altered payload tenant ID cannot process B data. |
| Audit | A audit lists omit B records; cross-tenant failed access produces safe security telemetry without PII leakage. |

## Regression and release gates

Keep existing NOVA fixtures and verify catalogue, property filters, layouts, Excel preview/apply, drafts/publishing, audit view, login and AI grounded retrieval after NOVA becomes the initial organization. Add database migration tests for row counts, legacy IDs, relationships, public response snapshots and rollback. Run concurrency tests for membership revocation and import/publish operations. Run storage/RLS policy tests in a Supabase-like integration environment, not only mocks.

## Risks and decisions before implementation

The largest risk is implementing tenant filters over the existing SQLite/Supabase mirror: it would leave divergent, service-role-bypassing paths. Stage 3.2 should first agree the canonical PostgreSQL migration/repository boundary. Decide identity provider/session model, platform operator support model, permission vocabulary, public workspace/custom-domain scheme, RLS tenant-setting mechanism, storage privacy/publication policy, worker/queue technology and data-retention requirements. None is implemented by this Stage 3.1 audit.

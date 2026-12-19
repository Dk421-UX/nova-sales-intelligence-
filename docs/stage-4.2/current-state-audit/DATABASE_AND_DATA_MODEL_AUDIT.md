# Database and Data Model Audit

## Persistence split

- SQLite schema/migrations: `server/db/migrations.ts`, including uncommitted migration 11 for local SaaS/customer parity.
- Canonical intended PostgreSQL: `server/db/postgres/migrations/0001`–`0006`.
- Legacy production mechanism: `server/db/supabaseSync.ts` hydrates SQLite from Supabase. Direct PostgreSQL is opt-in through `POSTGRES_ENABLED`.

## Entities

| Category | PostgreSQL entities | Status |
|---|---|---|
| Identity | `platform_users`, `organizations`, settings, memberships, roles, permissions | Migrations 0002; implemented foundation |
| Real estate | projects, versions, media, sources, layouts, buildings, floors, properties, geometry, drafts, enquiries | 0003; mature NOVA domain |
| Ingestion | imports, import_rows, mapping templates, generic JSONB `ingestion_records`, duplicate candidates | 0003/0005; Stage 4.1 |
| Stage 4.2 | invitations, dataset_relationships, customers, contacts, purchases, source_provenance | uncommitted 0006; NOT applied/verified here |

All organization-owned PostgreSQL domain tables in 0003/0005 are RLS-enabled in 0004. `0006` proposes RLS for its six new tables and composite tenant foreign keys for contacts/purchases. Approved customer/purchase import promotion code exists in `ingestionRepository.ts`; local test suite confirms generic import execution but does not independently prove normalized customer rows or PostgreSQL behavior.

## Risks/gaps

- SQLite and PostgreSQL remain structurally distinct adapters, including duplicate identity table names.
- Customer/purchase entities have no repository/API/UI surface, so normalized tables are not a complete product feature.
- Actual Supabase production catalog/schema/policies and migration history are UNVERIFIED; SQL files are design artifacts, not production proof.

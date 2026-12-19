# Database security roles

Design three distinct principals:

- Migration/operator: tightly controlled deployment credential for reviewed DDL, backfills and policy changes. Never browser accessible.
- Application: least table privileges for normal Express requests; `NOBYPASSRLS`, no role creation and no policy/DDL authority.
- Worker: separate least-privilege account for future jobs; establishes trusted transaction context per job and does not bypass RLS.

`server/db/postgres/roles/local-development-roles.sql` is a commented, manual local-only template. It creates nothing automatically and must not be executed unchanged in Supabase/production. Existing Supabase service-role credentials bypass RLS and are not suitable for future normal request transactions. No role was created or modified in this stage.

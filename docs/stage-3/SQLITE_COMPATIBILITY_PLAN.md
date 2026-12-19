# SQLite compatibility plan

## Goal

SQLite continues only for local development and isolated tests. It must implement the repository contracts sufficiently for developer workflows and fixture tests, but must not act as a second production persistence system, startup cache, or write-through replica.

## Local/test operation

- Keep `better-sqlite3` behind a `SqliteRepositoryFactory` selected only by explicit local/test configuration.
- Maintain a minimal compatible test schema/migrations or deterministic fixture builder covering the repository contracts. It may use text UUID representations and SQLite equivalents for PostgreSQL features.
- SQLite adapter receives the same `TenantContext` and applies explicit `organization_id` predicates; tests should still run PostgreSQL RLS integration separately because SQLite cannot validate RLS.
- Seed data becomes a local/test fixture. Production seeding remains blocked as implemented in Stage 2.

## What not to preserve

Do not retain `supabaseSync.ts` hydration, asynchronous `syncEntityToSupabase` calls, local production files as authoritative asset metadata, or a “fallback to SQLite when Postgres is unavailable” production behavior. A Postgres outage should fail safely/readiness fail, not serve stale local tenant data.

## Compatibility phases

1. Define repository interfaces and implement SQLite adapter around existing schema for tests/local use.
2. Implement PostgreSQL adapter and run shared repository contract fixtures against both backends where semantics overlap.
3. Switch production composition root to PostgreSQL only; retain SQLite selection only when explicit local/test mode is configured.
4. Remove production imports/calls of `supabaseSync.ts` and prohibit dual writes. Keep archival/reconciliation tools separately controlled.

## Limits and uncertainties

SQLite cannot emulate RLS, `SET LOCAL`, true pool behavior, PostgreSQL JSONB/index plans or all locking semantics. It is not proof of production correctness. The exact local developer experience (local PostgreSQL container, hosted development Supabase, or SQLite default) remains a decision; tests for migrations/RLS require a real isolated PostgreSQL environment.

# Repository Architecture

| Area | Observed implementation | Evidence |
|---|---|---|
| Frontend | React 19 + TypeScript + Vite; state-based view switching, no router library | `src/App.tsx`, `vite.config.ts` |
| Server | Express 5 modular monolith | `server/index.ts`, `server/routes/` |
| Local persistence | `better-sqlite3`; legacy operational path and test path | `server/db/database.ts`, `server/db/migrations.ts` |
| PostgreSQL | `pg` pool, transactions, migration runner, tenant repositories; opt-in | `server/db/postgres/`, `server/repositories/` |
| Supabase | Existing hydration/synchronization adapter remains | `server/db/supabaseSync.ts` |
| Storage | Local/private tenant import object storage abstraction | `server/services/storage/objectStorage.ts` |
| Ingestion | Parser, classifier, mapper, normalizer, profiler, duplicate detector, orchestrator | `server/services/ingestion/` |
| AI | Groq/xAI-compatible provider plus deterministic NOVA fallback | `server/services/ai/`, `server/routes/aiApi.ts` |
| Tests | Custom TypeScript runner; PostgreSQL/RLS runner scripts | `tests/runAllTests.ts`, `tests/postgres/` |

## Important directories

- `src/views/`, `src/components/Customer/`, `src/components/CRM/`: current NOVA UI.
- `server/routes/`: public, CRM, ingestion, AI, organizations, uncommitted SaaS APIs.
- `server/services/tenant/`: memberships, RBAC, tenant context, SaaS authentication.
- `server/db/postgres/migrations/`: canonical future PostgreSQL history, including uncommitted `0006`.
- `docs/stage-4.1/`: ingestion architecture/handover; `docs/stage-4.2/`: uncommitted Stage 4.2 work and this audit.

## Data flow

Current NOVA UI -> `src/services/api.ts` -> `/api/public`, `/api/crm`, `/api/ai` -> SQLite services/repositories (or PostgreSQL only when `POSTGRES_ENABLED=true`). SaaS API is mounted at `/api/saas`, but no React client calls it. In production legacy mode, `supabaseSync.ts` hydrates SQLite from Supabase asynchronously; direct PostgreSQL is intended but not verified as the active production path.

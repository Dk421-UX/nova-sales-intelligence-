# Repository architecture (Stage 1)

## Scope and evidence

This is a source audit performed 2026-12-06. Facts below were verified from code, principally `package.json`, `src/`, `server/`, `api/index.ts`, `vercel.json`, and SQL files. No runtime tests, deployment changes, or database writes were performed.

## Technology and entry points

| Area | Verified implementation |
|---|---|
| Client | React 19 + TypeScript + Vite 8 (`src/main.tsx`, `src/App.tsx`) |
| Server | Express 5 + TypeScript, launched with `tsx` (`server/index.ts`) |
| Serverless adapter | `api/index.ts` exports the Express app for Vercel |
| Local data | `better-sqlite3`; DB path resolves to `nova_explorer.db` except serverless `/tmp` (`server/db/database.ts`) |
| Cloud data | Supabase PostgreSQL via `@supabase/supabase-js`; Supabase Storage for layouts |
| Auth | Local users table, bcrypt hashes, application JWT |
| Import | `xlsx`, multer memory uploads, import preview/apply pipeline |
| AI | Groq/xAI-compatible chat API plus deterministic retrieval fallback |
| Tests | TypeScript scripts under `tests/`; custom assertion suite, not a standard runner |

The repository root includes production-like spreadsheets, PDFs, images, a SQLite database and SQLite WAL files. Those artifacts are not application modules, but their presence materially increases repository/data-handling risk.

## Structure map

```text
src/                         React customer and CRM SPA
  App.tsx                    state-based view switching (no router library)
  views/                     Customer home/project, CRM login/dashboard
  components/Customer/       catalogue, comparison, enquiry, AI, layouts
  components/CRM/            inventory, import wizard, layout mapper, audit view
  services/api.ts            fetch client and JWT localStorage handling
  types/models.ts            shared client DTO shapes
server/
  index.ts                   Express setup, static paths, readiness gate, routers
  config.ts                  environment-derived config
  routes/                    publicApi, crmApi, aiApi
  middleware/auth.ts         JWT authentication and role check
  services/                  project/property/import/publish/audit/storage/etc.
  services/ai/               intent, retrieval, tools, LLM, grounding, in-memory logs
  db/                        SQLite schema/migrations/seed and Supabase bridge/schema
api/index.ts                 Vercel entry
tests/                       custom integration/regression scripts
public/layouts/              customer-visible static layout assets
```

## Routing and request flows

There is no React Router. `src/App.tsx` holds `home | project | login | crm` in component state and persists only the selected project slug while the page remains loaded. `src/services/api.ts` calls `/api/*`; Vite config proxies development API traffic and `server/index.ts` mounts each router with and without `/api`.

```mermaid
flowchart LR
  UI[React views/components] --> API[src/services/api.ts]
  API --> P[/api/public]
  API --> C[/api/crm + Bearer JWT]
  API --> A[/api/ai]
  P --> S[project/property services]
  C --> S
  C --> X[excelService]
  A --> AI[AI orchestration]
  S --> SQ[SQLite operational mirror]
  S -. best-effort writes .-> SP[Supabase Postgres]
  SQ <-- startup hydration --> SP
  C --> ST[Supabase Storage or local files]
```

Important traced flows:

1. Customer catalogue: `CustomerHomeView` → `api.getPublicProjects` → `publicApi.ts` → `projectService.getAllProjects` → SQLite. Project/property search follows the same pattern.
2. CRM inventory: `CrmDashboardView`/`InventoryTable` → authenticated `api` calls → `crmApi.ts` → property/project/publish services → SQLite transaction or statements → mostly asynchronous Supabase sync.
3. Excel: `ExcelImportWizard` → `/crm/excel/sheets` and `/preview` → `excelService.generateImportPreview` → `imports`/`import_rows` → `/apply` → transactional local changes, then Supabase pushes.
4. AI: `AskNovaAI` → `/ai/ask` → `AIService` intent plan → SQLite retrieval → LLM/deterministic responder → grounding scrub → in-memory observability.

## Modules and dependency boundaries

Useful boundaries already exist: routers delegate much CRM work to `projectService.ts`, `propertyService.ts`, `excelService.ts`, `publishService.ts`, and `auditService.ts`; SQL values are normally bound parameters. The boundary is incomplete: services access global `getDb()` directly, domain DTOs are coupled to SQLite-shaped rows, and cloud synchronization is an infrastructure concern embedded in domain services.

Known duplication/complexity:

- `schema.sql`, `supabase_schema.sql`, and `supabase_canonical_schema.sql` are parallel schema definitions; migration evolution is not a single authoritative migration stream.
- SQLite is described as a cache in production but remains the read/write service API surface.
- Layout media may exist in Supabase Storage, `uploads/layouts`, and `public/layouts`.
- The AI layer contains both newer `AIService` orchestration and a separate `GrokProvider` with Nova-specific fallback aliases.
- Branding, aliases, seed IDs and user-facing copy encode NOVA in frontend, seed, config, layout analysis and AI modules.

## Deployment and operations

`vercel.json` supplies serverless routing; `server/index.ts` also serves `dist` for non-Vercel deployments. Production requires configured Supabase according to startup logic. No IaC, container definition, CI workflow, queue worker, scheduler, metrics backend, tracing backend, or documented backup/restore operating procedure was found. Health/readiness endpoints exist (`/api/health`, `/api/ready`).

## Implications

The code can evolve as a modular monolith. Preserve the existing customer discovery, inventory, layout, staged publishing, audit and import modules. Extract platform concerns—tenant context, authorization, persistence repositories, storage keys, jobs and AI provider interfaces—at their current seams; do not split services merely to create microservices.

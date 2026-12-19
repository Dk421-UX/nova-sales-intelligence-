# Stage 4.1 — External Dependencies & Environment Requirements

---

## 1. Runtime & Library Dependencies

Stage 4.1 adds **zero** external runtime services, zero Python microservices, and zero paid APIs. It reuses existing repository dependencies cleanly:

- `xlsx` (`^0.18.5`) for binary `.xlsx`/`.xls` workbook reading
- `multer` (`^2.2.0`) for bounded 15MB memory multipart ingestion
- `pg` (`^8.23.0`) & `better-sqlite3` (`^13.0.3`) for PostgreSQL RLS and local SQLite compatibility
- `@supabase/supabase-js` (`^2.112.3`) for private Supabase Storage bucket `tenant-imports` (when configured outside `NODE_ENV=test`)
- `zod` (`^4.4.3`) for request payload validation

---

## 2. Cloud / Production Prerequisites

| Dependency | Local Dev / Test Status | Production Requirement |
|---|---|---|
| PostgreSQL Migration `0005` | Applied & checksum-verified on `nova-stage34-postgres-test` | Apply `npm run postgres:migrate` after Stage 3.8 Phase B discovery & approval |
| Supabase Private Bucket (`tenant-imports`) | Uses `local-private` automatically in `NODE_ENV=test` / unconfigured env | Requires `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` / `SUPABASE_SECRET_KEY` (already documented in `.env.example`) |
| Optional AI Mapping Assist | Deterministic-only (AI silent override disabled by architecture) | Not required for core ingestion |

# Deployment Readiness Audit

`vercel.json` builds the Vite bundle and rewrites `/api/*` to `api/index.ts`; the repository also has an Express server. Serverless compatibility is therefore configuration-dependent and not exercised here.

`.env.example` contains placeholder-only configuration for JWT, Supabase, Groq/xAI, NOVA website, CORS, and direct PostgreSQL roles/pooling. No real environment values were read or reported.

## Unverified / blockers

- Actual production Supabase PostgreSQL schema, RLS policies, roles, storage bucket/policies, row counts, and backup/recovery controls.
- PostgreSQL `0006` application, restricted app-role behavior, and data reconciliation/cutover.
- Object storage provider behavior beyond local private storage tests.
- Staging configuration, domains, email delivery for verification/invites/resets, monitoring, alerting, backups, and deployment smoke tests.

Local build success is not production approval. Stage 3.8 production discovery, backup validation, a tested migration/rollback, and explicit authorization remain prerequisites for production changes.

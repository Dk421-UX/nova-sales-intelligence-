# Security implementation report

## Implemented changes

- `server/config.ts`, `server/utils/envValidator.ts`, `server/index.ts`: production startup now rejects a missing/short JWT secret and an empty production CORS allowlist. No default production signing secret remains.
- `server/middleware/auth.ts`: JWT verification restricts algorithms to HS256 and rejects malformed claims, invalid and expired tokens.
- `server/db/seed.ts`: demo/fixed accounts cannot be seeded in production. `server/db/bootstrapAdmin.ts` supplies a one-time, explicit administrator bootstrap primitive.
- `server/middleware/security.ts`: dependency-free request body validation and process-local rate limiting, returning structured 429/validation responses.
- `server/index.ts`, routes: explicit CORS policy, limited JSON bodies, route-category rate limiting, Zod validation for login, selected project/property mutation routes, AI inputs, and constrained uploads.
- `server/routes/crmApi.ts`: Excel and layout uploads now have independent size/count/type constraints.

No production database, Supabase data/policy, credential, or dependency was modified. The in-process limiter is intentionally not presented as distributed protection; use an edge or shared-store limiter before horizontal scale.

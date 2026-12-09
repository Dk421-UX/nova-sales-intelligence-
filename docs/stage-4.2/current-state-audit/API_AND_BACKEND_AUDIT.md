# API and Backend Audit

`server/index.ts` mounts public, CRM, ingestion, AI, organization, and SaaS routers. SaaS mounting is verified at lines 205–206.

| Endpoint group | Router | Auth/permission | Persistence | Actual status |
|---|---|---|---|---|
| `/api/public/*` | `publicApi.ts` | Public workspace resolution | tenant repository / legacy path | Implemented NOVA catalog, layouts, properties, enquiries |
| `/api/crm/*` | `crmApi.ts` | JWT + `withCrmTenant` | SQLite or tenant repositories | Implemented real-estate CRM |
| `/api/crm/ingestion/*` | `ingestionApi.ts` | JWT + `imports:apply` | ingestion repository/storage | Implemented Stage 4.1 workflow |
| `/api/ai/ask` | `aiApi.ts` | public/rate-limited | PostgreSQL catalog count or SQLite AI tools | Implemented, not universal intelligence |
| `/api/organizations/*` | `organizationApi.ts` | tenant/membership paths | PostgreSQL-oriented tenant services | Implemented foundation |
| `/api/saas/*` | `saasApi.ts` | registration; JWT; `withSaasTenant` | SaaS auth service | Backend-only: auth, onboarding, workspaces, config, invitations, members |
| Customer/purchase API | none | N/A | N/A | NOT IMPLEMENTED |

`saasApi.ts` defines register/login/me, verification/reset, onboarding, workspace/config, invitation and member endpoints. The API is reachable by server mounting but no browser client presently invokes it. The CRM API continues to expose legacy `/auth/login`, so two authentication journeys coexist.

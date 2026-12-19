# Stage 4.2 Requirement Gap Analysis

| Requirement | Existing implementation | Evidence | Status | Missing work |
|---|---|---|---|---|
| SaaS public website | NOVA property explorer only | `src/App.tsx`, `Header.tsx` | NOT IMPLEMENTED | Separate platform landing/navigation |
| Registration/login | SaaS backend plus legacy CRM UI login | `saasApi.ts`, `saasAuthService.ts`, `CrmLoginView.tsx` | BACKEND ONLY | Browser flows/session UX |
| Organization onboarding | Service/API and local tests | `onboardCompanyWorkspace`, group 19 | PARTIAL | UI, PostgreSQL transaction verification |
| Invitations/memberships | Service/API and local tests | `saasAuthService.ts`, group 19 | PARTIAL | UI/email delivery/PostgreSQL verification |
| Multi-workspace/RBAC | Schema/services/middleware | migrations 0002/0004, tenant services | PARTIAL | Workspace selector UI and live RLS proof |
| Universal data understanding | Stage 4.1 engine + uncommitted inference/relationships | `server/services/ingestion/` | PARTIAL | Generic entity UX and real cross-dataset acceptance tests |
| Customer master | Proposed tables/promotion code | migration 0006, ingestion repository | BACKEND FOUNDATION | repository/API/UI/promotion proof |
| Purchase relationships | Proposed table/promotion code | migration 0006 | BACKEND FOUNDATION | API/UI and verified PostgreSQL constraints |
| Customer 360 | None | no component/route | NOT IMPLEMENTED | Full data/API/UI slice |
| Data workspace | CRM ingestion tab | `UniversalIngestionWorkspace.tsx` | PARTIAL | SaaS workspace integration |
| Org settings/team UI | Backend endpoints only | `saasApi.ts` | BACKEND ONLY | Screens and authorization-driven navigation |
| NOVA tenant experience | Mature global product experience | Customer/CRM UI | COMPLETE AS LEGACY | Move under configurable tenant shell |
| AI foundation | NOVA assistant and simple PostgreSQL catalog response | `aiApi.ts`, `grokProvider.ts` | PARTIAL | tenant-scoped intelligence/evidence UX |
| Security/testing | JWT/rate limit/tests; migration RLS design | tests, 0004/0006 | PARTIAL | PostgreSQL/RLS runtime proof, E2E |

Verified Stage 4.2 completion: **30–35%**. This estimates acceptance criteria, not number of files. The largest unfinished body of work is the new universal SaaS frontend and normalized customer product surface.

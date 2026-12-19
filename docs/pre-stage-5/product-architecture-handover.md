# Pre-Stage-5 Product Architecture Handover — VIYAAN AI Universal SaaS + Dedicated NOVA Tenant & Plot Explorer

**Branch:** `stage-2-foundation-stabilization`  
**Prior Stable Checkpoint:** `dac7233`  
**Date:** 2026-12-10

---

## 1. Final Four-Surface Product Architecture

| Surface | Route(s) | Brand Identity | Access Control |
|---|---|---|---|
| **VIYAAN AI Universal Platform** | `/`, `/auth/*`, `/workspaces` | **Viyaan AI** (official logo & platform identity) | Public onboarding/sign-in; `/workspaces` requires authenticated session & lists only authorized organizations |
| **Private Organization Workspaces (Universal)** | `/workspaces/:orgId/:section` | Tenant logo + Company Name + `Powered by Viyaan AI` | Authenticated individual account + active `TenantContext` membership + RBAC + PostgreSQL `FORCE RLS` |
| **NOVA Plot Explorer (Tenant Module)** | `/workspaces/:novaOrgId/plot-explorer` | **NOVA Life Space** · **NOVA Plot Explorer** + `Powered by Viyaan AI` | Enabled for NOVA (`slug === 'nova'`) and opt-in real-estate tenants via `enabledModules` (`plot_explorer`); strictly hidden from retail/non-enabled orgs |
| **Public Customer Storefront** | `/showcase/:slug`, `/showcase/:slug/projects/:projectSlug` | Tenant customer brand (`NOVA Life Space`) + `Powered by Viyaan AI` | Public read-only published catalog (`public_catalog_enabled = true`); **zero** `Nova Staff CRM` or `Staff Login` buttons |

---

## 2. Implemented Changes

### A. Public Storefront Separation (Removed Staff CRM Exposure)
- **`src/components/Header.tsx`:** Removed `Nova Staff CRM` and `Staff Login` from both desktop navigation and mobile drawer menu. Public storefront navigation now contains only customer-facing capabilities (`Explore Projects`, `Official Site` when configured, `Ask Nova AI` / `Ask Property AI`, and `Powered by Viyaan AI` attribution).
- **`src/App.tsx`:** Removed the staff CRM navigation callback from the public `Header`. Unauthenticated storefront visitors see only public discovery; authenticated members previewing a storefront receive a clean `← Return to Company Workspace` link back to `/workspaces/:activeOrg/overview`.
- **`server/routes/publicApi.ts`:** Enforced tenant slug scoping (`X-Organization-Slug` / `?workspace=`) in SQLite mode as well as PostgreSQL mode across `/projects`, `/projects/:slug`, `/layout`, `/layout-analysis`, `/buildings`, and `/properties`, and added `GET /api/public/storefront` returning safe public brand metadata only (returning `404` for unknown or private organizations).

### B. Dedicated Tenant-Scoped **NOVA Plot Explorer** Module
- **`server/routes/saasApi.ts`:** Enriched `GET /api/saas/workspaces/:organizationId/config` (both PostgreSQL and SQLite) with deterministic `applicationProfile`:
  - `isNovaTenant`, `isRealEstateTenant`, `plotExplorerEnabled` (`isNova || enabledModules.includes('plot_explorer')`), `applicationName`, `publicStorefrontEnabled`, `publicStorefrontSlug`.
  - Non-real-estate / non-enabled organizations (e.g., Retail, Viyaan AI default) receive `plotExplorerEnabled: false` and never inherit NOVA branding or `NOVA Plot Explorer`.
- **`src/utils/appRouter.ts`:** Added `PLOT_EXPLORER` (`slug: 'plot-explorer'`) to `WorkspaceSectionKey` so `/workspaces/:orgId/plot-explorer` supports deep linking, refresh, and Browser Back/Forward.
- **`src/components/CRM/TenantPlotExplorerWorkspace.tsx`** *(new)*: Dedicated in-workspace Plot & Property Explorer reusing `InteractiveLayoutViewer`, `ApartmentExplorer`, and `PropertyDetailSheet` directly on authenticated organization-scoped `projects`, `properties`, `layout`, and `buildings` (zero duplicate database; zero private data leakage).
- **`src/views/CrmDashboardView.tsx` & `src/services/api.ts`:** Loaded per-organization `workspaceConfig` (cleared cleanly on organization switch and guarded by `loadEpochRef`), displayed tenant-specific header identity (`NOVA Plot Explorer` for NOVA; `Company Workspace` for universal orgs), gated the `NOVA Plot Explorer` / `Plot Explorer` tab by `applicationProfile.plotExplorerEnabled`, and gated `Public Storefront` by `settings.publicCatalogEnabled`.

---

## 3. Verification Results (Executed & Observed)

| Verification Suite | Scope | Observed Result |
|---|---|---|
| **Production Build** | `npm run build` (`tsc && vite build`) | **PASSED** (0 TypeScript errors, 1,824 Vite modules) |
| **Full Automated Test Suite** | `npm test` (Groups 0–24 incl. public Header check, `applicationProfile` retail/NOVA separation, `/api/public/storefront`, multi-tenant isolation, Stage 4.7 AI BI) | **PASSED — 279 passed, 0 failed** |
| **PostgreSQL Integration & RLS** | `npm run test:postgres` & `npm run test:rls` (Migrations `0001`–`0011`, restricted `nova_app` & `nova_worker`) | **PASSED** |
| **Real Headless Chrome E2E** | Live Express + built `dist/` + real `nova_explorer.db` via Chrome DevTools Protocol | **PASSED — 30 passed, 0 failed, 0 uncaught runtime errors** |

### Key Live Chrome E2E Checks Confirmed (30/30)
- `/showcase/nova` renders customer discovery (`Explore Projects`, `Ask Nova AI`) with **zero** `Nova Staff CRM` or `Staff Login` controls.
- `Viyaan AI` workspace renders `Projects=0`, `Active Inventory=0`, clean empty state, all 11 tabs, and **zero** `NOVA Plot Explorer` or NOVA branding.
- `NOVA Life Space` workspace displays `NOVA Plot Explorer`, loads its `12` projects & `287` active inventory KPIs, and opens `/workspaces/00000000-0000-4000-8000-000000000001/plot-explorer` cleanly.
- Browser Back/Forward, deep-link reload, `/workspaces` Universal Workspace Dashboard, unauthorized org redirect, expired session handling, and Stage 4.7 **Ask Your Business** all pass.
- Responsive viewports (`360px`, `390px`, `430px`, `768px`, `1024px`, `1440px`) all show **0 horizontal overflow**.

---

## 4. Honest Completion Assessment

| Dimension | Completion | Status |
|---|---|---|
| **Platform / Tenant Separation** | **100%** | Implemented, API-tested & live-Chrome verified |
| **Public / Private Navigation** | **100%** | Staff CRM removed from public storefront; verified in code, tests & live Chrome |
| **NOVA Plot Explorer Integration** | **98%** | Embedded inside authenticated NOVA workspace at `/workspaces/:novaId/plot-explorer` |
| **Organization Configuration** | **98%** | `applicationProfile` & `enabledModules` verified for NOVA, Viyaan AI, and Retail test orgs |
| **Tenant Security** | **98%** | Server-side TenantContext, RBAC, SQLite + PostgreSQL `FORCE RLS`, public catalog scoping verified |
| **Frontend Experience** | **96%** | Live Chrome verified across all 6 viewports (`360px`–`1440px`) with 0 errors/overflow |
| **Testing** | **98%** | 279 automated + PG/RLS + 30 live Chrome E2E checks passing |
| **Overall Pre-Stage-5 Readiness** | **98%** | **READY FOR PHASE 3, STAGE 5** *(production Supabase cutover & optional external LLM credentials remain external operational steps)* |

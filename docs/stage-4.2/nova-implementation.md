# Stage 4.2 — Layer C: NOVA Life Space Implementation & Preservation

## 1. Architectural Boundary

NOVA Life Space is the **first real-estate pilot organization** running inside the Universal Data Intelligence SaaS Platform—not a hardcoded architectural assumption of the platform core.

- **Layer A (Universal Platform Core)** contains zero NOVA-specific branding, project IDs, or real-estate business rules.
- **Layer B (Organization Configuration)** stores NOVA's branding, business category (`real_estate`), country (`IN`), enabled modules (`["ingestion", "customers", "purchases", "inventory", "projects", "audit"]`), and custom settings in `organization_settings`.
- **Layer C (NOVA Implementation)** preserves NOVA's existing real-estate discovery, interactive plot/apartment CAD explorer, inventory management, enquiry capture, AskNovaAI assistant, and legacy admin login continuity.

---

## 2. Preserved NOVA Capabilities

| Capability | Location | Status |
|---|---|---|
| **Public NOVA Storefront** (`?workspace=nova` or from Platform Showcase) | `src/views/CustomerHomeView.tsx`, `src/views/CustomerProjectView.tsx`, `src/components/Layout/Header.tsx` | Preserved and accessible from the Universal Platform landing showcase and `?workspace=nova`. |
| **Interactive Plot & Apartment Explorer (CAD / SVG Layouts)** | `src/views/CustomerProjectView.tsx`, `src/components/CRM/` | Preserved with existing layout analysis, approve, and reconfigure workflows. |
| **AskNovaAI Grounded Assistant** | `src/components/AI/AskNovaAI.tsx`, `server/routes/aiApi.ts` | Preserved and scoped to the active public/tenant project context. |
| **NOVA Legacy Admin Continuity** | `server/services/tenant/saasAuthService.ts` (`authenticateIndividualUser`) | Legacy SQLite admin credentials automatically bridge to the NOVA pilot organization (`00000000-0000-4000-8000-000000000001`, slug `nova`) without invalidating existing logins or requiring a destructive cutover. |
| **NOVA Conditional Branding in CRM** | `src/views/CrmDashboardView.tsx` | NOVA branding renders **only** when `activeOrganization.slug === 'nova'`; all other organizations see their own configured organization identity. |
| **NOVA SQLite-to-PostgreSQL Migration Tooling** | `scripts/migration/` (Stage 3.8) | Preserved and regression-tested (`Stage 3.8 migration dry-run, apply, orphan quarantine, RLS isolation, and idempotent re-run`). |

---

## 3. Production NOVA Cutover Status (Unchanged Gate)

Live production NOVA data migration and cutover remain **intentionally blocked** pending:
1. Read-only catalog discovery against the live production Supabase PostgreSQL instance (`docs/stage-3.8/discovery-queries.sql`).
2. Verified production database backup and rollback test.
3. Explicit user approval after reconciling the discovered production schema against canonical migrations `0001`–`0006`.
4. Provisioning of durable private object storage (Supabase Storage bucket) for uploaded Excel/CSV and layout assets in serverless deployments.

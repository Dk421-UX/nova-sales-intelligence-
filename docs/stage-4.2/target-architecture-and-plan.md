# Stage 4.2 — Target Architecture & Phased Implementation Plan

---

## 1. Three-Layer Product Architecture

### Layer A — Universal Platform Core (Tenant-Agnostic SaaS Engine)
- **Identity & Auth:** Global `platform_users` with secure credential storage (`password_hash`, `email_verified`, password reset tokens), individual registration, login/logout, JWT session carrying `authSubject` (no shared company passwords).
- **Organizations, Invitations & Workspaces:** `organizations`, `organization_settings` (branding, business category, enabled modules, custom config), `organization_memberships`, expiring/revocable `organization_invitations` (token hash, role keys, expiry, revoked/accepted timestamps), server-derived `TenantContext` + PostgreSQL RLS.
- **Universal Data Understanding:** File parser + schema/type inference (`identifier`, `date`, `measure`, `category`, `contact`, `free_text`), adaptive handling of unknown columns, deterministic + advisory AI semantic interpretation, cross-dataset relationship suggestions across workspace imports.
- **Customer Master & Purchase Intelligence:** First-class org-scoped `customers`, `customer_contacts`, `customer_purchases`, and `source_provenance` / promotion pipeline from validated Stage 4.1 `ingestion_records` (strictly without automatic identity merging).

### Layer B — Organization Configuration
Per-tenant settings stored in `organization_settings` (configurable in Workspace Administration UI):
- Company identity (`displayName`, `slug`, business category such as `real_estate`, `country`)
- Branding (`brandName`, `tagline`, `logoUrl`, `accentColor`, `websiteUrl`)
- Enabled modules (`ingestion`, `customers`, `purchases`, `projects`, `inventory`, `analytics`, `ai`, `publicCatalog`)
- Organization mapping templates (`ingestion_mapping_templates`) & custom RBAC roles (`organization_roles`)

### Layer C — NOVA Implementation (Pilot Organization Tenant)
- Provisioned cleanly as a configurable organization (`slug: 'nova'`, business category `real_estate`, `publicCatalogEnabled: true`, NOVA branding/logo/website/cities config loaded from organization config rather than hardcoded in shared UI).
- Existing Plot Explorer (`CustomerHomeView` / `CustomerProjectView` / `InteractiveLayoutViewer` / `AskNovaAI`), 12 NOVA projects, 287 properties, CAD layouts, and NOVA CRM workflows preserved cleanly as NOVA's tenant storefront & workspace modules.
- Reconcile & test Group 13 branding tests cleanly if universal header vs NOVA workspace storefront branding changes.

---

## 2. Dependency-Ordered Implementation Plan

### Phase 1 — Schema & Security Foundation (`0006_stage42_saas_customer_master.sql` + SQLite Migration 11)
- Add global auth columns on `platform_users` (`password_hash`, `email_verified_at`, `password_reset_token_hash`, `password_reset_expires_at`, `last_login_at`) & local SQLite parity.
- Add `organization_settings` SaaS columns (`business_category`, `country`, `enabled_modules`, `custom_config`).
- Create `organization_invitations` (org-scoped, token-hash stored, status `PENDING | ACCEPTED | REVOKED | EXPIRED`, expires_at, RLS-protected).
- Create normalized Customer Master & Purchase tables with `ENABLE` + `FORCE ROW LEVEL SECURITY` (`nova_app`, `nova_worker` grants):
  - `customers`
  - `customer_contacts`
  - `customer_purchases`
  - `dataset_relationships` (cross-dataset inferred link suggestions per org)
  - `source_provenance` (linking normalized records back to `imports`, `import_rows`, raw & normalized values, verification status)

### Phase 2 — SaaS Identity, Company Onboarding, Invitations & Workspace Auth
- Build `server/services/tenant/authService.ts` & `server/routes/authApi.ts` supporting both PostgreSQL (`platform_users`) and SQLite compatibility:
  - Individual signup, login, logout, `/me`, forgot/reset password flow (with local dev/test token helper & SMTP-ready abstraction)
  - Atomic Company Onboarding (`POST /api/saas/onboarding` -> creates individual user if needed + organization + `OWNER` membership + module settings)
  - Invitations API (`/api/organizations/:id/invitations`: create, list, revoke, `/api/invitations/accept` via secure token)
  - Workspace routing summary (`workspaces.length === 0 -> onboarding/invite prompt`, `=== 1 -> auto-enter`, `> 1 -> Workspace Selector`)

### Phase 3 — Universal Data Understanding & Cross-Dataset Intelligence
- Extend `server/services/ingestion/`:
  - Dynamic inferred schema metadata (identifier/date/measure/category/contact/unknown column preservation)
  - Cross-dataset relationship analyzer (`crossDatasetAnalyzer.ts`) scanning multiple workspace `imports` to suggest links (`CUSTOMER <-> PURCHASE <-> PROPERTY <-> ENQUIRY`) without automatic writes
  - Advisory AI semantic mapping hint helper (only suggests `unmapped` or low-confidence headers when Groq is configured; user confirmation always required)

### Phase 4 — Customer Master, Contact Methods, Purchase History & Promotion Pipeline
- Implement `customerRepository.ts` & `customerPromotionService.ts` + `server/routes/customerApi.ts`:
  - Promote validated `CUSTOMERS`, `CUSTOMER_CONTACTS`, `PURCHASE_RECORDS` imports idempotently into `customers`, `customer_contacts`, and `customer_purchases` with full `source_provenance` records (keeping raw/normalized values & unverified flags intact; zero auto-merging).
  - Full CRUD / search / filter / pagination / profile / purchase lineage APIs under tenant permissions (`customers:read` / `customers:write` or `properties:read` / `properties:write`).

### Phase 5 — Complete Frontend Enterprise SaaS Transformation + NOVA Tenant Experience
- Update `index.html`, build cohesive enterprise design system shell (responsive Sidebar + Header + Toast notifications + Drawers/Modals), and deliver:
  - **Public SaaS Landing Page** (using approved universal product identity — pending user confirmation) with Get Started, Login, Capabilities, Industry & Security overview, plus link/preview route to enabled public tenant showcases (e.g., `/explore/nova` or `NOVA` workspace storefront).
  - **Onboarding & Auth Views:** Individual Signup/Login/Password Reset, Create Company Workspace wizard, Invitation Acceptance view, and Multi-Org Workspace Selector.
  - **Organization Workspace Shell:** Sidebar navigation (`Overview`, `Data Intelligence`, `Data Sources`, `Customers`, `Purchases`, `Projects`, `Inventory`, `Analytics`, `Team`, `Settings`) gated by permissions & `enabled_modules`.
  - **Customers & Purchases Workspaces:** Searchable directory, full Customer Profile drawer (contacts + verification status + purchases + linked projects/properties + source lineage), Purchase ledger, and Team/Invitations/Branding admin UI.
  - **NOVA Tenant Experience:** Configurable NOVA workspace + preserved Customer Explorer / Plot & CAD Layout Viewer / Ask AI scoped to NOVA tenant configuration.

### Phase 6 — Cross-Cutting Testing, Security Review, Documentation & Git Checkpoint
- Verify 2+ organizations across auth, invitations, membership revocation, customer master, contacts, purchases, ingestion, cross-dataset discovery, storage, and UI flows (`npm run build`, `npm test`, `npm run postgres:verify`, `npm run test:postgres`, `npm run test:rls`).
- Complete all required Stage 4.2 documentation deliverables (`docs/stage-4.2/`) and create final scoped Git commit.

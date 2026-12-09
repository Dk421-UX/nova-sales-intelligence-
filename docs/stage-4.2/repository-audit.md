# Stage 4.2 — Phase 0: Complete Repository Audit

**Audit Date:** 2026-12-08  
**Branch:** `stage-2-foundation-stabilization` (`HEAD: 85d00fb`)  
**Untracked Local Archives (Preserved):** `docs/stage-3.8.zip`, `docs/stage-4.1.zip`

---

## 1. What Already Works (Verified Baseline)

- **Multi-Tenant PostgreSQL Core (`0001`–`0005`):**
  - `platform_users`, `organizations`, `organization_settings`, `organization_memberships`, `permissions` (13 permissions), `organization_roles`, `role_permissions`, `membership_roles`.
  - 16 organization-owned domain tables (`projects`, `project_versions`, `project_media`, `project_sources`, `layouts`, `buildings`, `floors`, `properties`, `property_geometry`, `data_conflicts`, `imports`, `import_rows`, `draft_changes`, `audit_logs`, `enquiries`, `official_content_cache`).
  - `ENABLE` + `FORCE ROW LEVEL SECURITY` across all 16 domain tables (`0004`) plus Stage 4.1 tables `ingestion_mapping_templates`, `ingestion_records`, `ingestion_duplicate_candidates` (`0005`), enforced under restricted `nova_app` / `nova_worker` roles.
- **Stage 4.1 Universal Ingestion Engine (`server/services/ingestion/`, `server/routes/ingestionApi.ts`, `UniversalIngestionWorkspace.tsx`):**
  - Content-verified `.xlsx`/`.xls`/`.csv` parsing, 10-category classification, deterministic 27-field column mapping + templates, normalizers, data profiling/outliers, SHA-256 duplicate candidate detection, private object storage (`objectStorage.ts`), lifecycle states, transactional approval, retry recovery, and CSV report export.
- **Public & CRM Core (`crmApi.ts`, `publicApi.ts`, `tenantDomainService.ts`):**
  - Full NOVA Plot & Apartment management, CAD layout viewer, draft/publish workflow, audit logging, and workspace organization switcher in `CrmDashboardView.tsx`.
- **Automated Verification Baseline:** `npm run build`, `npm test` (`135 PASSED, 0 FAILED`), `postgres:verify`, `test:postgres`, and `test:rls` all green at commit `85d00fb`.

---

## 2. Architectural Gaps & Incomplete Areas for Stage 4.2

### A. Authentication & SaaS Onboarding Gap (Critical)
- **Local SQLite Login (`crmApi.ts /auth/login`) Only:** Authenticates against local SQLite `users` (`usr_admin`, `usr_staff`) rather than universal PostgreSQL global user credentials (`platform_users` with password hashes, email verification / reset tokens, self-registration, and company onboarding).
- **Missing Public Onboarding Flow:** There is no public signup flow for `GET STARTED -> Create Individual Account -> Create Company & Workspace -> Initial Admin`. [`organizationRouter.post('/')`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/routes/organizationApi.ts#L101-L118) requires an already authenticated JWT + PostgreSQL enabled.
- **Incomplete Invitation Token Lifecycle:** `organization_memberships` supports `status = 'INVITED'`, but lacks secure expiring/revocable invitation tokens (`organization_invitations`), email-based invite acceptance for new/existing users, password setup on invite acceptance, and dedicated UI flows.
- **Routing After Login:** No zero-org onboarding screen, no automatic single-org fast-path, and no dedicated multi-org workspace selector before loading the tenant dashboard.

### B. Customer Master & Purchase History Domain Gap
- Stage 4.1 currently stores approved `CUSTOMERS`, `CUSTOMER_CONTACTS`, and `PURCHASE_RECORDS` generically inside JSONB [`ingestion_records`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/db/postgres/migrations/0005_universal_ingestion_engine.sql#L91-L114).
- There are **no first-class normalized tables or APIs/UI** for:
  - `customers` (internal ID, name, first/last name, address, city, state, country, customer status, verification status, provenance)
  - `customer_contacts` (multiple phones/emails with primary flag, normalized + raw values, verification status, provenance)
  - `purchase_records` (purchase ref, customer link, project/property link, purchase date, amount, currency, transaction status vs verification status, provenance)
  - **Customer Workspace UI:** Customer directory, search/filters, full 360 profile, contact list, purchase history, and source lineage drawer.

### C. Universal Data Understanding Depth Gap
- Stage 4.1 supports single-file schema mapping (`27` canonical real-estate fields), deterministic classification, and per-file profiling, **but still needs**:
  - Cross-industry unknown schema preservation / inferred dynamic schema metadata (`inferred_schema`, column role classification: identifier / date / measure / category / contact)
  - Cross-dataset analysis & relationship discovery across multiple uploaded files in a workspace (e.g. matching Buyer Sheet <-> Plot Inventory <-> Enquiry List via shared phone/email/property keys without unsafe auto-merging)
  - Optional AI-assisted semantic header interpretation when deterministic confidence is insufficient (strictly advisory, never silently overwriting)

### D. Frontend Product Identity & Branding Hardcoding
- **`index.html`, `App.tsx`, `Header.tsx`, `CustomerHomeView.tsx`, `CrmLoginView.tsx`, `NovaLogo.tsx`, `CrmDashboardView.tsx`:** The public landing page, HTML title/meta, header, login page, and navigation are still hardcoded to **NOVA Plot Explorer / Nova Life Space** (`"Discover Nova Properties"`, `"Nova Staff CRM"`, hardcoded NOVA website link `https://novalifespace.in`, `"Ask Nova AI"`, fixed cities `Chennai / Coimbatore / Thiruvallur`).
- **Missing SaaS Navigation:** The dashboard lacks enterprise SaaS navigation across `Overview`, `Data Intelligence`, `Data Sources`, `Customers`, `Purchases`, `Projects`, `Inventory`, `Analytics`, `Team`, and `Settings` driven by RBAC + org config modules.

### E. AI & Legacy Duplication Findings
- **Postgres vs SQLite AI Split (`aiApi.ts` vs `aiService.ts`):** In PostgreSQL mode (`isPostgresEnabled()`), `/api/ai/ask` currently returns a short static catalog count message instead of grounded LLM + tenant repository synthesis (`grokProvider.ts` / tool calling remain bound to SQLite `getDb()`).
- **Dual Import Paths:** Legacy project-only `crmApi.ts /excel/*` (`excelService.ts` + `importRepository.ts`) exists alongside Stage 4.1 `ingestionApi.ts` (`/api/crm/ingestion/*`). Existing tests Group 5 depend on `/excel/*` or `excelService`, so both should converge cleanly while preserving backwards compatibility.

### F. Production / NOVA External Blockers (Unchanged from Stage 3.8)
- Live production Supabase PostgreSQL catalog access remains **BLOCKED** (no `DATABASE_URL` / read-only `pg_catalog` creds in `.env`).
- Live NOVA production migration & cloud Supabase Storage `tenant-imports` bucket verification remain gated until discovery + approval.

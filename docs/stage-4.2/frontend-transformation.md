# Stage 4.2 — Frontend SaaS Transformation & NOVA Preservation

## 1. Transformation Objective

Evolve the frontend from a single-tenant NOVA Plot Explorer into a **three-layer Universal Data Intelligence SaaS Platform** while keeping the NOVA Life Space real-estate experience (plot/apartment interactive explorer, CAD layout viewer, inventory, AskNovaAI) intact as the first pilot organization.

---

## 2. Application Routing & Product Shell (`src/App.tsx`)

| Surface | Entry / Route State | Purpose |
|---|---|---|
| **Public SaaS Landing** | Default (`view = 'landing'`) | Universal platform positioning (`Universal Data Intelligence Platform`), capabilities overview, security & multi-tenant architecture highlights, live public organization showcases (including NOVA Life Space), and CTAs for `Get Started`, `Sign In`, and `Accept Invitation`. |
| **Auth, Onboarding & Workspace Selector** | `view = 'auth'` or `?inviteToken=<token>` | Unified individual sign-in, account registration, 2-step Company Onboarding Wizard, invitation token inspection & acceptance, password reset flow, and multi-organization Workspace Selector. |
| **Enterprise Tenant Workspace** | `view = 'crm'` | Authenticated organization dashboard (`CrmDashboardView`) scoped strictly to the active server-verified `TenantContext` (`activeOrganization`). |
| **Public Tenant Storefront (NOVA Pilot)** | `view = 'home' | 'project'` or `?workspace=<slug>` | Preserved NOVA Life Space customer-facing property discovery (`Header`, `CustomerHomeView`, `CustomerProjectView`, `AskNovaAI`) with a subtle `← Platform` return link. |

### Navigation & Session Rules
- **Single-membership users** proceed directly into their active organization workspace after login or onboarding.
- **Multi-membership users** are presented with the **Organization Workspace Selector** to pick their active tenant before loading tenant data.
- **Zero-membership users** are guided to create a new organization or accept an invitation.
- **Workspace switching** clears organization-specific state before fetching the newly selected organization's data so previous tenant data never leaks into the UI.

---

## 3. New & Updated Frontend Modules

1. **`index.html`**: Updated title and metadata from NOVA-specific branding to `Universal Data Intelligence Platform`.
2. **`src/views/SaasLandingView.tsx`**: Clean, enterprise-grade public landing page with no fake metrics, dynamically listing public workspaces via `api.getPlatformMeta()`.
3. **`src/views/SaasAuthOnboardingView.tsx`**: Supports:
   - Individual Sign In (supports both SaaS accounts and legacy NOVA admin credentials seamlessly).
   - Individual Registration (`email`, `fullName`, `password`).
   - Company Onboarding (`organizationName`, `organizationSlug`, `businessCategory`, `country`, `fullName`, `email`, `password`).
   - Invitation Acceptance (`?inviteToken=...` pre-inspects the invitation via `/api/saas/invitations/inspect`, displays organization/role/expiry, and binds acceptance to the invited email).
   - Password Recovery (`/api/saas/auth/forgot-password` + `/reset-password`).
   - Multi-organization Workspace Selector.
4. **`src/views/CrmDashboardView.tsx`**: Upgraded into a modular enterprise workspace shell with:
   - **`Overview` Tab**: Real-time workspace analytics from `/api/crm/customers/analytics` (total customers, verified contacts, purchases, total purchase value, active imports, dataset relationships, projects, and inventory summary) plus quick navigation cards.
   - **`Data Ingestion & Intelligence` Tab**: Preserves Stage 4.1 ingestion workflow and adds the **`Relationships`** sub-view (`UniversalIngestionWorkspace.tsx`) for running cross-dataset relationship discovery and confirming/dismissing suggestions.
   - **`Customers` & `Purchases` Tabs**: Mounted via `CustomerMasterWorkspace.tsx`.
   - **`Inventory` & `Project Health` Tabs**: Preserved NOVA real-estate project/plot/CAD workflows with safe empty-state guards when a newly onboarded organization has 0 projects.
   - **`Team & Invitations` & `Settings` Tabs**: Mounted via `TeamSettingsWorkspace.tsx`.
   - **`Audit Trail` Tab**: Preserved organization audit log viewer.
   - **Conditional Branding**: NOVA logo/subtitle renders only when `activeOrganization.slug === 'nova'`; all other organizations render their own organization name, slug, and configured branding.
5. **`src/components/CRM/CustomerMasterWorkspace.tsx`**:
   - Searchable & filterable Customer Directory (search by name/phone/email/external ID, filter by status & verification status).
   - **Customer 360 Profile Drawer**: Displays customer identity, all raw + normalized contact methods with verification badges, chronological purchase history, and source provenance links back to the originating import and row.
   - **Purchase Ledger**: Organization-wide purchase table with customer, project, property, date, amount, and verification status.
   - Manual Add Customer, Add Contact, and Record Purchase forms backed by real API calls.
6. **`src/components/CRM/TeamSettingsWorkspace.tsx`**:
   - Organization Settings editor (`name`, `businessCategory`, `country`, `enabledModules` toggles).
   - Team Members table with role badges and Activate / Suspend / Revoke controls.
   - Employee Invitations panel with invite creation, copyable `?inviteToken=...` link, status badges, and Revoke action.
7. **`src/services/api.ts`**: Extended with typed clients for all Stage 4.2 SaaS auth, onboarding, workspace config, invitations, members, cross-dataset relationships, Customer 360, purchases, and analytics endpoints.

---

## 4. Verification Status

- TypeScript compilation and Vite production bundle (`npm run build`): **PASS** (1,818 modules transformed, 0 errors).
- Automated contract and API integration tests (`npm test`): **PASS** (160 passed, 0 failed — including Test Groups 18 & 19 verifying frontend contract strings and full backend API journeys).
- **Limitation**: Automated headless browser E2E UI interaction tests (Playwright/Cypress) were not executed in this checkpoint and remain recommended before production launch.

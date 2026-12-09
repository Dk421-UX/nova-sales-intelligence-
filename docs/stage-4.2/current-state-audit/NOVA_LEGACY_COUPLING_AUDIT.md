# NOVA Legacy Coupling Audit

## Appropriate NOVA module candidates

- Public property exploration, projects, properties, inventory, layouts, enquiries, publishing, and NOVA-specific AI: `src/views/Customer*`, `src/components/Customer/`, `server/routes/publicApi.ts`, `server/routes/crmApi.ts`.

## Universalizable foundations

- JWT hardening, tenant context/RBAC, PostgreSQL pool/migrations/RLS, ingestion/storage, audit logs, and organization/membership services.

## Incorrectly coupled shared surfaces

- `src/App.tsx` is the universal application entry but immediately loads public NOVA projects.
- `index.html`, `Header.tsx`, `Footer`, `NovaLogo.tsx`, `CrmLoginView.tsx`, and `index.css` hardcode NOVA and property-explorer language.
- Legacy `users`/CRM login and the SaaS user model coexist.
- API client methods and dashboard are CRM/project/inventory-first; SaaS features are backend-only.
- Environment example and deployment wording are NOVA/Supabase-specific.

## Consequence

The existing NOVA experience should be preserved as a configurable organization storefront/module. It cannot simultaneously remain the global landing page, global authentication journey, and platform navigation if independent companies are to use the product.

# Frontend and UI Audit

## Reachable screens

| Screen | Source | Functionality/data | Status | NOVA-specific |
|---|---|---|---|---|
| Public explorer | `src/views/CustomerHomeView.tsx` | Public projects, filters, AI trigger | COMPLETE for NOVA catalog | Yes |
| Project detail | `src/views/CustomerProjectView.tsx` | Properties, layouts, enquiry, comparison | COMPLETE/PARTIAL by data availability | Yes |
| CRM login | `src/views/CrmLoginView.tsx` | Calls legacy `api.login` | COMPLETE legacy path | Yes |
| CRM dashboard | `src/views/CrmDashboardView.tsx` | Projects, inventory, drafts, layouts, audit, legacy Excel, Stage 4.1 ingestion tab | PARTIALLY IMPLEMENTED | Predominantly |
| Ingestion workspace | `src/components/CRM/UniversalIngestionWorkspace.tsx` | Upload/review/mapping/report calls | PARTIALLY IMPLEMENTED; nested inside CRM | Mixed |
| SaaS registration/onboarding | none reachable | No view or navigation | NOT IMPLEMENTED | N/A |
| Invitations/workspace selector | none reachable | No view or navigation | NOT IMPLEMENTED | N/A |
| Customer list/Customer 360/purchases | none | No component or reachable route | NOT IMPLEMENTED | N/A |

## Current identity

`index.html`, `Header.tsx`, `NovaLogo.tsx`, `CustomerHomeView.tsx`, and `CrmLoginView.tsx` hardcode NOVA Life Space/Property Explorer, NOVA official URL, project-oriented copy, Staff CRM, Ask Nova AI, and real-estate navigation. This is correct for a NOVA customer storefront but incorrectly serves as the whole shared application shell. `Header.tsx` also displays a Viyaan AI badge; this creates mixed branding rather than a configurable platform identity.

## Visual evidence

UNVERIFIED at runtime. The audit did not start the server because that could initialize the local database; conclusions above are source-trace evidence only. No screenshots were created.

## UX finding

There is no client-side route model for an unauthenticated SaaS visitor, an authenticated user with zero/one/multiple organizations, or an invited employee. `App.tsx` only gates CRM by `nova_auth_token` and preserves a legacy NOVA journey.

# Universal Data Intelligence Audit

## Implemented deterministically

`server/services/ingestion/` and `server/routes/ingestionApi.ts` implement content-type checking for CSV/XLS/XLSX, parsing, ten-category classification, canonical mapping, manual templates, normalization, validation tiers, profiling, duplicate candidates, SHA-256 duplicate upload detection, private storage, approval, retry/idempotency, and sanitized reports. The CRM-mounted `UniversalIngestionWorkspace.tsx` is connected to these APIs.

## Stage 4.2 additions in working tree

- `crossDatasetAnalyzer.ts`: compares normalized contact/property/project signals across workspace imports and persists suggestions in `dataset_relationships`.
- `orchestrator.ts`/types: inferred schema metadata and optional advisory AI header mapping.
- `ingestionRepository.ts`: promotion path for customers/purchases and source provenance.

## Material limitations

- The canonical field model is still strongly real-estate-oriented (27 canonical fields; categories include projects/properties/inventory). Unknown data is preserved but no generic entity-model UI exists.
- Relationship suggestions are heuristic; they do not prove relationships and must not auto-merge identities.
- Customer/purchase promotion has no user-facing review/results interface or customer API.
- AI header hints are optional, advisory, and depend on configured provider access; they are not independently tested here.

This is materially more than a basic Excel import, but it is not yet a finished cross-industry intelligence platform.

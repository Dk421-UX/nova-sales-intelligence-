# Scalability and cost assessment

## Evidence-based current assessment

The application has no measured load-test results, production traffic profile, SLOs or provider invoices in the repository. Exact capacity or cost claims would therefore be unsupported. The findings below derive from architecture: one Express process, synchronous `better-sqlite3`, startup full-table hydration, in-memory uploads and AI logs, and no queue/worker separation.

## Constraints and recommendations

| Area | Current limitation | Low-complexity production direction |
|---|---|---|
| Database | SQLite is local request-time store; each production instance hydrates full cloud data; no horizontal write coordination. | Managed PostgreSQL/Supabase as direct canonical DB; connection pooling; indexes after query measurement; backups/PITR. |
| Application | Statelessness is undermined by local DB/cache/files; full hydration creates cold-start delay. | Stateless API containers/serverless functions backed by PostgreSQL/storage; cache only derived safe data. |
| Imports | Buffers in app memory, synchronous preview/apply path, 15 MB service cap, no work queue. | Direct-to-private-storage upload, async job, bounded worker concurrency, progress/result records. |
| Documents/media | Local fallback duplicates files; public static route exposes paths. | Object storage as source; lifecycle rules, content-addressed versions, CDN only for approved public assets. |
| AI | On-demand provider calls; no token/tenant usage persistence, caching, budget enforcement or circuit-breaker. | Provider adapter, per-tenant quotas/budgets, request limits, evaluation sampling, graceful deterministic fallback. |
| Search | SQLite filters only; no tenant search/index plan. | Start PostgreSQL relational/full-text search; add vector/search infrastructure only on demonstrated retrieval needs. |
| Campaigns | No queue, consent model or delivery worker found. | Queue-backed provider adapter with consent, rate limits, templates, delivery receipts and audit. |
| Observability | Health/readiness endpoints exist; no metrics/tracing/alerts backend found. | Structured logs, metrics/traces, error reporting, synthetic checks, dashboards and restore alerts. |

## Suggested staged infrastructure

Development: local Postgres or isolated Supabase project, object-storage emulator/bucket, `.env.example` with no secrets, and a lightweight worker running beside the API. Production pilot: managed PostgreSQL with PITR, private S3-compatible storage/Supabase Storage, a managed API runtime, CDN/WAF, managed error monitoring, and an encrypted secrets manager. Add Redis only when job throughput, rate limiting or cache behavior exceeds what a database-backed queue can safely provide.

Cloudflare (or a comparable edge provider) can cheaply provide TLS, CDN, WAF/basic rate limits and public asset caching. It does not replace API authorization, RLS, malware scanning, database backups or AI provider controls.

## Cost controls

Costs scale with database compute/storage/backups, object storage/egress, worker CPU/OCR, AI input/output tokens, observability ingestion and messaging delivery. Meter all tenant-attributable operations before paid plans: storage bytes, document pages/OCR, imports, active members, API calls, AI tokens/model/provider and campaign sends. Set hard and soft budgets. Use async bulk extraction, deduplicate blobs/content hashes, retain source text only per policy, and cache deterministic reports when correctness permits.

## Capacity validation plan

Before an SLA, collect workload assumptions (organizations, users, catalog size, import/file size/type, documents/month, QPS, AI turns/day, recovery objectives). Load-test representative APIs/imports against an isolated environment; soak-test concurrent tenant isolation; benchmark PostgreSQL queries with actual query plans; exercise restore and worker failure/retry. Scale only when measured latency, saturation or queue age demands it.

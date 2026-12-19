# SaaS architecture design

## Recommended target

Adopt a tenant-aware modular monolith: one deployable API application, a React client, PostgreSQL as the transactional source of truth, object storage, and an independently scalable worker process. This is the smallest architecture that cleanly adds isolation, durable ingestion and AI workloads. Microservices are not justified by inspected code or known workload evidence.

```mermaid
flowchart TB
  U[Customer / member UI] --> Edge[CDN/WAF + application edge]
  Edge --> App[Modular API monolith]
  App --> Auth[Identity + membership + policy]
  App --> Core[Project / inventory / CRM modules]
  App --> Ingest[Ingestion orchestration]
  App --> Intel[Intelligence API]
  Core --> PG[(PostgreSQL + RLS)]
  Ingest --> Obj[Private object storage]
  Ingest --> Q[Queue]
  Q --> Worker[Parser/OCR/normalization workers]
  Worker --> PG
  Intel --> PG
  Intel --> Providers[LLM/OCR/provider adapters]
  App --> Obs[Logs, metrics, traces, audit]
```

## Tenant model and access control

Organizations are tenants; a person is a global user with one or more organization memberships. A request resolves an active organization from a verified workspace host/path or explicitly selected membership, never from an arbitrary body/query ID. The authorization sequence is: authenticate → resolve membership → evaluate action/resource policy → scope query/storage/job/AI context → audit material action.

Roles should become permission sets (for example owner, admin, sales, inventory editor, analyst, read-only, external customer) rather than global `ADMIN`/`CRM_STAFF`. Public customer access uses a separate project-publication policy and public tenant branding context; it must never reuse staff authorization.

## Data, storage and APIs

- PostgreSQL is canonical. Tenant-aware repositories must require `TenantContext`; no generic unscoped `findById` interfaces.
- Apply RLS to tenant data and test it with a non-service database role. Backend authorization supplies clearer errors/business policy; RLS protects against missed predicates.
- Store originals in private object storage under immutable keys such as `org/<uuid>/sources/<uuid>/...`; issue scoped, short-lived download URLs. Public layouts should use an explicit published asset record/CDN path, not a public bucket by default.
- Version APIs (`/v1`) and make tenant resolution external to resource IDs. Preserve legacy routes temporarily through an explicit NOVA compatibility resolver.
- Publish domain events/outbox records transactionally for audit, analytics, search indexing, notifications and usage metering.

## Universal ingestion and knowledge layer

1. Register source and private original file/API pull.
2. Queue parser/OCR/extraction job with content hash and idempotency key.
3. Persist candidate entities/attributes with confidence, validation errors and `evidence_records` pointing to page/sheet/cell/bounding box.
4. Use deterministic normalization/entity matching first; require review for low confidence or conflict.
5. Commit approved changes transactionally, create audit/outbox records and update data-quality state.

Excel logic is a starting adapter. CSV shares its tabular pipeline; PDF/Word/image require different extraction adapters. Do not treat LLM extraction as ground truth.

## Intelligence engine

Retain the current retrieval-grounding principle. Define provider interfaces for chat, embedding, OCR/extraction and evaluation; keep provider credentials/config per deployment and model selection policy per tenant. Build context only through tenant-scoped, policy-aware retrieval. Explanations must cite source/evidence IDs and timestamps; persist request metadata, model/version, prompt template version, token/provider usage, tool calls, outcome feedback and safety result. Keep deterministic analytics and entity resolution separate from LLM prose. No custom-model training is recommended until reliable labeled outcome data and an evaluation baseline exist.

## Background processing and observability

Use a database-backed queue initially or Redis-backed queue when long-running workload/concurrency needs it; choose after measured need. Workers handle imports, document processing, storage cleanup, campaign delivery and non-critical AI batch jobs. Enforce organization quotas/concurrency and idempotency. Add structured logs (tenant/user/request IDs), metrics, traces, alerting, audit retention and restore drills. Never place tenant data or full prompts in unrestricted logs.

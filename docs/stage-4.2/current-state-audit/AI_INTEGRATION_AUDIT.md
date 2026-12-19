# AI Integration Audit

## Observed implementation

- `server/routes/aiApi.ts`: rate-limited `/api/ai/ask`.
- Legacy mode: `aiService.ts`, `grokProvider.ts`, and tool definitions query SQLite-backed NOVA projects/properties.
- Provider configuration: Groq/xAI-compatible OpenAI-style endpoint via `GROQ_*`, `GROK_*`, or `XAI_*` environment variables in `server/config.ts`.
- Fallback: `GrokProvider.deterministicLocalEngine` provides verified NOVA property answers if no key/provider call fails.
- PostgreSQL mode: `/api/ai/ask` performs a tenant-scoped public catalog lookup but returns a simple generated count message; it does not invoke a grounded general LLM/RAG system.

## Evidence and limitations

`npm test` passed after the remote Groq hostname failed to resolve; the deterministic fallback was exercised. No external provider request was made deliberately by this audit. No token accounting, tenant-scoped document retrieval, evidence citations, or universal business-data assistant was verified. The AI layer remains primarily a NOVA property-discovery assistant.

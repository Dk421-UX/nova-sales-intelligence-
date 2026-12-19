# Stage 4.7 Handover — Evidence-Grounded Universal AI Business Intelligence Engine

**Branch:** `stage-2-foundation-stabilization`  
**Previous Verified Baseline:** `4446b09`  
**Date:** 2026-12-10

---

## 1. Executive Summary

Stage 4.7 implements a reusable, multi-tenant, evidence-grounded **AI Business Intelligence Engine** integrated into the existing **Viyaan AI — Universal Data Intelligence Platform**. The engine operates strictly read-only over authorized, organization-scoped business data (reusing Stages 4.1–4.6 repositories) and optional organization-uploaded knowledge documents, with deterministic verified calculations first, optional provider-independent LLM phrasing, prompt-injection defense, per-user private conversation history, and PostgreSQL Row-Level Security (`ENABLE` + `FORCE ROW LEVEL SECURITY`).

The existing NOVA public storefront `AskNovaAI` (`/api/ai/ask`) was preserved untouched.

---

## 2. Implemented Architecture

### A. Database Schema & RLS
- **PostgreSQL Migration:** `server/db/postgres/migrations/0011_stage47_ai_business_intelligence.sql`
  - `organization_ai_settings`
  - `ai_bi_conversations`
  - `ai_bi_messages`
  - `ai_knowledge_documents`
  - All 4 tables enforce `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, strict `organization_id` tenant isolation policies, and `SELECT, INSERT, UPDATE, DELETE` grants to restricted roles `nova_app` and `nova_worker`.
  - Historical migrations `0001`–`0010` were never modified.
- **SQLite Local Parity:** Migration `16` (`016_stage47_ai_business_intelligence`) added in `server/db/migrations.ts`.

### B. Provider-Independent AI Layer (`server/services/aiBi/providerLayer.ts`)
- Supported modes:
  - `deterministic_only` (default; zero external transmission)
  - `openai_compatible`
  - `ollama` (local OpenAI-compatible endpoint)
  - `lm_studio` (local OpenAI-compatible endpoint)
  - `groq`
- Secrets (`AI_BI_API_KEY`, `OPENAI_API_KEY`, `GROQ_API_KEY`) remain strictly server-side and are never returned to the browser.
- External models are **never called** unless `externalAiEnabled === true` and a non-deterministic provider is explicitly selected.
- Automatic graceful fallback to the verified deterministic summary on `AbortController` timeout, HTTP `429`, non-200 error, network unavailability, or malformed/empty JSON.

### C. Evidence-Grounded BI Orchestrator (`server/services/aiBi/orchestrator.ts`)
- **Zero arbitrary LLM SQL execution.** Every data lookup executes only allowlisted, tenant-scoped read-only operations:
  - `project_and_inventory_summary`
  - `customer_summary_and_segments`
  - `customer_retention_and_followups`
  - `opportunity_discovery_and_explanations`
  - `data_quality_and_duplicates`
  - `knowledge_document_retrieval`
- **Structured Grounded Answer Contract:**
  - `answer`, `answerType` (`VERIFIED_FACT`, `DERIVED_CALCULATION`, `INFERENCE`, `RECOMMENDATION`, `INSUFFICIENT_DATA`), `evidenceReferences`, `calculationExplanation`, `evidenceStrength` (`HIGH_VERIFIED`, `MODERATE_PARTIAL`, `LOW_LIMITED`, `INSUFFICIENT`), `limitations`, `suggestedNextAction`, `executedOperations`, `providerUsed`.
- **Prompt-Injection & Read-Only Safety Guards:**
  - Blocks system-prompt exfiltration (`SYSTEM_PROMPT_EXFIL`), arbitrary SQL/RLS bypass (`ARBITRARY_SQL_BLOCKED`), cross-tenant probing (`CROSS_TENANT_PROBE`), and unauthorized action triggers such as bulk WhatsApp/email/merges (`UNAUTHORIZED_ACTION_TRIGGER`).
  - Sanitizes uploaded company knowledge documents (`sanitizeUntrustedDocumentText`) to strip role-spoofing tags and directive-override attempts before chunking and retrieval.
- **Document Chunking & Retrieval (RAG):**
  - Deterministic overlapping text chunking (`chunkDocumentText`) and keyword-ranked passage retrieval (`rankRelevantChunks`) scoped strictly to `organization_id`, with version and stale-source tracking. No external vector database introduced.

### D. Repository & Authenticated REST API
- **Repository:** `server/repositories/aiBiRepository.ts` (dual PostgreSQL RLS + SQLite parity, private per-user conversation ownership `(organization_id, user_id)`, audit logging via `audit_logs` with `entity_type = 'CONFIG'`).
- **Router:** `server/routes/aiBiApi.ts` mounted at `/api/crm/ai-bi` and `/crm/ai-bi`:
  - `GET /config` (`org:read`), `PATCH /config` (`org:manage`)
  - `POST /ask` (`org:read`, rate-limited, Zod `.strict()`)
  - `GET /insights` (`org:read`)
  - `GET /conversations`, `GET /conversations/:conversationId`, `DELETE /conversations/:conversationId` (`org:read`, private to `user_id`)
  - `GET /documents` (`org:read`), `POST /documents` (`properties:write`), `DELETE /documents/:docId` (`properties:write`)

### E. Frontend Workspace (`src/components/CRM/AiBusinessIntelligenceWorkspace.tsx`)
- Integrated into `src/views/CrmDashboardView.tsx` as **Ask Your Business** (`AI_BI` tab + Overview Quick Action).
- API client methods added in `src/services/api.ts`.
- Uses plain business-friendly language (no internal technical jargon) across 5 responsive sub-views:
  1. **Ask Assistant** (quick business prompts, conversation stream, Answer Type & Evidence Strength badges, calculation explanation, supporting record citations, limitations, suggested next step).
  2. **Business Insights** (verified customer, inventory, opportunity, and record quality cards).
  3. **Knowledge Docs** (add/list/delete company policies, notes, and FAQs).
  4. **My History** (private per-user conversation list with open & delete).
  5. **Assistant Settings** (engine mode, explicit external-AI opt-in toggle, optional model & endpoint).

---

## 3. Verification Results (Executed & Observed)

| Verification Step | Command / Scope | Observed Result |
|---|---|---|
| Production Build | `npm run build` (`tsc && vite build`) | **PASSED** (0 TypeScript errors, 1,822 Vite modules built) |
| Full Automated Test Suite | `npm test` (`tests/runAllTests.ts`, Groups 0–23 incl. `tests/stage47AiBiTests.ts`) | **PASSED — 253 passed, 0 failed** (+22 new Stage 4.7 tests) |
| PostgreSQL Migration `0011` + Idempotency | `npm run postgres:migrate` (×2), `postgres:status`, `postgres:verify` on isolated `nova_stage34_test` | **PASSED** (`0001`–`0011` all `applied: true`, `checksumMatches: true`) |
| PostgreSQL Integration Suite | `npm run test:postgres` (Stages 3.4–4.7 incl. `tests/postgres/stage47PgTests.ts` under restricted `nova_app`) | **PASSED** (0 errors) |
| PostgreSQL RLS Penetration Suite | `npm run test:rls` | **PASSED** |
| Restricted Role Grants & DB Cleanliness | `psql` inspection on `nova-stage34-postgres-test` | **PASSED** (`nova_app` & `nova_worker` granted on all 4 tables; 0 leftover test rows) |
| Live Multi-Viewport Browser QA | Chrome DevTools (`360px`–`1440px`) | **BLOCKED (External Environment)** — Local Chrome remote debugging (`DevToolsActivePort`) is not enabled on this workstation. Not claimed as executed. |
| Live Cloud/Local LLM Provider Calls | Real OpenAI / Groq / Ollama / LM Studio endpoints | **NOT EXTERNALLY CONFIGURED** — Verified via deterministic mock `fetchImpl` unit tests (valid, invalid JSON, 429, timeout, unavailable, opt-out). |
| Production Supabase Deployment | Production database & storage | **NOT EXECUTED** (requires explicit production approval & credentials) |

---

## 4. Honest Completion Assessment

| Dimension | Completion | Status Distinction |
|---|---|---|
| **Backend (Orchestrator, Provider Layer, API)** | **95%** | Implemented & locally verified |
| **Frontend (Ask Your Business Workspace)** | **88%** | Implemented & build-verified; live multi-viewport Chrome QA pending |
| **Database (PostgreSQL `0011` + SQLite `016`)** | **100%** | Implemented & locally verified on PostgreSQL 16 + SQLite |
| **AI Provider Integration** | **90%** | Implemented & unit-tested with mocked providers; live external/local LLM endpoints not externally configured |
| **Evidence & Grounding Contract** | **95%** | Implemented & verified across structured data + RAG documents |
| **Security & Multi-Tenant RLS** | **96%** | Implemented & verified under restricted `nova_app`/`nova_worker` roles + prompt-injection/RBAC/privacy tests |
| **Testing** | **90%** | 253 automated tests + full PG/RLS suites passing; live browser E2E pending Chrome remote debugging |
| **Overall Stage 4.7** | **93%** | **Locally verified & ready for Phase 5 / live browser QA; NOT yet production-cutover verified** |

---

## 5. External Prerequisites for Production / Live LLM Use

1. **Optional External/Local LLM:** Configure server-side environment variables (`AI_BI_API_KEY` or `GROQ_API_KEY` / `OPENAI_API_KEY`, or run local Ollama/LM Studio) and enable `externalAiEnabled` in **Assistant Settings** only if polished LLM phrasing is desired over the built-in verified deterministic engine.
2. **Live Browser QA:** Enable Chrome remote debugging (`chrome://inspect/#remote-debugging`) to run automated multi-viewport browser QA across `360px`–`1440px`.
3. **Production Cutover:** Apply migrations `0001`–`0011` and execute Stage 3.8 controlled cutover only after production Supabase schema discovery and explicit operator approval.

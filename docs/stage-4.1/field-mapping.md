# Stage 4.1 — Intelligent Column Detection & Mapping Engine

**Implementations:**
- [`server/services/ingestion/canonicalSchema.ts`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/services/ingestion/canonicalSchema.ts)
- [`server/services/ingestion/mapper.ts`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/services/ingestion/mapper.ts)

---

## 1. Matching Resolution Priority

Every uploaded spreadsheet header is normalized (`normalizeHeader`: Unicode NFC, camelCase split, punctuation stripped, lowercased) while preserving the original header string verbatim:

1. **Manual Override (`MANUAL_OVERRIDE`, confidence `1.0`):** User-supplied map via UI dropdowns or `/reanalyze`.
2. **Saved Organization Template (`TEMPLATE`, confidence `0.98`):** Loaded from `ingestion_mapping_templates` strictly scoped to the authenticated organization.
3. **Deterministic Exact Synonym (`EXACT_SYNONYM`, confidence `>= 0.90`):** Exact normalized match against the 27-field synonym dictionary (e.g., `Client Name` / `Buyer Name` -> `customer_name`, `Mobile` / `Contact Number` -> `phone`, `Plot No` -> `property_number`, `Site Name` -> `project_name`, `Purchase Value` -> `purchase_amount`).
4. **Token Overlap + Value-Type Reinforcement (`TOKEN_MATCH`, confidence `0.40–0.89`):** Reinforced by inferred sample value type (email/phone/date/currency/number/boolean) and penalized if column values contradict sensitive format expectations.
5. **Unmapped (`unmapped`):** Surface clearly in UI so users can assign or intentionally leave excluded.

---

## 2. Ambiguity & AI Guardrails

- Ambiguous matches (top two candidate canonical fields within `0.10` score difference, or winning confidence `< 0.65`) set `hasAmbiguousMappings = true`.
- Missing required fields set `isValidMapping = false` and force `lifecycle_status = 'NEEDS_ATTENTION'`.
- LLM-based silent overrides are explicitly **not permitted**; all mapping decisions remain deterministic and auditable.

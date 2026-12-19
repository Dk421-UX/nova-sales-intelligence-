# Stage 4.2 — Universal Data Understanding & Cross-Dataset Discovery

**Implementation:** [`server/services/ingestion/crossDatasetAnalyzer.ts`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/services/ingestion/crossDatasetAnalyzer.ts)  
**Integration:** [`server/services/ingestion/orchestrator.ts`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/services/ingestion/orchestrator.ts) & [`server/routes/ingestionApi.ts`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/routes/ingestionApi.ts)

---

## Capabilities

- **Dynamic Column-Role Inference (`inferDynamicDatasetSchema`):** Classifies every column across unfamiliar datasets as `identifier`, `contact`, `date`, `measure`, `category`, `free_text`, or `empty` while explicitly flagging and preserving unmapped columns (`isUnknownToTemplate`).
- **Advisory AI Semantic Hints (`adviseSemanticMappings`):** Optional hint layer when `GROQ_API_KEY` is configured outside tests; never silently overrides mappings or invents business records.
- **Cross-Dataset Relationship Discovery (`discoverWorkspaceDatasetRelationships`):** Scans organization-scoped datasets to propose `CUSTOMER_TO_PURCHASE`, `CUSTOMER_TO_ENQUIRY`, `PURCHASE_TO_PROPERTY`, and `PROJECT_TO_INVENTORY` links with overlap counts, masked evidence examples, and confidence scores (`SUGGESTED` -> human `CONFIRMED` / `DISMISSED`).

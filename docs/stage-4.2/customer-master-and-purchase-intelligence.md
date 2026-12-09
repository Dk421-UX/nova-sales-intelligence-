# Stage 4.2 — Customer Master & Purchase Intelligence

**Repository & API:** [`server/repositories/customerRepository.ts`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/repositories/customerRepository.ts), [`server/routes/customerApi.ts`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/routes/customerApi.ts)  
**Ingestion Promotion:** [`server/repositories/ingestionRepository.ts`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/server/repositories/ingestionRepository.ts)  
**UI:** [`src/components/CRM/CustomerMasterWorkspace.tsx`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer%20project/src/components/CRM/CustomerMasterWorkspace.tsx)

---

## Key Guarantees

- Approved `CUSTOMERS`, `CUSTOMER_CONTACTS`, and `PURCHASE_RECORDS` imports automatically promote into normalized `customers`, `customer_contacts`, `customer_purchases`, and `source_provenance` rows (while retaining `ingestion_records` lineage).
- **Zero Unsafe Auto-Merging:** Promotion is idempotent strictly within `(organization_id, source_import_id, source_row_index)`. Distinct customer rows sharing a phone or name are preserved separately with duplicate candidates exposed for Stage 4.3 human-approved entity resolution.
- **Separation of Transaction vs Ownership:** Unverified historical purchase records never alter live `properties.status` availability or infer legal ownership.
- **Customer 360 View:** Displays normalized & raw contact methods, verification statuses, purchase ledger, linked projects/properties, and traceable source provenance records.

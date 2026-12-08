# Stage 4.1 — Data Normalization & Validation Rules

**Implementations:**
- [`server/services/ingestion/normalizer.ts`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer project/server/services/ingestion/normalizer.ts)
- [`server/services/ingestion/profilerAndValidator.ts`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer project/server/services/ingestion/profilerAndValidator.ts)
- [`server/services/ingestion/duplicateDetector.ts`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot%20viewer project/server/services/ingestion/duplicateDetector.ts)

---

## 1. Normalization Rules (Raw Always Preserved Separately)

- **Null / Empty Semantics:** Empty strings and placeholders (`NA`, `N/A`, `null`, `none`, `nil`, `-`, `--`, `TBD`) return `{ normalized: null, status: 'EMPTY' }`; missing values are **never** silently turned into `0`, `false`, or `""`.
- **Phone (`normalizePhoneField`):** Strips formatting, requires 7–15 digits, normalizes 10-digit Indian mobiles (`[6-9]...`) and `0`-prefixed 11-digit mobiles to `+91XXXXXXXXXX`, international numbers to `+<digits>`, rejects alpha noise.
- **Email (`normalizeEmailField`):** Trims, lowercases, validates RFC structure.
- **Currency (`normalizeCurrencyField`):** Parses `₹`, `$`, `Rs.`, `INR`, Indian/international commas, `L`/`Lakh`/`Lakhs` (`×100,000`), `Cr`/`Crore`/`Crores` (`×10,000,000`), and `k` (`×1,000`); rejects negative numbers.
- **Date (`normalizeDateField`):** Parses Excel serial numbers, ISO `YYYY-MM-DD`, `DD/MM/YYYY` / `DD-MM-YYYY`, unambiguous `MM/DD/YYYY` with `FORMAT_WARNING_...`, and named months (`12 Jan 2026`); rejects non-existent calendar dates.
- **Formula Injection Neutralization:** `neutralizeFormulaInjection` and `escapeCsvCell` protect parsed text and CSV exports against `=`, `+`, `-`, `@`, `\t`, `\r` formula execution.

---

## 2. Row Classification & Issue Reporting

Every non-empty row is classified deterministically into `VALID`, `WARNING`, `INVALID`, or `NEEDS_REVIEW`, with every `ValidationIssue` recording:
- `rowIndex` (1-based spreadsheet row)
- `sourceColumn` & `canonicalField`
- `maskedValue` (`maskSensitiveValue`: masks emails/phones before storage or display)
- `severity` (`ERROR | WARNING | REVIEW`), deterministic `code`, human-readable `message`, and optional `suggestedCorrection`.

---

## 3. Duplicate Candidate Classification (No Unsafe Auto-Merging)

- Signals hashed via SHA-256 (`hashDuplicateSignal`) for normalized `phone`, `email`, `customer_code`, `buyer_project_unit`, and `property_unit`, plus live lookup against organization `properties`, `projects`, and prior `ingestion_records`.
- Classified as `EXACT_DUPLICATE`, `PROBABLE_DUPLICATE`, `POSSIBLE_MATCH`, or `NO_MATCH`. Stage 4.1 intentionally exposes candidates for review and skips exact-duplicate customer/purchase inserts rather than auto-merging Stage 4.3 identities.

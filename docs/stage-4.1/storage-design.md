# Stage 4.1 — Durable Private Tenant Object Storage Architecture

**Implementation:** [`server/services/storage/objectStorage.ts`](file:///c:/Users/acer/OneDrive%20-%20ELCOT/Desktop/nova%20plot viewer project/server/services/storage/objectStorage.ts)

---

## 1. Storage Security Controls

- **Private Bucket Only:** Uses Supabase Storage private bucket `tenant-imports` (`public: false`, `fileSizeLimit: 15MB`, strict spreadsheet/CSV MIME allowlist) in production/cloud environments when Supabase is configured.
- **Tenant-Scoped Object Path Hierarchy:**
  ```text
  org/{organizationId}/imports/{importId}/source/{sanitizedFilename}
  ```
- **Path & Cross-Tenant Guards (`assertStorageKeyBelongsToOrganization`):**
  - Blocks `..`, `.`, `\0`, leading slashes, and non-matching organization prefixes before ANY read, write, signed-URL generation, or deletion occurs.
- **Local Development & Test Isolation:**
  - When `NODE_ENV=test` or Supabase is not configured, stores encrypted-permission-restricted files (`0600`) under `private_object_storage/` **outside** both `uploads/` and `public/` so Express static routes can never expose private source files over HTTP.
  - Signed URLs (`createSignedImportDownloadUrl`) cap TTL to `15..300` seconds (default `60s`) via server-side Supabase Admin client; zero service-role credentials are ever sent to frontend clients.
- **Integrity & Idempotency:** Computes and persists `SHA-256` digest + byte length in `imports.source_sha256` and `imports.source_size_bytes`.

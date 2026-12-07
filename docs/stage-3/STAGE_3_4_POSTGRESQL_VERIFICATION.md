# Stage 3.4 PostgreSQL verification

| Check | Status | Evidence |
|---|---|---|
| Explicit opt-in configuration | Passed by inspection | Pool throws unless `POSTGRES_ENABLED=true` and `DATABASE_URL` is set; application startup does not import/use pool. |
| Pool acquire/release/health code | Passed by inspection/build | `pool.ts` uses `pg.Pool`, `connect`, `release`, `end`, timeout configuration and safe error summaries. |
| Transaction implementation | Passed by inspection/build | `transaction.ts` begins, commits, rolls back and releases in `finally`; only `40001`/`40P01` retries. |
| Migration implementation | Passed by inspection/build | Ordered filenames, SHA-256 checksums, tracking table, advisory lock and per-file transaction are present. |
| `npm run build` | Passed | Executed 2026-12-07: TypeScript and Vite build completed; existing Vite >500 kB chunk warning remains. |
| `npm test` | Passed | Executed 2026-12-07: 86 passed, 0 failed; existing AI remote DNS failure fell back to deterministic logic. |
| `npm run test:postgres` | Skipped | No `POSTGRES_ENABLED=true` plus isolated `POSTGRES_TEST_DATABASE_URL`; no database contacted. |
| Docker PostgreSQL | Blocked | Docker CLI exists, but Docker daemon endpoint was unavailable. |
| `psql` / local service | Not verified | `psql` unavailable; service inspection lacked permissions. |

When an isolated test database is available, the test harness will exercise health, migration first/second execution, checksums, temporary migration failure, read-only isolation, commit, rollback and pool close. Concurrent runner behavior and retry injection are not yet genuinely executed tests.

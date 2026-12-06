# Regression test report

After implementation, `npm run build` passed. `npm test` passed with **86 passed, 0 failed** using an isolated temporary SQLite database. The original 81 assertions cover projects, property inventory, drafts/publish, Excel preview/apply/validation, layouts, public filtering and deterministic AI fallback.

Five new assertions cover explicit test JWT configuration, valid HS256 token acceptance, expired token rejection, malformed token rejection and rate-limit 429 behavior. The offline AI provider DNS failure remained non-fatal because the established deterministic fallback was exercised successfully.

HTTP integration tests for CORS headers, multipart magic-byte inspection and distributed rate limiting remain needed before an internet-facing production launch.

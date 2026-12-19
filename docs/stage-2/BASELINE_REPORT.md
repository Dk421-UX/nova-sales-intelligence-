# Stage 2 baseline report

Date: 2026-12-06. Working tree initially contained the Stage 1 `docs/` additions; they were preserved.

## Commands executed before changes

- `npm run build` — passed. TypeScript completed and Vite produced the client bundle.
- `npm test` — passed: 81 assertions, 0 failures, using an isolated temporary SQLite database.

## Baseline warning/limitations

Vite reported a generated JavaScript chunk above 500 kB. This is a performance concern, not a build failure. The AI regression attempted its configured remote provider, DNS resolution failed in this environment, and the existing deterministic fallback passed its assertion. No dependencies were installed, upgraded, removed or scanned. The custom suite is primarily service-level and did not exercise all HTTP middleware boundaries.

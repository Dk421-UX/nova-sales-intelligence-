# PostgreSQL setup

## Modes

- Existing development/test application: leave `POSTGRES_ENABLED=false`; SQLite behavior is unchanged.
- PostgreSQL integration test: use a disposable local database only, set `POSTGRES_ENABLED=true`, `DATABASE_URL`, and the identical `POSTGRES_TEST_DATABASE_URL`, then run `npm run test:postgres`.
- Future production: configuration is intentionally disabled pending production discovery, canonical baseline review and cutover approval.

## Variables

`DATABASE_URL`, `DATABASE_POOL_MAX`, `DATABASE_CONNECTION_TIMEOUT`, `DATABASE_IDLE_TIMEOUT`, `DATABASE_STATEMENT_TIMEOUT`, and `DATABASE_SSL` are documented in environment examples. Conservative defaults apply only when PostgreSQL is explicitly enabled. Pool sizing must be chosen from actual provider connection limits and deployment replica counts; no production value is prescribed here.

## Commands

Use an operator/migration credential only on the intended isolated database: `npm run postgres:status`, `npm run postgres:verify`, then `npm run postgres:migrate`. Application startup does not call these commands or initialize the pool. Do not put credentials in source, logs or browser configuration.

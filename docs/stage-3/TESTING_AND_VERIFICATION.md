# Testing and verification

Commands executed after implementation: `npm run build`, `npm test`, and `npm run test:postgres`.

The PostgreSQL test intentionally performs no connection unless both `POSTGRES_ENABLED=true` and `POSTGRES_TEST_DATABASE_URL` are present, and it requires that test URL exactly equals `DATABASE_URL`. It refuses a non-test-named database, and refuses remote targets unless `POSTGRES_TEST_ALLOW_REMOTE=true` explicitly approves a disposable remote environment. When configured against an isolated disposable database it verifies health, pool lifecycle, migration execution/tracking/checksum verification, read-only isolation, temporary-table commit/rollback, and a failing temporary migration that must not be tracked. These integration checks could not run in this environment because neither a test URL nor a running Docker daemon was available.

SQLite regression remains the existing `npm test` suite. PostgreSQL RLS tests cannot pass until real roles/policies and tenant schema exist; they are a Stage 3.4+ gate, not implemented functionality.

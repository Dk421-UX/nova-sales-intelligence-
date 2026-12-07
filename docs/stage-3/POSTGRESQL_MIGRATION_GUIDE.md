# PostgreSQL migration guide

Migrations live in `server/db/postgres/migrations` and must follow `NNNN_description.sql`, with lower-case words separated by underscores. The runner orders filenames lexically, calculates a SHA-256 checksum, and stores it in `app_schema_migrations`.

Use `npm run postgres:status` to inspect tracked versions, `npm run postgres:verify` to detect changed historical files, and `npm run postgres:migrate` to apply pending migrations. The runner takes a PostgreSQL advisory lock and wraps each migration plus tracking insert in a transaction. A failed migration rolls back its transaction and is not recorded as applied.

Never edit an applied migration. Create a new corrective migration. The current `0001` migration is infrastructure-only and deliberately is not a production schema baseline. Production discovery and a reviewed canonical baseline are prerequisites to any domain migration. The runner has no automated rollback facility: migrations must be designed as additive/forward-compatible and restoration relies on tested backup procedures.

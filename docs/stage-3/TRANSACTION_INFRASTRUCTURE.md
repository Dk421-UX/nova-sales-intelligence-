# Transaction infrastructure

`withPostgresTransaction` acquires one pooled client, begins with configurable `READ COMMITTED`, `REPEATABLE READ` or `SERIALIZABLE` isolation and optional read-only mode, invokes transaction-bound operations, commits on success, rolls back on error, and releases in `finally`. Only `40001` serialization and `40P01` deadlock errors are eligible for bounded explicit retries.

`withTenantTransaction` is an extension point, not tenant authorization. It accepts only server-constructed context and applies transaction-local settings through `set_config(..., true)`; HTTP handlers must not forward client-controlled organization IDs to it. Future middleware/repositories/RLS remain Stage 3.4 work.

The caller must not perform storage, network, LLM, parsing or long-running work inside these callbacks. Pool close is available for explicit graceful process shutdown once the future production composition root owns the pool.

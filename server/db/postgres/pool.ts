import { Pool, type PoolClient } from 'pg';
import { config } from '../../config.ts';

let pool: Pool | null = null;
let shuttingDown = false;
let shutdownHandlersInstalled = false;
function safeError(label: string, error: unknown) { console.error(`[Postgres] ${label}`, { message: error instanceof Error ? error.message : 'unknown error' }); }
export function isPostgresEnabled() { return config.postgres.enabled; }
export function getPostgresPool(): Pool {
  if (!config.postgres.enabled) throw new Error('PostgreSQL is disabled. Set POSTGRES_ENABLED=true explicitly.');
  if (!config.postgres.databaseUrl) throw new Error('DATABASE_URL is required when PostgreSQL is enabled.');
  if (!pool) {
    pool = new Pool({ connectionString: config.postgres.databaseUrl, max: config.postgres.poolMax, connectionTimeoutMillis: config.postgres.connectionTimeoutMs, idleTimeoutMillis: config.postgres.idleTimeoutMs, statement_timeout: config.postgres.statementTimeoutMs, ssl: config.postgres.ssl ? { rejectUnauthorized: true } : undefined });
    pool.on('error', error => safeError('idle client error', error));
  }
  return pool;
}
export async function acquirePostgresClient(): Promise<PoolClient> { if (shuttingDown) throw new Error('PostgreSQL pool is shutting down.'); return getPostgresPool().connect(); }
export async function closePostgresPool(): Promise<void> { shuttingDown = true; if (pool) { const current = pool; pool = null; await current.end(); } }
export function installPostgresShutdownHandlers() {
  if (shutdownHandlersInstalled) return;
  shutdownHandlersInstalled = true;
  const close = () => { closePostgresPool().catch(error => safeError('shutdown failure', error)); };
  process.once('SIGTERM', close); process.once('SIGINT', close);
}
export function postgresPoolStats() { return pool ? { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount } : { total: 0, idle: 0, waiting: 0 }; }
export function resetPostgresPoolForTests() { pool = null; shuttingDown = false; shutdownHandlersInstalled = false; }

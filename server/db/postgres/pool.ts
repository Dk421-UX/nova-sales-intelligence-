import { Pool, type PoolClient } from 'pg';
import { config } from '../../config.ts';

let pool: Pool | null = null;
let migrationPool: Pool | null = null;
let shuttingDown = false;
let shutdownHandlersInstalled = false;

export interface DatabaseRoleStatus {
  roleName: string;
  isSuperuser: boolean;
  bypassRls: boolean;
  isRestricted: boolean;
}

function safeError(label: string, error: unknown) {
  console.error(`[Postgres] ${label}`, { message: error instanceof Error ? error.message : 'unknown error' });
}

export function isPostgresEnabled() {
  return process.env.POSTGRES_ENABLED === 'true' || config.postgres.enabled;
}

function resolveAppConnectionString(): string {
  return process.env.DATABASE_APP_URL || config.postgres.appDatabaseUrl || process.env.DATABASE_URL || config.postgres.databaseUrl;
}

function resolveMigrationConnectionString(): string {
  return process.env.DATABASE_URL || config.postgres.databaseUrl;
}

function buildPool(connectionString: string): Pool {
  const created = new Pool({
    connectionString,
    max: config.postgres.poolMax,
    connectionTimeoutMillis: config.postgres.connectionTimeoutMs,
    idleTimeoutMillis: config.postgres.idleTimeoutMs,
    statement_timeout: config.postgres.statementTimeoutMs,
    ssl: config.postgres.ssl ? { rejectUnauthorized: true } : undefined,
  });
  created.on('error', error => safeError('idle client error', error));
  return created;
}

export function getPostgresPool(): Pool {
  if (!isPostgresEnabled()) throw new Error('PostgreSQL is disabled. Set POSTGRES_ENABLED=true explicitly.');
  const connectionString = resolveAppConnectionString();
  if (!connectionString) throw new Error('DATABASE_URL or DATABASE_APP_URL is required when PostgreSQL is enabled.');
  if (!pool) {
    pool = buildPool(connectionString);
  }
  return pool;
}

export function getMigrationPool(): Pool {
  if (!isPostgresEnabled()) throw new Error('PostgreSQL is disabled. Set POSTGRES_ENABLED=true explicitly.');
  const connectionString = resolveMigrationConnectionString();
  if (!connectionString) throw new Error('DATABASE_URL is required for PostgreSQL migrations.');
  if (!migrationPool) {
    migrationPool = buildPool(connectionString);
  }
  return migrationPool;
}

export async function acquirePostgresClient(): Promise<PoolClient> {
  if (shuttingDown) throw new Error('PostgreSQL pool is shutting down.');
  return getPostgresPool().connect();
}

export async function acquireMigrationClient(): Promise<PoolClient> {
  if (shuttingDown) throw new Error('PostgreSQL pool is shutting down.');
  return getMigrationPool().connect();
}

export async function verifyApplicationDatabaseRole(): Promise<DatabaseRoleStatus> {
  const client = await acquirePostgresClient();
  try {
    const res = await client.query<{ role_name: string; is_superuser: boolean; bypass_rls: boolean }>(
      `SELECT current_user AS role_name, r.rolsuper AS is_superuser, r.rolbypassrls AS bypass_rls
       FROM pg_roles r
       WHERE r.rolname = current_user`
    );
    const row = res.rows[0];
    if (!row) throw new Error('Failed to inspect current PostgreSQL database role.');
    return {
      roleName: row.role_name,
      isSuperuser: Boolean(row.is_superuser),
      bypassRls: Boolean(row.bypass_rls),
      isRestricted: !row.is_superuser && !row.bypass_rls,
    };
  } finally {
    client.release();
  }
}

export async function assertRestrictedApplicationRole(): Promise<DatabaseRoleStatus> {
  const status = await verifyApplicationDatabaseRole();
  if (!status.isRestricted) {
    throw new Error(
      `Refusing privileged PostgreSQL application role '${status.roleName}' (superuser=${status.isSuperuser}, bypassrls=${status.bypassRls}). Connect using a restricted NOBYPASSRLS role.`
    );
  }
  return status;
}

export async function closePostgresPool(): Promise<void> {
  shuttingDown = true;
  if (pool) {
    const current = pool;
    pool = null;
    await current.end();
  }
  if (migrationPool) {
    const currentMigration = migrationPool;
    migrationPool = null;
    await currentMigration.end();
  }
}

export function installPostgresShutdownHandlers() {
  if (shutdownHandlersInstalled) return;
  shutdownHandlersInstalled = true;
  const close = () => {
    closePostgresPool().catch(error => safeError('shutdown failure', error));
  };
  process.once('SIGTERM', close);
  process.once('SIGINT', close);
}

export function postgresPoolStats() {
  return pool ? { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount } : { total: 0, idle: 0, waiting: 0 };
}

export async function resetPostgresPoolForTests() {
  if (pool) {
    const current = pool;
    pool = null;
    await current.end();
  }
  if (migrationPool) {
    const currentMigration = migrationPool;
    migrationPool = null;
    await currentMigration.end();
  }
  shuttingDown = false;
  shutdownHandlersInstalled = false;
}

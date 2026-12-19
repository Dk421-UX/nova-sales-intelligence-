import {
  acquirePostgresClient,
  classifyPostgresError,
  isPostgresEnabled,
  isRestrictedRoleEnforced,
  postgresPoolStats,
  validateConfiguredAppConnection,
  verifyApplicationDatabaseRole,
  type PostgresDiagnosticCode,
} from './pool.ts';

export interface PostgresHealthResult {
  configured: boolean;
  healthy: boolean;
  reason?: string;
  latencyMs?: number;
  pool?: { total: number; idle: number; waiting: number };
  role?: { roleName: string; isRestricted: boolean };
  diagnosticCode?: PostgresDiagnosticCode;
  error?: string;
  hint?: string;
  target?: {
    sourceEnvVar: string;
    host: string | null;
    port: number | null;
    database: string | null;
    username: string | null;
    sslEnabled: boolean;
  };
}

const HEALTHY_CACHE_TTL_MS = 5000;
const UNHEALTHY_CACHE_TTL_MS = 1500;
const FAILURE_LOG_THROTTLE_MS = 15000;

let cachedHealth: { result: PostgresHealthResult; expiresAt: number } | null = null;
let lastFailureLogAt = 0;

export function resetPostgresHealthCacheForTests() {
  cachedHealth = null;
  lastFailureLogAt = 0;
}

function logHealthFailureThrottled(result: PostgresHealthResult) {
  const now = Date.now();
  if (now - lastFailureLogAt < FAILURE_LOG_THROTTLE_MS) return;
  lastFailureLogAt = now;
  console.error('[Postgres Health] Database unavailable', {
    diagnosticCode: result.diagnosticCode || 'DATABASE_ERROR',
    error: result.error,
    hint: result.hint,
    target: result.target,
    pool: result.pool,
    latencyMs: result.latencyMs,
  });
}

export async function getPostgresHealth(options?: { bypassCache?: boolean }): Promise<PostgresHealthResult> {
  if (!isPostgresEnabled()) {
    return {
      configured: false,
      healthy: false,
      diagnosticCode: 'POSTGRES_DISABLED',
      reason: 'PostgreSQL is not explicitly enabled.',
    };
  }

  const bypassCache = Boolean(options?.bypassCache);
  const now = Date.now();
  if (!bypassCache && cachedHealth && cachedHealth.expiresAt > now) {
    return cachedHealth.result;
  }

  const validation = validateConfiguredAppConnection();
  const safeTarget = {
    sourceEnvVar: validation.metadata.sourceEnvVar,
    host: validation.metadata.host,
    port: validation.metadata.port,
    database: validation.metadata.database,
    username: validation.metadata.username,
    sslEnabled: validation.metadata.sslEnabled,
  };

  if (!validation.valid) {
    const invalidResult: PostgresHealthResult = {
      configured: true,
      healthy: false,
      latencyMs: 0,
      pool: postgresPoolStats(),
      diagnosticCode: validation.code || 'INVALID_CONNECTION_URL',
      error: validation.error || 'PostgreSQL connection configuration is invalid.',
      hint: validation.hint,
      target: safeTarget,
    };
    cachedHealth = { result: invalidResult, expiresAt: Date.now() + UNHEALTHY_CACHE_TTL_MS };
    logHealthFailureThrottled(invalidResult);
    return invalidResult;
  }

  const started = Date.now();
  let client;
  try {
    // Acquire ONE client and reuse it for both connectivity & restricted-role verification
    // to prevent double-client pool starvation under concurrent requests.
    client = await acquirePostgresClient();
    const roleStatus = await verifyApplicationDatabaseRole(client);
    const enforceRestricted = isRestrictedRoleEnforced();

    if (enforceRestricted && !roleStatus.isRestricted) {
      const roleErrorResult: PostgresHealthResult = {
        configured: true,
        healthy: false,
        latencyMs: Date.now() - started,
        pool: postgresPoolStats(),
        role: { roleName: roleStatus.roleName, isRestricted: roleStatus.isRestricted },
        diagnosticCode: 'ROLE_VIOLATION',
        error: `Connected PostgreSQL role '${roleStatus.roleName}' violates restricted NOBYPASSRLS requirement.`,
        hint: 'Connect with a restricted NOBYPASSRLS role (nova_app / nova_worker).',
        target: safeTarget,
      };
      cachedHealth = { result: roleErrorResult, expiresAt: Date.now() + UNHEALTHY_CACHE_TTL_MS };
      logHealthFailureThrottled(roleErrorResult);
      return roleErrorResult;
    }

    const okResult: PostgresHealthResult = {
      configured: true,
      healthy: true,
      latencyMs: Date.now() - started,
      pool: postgresPoolStats(),
      role: { roleName: roleStatus.roleName, isRestricted: roleStatus.isRestricted },
      target: safeTarget,
    };
    cachedHealth = { result: okResult, expiresAt: Date.now() + HEALTHY_CACHE_TTL_MS };
    return okResult;
  } catch (error) {
    const classified = classifyPostgresError(error);
    const failResult: PostgresHealthResult = {
      configured: true,
      healthy: false,
      latencyMs: Date.now() - started,
      pool: postgresPoolStats(),
      diagnosticCode: classified.code,
      error: classified.message,
      hint: classified.hint,
      target: safeTarget,
    };
    cachedHealth = { result: failResult, expiresAt: Date.now() + UNHEALTHY_CACHE_TTL_MS };
    logHealthFailureThrottled(failResult);
    return failResult;
  } finally {
    client?.release();
  }
}

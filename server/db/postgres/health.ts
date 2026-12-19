import { acquirePostgresClient, isPostgresEnabled, postgresPoolStats, verifyApplicationDatabaseRole } from './pool.ts';
import { config } from '../../config.ts';

export async function getPostgresHealth() {
  if (!isPostgresEnabled()) return { configured: false, healthy: false, reason: 'PostgreSQL is not explicitly enabled.' };
  const started = Date.now();
  let client;
  try {
    client = await acquirePostgresClient();
    await client.query('SELECT 1');
    const roleStatus = await verifyApplicationDatabaseRole();
    const enforceRestricted = process.env.POSTGRES_ENFORCE_RESTRICTED_ROLE === 'true' || config.postgres.enforceRestrictedRole;
    if (enforceRestricted && !roleStatus.isRestricted) {
      return {
        configured: true,
        healthy: false,
        latencyMs: Date.now() - started,
        pool: postgresPoolStats(),
        role: { roleName: roleStatus.roleName, isRestricted: roleStatus.isRestricted },
        error: `Connected PostgreSQL role '${roleStatus.roleName}' violates restricted NOBYPASSRLS requirement.`,
      };
    }
    return {
      configured: true,
      healthy: true,
      latencyMs: Date.now() - started,
      pool: postgresPoolStats(),
      role: { roleName: roleStatus.roleName, isRestricted: roleStatus.isRestricted },
    };
  } catch (error) {
    return {
      configured: true,
      healthy: false,
      latencyMs: Date.now() - started,
      pool: postgresPoolStats(),
      error: error instanceof Error ? error.message : 'Connection failed',
    };
  } finally {
    client?.release();
  }
}

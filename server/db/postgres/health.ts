import { acquirePostgresClient, isPostgresEnabled, postgresPoolStats } from './pool.ts';
export async function getPostgresHealth() {
  if (!isPostgresEnabled()) return { configured: false, healthy: false, reason: 'PostgreSQL is not explicitly enabled.' };
  const started = Date.now(); let client;
  try { client = await acquirePostgresClient(); await client.query('SELECT 1'); return { configured: true, healthy: true, latencyMs: Date.now() - started, pool: postgresPoolStats() }; }
  catch (error) { return { configured: true, healthy: false, latencyMs: Date.now() - started, pool: postgresPoolStats(), error: error instanceof Error ? error.message : 'Connection failed' }; }
  finally { client?.release(); }
}

import type { QueryResultRow } from 'pg';
import { acquirePostgresClient } from './pool.ts';
import type { DbExecutor, TransactionCallback, TransactionOptions } from './types.ts';
const retryableCodes = new Set(['40001', '40P01']);
function quoteSetting(value: string) { return value.replace(/'/g, "''"); }
async function setLocalContext(executor: DbExecutor, context?: TransactionOptions['tenantContext']) {
  if (!context) return;
  for (const [key, value] of Object.entries(context)) if (value) await executor.query(`SELECT set_config($1, $2, true)`, [`app.${key.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`)}`, value]);
}
export async function withPostgresTransaction<T>(options: TransactionOptions, callback: TransactionCallback<T>): Promise<T> {
  const attempts = Math.max(1, (options.retryAttempts || 0) + 1);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const client = await acquirePostgresClient(); let started = false;
    try {
      const isolation = options.isolationLevel || 'READ COMMITTED';
      await client.query(`BEGIN ISOLATION LEVEL ${isolation}${options.readOnly ? ' READ ONLY' : ''}`); started = true;
      const executor: DbExecutor = { query: <R extends QueryResultRow = any>(text: string, values?: readonly unknown[]) => client.query<R>(text, values as any) };
      await setLocalContext(executor, options.tenantContext);
      const result = await callback(Object.assign(executor, { client }));
      await client.query('COMMIT'); return result;
    } catch (error: any) {
      if (started) { try { await client.query('ROLLBACK'); } catch (rollbackError) { console.error('[Postgres] rollback failure', { message: rollbackError instanceof Error ? rollbackError.message : 'unknown error' }); } }
      if (retryableCodes.has(error?.code) && attempt < attempts) continue;
      throw error;
    } finally { client.release(); }
  }
  throw new Error('PostgreSQL transaction retry loop exhausted.');
}
export function withTenantTransaction<T>(context: Required<Pick<NonNullable<TransactionOptions['tenantContext']>, 'organizationId'>>, callback: TransactionCallback<T>, options: Omit<TransactionOptions, 'tenantContext'> = {}) { return withPostgresTransaction({ ...options, tenantContext: context }, callback); }

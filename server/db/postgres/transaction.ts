import crypto from 'crypto';
import type { QueryResultRow } from 'pg';
import { acquirePostgresClient } from './pool.ts';
import type { DbExecutor, TenantTransactionContext, TransactionCallback, TransactionOptions } from './types.ts';

const retryableCodes = new Set(['40001', '40P01']);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function normalizeValidatedUuid(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || !UUID_REGEX.test(value.trim())) {
    throw new Error(`Invalid tenant transaction context: ${fieldName} must be a valid UUID.`);
  }
  return value.trim().toLowerCase();
}

function validateTenantContext(context: TenantTransactionContext, requireStaffIds = false) {
  if (!context || typeof context !== 'object') {
    throw new Error('Tenant transaction context is required.');
  }
  const organizationId = normalizeValidatedUuid(context.organizationId, 'organizationId');
  const source = context.source;
  if (source !== undefined && !['staff', 'public', 'system'].includes(source)) {
    throw new Error('Invalid tenant transaction context: unsupported source.');
  }

  const mustRequireMemberIds = requireStaffIds || source === 'staff';
  if (mustRequireMemberIds) {
    if (!context.userId || !context.membershipId) {
      throw new Error('Incomplete staff TenantContext: userId and membershipId are required.');
    }
  }

  const userId = context.userId !== undefined ? normalizeValidatedUuid(context.userId, 'userId') : undefined;
  const membershipId = context.membershipId !== undefined ? normalizeValidatedUuid(context.membershipId, 'membershipId') : undefined;
  const requestId = context.requestId !== undefined
    ? normalizeValidatedUuid(context.requestId, 'requestId')
    : crypto.randomUUID();
  const tenantMode = source || 'staff';

  return { organizationId, userId, membershipId, requestId, tenantMode };
}

export async function setLocalContext(executor: DbExecutor, context?: TenantTransactionContext, requireStaffIds = false) {
  if (!context) return;
  const validated = validateTenantContext(context, requireStaffIds);
  const settings: Array<[string, string]> = [
    ['app.organization_id', validated.organizationId],
    ['app.current_organization_id', validated.organizationId],
    ['app.tenant_mode', validated.tenantMode],
    ['app.request_id', validated.requestId],
  ];
  if (validated.userId) settings.push(['app.user_id', validated.userId]);
  if (validated.membershipId) settings.push(['app.membership_id', validated.membershipId]);

  // Apply all transaction-local RLS GUCs in ONE single round-trip query instead of N sequential queries
  const values: string[] = [];
  const exprs = settings.map(([settingName, settingValue]) => {
    values.push(settingName, settingValue);
    const nameIdx = values.length - 1;
    const valIdx = values.length;
    return `set_config($${nameIdx}, $${valIdx}, true)`;
  });
  await executor.query(`SELECT ${exprs.join(', ')}`, values);
}

export async function withPostgresTransaction<T>(options: TransactionOptions, callback: TransactionCallback<T>): Promise<T> {
  if (options.tenantContext !== undefined) {
    validateTenantContext(options.tenantContext);
  }
  const attempts = Math.max(1, (options.retryAttempts || 0) + 1);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const client = await acquirePostgresClient();
    let started = false;
    let queryChain: Promise<unknown> = Promise.resolve();
    try {
      const isolation = options.isolationLevel || 'READ COMMITTED';
      await client.query(`BEGIN ISOLATION LEVEL ${isolation}${options.readOnly ? ' READ ONLY' : ''}`);
      started = true;
      // node-postgres PoolClient is strictly single-stream; serialize concurrent executor.query()
      // calls on the same client in FIFO order to eliminate pg's
      // "Calling client.query() when the client is already executing a query" hazard.
      const executor: DbExecutor = {
        query: <R extends QueryResultRow = any>(text: string, values?: readonly unknown[]) => {
          const next = queryChain.then(() => client.query<R>(text, values as any));
          queryChain = next.then(
            () => undefined,
            () => undefined
          );
          return next;
        },
      };
      await setLocalContext(executor, options.tenantContext);
      const result = await callback(Object.assign(executor, { client }));
      await queryChain;
      await client.query('COMMIT');
      return result;
    } catch (error: any) {
      if (started) {
        try {
          await queryChain;
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          console.error('[Postgres] rollback failure', {
            message: rollbackError instanceof Error ? rollbackError.message : 'unknown error',
          });
        }
      }
      if (retryableCodes.has(error?.code) && attempt < attempts) continue;
      throw error;
    } finally {
      client.release();
    }
  }
  throw new Error('PostgreSQL transaction retry loop exhausted.');
}

export async function withTenantTransaction<T>(
  context: TenantTransactionContext & { organizationId: string },
  callback: TransactionCallback<T>,
  options: Omit<TransactionOptions, 'tenantContext'> = {}
): Promise<T> {
  validateTenantContext(context, true);
  return withPostgresTransaction({ ...options, tenantContext: context }, callback);
}

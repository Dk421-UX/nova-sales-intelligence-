import type { PoolClient, QueryResultRow } from 'pg';

export type IsolationLevel = 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE';
export interface TenantTransactionContext {
  organizationId?: string;
  userId?: string;
  membershipId?: string;
  requestId?: string;
  source?: 'staff' | 'public' | 'system';
}
export interface TransactionOptions {
  readOnly?: boolean;
  isolationLevel?: IsolationLevel;
  tenantContext?: TenantTransactionContext;
  retryAttempts?: number;
}
export interface DbExecutor {
  query<T extends QueryResultRow = any>(text: string, values?: readonly unknown[]): Promise<{ rows: T[]; rowCount: number | null }>;
}
export type TransactionCallback<T> = (tx: DbExecutor & { client: PoolClient }) => Promise<T>;

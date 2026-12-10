import type { DbExecutor, TransactionOptions } from '../db/postgres/types.ts';
import { withPostgresTransaction, withTenantTransaction } from '../db/postgres/transaction.ts';
import { assertValidSlug, assertValidUuid, isValidUuid, TenantContext, TenantDomainError } from '../services/tenant/types.ts';

export interface PublicContext {
  readonly organizationId: string;
  readonly workspaceSlug: string;
  readonly source: 'public';
}

export type ScopeContext = TenantContext | PublicContext;

export function buildPublicContext(organizationId: string, workspaceSlug: string): PublicContext {
  return Object.freeze({
    organizationId: assertValidUuid(organizationId, 'organizationId'),
    workspaceSlug: assertValidSlug(workspaceSlug),
    source: 'public' as const,
  });
}

export function isStaffTenantContext(ctx: ScopeContext | null | undefined): ctx is TenantContext {
  return Boolean(ctx && (ctx.source === 'staff' || ctx.source === 'system'));
}

export function assertScopeContext(ctx: ScopeContext | null | undefined): asserts ctx is ScopeContext {
  if (!ctx || typeof ctx !== 'object') {
    throw new TenantDomainError(403, 'TENANT_CONTEXT_REQUIRED', 'Valid tenant context is required.');
  }
  if (!isValidUuid(ctx.organizationId)) {
    throw new TenantDomainError(403, 'INVALID_TENANT_CONTEXT', 'Tenant context organizationId must be a valid UUID.');
  }
  if (ctx.source === 'staff') {
    if (!isValidUuid(ctx.userId) || !isValidUuid(ctx.membershipId)) {
      throw new TenantDomainError(403, 'INVALID_TENANT_CONTEXT', 'Staff TenantContext requires valid userId and membershipId.');
    }
  } else if (ctx.source === 'public') {
    if (!('workspaceSlug' in ctx) || !ctx.workspaceSlug || typeof ctx.workspaceSlug !== 'string') {
      throw new TenantDomainError(403, 'INVALID_PUBLIC_CONTEXT', 'PublicContext requires a valid workspaceSlug.');
    }
  } else if (ctx.source !== 'system') {
    throw new TenantDomainError(403, 'INVALID_TENANT_CONTEXT', 'Unsupported tenant context source.');
  }
}

export function assertStaffContext(ctx: ScopeContext | null | undefined): asserts ctx is TenantContext {
  assertScopeContext(ctx);
  if (ctx.source !== 'staff' && ctx.source !== 'system') {
    throw new TenantDomainError(403, 'STAFF_CONTEXT_REQUIRED', 'Staff TenantContext is required for this operation.');
  }
}

export async function runScopedRead<T>(
  ctx: ScopeContext,
  callback: (tx: DbExecutor) => Promise<T>,
  tx?: DbExecutor
): Promise<T> {
  assertScopeContext(ctx);
  if (tx) return callback(tx);
  const options: Omit<TransactionOptions, 'tenantContext'> = { readOnly: true };
  if (ctx.source === 'public' || ctx.source === 'system') {
    return withPostgresTransaction(
      {
        ...options,
        tenantContext: {
          organizationId: ctx.organizationId,
          source: ctx.source,
          requestId: 'requestId' in ctx ? ctx.requestId : undefined,
        },
      },
      callback
    );
  }
  return withTenantTransaction(ctx, callback, options);
}

export async function runScopedWrite<T>(
  ctx: ScopeContext,
  callback: (tx: DbExecutor) => Promise<T>,
  tx?: DbExecutor
): Promise<T> {
  assertScopeContext(ctx);
  if (tx) return callback(tx);
  if (ctx.source === 'public' || ctx.source === 'system') {
    return withPostgresTransaction(
      {
        tenantContext: {
          organizationId: ctx.organizationId,
          source: ctx.source,
          requestId: 'requestId' in ctx ? ctx.requestId : undefined,
        },
      },
      callback
    );
  }
  return withTenantTransaction(ctx, callback);
}

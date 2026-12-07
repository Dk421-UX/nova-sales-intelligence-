import crypto from 'crypto';
import type { DbExecutor } from '../../db/postgres/types.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { resolveEffectivePermissions } from './permissionService.ts';
import { resolvePlatformUserBySubject } from './platformUserService.ts';
import {
  assertValidSlug,
  assertValidUuid,
  isValidUuid,
  TenantContext,
  TenantContextSource,
  TenantDomainError,
} from './types.ts';

export function buildImmutableTenantContext(input: {
  organizationId: string;
  membershipId: string;
  userId: string;
  roleKeys: readonly string[];
  permissions: readonly string[];
  membershipVersion: number;
  requestId?: string;
  source?: TenantContextSource;
}): TenantContext {
  const organizationId = assertValidUuid(input.organizationId, 'organizationId');
  const membershipId = assertValidUuid(input.membershipId, 'membershipId');
  const userId = assertValidUuid(input.userId, 'userId');
  const requestId = isValidUuid(input.requestId) ? input.requestId.trim().toLowerCase() : crypto.randomUUID();
  if (!Number.isInteger(input.membershipVersion) || input.membershipVersion < 1) {
    throw new TenantDomainError(400, 'INVALID_MEMBERSHIP_VERSION', 'membershipVersion must be a positive integer.');
  }

  return Object.freeze({
    organizationId,
    membershipId,
    userId,
    roleKeys: Object.freeze([...new Set(input.roleKeys)].sort()),
    permissions: Object.freeze([...new Set(input.permissions)].sort()),
    membershipVersion: input.membershipVersion,
    requestId,
    source: input.source || 'staff',
  });
}

export async function resolveTenantContextForSubject(input: {
  authSubject: string;
  organizationId?: string;
  organizationSlug?: string;
  requestId?: string;
  source?: TenantContextSource;
}, executor?: DbExecutor): Promise<TenantContext> {
  if (typeof input.authSubject !== 'string' || !input.authSubject.trim()) {
    throw new TenantDomainError(401, 'UNAUTHENTICATED', 'Authentication identity is missing.');
  }
  if (!input.organizationId && !input.organizationSlug) {
    throw new TenantDomainError(400, 'ORGANIZATION_REQUIRED', 'An organization identifier is required.');
  }

  const targetOrgId = input.organizationId ? assertValidUuid(input.organizationId, 'organizationId') : null;
  const targetSlug = !targetOrgId && input.organizationSlug ? assertValidSlug(input.organizationSlug) : null;

  const run = async (db: DbExecutor) => {
    const user = await resolvePlatformUserBySubject(input.authSubject, db);
    if (!user || !user.isActive) {
      throw new TenantDomainError(403, 'ORGANIZATION_ACCESS_DENIED', 'Access to this organization workspace is denied.');
    }

    const orgRes = targetOrgId
      ? await db.query<{ id: string; status: string }>(
          `SELECT id, status FROM organizations WHERE id = $1`,
          [targetOrgId]
        )
      : await db.query<{ id: string; status: string }>(
          `SELECT id, status FROM organizations WHERE slug = $1`,
          [targetSlug]
        );
    const org = orgRes.rows[0];
    if (!org || org.status !== 'ACTIVE') {
      throw new TenantDomainError(403, 'ORGANIZATION_ACCESS_DENIED', 'Access to this organization workspace is denied.');
    }

    const memRes = await db.query<{ id: string; status: string; version: number }>(
      `SELECT id, status, version
       FROM organization_memberships
       WHERE organization_id = $1 AND user_id = $2`,
      [org.id, user.id]
    );
    const membership = memRes.rows[0];
    if (!membership || membership.status !== 'ACTIVE') {
      throw new TenantDomainError(403, 'ORGANIZATION_ACCESS_DENIED', 'Access to this organization workspace is denied.');
    }

    const { roleKeys, permissions } = await resolveEffectivePermissions(org.id, membership.id, db);
    return buildImmutableTenantContext({
      organizationId: org.id,
      membershipId: membership.id,
      userId: user.id,
      roleKeys,
      permissions,
      membershipVersion: membership.version,
      requestId: input.requestId,
      source: input.source || 'staff',
    });
  };

  return executor ? run(executor) : withPostgresTransaction({ readOnly: true }, run);
}

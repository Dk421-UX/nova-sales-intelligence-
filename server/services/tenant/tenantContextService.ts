import crypto from 'crypto';
import { config } from '../../config.ts';
import { getPostgresPool } from '../../db/postgres/pool.ts';
import type { DbExecutor } from '../../db/postgres/types.ts';
import { isKnownPermission } from './rbacCatalog.ts';
import {
  assertValidSlug,
  assertValidUuid,
  isValidUuid,
  TenantContext,
  TenantContextSource,
  TenantDomainError,
} from './types.ts';

interface CachedTenantResolution {
  organizationId: string;
  membershipId: string;
  userId: string;
  roleKeys: readonly string[];
  permissions: readonly string[];
  membershipVersion: number;
  expiresAt: number;
}

const TENANT_CTX_CACHE_TTL_MS = 15_000;
const MAX_TENANT_CTX_CACHE = 4000;
const tenantContextCache = new Map<string, CachedTenantResolution>();

export function invalidateTenantContextCache(organizationId?: string): void {
  if (!organizationId) {
    tenantContextCache.clear();
    return;
  }
  const lowerOrg = organizationId.toLowerCase();
  for (const [key, entry] of tenantContextCache.entries()) {
    if (entry.organizationId.toLowerCase() === lowerOrg || key.endsWith(`:${lowerOrg}`)) {
      tenantContextCache.delete(key);
    }
  }
}

export function clearTenantContextCacheForTests(): void {
  tenantContextCache.clear();
}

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

  const subject = input.authSubject.trim();
  const targetOrgId = input.organizationId ? assertValidUuid(input.organizationId, 'organizationId') : null;
  const targetSlug = !targetOrgId && input.organizationSlug ? assertValidSlug(input.organizationSlug) : null;
  const cacheKey = `${subject}:${(targetOrgId || targetSlug || '').toLowerCase()}`;
  const useCache = !executor && config.nodeEnv !== 'test';

  if (useCache) {
    const now = Date.now();
    const cached = tenantContextCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return buildImmutableTenantContext({
        organizationId: cached.organizationId,
        membershipId: cached.membershipId,
        userId: cached.userId,
        roleKeys: cached.roleKeys,
        permissions: cached.permissions,
        membershipVersion: cached.membershipVersion,
        requestId: input.requestId,
        source: input.source || 'staff',
      });
    }
    if (cached) tenantContextCache.delete(cacheKey);
  }

  // Collapse user + organization + active membership + effective roles + permissions into ONE query
  // (reduces 8 round trips per request to 1 round trip, preventing pool starvation over WAN)
  const querySql = `
    SELECT
      u.id AS user_id,
      u.is_active AS user_active,
      o.id AS organization_id,
      o.status AS org_status,
      m.id AS membership_id,
      m.status AS mem_status,
      m.version AS mem_version,
      COALESCE(
        ARRAY_AGG(DISTINCT r.key) FILTER (WHERE r.key IS NOT NULL),
        ARRAY[]::text[]
      ) AS role_keys,
      COALESCE(
        ARRAY_AGG(DISTINCT rp.permission_key) FILTER (WHERE rp.permission_key IS NOT NULL),
        ARRAY[]::text[]
      ) AS permissions
    FROM platform_users u
    JOIN organizations o
      ON ($2::uuid IS NOT NULL AND o.id = $2::uuid)
      OR ($3::text IS NOT NULL AND o.slug = $3::text)
    JOIN organization_memberships m
      ON m.organization_id = o.id AND m.user_id = u.id
    LEFT JOIN membership_roles mr
      ON mr.organization_id = m.organization_id AND mr.membership_id = m.id
    LEFT JOIN organization_roles r
      ON r.organization_id = mr.organization_id AND r.id = mr.role_id
    LEFT JOIN role_permissions rp
      ON rp.organization_id = r.organization_id AND rp.role_id = r.id
    LEFT JOIN permissions p
      ON p.key = rp.permission_key
    WHERE u.auth_subject = $1
    GROUP BY u.id, u.is_active, o.id, o.status, m.id, m.status, m.version
    LIMIT 1
  `;

  const res = executor
    ? await executor.query<any>(querySql, [subject, targetOrgId, targetSlug])
    : await getPostgresPool().query<any>(querySql, [subject, targetOrgId, targetSlug]);

  const row = res.rows[0];
  if (!row || !row.user_active || row.org_status !== 'ACTIVE' || row.mem_status !== 'ACTIVE') {
    throw new TenantDomainError(403, 'ORGANIZATION_ACCESS_DENIED', 'Access to this organization workspace is denied.');
  }

  const roleKeys: string[] = Array.isArray(row.role_keys) ? row.role_keys.map(String) : [];
  const permissions: string[] = Array.isArray(row.permissions)
    ? row.permissions.map(String).filter(isKnownPermission)
    : [];
  const membershipVersion = Number(row.mem_version || 1);

  if (useCache) {
    const now = Date.now();
    if (tenantContextCache.size >= MAX_TENANT_CTX_CACHE) {
      for (const [k, v] of tenantContextCache.entries()) {
        if (v.expiresAt <= now) tenantContextCache.delete(k);
      }
      if (tenantContextCache.size >= MAX_TENANT_CTX_CACHE) tenantContextCache.clear();
    }
    tenantContextCache.set(cacheKey, {
      organizationId: row.organization_id,
      membershipId: row.membership_id,
      userId: row.user_id,
      roleKeys: Object.freeze([...new Set(roleKeys)].sort()),
      permissions: Object.freeze([...new Set(permissions)].sort()),
      membershipVersion,
      expiresAt: now + TENANT_CTX_CACHE_TTL_MS,
    });
  }

  return buildImmutableTenantContext({
    organizationId: row.organization_id,
    membershipId: row.membership_id,
    userId: row.user_id,
    roleKeys,
    permissions,
    membershipVersion,
    requestId: input.requestId,
    source: input.source || 'staff',
  });
}

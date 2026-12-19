import type { DbExecutor } from '../../db/postgres/types.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { isKnownPermission, PERMISSION_CATALOG } from './rbacCatalog.ts';
import { assertValidUuid, TenantContext, TenantDomainError } from './types.ts';

export async function listCatalogPermissions(executor?: DbExecutor) {
  const run = async (db: DbExecutor) => {
    const result = await db.query<{ key: string; description: string }>(
      'SELECT key, description FROM permissions ORDER BY key'
    );
    return result.rows;
  };
  if (executor) return run(executor);
  return withPostgresTransaction({ readOnly: true }, run).catch(() => [...PERMISSION_CATALOG]);
}

export async function resolveEffectivePermissions(
  organizationId: string,
  membershipId: string,
  executor?: DbExecutor
): Promise<{ roleKeys: string[]; permissions: string[] }> {
  const orgId = assertValidUuid(organizationId, 'organizationId');
  const memId = assertValidUuid(membershipId, 'membershipId');

  const run = async (db: DbExecutor) => {
    const stateResult = await db.query<{ org_status: string; mem_status: string }>(
      `SELECT o.status AS org_status, m.status AS mem_status
       FROM organization_memberships m
       JOIN organizations o ON o.id = m.organization_id
       WHERE m.organization_id = $1 AND m.id = $2`,
      [orgId, memId]
    );
    const state = stateResult.rows[0];
    if (!state || state.org_status !== 'ACTIVE' || state.mem_status !== 'ACTIVE') {
      return { roleKeys: [], permissions: [] };
    }

    const rolesResult = await db.query<{ key: string }>(
      `SELECT r.key
       FROM membership_roles mr
       JOIN organization_roles r
         ON r.organization_id = mr.organization_id AND r.id = mr.role_id
       WHERE mr.organization_id = $1 AND mr.membership_id = $2
       ORDER BY r.key`,
      [orgId, memId]
    );

    const permsResult = await db.query<{ permission_key: string }>(
      `SELECT DISTINCT rp.permission_key
       FROM membership_roles mr
       JOIN organization_roles r
         ON r.organization_id = mr.organization_id AND r.id = mr.role_id
       JOIN role_permissions rp
         ON rp.organization_id = r.organization_id AND rp.role_id = r.id
       JOIN permissions p
         ON p.key = rp.permission_key
       WHERE mr.organization_id = $1 AND mr.membership_id = $2
       ORDER BY rp.permission_key`,
      [orgId, memId]
    );

    return {
      roleKeys: rolesResult.rows.map(row => row.key),
      permissions: permsResult.rows.map(row => row.permission_key).filter(isKnownPermission),
    };
  };

  return executor ? run(executor) : withPostgresTransaction({ readOnly: true }, run);
}

export function verifyPermissionGrant(
  contextOrPermissions: Pick<TenantContext, 'permissions'> | readonly string[],
  permission: string
): boolean {
  if (!isKnownPermission(permission)) return false;
  const granted = Array.isArray(contextOrPermissions)
    ? contextOrPermissions
    : (contextOrPermissions as Pick<TenantContext, 'permissions'>).permissions;
  return granted.includes(permission);
}

export function assertPermissionGrant(
  context: Pick<TenantContext, 'permissions'>,
  permission: string
): void {
  if (!verifyPermissionGrant(context, permission)) {
    throw new TenantDomainError(
      403,
      'PERMISSION_DENIED',
      `Required permission '${String(permission)}' is not granted in this organization.`
    );
  }
}

export function assertNoPrivilegeEscalation(params: {
  actorRoleKeys: readonly string[];
  actorPermissions: readonly string[];
  targetRoleKeys?: readonly string[];
  targetPermissions?: readonly string[];
}): void {
  const actorIsOwner = params.actorRoleKeys.includes('OWNER');
  if (params.targetRoleKeys) {
    for (const roleKey of params.targetRoleKeys) {
      if (roleKey === 'OWNER' && !actorIsOwner) {
        throw new TenantDomainError(403, 'OWNER_PRIVILEGE_REQUIRED', 'Only an organization OWNER may assign the OWNER role.');
      }
    }
  }

  if (params.targetPermissions && !actorIsOwner) {
    const actorPermSet = new Set(params.actorPermissions);
    for (const permission of params.targetPermissions) {
      if (!isKnownPermission(permission) || !actorPermSet.has(permission)) {
        throw new TenantDomainError(
          403,
          'PRIVILEGE_ESCALATION_DENIED',
          `Cannot grant permission '${String(permission)}' that you do not hold.`
        );
      }
    }
  }
}

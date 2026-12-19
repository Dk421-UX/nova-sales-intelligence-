import crypto from 'crypto';
import type { DbExecutor } from '../../db/postgres/types.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { assertKnownPermissions, SYSTEM_ROLE_TEMPLATES } from './rbacCatalog.ts';
import { assertNoPrivilegeEscalation } from './permissionService.ts';
import { invalidateTenantContextCache } from './tenantContextService.ts';
import { assertValidRoleKey, assertValidUuid, OrganizationRole, TenantDomainError } from './types.ts';

interface RoleRow {
  id: string;
  organization_id: string;
  key: string;
  display_name: string;
  is_system: boolean;
  created_at: Date | string;
}

export async function seedDefaultRolesForOrganization(
  organizationId: string,
  executor: DbExecutor
): Promise<Map<string, string>> {
  const orgId = assertValidUuid(organizationId, 'organizationId');
  const roleIdByKey = new Map<string, string>();

  for (const template of SYSTEM_ROLE_TEMPLATES) {
    const roleInsert = await executor.query<{ id: string; key: string }>(
      `INSERT INTO organization_roles (id, organization_id, key, display_name, is_system)
       VALUES ($1, $2, $3, $4, true)
       ON CONFLICT (organization_id, key) DO UPDATE
         SET display_name = EXCLUDED.display_name
       RETURNING id, key`,
      [crypto.randomUUID(), orgId, template.key, template.displayName]
    );
    const roleId = roleInsert.rows[0].id;
    roleIdByKey.set(template.key, roleId);

    for (const permission of template.permissions) {
      await executor.query(
        `INSERT INTO role_permissions (organization_id, role_id, permission_key)
         VALUES ($1, $2, $3)
         ON CONFLICT (role_id, permission_key) DO NOTHING`,
        [orgId, roleId, permission]
      );
    }
  }

  return roleIdByKey;
}

export async function listOrganizationRoles(organizationId: string, executor?: DbExecutor): Promise<OrganizationRole[]> {
  const orgId = assertValidUuid(organizationId, 'organizationId');
  const run = async (db: DbExecutor) => {
    const rolesRes = await db.query<RoleRow>(
      `SELECT id, organization_id, key, display_name, is_system, created_at
       FROM organization_roles
       WHERE organization_id = $1
       ORDER BY is_system DESC, key ASC`,
      [orgId]
    );
    const permsRes = await db.query<{ role_id: string; permission_key: string }>(
      `SELECT role_id, permission_key
       FROM role_permissions
       WHERE organization_id = $1
       ORDER BY permission_key ASC`,
      [orgId]
    );

    const permsByRole = new Map<string, string[]>();
    for (const row of permsRes.rows) {
      const list = permsByRole.get(row.role_id) || [];
      list.push(row.permission_key);
      permsByRole.set(row.role_id, list);
    }

    return rolesRes.rows.map(row => ({
      id: row.id,
      organizationId: row.organization_id,
      key: row.key,
      displayName: row.display_name,
      isSystem: Boolean(row.is_system),
      permissions: Object.freeze(permsByRole.get(row.id) || []),
      createdAt: new Date(row.created_at).toISOString(),
    }));
  };
  return executor ? run(executor) : withPostgresTransaction({ readOnly: true }, run);
}

export async function createOrganizationRole(
  input: {
    organizationId: string;
    key: string;
    displayName: string;
    permissions: readonly string[];
    actorRoleKeys: readonly string[];
    actorPermissions: readonly string[];
  },
  executor?: DbExecutor
): Promise<OrganizationRole> {
  const orgId = assertValidUuid(input.organizationId, 'organizationId');
  const key = assertValidRoleKey(input.key);
  const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : '';
  if (!displayName || displayName.length > 100) {
    throw new TenantDomainError(400, 'INVALID_ROLE_NAME', 'Role display name must be 1-100 characters.');
  }
  const permissions = assertKnownPermissions(input.permissions);
  assertNoPrivilegeEscalation({
    actorRoleKeys: input.actorRoleKeys,
    actorPermissions: input.actorPermissions,
    targetRoleKeys: [key],
    targetPermissions: permissions,
  });

  const run = async (db: DbExecutor) => {
    try {
      const roleRes = await db.query<RoleRow>(
        `INSERT INTO organization_roles (id, organization_id, key, display_name, is_system)
         VALUES ($1, $2, $3, $4, false)
         RETURNING id, organization_id, key, display_name, is_system, created_at`,
        [crypto.randomUUID(), orgId, key, displayName]
      );
      const role = roleRes.rows[0];

      for (const permission of permissions) {
        await db.query(
          `INSERT INTO role_permissions (organization_id, role_id, permission_key)
           VALUES ($1, $2, $3)`,
          [orgId, role.id, permission]
        );
      }

      return {
        id: role.id,
        organizationId: role.organization_id,
        key: role.key,
        displayName: role.display_name,
        isSystem: Boolean(role.is_system),
        permissions: Object.freeze([...permissions].sort()),
        createdAt: new Date(role.created_at).toISOString(),
      };
    } catch (error: any) {
      if (error?.code === '23505') {
        throw new TenantDomainError(409, 'DUPLICATE_ROLE', `Role '${key}' already exists in this organization.`);
      }
      throw error;
    }
  };
  return executor ? run(executor) : withPostgresTransaction({}, run);
}

export async function getMembershipRoles(
  organizationId: string,
  membershipId: string,
  executor?: DbExecutor
): Promise<OrganizationRole[]> {
  const orgId = assertValidUuid(organizationId, 'organizationId');
  const memId = assertValidUuid(membershipId, 'membershipId');

  const run = async (db: DbExecutor) => {
    const rolesRes = await db.query<RoleRow>(
      `SELECT r.id, r.organization_id, r.key, r.display_name, r.is_system, r.created_at
       FROM membership_roles mr
       JOIN organization_roles r
         ON r.organization_id = mr.organization_id AND r.id = mr.role_id
       WHERE mr.organization_id = $1 AND mr.membership_id = $2
       ORDER BY r.key ASC`,
      [orgId, memId]
    );
    const permsRes = await db.query<{ role_id: string; permission_key: string }>(
      `SELECT rp.role_id, rp.permission_key
       FROM membership_roles mr
       JOIN role_permissions rp
         ON rp.organization_id = mr.organization_id AND rp.role_id = mr.role_id
       WHERE mr.organization_id = $1 AND mr.membership_id = $2
       ORDER BY rp.permission_key ASC`,
      [orgId, memId]
    );

    const permsByRole = new Map<string, string[]>();
    for (const row of permsRes.rows) {
      const list = permsByRole.get(row.role_id) || [];
      list.push(row.permission_key);
      permsByRole.set(row.role_id, list);
    }

    return rolesRes.rows.map(row => ({
      id: row.id,
      organizationId: row.organization_id,
      key: row.key,
      displayName: row.display_name,
      isSystem: Boolean(row.is_system),
      permissions: Object.freeze(permsByRole.get(row.id) || []),
      createdAt: new Date(row.created_at).toISOString(),
    }));
  };
  return executor ? run(executor) : withPostgresTransaction({ readOnly: true }, run);
}

export async function assignRoleToMembership(
  input: {
    organizationId: string;
    membershipId: string;
    roleId: string;
    actorUserId: string;
    actorRoleKeys: readonly string[];
    actorPermissions: readonly string[];
  },
  executor?: DbExecutor
): Promise<void> {
  const orgId = assertValidUuid(input.organizationId, 'organizationId');
  const memId = assertValidUuid(input.membershipId, 'membershipId');
  const roleId = assertValidUuid(input.roleId, 'roleId');
  const actorUserId = assertValidUuid(input.actorUserId, 'actorUserId');

  const run = async (db: DbExecutor) => {
    const roleRes = await db.query<{ id: string; key: string }>(
      `SELECT id, key FROM organization_roles WHERE organization_id = $1 AND id = $2`,
      [orgId, roleId]
    );
    const role = roleRes.rows[0];
    if (!role) {
      throw new TenantDomainError(404, 'ROLE_NOT_FOUND', 'Role was not found in this organization.');
    }

    const memRes = await db.query<{ id: string }>(
      `SELECT id FROM organization_memberships WHERE organization_id = $1 AND id = $2`,
      [orgId, memId]
    );
    if (!memRes.rows[0]) {
      throw new TenantDomainError(404, 'MEMBERSHIP_NOT_FOUND', 'Membership was not found in this organization.');
    }

    const rolePermsRes = await db.query<{ permission_key: string }>(
      `SELECT permission_key FROM role_permissions WHERE organization_id = $1 AND role_id = $2`,
      [orgId, roleId]
    );
    assertNoPrivilegeEscalation({
      actorRoleKeys: input.actorRoleKeys,
      actorPermissions: input.actorPermissions,
      targetRoleKeys: [role.key],
      targetPermissions: rolePermsRes.rows.map(r => r.permission_key),
    });

    const insertRes = await db.query(
      `INSERT INTO membership_roles (organization_id, membership_id, role_id, assigned_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (membership_id, role_id) DO NOTHING`,
      [orgId, memId, roleId, actorUserId]
    );
    if ((insertRes.rowCount ?? 0) > 0) {
      await db.query(
        `UPDATE organization_memberships SET version = version + 1, updated_at = now()
         WHERE organization_id = $1 AND id = $2`,
        [orgId, memId]
      );
    }
  };
  await (executor ? run(executor) : withPostgresTransaction({}, run));
  invalidateTenantContextCache(orgId);
}

export async function assertNotRemovingLastActiveOwner(
  organizationId: string,
  membershipId: string,
  db: DbExecutor
): Promise<void> {
  const isOwnerRes = await db.query<{ id: string }>(
    `SELECT m.id
     FROM organization_memberships m
     JOIN membership_roles mr
       ON mr.organization_id = m.organization_id AND mr.membership_id = m.id
     JOIN organization_roles r
       ON r.organization_id = mr.organization_id AND r.id = mr.role_id
     WHERE m.organization_id = $1
       AND m.id = $2
       AND m.status = 'ACTIVE'
       AND r.key = 'OWNER'`,
    [organizationId, membershipId]
  );
  if (!isOwnerRes.rows[0]) return;

  const activeOwnersRes = await db.query<{ id: string }>(
    `SELECT m.id
     FROM organization_memberships m
     JOIN membership_roles mr
       ON mr.organization_id = m.organization_id AND mr.membership_id = m.id
     JOIN organization_roles r
       ON r.organization_id = mr.organization_id AND r.id = mr.role_id
     WHERE m.organization_id = $1
       AND m.status = 'ACTIVE'
       AND r.key = 'OWNER'
     FOR UPDATE OF m`,
    [organizationId]
  );
  if (activeOwnersRes.rows.length <= 1) {
    throw new TenantDomainError(
      409,
      'LAST_OWNER_PROTECTED',
      'Cannot remove, suspend, or revoke the sole active OWNER of an organization. Transfer ownership first.'
    );
  }
}

export async function removeRoleFromMembership(
  input: {
    organizationId: string;
    membershipId: string;
    roleId: string;
    actorRoleKeys: readonly string[];
  },
  executor?: DbExecutor
): Promise<void> {
  const orgId = assertValidUuid(input.organizationId, 'organizationId');
  const memId = assertValidUuid(input.membershipId, 'membershipId');
  const roleId = assertValidUuid(input.roleId, 'roleId');

  const run = async (db: DbExecutor) => {
    const roleRes = await db.query<{ id: string; key: string }>(
      `SELECT id, key FROM organization_roles WHERE organization_id = $1 AND id = $2`,
      [orgId, roleId]
    );
    const role = roleRes.rows[0];
    if (!role) {
      throw new TenantDomainError(404, 'ROLE_NOT_FOUND', 'Role was not found in this organization.');
    }
    if (role.key === 'OWNER') {
      if (!input.actorRoleKeys.includes('OWNER')) {
        throw new TenantDomainError(403, 'OWNER_PRIVILEGE_REQUIRED', 'Only an organization OWNER may remove the OWNER role.');
      }
      await assertNotRemovingLastActiveOwner(orgId, memId, db);
    }

    const deleteRes = await db.query(
      `DELETE FROM membership_roles
       WHERE organization_id = $1 AND membership_id = $2 AND role_id = $3`,
      [orgId, memId, roleId]
    );
    if ((deleteRes.rowCount ?? 0) > 0) {
      await db.query(
        `UPDATE organization_memberships SET version = version + 1, updated_at = now()
         WHERE organization_id = $1 AND id = $2`,
        [orgId, memId]
      );
    }
  };
  await (executor ? run(executor) : withPostgresTransaction({}, run));
  invalidateTenantContextCache(orgId);
}

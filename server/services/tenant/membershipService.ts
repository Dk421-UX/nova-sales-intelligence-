import crypto from 'crypto';
import type { DbExecutor } from '../../db/postgres/types.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { assertNoPrivilegeEscalation } from './permissionService.ts';
import { ensurePlatformUser, resolvePlatformUserById } from './platformUserService.ts';
import { assertNotRemovingLastActiveOwner } from './roleService.ts';
import { invalidateTenantContextCache } from './tenantContextService.ts';
import {
  assertValidUuid,
  MembershipStatus,
  OrganizationMemberSummary,
  OrganizationMembership,
  TenantDomainError,
  UserOrganizationSummary,
} from './types.ts';

interface MembershipRow {
  id: string;
  organization_id: string;
  user_id: string;
  status: MembershipStatus;
  invited_by: string | null;
  joined_at: Date | string | null;
  revoked_at: Date | string | null;
  version: number;
  created_at: Date | string;
  updated_at: Date | string;
}

function mapMembership(row: MembershipRow): OrganizationMembership {
  return {
    id: row.id,
    organizationId: row.organization_id,
    userId: row.user_id,
    status: row.status,
    invitedBy: row.invited_by,
    joinedAt: row.joined_at ? new Date(row.joined_at).toISOString() : null,
    revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
    version: row.version,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export async function createOrInviteMembership(input: {
  organizationId: string;
  targetUserId?: string;
  targetAuthSubject?: string;
  targetEmail?: string | null;
  targetDisplayName?: string | null;
  status?: 'INVITED' | 'ACTIVE';
  roleKeys?: readonly string[];
  actorUserId: string;
  actorRoleKeys: readonly string[];
  actorPermissions: readonly string[];
}): Promise<OrganizationMembership> {
  const orgId = assertValidUuid(input.organizationId, 'organizationId');
  const actorUserId = assertValidUuid(input.actorUserId, 'actorUserId');
  const targetStatus: 'INVITED' | 'ACTIVE' = input.status === 'ACTIVE' ? 'ACTIVE' : 'INVITED';
  const requestedRoles = input.roleKeys && input.roleKeys.length > 0
    ? [...new Set(input.roleKeys.map(r => r.trim().toUpperCase()))]
    : ['VIEWER'];

  return withPostgresTransaction({}, async db => {
    const orgRes = await db.query<{ id: string; status: string }>(
      `SELECT id, status FROM organizations WHERE id = $1`,
      [orgId]
    );
    if (!orgRes.rows[0]) {
      throw new TenantDomainError(404, 'ORGANIZATION_NOT_FOUND', 'Organization not found.');
    }
    if (orgRes.rows[0].status !== 'ACTIVE') {
      throw new TenantDomainError(403, 'ORGANIZATION_INACTIVE', 'Cannot add members to an inactive organization.');
    }

    let targetUserId: string;
    if (input.targetUserId) {
      const user = await resolvePlatformUserById(input.targetUserId, db);
      if (!user) throw new TenantDomainError(404, 'USER_NOT_FOUND', 'Target platform user not found.');
      targetUserId = user.id;
    } else if (input.targetAuthSubject) {
      const user = await ensurePlatformUser(
        {
          authSubject: input.targetAuthSubject,
          email: input.targetEmail,
          displayName: input.targetDisplayName,
        },
        db
      );
      targetUserId = user.id;
    } else {
      throw new TenantDomainError(400, 'TARGET_USER_REQUIRED', 'Either targetUserId or targetAuthSubject is required.');
    }

    const rolesRes = await db.query<{ id: string; key: string }>(
      `SELECT id, key
       FROM organization_roles
       WHERE organization_id = $1 AND key = ANY($2::text[])`,
      [orgId, requestedRoles]
    );
    if (rolesRes.rows.length !== requestedRoles.length) {
      throw new TenantDomainError(400, 'UNKNOWN_ROLE', 'One or more requested roles do not exist in this organization.');
    }

    const rolePermsRes = await db.query<{ permission_key: string }>(
      `SELECT DISTINCT permission_key
       FROM role_permissions
       WHERE organization_id = $1 AND role_id = ANY($2::uuid[])`,
      [orgId, rolesRes.rows.map(r => r.id)]
    );

    assertNoPrivilegeEscalation({
      actorRoleKeys: input.actorRoleKeys,
      actorPermissions: input.actorPermissions,
      targetRoleKeys: rolesRes.rows.map(r => r.key),
      targetPermissions: rolePermsRes.rows.map(r => r.permission_key),
    });

    let memRow: MembershipRow;
    try {
      const insertRes = await db.query<MembershipRow>(
        `INSERT INTO organization_memberships (
           id, organization_id, user_id, status, invited_by, joined_at, version
         )
         VALUES ($1, $2, $3, $4, $5, CASE WHEN $4 = 'ACTIVE' THEN now() ELSE NULL END, 1)
         RETURNING id, organization_id, user_id, status, invited_by, joined_at, revoked_at, version, created_at, updated_at`,
        [crypto.randomUUID(), orgId, targetUserId, targetStatus, actorUserId]
      );
      memRow = insertRes.rows[0];
    } catch (error: any) {
      if (error?.code === '23505') {
        throw new TenantDomainError(409, 'DUPLICATE_MEMBERSHIP', 'User already has a membership record in this organization.');
      }
      throw error;
    }

    for (const role of rolesRes.rows) {
      await db.query(
        `INSERT INTO membership_roles (organization_id, membership_id, role_id, assigned_by)
         VALUES ($1, $2, $3, $4)`,
        [orgId, memRow.id, role.id, actorUserId]
      );
    }

    return mapMembership(memRow);
  });
}

export async function getMembershipById(
  organizationId: string,
  membershipId: string,
  executor?: DbExecutor
): Promise<OrganizationMembership | null> {
  const orgId = assertValidUuid(organizationId, 'organizationId');
  const memId = assertValidUuid(membershipId, 'membershipId');
  const run = async (db: DbExecutor) => {
    const res = await db.query<MembershipRow>(
      `SELECT id, organization_id, user_id, status, invited_by, joined_at, revoked_at, version, created_at, updated_at
       FROM organization_memberships
       WHERE organization_id = $1 AND id = $2`,
      [orgId, memId]
    );
    return res.rows[0] ? mapMembership(res.rows[0]) : null;
  };
  return executor ? run(executor) : withPostgresTransaction({ readOnly: true }, run);
}

export async function getMembershipForUser(
  organizationId: string,
  userId: string,
  executor?: DbExecutor
): Promise<OrganizationMembership | null> {
  const orgId = assertValidUuid(organizationId, 'organizationId');
  const validUserId = assertValidUuid(userId, 'userId');
  const run = async (db: DbExecutor) => {
    const res = await db.query<MembershipRow>(
      `SELECT id, organization_id, user_id, status, invited_by, joined_at, revoked_at, version, created_at, updated_at
       FROM organization_memberships
       WHERE organization_id = $1 AND user_id = $2`,
      [orgId, validUserId]
    );
    return res.rows[0] ? mapMembership(res.rows[0]) : null;
  };
  return executor ? run(executor) : withPostgresTransaction({ readOnly: true }, run);
}

export async function activateMembership(
  organizationId: string,
  membershipId: string,
  executor?: DbExecutor
): Promise<OrganizationMembership> {
  const orgId = assertValidUuid(organizationId, 'organizationId');
  const memId = assertValidUuid(membershipId, 'membershipId');
  const run = async (db: DbExecutor) => {
    const res = await db.query<MembershipRow>(
      `UPDATE organization_memberships
       SET status = 'ACTIVE',
           joined_at = COALESCE(joined_at, now()),
           revoked_at = NULL,
           version = version + 1,
           updated_at = now()
       WHERE organization_id = $1 AND id = $2
       RETURNING id, organization_id, user_id, status, invited_by, joined_at, revoked_at, version, created_at, updated_at`,
      [orgId, memId]
    );
    if (!res.rows[0]) {
      throw new TenantDomainError(404, 'MEMBERSHIP_NOT_FOUND', 'Membership not found in this organization.');
    }
    return mapMembership(res.rows[0]);
  };
  const updated = await (executor ? run(executor) : withPostgresTransaction({}, run));
  invalidateTenantContextCache(orgId);
  return updated;
}

async function assertActorCanManageTargetMembership(
  organizationId: string,
  membershipId: string,
  actorRoleKeys: readonly string[] | undefined,
  db: DbExecutor
): Promise<void> {
  if (!actorRoleKeys || actorRoleKeys.includes('OWNER')) return;
  const targetOwnerRes = await db.query<{ id: string }>(
    `SELECT m.id
     FROM organization_memberships m
     JOIN membership_roles mr
       ON mr.organization_id = m.organization_id AND mr.membership_id = m.id
     JOIN organization_roles r
       ON r.organization_id = mr.organization_id AND r.id = mr.role_id
     WHERE m.organization_id = $1 AND m.id = $2 AND r.key = 'OWNER'`,
    [organizationId, membershipId]
  );
  if (targetOwnerRes.rows[0]) {
    throw new TenantDomainError(
      403,
      'OWNER_PRIVILEGE_REQUIRED',
      'Only an organization OWNER may suspend or revoke an OWNER membership.'
    );
  }
}

export async function suspendMembership(
  organizationId: string,
  membershipId: string,
  executor?: DbExecutor,
  actorRoleKeys?: readonly string[]
): Promise<OrganizationMembership> {
  const orgId = assertValidUuid(organizationId, 'organizationId');
  const memId = assertValidUuid(membershipId, 'membershipId');
  const run = async (db: DbExecutor) => {
    await assertActorCanManageTargetMembership(orgId, memId, actorRoleKeys, db);
    await assertNotRemovingLastActiveOwner(orgId, memId, db);
    const res = await db.query<MembershipRow>(
      `UPDATE organization_memberships
       SET status = 'SUSPENDED',
           version = version + 1,
           updated_at = now()
       WHERE organization_id = $1 AND id = $2
       RETURNING id, organization_id, user_id, status, invited_by, joined_at, revoked_at, version, created_at, updated_at`,
      [orgId, memId]
    );
    if (!res.rows[0]) {
      throw new TenantDomainError(404, 'MEMBERSHIP_NOT_FOUND', 'Membership not found in this organization.');
    }
    return mapMembership(res.rows[0]);
  };
  const updated = await (executor ? run(executor) : withPostgresTransaction({}, run));
  invalidateTenantContextCache(orgId);
  return updated;
}

export async function revokeMembership(
  organizationId: string,
  membershipId: string,
  executor?: DbExecutor,
  actorRoleKeys?: readonly string[]
): Promise<OrganizationMembership> {
  const orgId = assertValidUuid(organizationId, 'organizationId');
  const memId = assertValidUuid(membershipId, 'membershipId');
  const run = async (db: DbExecutor) => {
    await assertActorCanManageTargetMembership(orgId, memId, actorRoleKeys, db);
    await assertNotRemovingLastActiveOwner(orgId, memId, db);
    const res = await db.query<MembershipRow>(
      `UPDATE organization_memberships
       SET status = 'REVOKED',
           revoked_at = COALESCE(revoked_at, now()),
           version = version + 1,
           updated_at = now()
       WHERE organization_id = $1 AND id = $2
       RETURNING id, organization_id, user_id, status, invited_by, joined_at, revoked_at, version, created_at, updated_at`,
      [orgId, memId]
    );
    if (!res.rows[0]) {
      throw new TenantDomainError(404, 'MEMBERSHIP_NOT_FOUND', 'Membership not found in this organization.');
    }
    return mapMembership(res.rows[0]);
  };
  const updated = await (executor ? run(executor) : withPostgresTransaction({}, run));
  invalidateTenantContextCache(orgId);
  return updated;
}

export async function listOrganizationMembers(
  organizationId: string,
  executor?: DbExecutor
): Promise<OrganizationMemberSummary[]> {
  const orgId = assertValidUuid(organizationId, 'organizationId');
  const run = async (db: DbExecutor) => {
    const res = await db.query<{
      membership_id: string;
      organization_id: string;
      user_id: string;
      auth_subject: string;
      email: string | null;
      display_name: string | null;
      status: MembershipStatus;
      version: number;
      joined_at: Date | string | null;
      revoked_at: Date | string | null;
      role_keys: string[] | null;
    }>(
      `SELECT m.id AS membership_id,
              m.organization_id,
              m.user_id,
              u.auth_subject,
              u.email,
              u.display_name,
              m.status,
              m.version,
              m.joined_at,
              m.revoked_at,
              COALESCE(
                ARRAY_AGG(r.key ORDER BY r.key) FILTER (WHERE r.key IS NOT NULL),
                ARRAY[]::text[]
              ) AS role_keys
       FROM organization_memberships m
       JOIN platform_users u ON u.id = m.user_id
       LEFT JOIN membership_roles mr
         ON mr.organization_id = m.organization_id AND mr.membership_id = m.id
       LEFT JOIN organization_roles r
         ON r.organization_id = mr.organization_id AND r.id = mr.role_id
       WHERE m.organization_id = $1
       GROUP BY m.id, u.auth_subject, u.email, u.display_name
       ORDER BY m.created_at ASC`,
      [orgId]
    );

    return res.rows.map(row => ({
      membershipId: row.membership_id,
      organizationId: row.organization_id,
      userId: row.user_id,
      authSubject: row.auth_subject,
      email: row.email,
      displayName: row.display_name,
      status: row.status,
      version: row.version,
      joinedAt: row.joined_at ? new Date(row.joined_at).toISOString() : null,
      revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
      roleKeys: row.role_keys || [],
    }));
  };
  return executor ? run(executor) : withPostgresTransaction({ readOnly: true }, run);
}

export async function listUserOrganizations(
  authSubject: string,
  executor?: DbExecutor
): Promise<UserOrganizationSummary[]> {
  if (typeof authSubject !== 'string' || !authSubject.trim()) {
    throw new TenantDomainError(400, 'INVALID_AUTH_SUBJECT', 'Authentication subject is required.');
  }
  const run = async (db: DbExecutor) => {
    const res = await db.query<{
      organization_id: string;
      slug: string;
      display_name: string;
      organization_status: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
      membership_id: string;
      membership_status: MembershipStatus;
      membership_version: number;
      role_keys: string[] | null;
    }>(
      `SELECT o.id AS organization_id,
              o.slug,
              o.display_name,
              o.status AS organization_status,
              m.id AS membership_id,
              m.status AS membership_status,
              m.version AS membership_version,
              COALESCE(
                ARRAY_AGG(r.key ORDER BY r.key) FILTER (WHERE r.key IS NOT NULL),
                ARRAY[]::text[]
              ) AS role_keys
       FROM platform_users u
       JOIN organization_memberships m ON m.user_id = u.id
       JOIN organizations o ON o.id = m.organization_id
       LEFT JOIN membership_roles mr
         ON mr.organization_id = m.organization_id AND mr.membership_id = m.id
       LEFT JOIN organization_roles r
         ON r.organization_id = mr.organization_id AND r.id = mr.role_id
       WHERE u.auth_subject = $1
         AND u.is_active = true
         AND m.status = 'ACTIVE'
         AND o.status = 'ACTIVE'
       GROUP BY o.id, m.id
       ORDER BY o.display_name ASC`,
      [authSubject.trim()]
    );

    return res.rows.map(row => ({
      organizationId: row.organization_id,
      slug: row.slug,
      displayName: row.display_name,
      organizationStatus: row.organization_status,
      membershipId: row.membership_id,
      membershipStatus: row.membership_status,
      membershipVersion: row.membership_version,
      roleKeys: row.role_keys || [],
    }));
  };
  return executor ? run(executor) : withPostgresTransaction({ readOnly: true }, run);
}

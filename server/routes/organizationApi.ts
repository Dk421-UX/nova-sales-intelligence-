import { NextFunction, Response, Router } from 'express';
import { z } from 'zod';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import {
  authenticateToken,
  AuthRequest,
  requirePermission,
  resolveTenantContext,
} from '../middleware/auth.ts';
import { validateBody } from '../middleware/security.ts';
import {
  activateMembership,
  activateOrganization,
  assignRoleToMembership,
  createOrganization,
  createOrganizationRole,
  createOrInviteMembership,
  getOrganizationById,
  getOrganizationSettings,
  listOrganizationMembers,
  listOrganizationRoles,
  listUserOrganizations,
  removeRoleFromMembership,
  revokeMembership,
  suspendMembership,
  suspendOrganization,
  TenantDomainError,
  updateOrganizationSettings,
} from '../services/tenant/index.ts';

const createOrganizationSchema = z.object({
  slug: z.string().trim().min(2).max(63),
  displayName: z.string().trim().min(1).max(150),
  branding: z.record(z.string(), z.unknown()).optional(),
  publicCatalogEnabled: z.boolean().optional(),
  locale: z.string().trim().min(2).max(32).optional(),
  timezone: z.string().trim().min(2).max(64).optional(),
}).strict();

const updateSettingsSchema = z.object({
  displayName: z.string().trim().min(1).max(150).optional(),
  branding: z.record(z.string(), z.unknown()).optional(),
  publicCatalogEnabled: z.boolean().optional(),
  locale: z.string().trim().min(2).max(32).optional(),
  timezone: z.string().trim().min(2).max(64).optional(),
}).strict();

const createMemberSchema = z.object({
  targetUserId: z.string().uuid().optional(),
  targetAuthSubject: z.string().trim().min(1).max(256).optional(),
  targetEmail: z.string().trim().email().max(255).nullable().optional(),
  targetDisplayName: z.string().trim().min(1).max(150).nullable().optional(),
  status: z.enum(['INVITED', 'ACTIVE']).optional(),
  roleKeys: z.array(z.string().trim().min(2).max(50)).min(1).max(10).optional(),
}).strict();

const updateMemberStatusSchema = z.object({
  status: z.enum(['ACTIVE', 'SUSPENDED', 'REVOKED']),
}).strict();

const createRoleSchema = z.object({
  key: z.string().trim().min(2).max(50),
  displayName: z.string().trim().min(1).max(100),
  permissions: z.array(z.string().trim().min(3).max(64)).min(1).max(50),
}).strict();

const assignRoleSchema = z.object({
  roleId: z.string().uuid(),
}).strict();

function requirePostgres(req: AuthRequest, res: Response, next: NextFunction) {
  if (!isPostgresEnabled()) {
    return res.status(503).json({ error: 'Organization service requires PostgreSQL to be enabled.' });
  }
  next();
}

function handleTenantError(res: Response, error: unknown, fallbackMessage: string) {
  if (error instanceof TenantDomainError) {
    return res.status(error.statusCode).json({ error: error.message, code: error.code });
  }
  console.error('[Organization API Error]', {
    message: error instanceof Error ? error.message : 'unknown error',
  });
  return res.status(500).json({ error: fallbackMessage });
}

export const organizationRouter = Router();

organizationRouter.use(authenticateToken, requirePostgres);

organizationRouter.get('/', async (req: AuthRequest, res: Response) => {
  try {
    const organizations = await listUserOrganizations(req.user!.id);
    res.json({ success: true, organizations });
  } catch (error) {
    handleTenantError(res, error, 'Failed to list organizations.');
  }
});

organizationRouter.post('/', validateBody(createOrganizationSchema), async (req: AuthRequest, res: Response) => {
  try {
    const created = await createOrganization({
      slug: req.body.slug,
      displayName: req.body.displayName,
      creatorAuthSubject: req.user!.id,
      creatorEmail: req.user!.email || null,
      creatorDisplayName: req.user!.fullName || req.user!.username || null,
      branding: req.body.branding,
      publicCatalogEnabled: req.body.publicCatalogEnabled,
      locale: req.body.locale,
      timezone: req.body.timezone,
    });
    res.status(201).json({ success: true, ...created });
  } catch (error) {
    handleTenantError(res, error, 'Failed to create organization.');
  }
});

organizationRouter.get(
  '/:organizationId',
  resolveTenantContext,
  requirePermission('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const orgId = req.tenantContext!.organizationId;
      const [organization, settings] = await Promise.all([
        getOrganizationById(orgId),
        getOrganizationSettings(orgId),
      ]);
      res.json({
        success: true,
        organization,
        settings,
        tenantContext: req.tenantContext,
      });
    } catch (error) {
      handleTenantError(res, error, 'Failed to fetch organization.');
    }
  }
);

organizationRouter.patch(
  '/:organizationId/settings',
  resolveTenantContext,
  requirePermission('org:manage'),
  validateBody(updateSettingsSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const updated = await updateOrganizationSettings(req.tenantContext!.organizationId, req.body);
      res.json({ success: true, ...updated });
    } catch (error) {
      handleTenantError(res, error, 'Failed to update organization settings.');
    }
  }
);

organizationRouter.post(
  '/:organizationId/suspend',
  resolveTenantContext,
  requirePermission('org:manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const organization = await suspendOrganization(req.tenantContext!.organizationId);
      res.json({ success: true, organization });
    } catch (error) {
      handleTenantError(res, error, 'Failed to suspend organization.');
    }
  }
);

organizationRouter.post(
  '/:organizationId/activate',
  resolveTenantContext,
  requirePermission('org:manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const organization = await activateOrganization(req.tenantContext!.organizationId);
      res.json({ success: true, organization });
    } catch (error) {
      handleTenantError(res, error, 'Failed to activate organization.');
    }
  }
);

organizationRouter.get(
  '/:organizationId/members',
  resolveTenantContext,
  requirePermission('members:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const members = await listOrganizationMembers(req.tenantContext!.organizationId);
      res.json({ success: true, members });
    } catch (error) {
      handleTenantError(res, error, 'Failed to list organization members.');
    }
  }
);

organizationRouter.post(
  '/:organizationId/members',
  resolveTenantContext,
  requirePermission('members:manage'),
  validateBody(createMemberSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const membership = await createOrInviteMembership({
        organizationId: req.tenantContext!.organizationId,
        targetUserId: req.body.targetUserId,
        targetAuthSubject: req.body.targetAuthSubject,
        targetEmail: req.body.targetEmail,
        targetDisplayName: req.body.targetDisplayName,
        status: req.body.status,
        roleKeys: req.body.roleKeys,
        actorUserId: req.tenantContext!.userId,
        actorRoleKeys: req.tenantContext!.roleKeys,
        actorPermissions: req.tenantContext!.permissions,
      });
      res.status(201).json({ success: true, membership });
    } catch (error) {
      handleTenantError(res, error, 'Failed to create organization membership.');
    }
  }
);

organizationRouter.patch(
  '/:organizationId/members/:membershipId',
  resolveTenantContext,
  requirePermission('members:manage'),
  validateBody(updateMemberStatusSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const orgId = req.tenantContext!.organizationId;
      const membershipId = String(req.params.membershipId);
      const actorRoleKeys = req.tenantContext!.roleKeys;
      const membership = req.body.status === 'ACTIVE'
        ? await activateMembership(orgId, membershipId)
        : req.body.status === 'SUSPENDED'
          ? await suspendMembership(orgId, membershipId, undefined, actorRoleKeys)
          : await revokeMembership(orgId, membershipId, undefined, actorRoleKeys);
      res.json({ success: true, membership });
    } catch (error) {
      handleTenantError(res, error, 'Failed to update membership status.');
    }
  }
);

organizationRouter.get(
  '/:organizationId/roles',
  resolveTenantContext,
  requirePermission('roles:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const roles = await listOrganizationRoles(req.tenantContext!.organizationId);
      res.json({ success: true, roles });
    } catch (error) {
      handleTenantError(res, error, 'Failed to list organization roles.');
    }
  }
);

organizationRouter.post(
  '/:organizationId/roles',
  resolveTenantContext,
  requirePermission('roles:manage'),
  validateBody(createRoleSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const role = await createOrganizationRole({
        organizationId: req.tenantContext!.organizationId,
        key: req.body.key,
        displayName: req.body.displayName,
        permissions: req.body.permissions,
        actorRoleKeys: req.tenantContext!.roleKeys,
        actorPermissions: req.tenantContext!.permissions,
      });
      res.status(201).json({ success: true, role });
    } catch (error) {
      handleTenantError(res, error, 'Failed to create organization role.');
    }
  }
);

organizationRouter.post(
  '/:organizationId/members/:membershipId/roles',
  resolveTenantContext,
  requirePermission('members:manage'),
  validateBody(assignRoleSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      await assignRoleToMembership({
        organizationId: req.tenantContext!.organizationId,
        membershipId: String(req.params.membershipId),
        roleId: req.body.roleId,
        actorUserId: req.tenantContext!.userId,
        actorRoleKeys: req.tenantContext!.roleKeys,
        actorPermissions: req.tenantContext!.permissions,
      });
      res.json({ success: true });
    } catch (error) {
      handleTenantError(res, error, 'Failed to assign role to membership.');
    }
  }
);

organizationRouter.delete(
  '/:organizationId/members/:membershipId/roles/:roleId',
  resolveTenantContext,
  requirePermission('members:manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      await removeRoleFromMembership({
        organizationId: req.tenantContext!.organizationId,
        membershipId: String(req.params.membershipId),
        roleId: String(req.params.roleId),
        actorRoleKeys: req.tenantContext!.roleKeys,
      });
      res.json({ success: true });
    } catch (error) {
      handleTenantError(res, error, 'Failed to remove role from membership.');
    }
  }
);

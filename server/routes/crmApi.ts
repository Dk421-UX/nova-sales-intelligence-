import { Router, Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import { config } from '../config.ts';
import { recordAuthObservabilityEvent } from '../utils/observability.ts';
import { sanitizeSvgContent } from '../utils/svgSanitizer.ts';
import { authenticateIndividualUser, ensureLocalNovaPilotOrg } from '../services/tenant/saasAuthService.ts';
import { buildRefreshCookieHeader, issueRefreshSession } from '../services/tenant/sessionStore.ts';
import { getPilotTenantAdapterConfig } from '../services/tenant/adapters/pilotTenantAdapter.ts';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import {
  authenticateToken,
  AuthRequest,
  requirePermission,
  requireRole,
  resolveTenantContext,
} from '../middleware/auth.ts';
import fs from 'fs';
import path from 'path';
import {
  assertSqliteProjectOwnership,
  getAllProjects, getProjectById, createProject, updateProject, deleteProject, reconfigureProjectType,
  getProjectVersions, getProjectHealth, getProjectLayout, getProjectLayouts, uploadProjectLayout, publishLayout, deleteLayout,
  clearProjectInventory
} from '../services/projectService.ts';
import {
  assertSqlitePropertyOwnership,
  getProperties, createProperty, updateProperty, stageStatusUpdate, archiveProperty, savePropertyGeometry,
  restoreProperty, safeDeleteProperty, saveLayoutCalibration, rollbackLayoutVersion
} from '../services/propertyService.ts';
import {
  previewAdminBulkOperation, executeAdminBulkOperation, listAdminBulkCheckpoints
} from '../services/adminBulkService.ts';
import { getPendingDrafts, publishProjectDrafts, discardDraftChanges } from '../services/publishService.ts';
import {
  applyImport,
  buildPropertyImportErrorReportCsv,
  buildPropertyImportTemplateBuffer,
  generateImportPreview,
  inspectSheetStructure,
  listSqlitePropertyImportHistory,
  parseExcelSheets,
} from '../services/excelService.ts';
import { getAuditLogs, recordAuditLog } from '../services/auditService.ts';
import { extractLayoutFilenameFromUrl, resolveSafeFilePath } from '../services/storage/fileSecurity.ts';
import { officialWebsiteService } from '../services/officialWebsiteService.ts';
import { layoutAnalysisService } from '../services/layoutAnalysisService.ts';
import { uploadLayoutToStorage } from '../services/storageService.ts';
import { tenantDomainService } from '../services/tenantDomainService.ts';
import { listUserOrganizations, PermissionKey, TenantDomainError } from '../services/tenant/index.ts';
import { z } from 'zod';
import { rateLimit, validateBody } from '../middleware/security.ts';

const excelUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) =>
    cb(
      null,
      /\.(xlsx|xls|csv)$/i.test(file.originalname) &&
        [
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'application/vnd.ms-excel',
          'text/csv',
          'application/csv',
          'text/plain',
          'application/octet-stream',
        ].includes(file.mimetype)
    ),
});
const layoutUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 }, fileFilter: (_req, file, cb) => cb(null, /\.(pdf|png|jpe?g|svg)$/i.test(file.originalname)) });
const idSchema = z.string().trim().min(1).max(160);
const loginSchema = z.object({ username: z.string().trim().min(1).max(254), password: z.string().min(1).max(256) }).strict();
const projectSchema = z.object({ name: z.string().trim().min(1).max(255), project_type: z.enum(['PLOT', 'APARTMENT', 'COMMERCIAL']), location: z.string().trim().min(1).max(255), city: z.string().trim().max(100).optional(), description: z.string().max(10000).nullable().optional(), highlights: z.array(z.string().max(300)).max(50).optional(), amenities: z.array(z.string().max(300)).max(100).optional(), status: z.string().max(50).optional(), is_published: z.boolean().optional(), total_area_reference: z.string().max(100).nullable().optional(), total_units_reference: z.number().int().min(0).max(1000000).nullable().optional(), cover_image: z.string().max(2048).nullable().optional() }).strict();
const propertySchema = z.object({ project_id: idSchema, property_type: z.enum(['PLOT', 'APARTMENT', 'COMMERCIAL_SHOP']), property_number: z.string().trim().min(1).max(100), status: z.enum(['AVAILABLE', 'BOOKED', 'REGISTERED', 'SOLD', 'RESERVED', 'BLOCKED']).optional(), section_or_phase: z.string().max(120).nullable().optional(), facing: z.string().max(80).nullable().optional(), area_sqft: z.number().finite().nonnegative().max(100000000).nullable().optional(), price: z.number().finite().nonnegative().max(100000000000).nullable().optional(), building_id: idSchema.nullable().optional(), floor_id: idSchema.nullable().optional(), unit_type: z.string().max(100).nullable().optional(), plinth_area_sqft: z.number().finite().nonnegative().max(100000000).nullable().optional(), common_area_sqft: z.number().finite().nonnegative().max(100000000).nullable().optional(), saleable_area_sqft: z.number().finite().nonnegative().max(100000000).nullable().optional(), carpet_area_sqft: z.number().finite().nonnegative().max(100000000).nullable().optional(), uds_sqft: z.number().finite().nonnegative().max(100000000).nullable().optional(), share_type: z.string().max(100).nullable().optional() }).strict();
const propertyUpdateSchema = propertySchema.omit({ project_id: true, property_type: true, property_number: true }).partial().strict();

function withCrmTenant(
  permission: PermissionKey,
  legacyRoles: ('ADMIN' | 'CRM_STAFF')[] = ['ADMIN', 'CRM_STAFF']
) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (isPostgresEnabled()) {
      return resolveTenantContext(req, res, () => requirePermission(permission)(req, res, next));
    }

    if (!req.user?.id) {
      return res.status(401).json({ error: 'Authentication required. Please log in.' });
    }

    // Multi-tenant SaaS enforcement in SQLite mode:
    // If X-Organization-Id is supplied OR the authenticated user belongs to SaaS workspaces,
    // verify active membership & permission server-side and attach immutable TenantContext.
    const headerOrgId = String(req.headers['x-organization-id'] || '').trim();
    const db = getDb();
    let userMemberships: any[] = [];
    let hasSaasTables = false;
    try {
      hasSaasTables = Boolean(
        db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='saas_organizations'`).get()
      );
      if (hasSaasTables) {
        userMemberships = db
          .prepare(
            `SELECT m.*, o.status AS org_status, o.slug AS org_slug
             FROM saas_memberships m
             JOIN saas_organizations o ON o.id = m.organization_id
             JOIN saas_users u ON u.id = m.user_id
             WHERE (u.id = ? OR u.auth_subject = ?) AND u.is_active = 1`
          )
          .all(req.user.id, req.user.id) as any[];
      }
    } catch {
      userMemberships = [];
    }

    if (headerOrgId || userMemberships.length > 0) {
      let targetOrgId = headerOrgId;
      if (!targetOrgId) {
        const activeMemberships = userMemberships.filter(m => m.status === 'ACTIVE' && m.org_status === 'ACTIVE');
        if (activeMemberships.length === 1) {
          targetOrgId = activeMemberships[0].organization_id;
        } else {
          return res.status(400).json({ error: 'Organization selection is required.', code: 'ORGANIZATION_REQUIRED' });
        }
      }

      const mem = userMemberships.find(m => m.organization_id === targetOrgId);
      if (!mem || mem.status !== 'ACTIVE' || mem.org_status !== 'ACTIVE') {
        return res.status(403).json({
          error: 'Access to this organization workspace is denied.',
          code: 'ORGANIZATION_ACCESS_DENIED',
        });
      }

      const roleKeys: string[] = JSON.parse(mem.role_keys || '[]');
      const permissions: string[] = JSON.parse(mem.permissions || '[]');
      if (permission && !permissions.includes(permission) && !roleKeys.includes('OWNER')) {
        return res.status(403).json({ error: `Missing permission '${permission}'.`, code: 'PERMISSION_DENIED' });
      }

      req.tenantContext = Object.freeze({
        organizationId: targetOrgId,
        membershipId: mem.id,
        membershipVersion: Number(mem.version || 1),
        userId: mem.user_id,
        roleKeys: Object.freeze(roleKeys),
        permissions: Object.freeze(permissions as PermissionKey[]),
        source: 'staff',
        requestId: String((req as any).requestId || `req_${Date.now().toString(36)}`),
      });
      return next();
    }

    // Stage 5.1A Security Hardening:
    // Never allow unverified legacy fallback when multi-tenant SaaS tables exist and a user has no active membership.
    // Only allow explicit legacy compatibility for verified legacy `users` rows mapped to the NOVA pilot workspace in local/test SQLite mode.
    if (hasSaasTables) {
      const legacyUser = db
        .prepare(`SELECT id, username, email, full_name, role, is_active FROM users WHERE id = ? AND is_active = 1 LIMIT 1`)
        .get(req.user.id) as any;
      const pilotSlug = getPilotTenantAdapterConfig().slug;
      const novaOrg = db
        .prepare(`SELECT id FROM saas_organizations WHERE slug = ? AND status = 'ACTIVE' LIMIT 1`)
        .get(pilotSlug) as any;
      if (!legacyUser || !novaOrg || !legacyRoles.includes(legacyUser.role)) {
        return res.status(403).json({
          error: 'Active organization membership is required to access workspace resources.',
          code: 'ORGANIZATION_ACCESS_DENIED',
        });
      }
      const ensured = ensureLocalNovaPilotOrg(db, legacyUser);
      if (!ensured.saasUserId || !ensured.membershipId) {
        return res.status(403).json({
          error: 'Active organization membership is required to access workspace resources.',
          code: 'ORGANIZATION_ACCESS_DENIED',
        });
      }
      req.tenantContext = Object.freeze({
        organizationId: ensured.orgId,
        membershipId: ensured.membershipId,
        membershipVersion: 1,
        userId: ensured.saasUserId,
        roleKeys: Object.freeze([legacyUser.role === 'ADMIN' ? 'ADMIN' : 'INVENTORY_EDITOR']),
        permissions: Object.freeze([permission]),
        source: 'staff',
        requestId: String((req as any).requestId || `req_${Date.now().toString(36)}`),
      });
      return next();
    }

    return requireRole(legacyRoles)(req, res, next);
  };
}

function usePgTenant(req: AuthRequest): boolean {
  return isPostgresEnabled() && Boolean(req.tenantContext);
}

function handleCrmError(res: Response, err: any, fallbackMessage: string, defaultStatus = 500) {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  const status = typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600
    ? err.statusCode
    : defaultStatus;
  const rawMessage = typeof err?.message === 'string' ? err.message : '';
  const looksInternal =
    /sqlite|postgres|syntax error|no such table|column|relation|constraint|stack|econnrefused|enotfound|enoent|eacces|\/server\/|\\server\\/i.test(
      rawMessage
    );
  if (status >= 500 || looksInternal) {
    console.error('[CRM API Error]', { status, code: err?.code, message: rawMessage.slice(0, 200) });
    return res.status(status).json({ error: fallbackMessage, code: status >= 500 ? 'INTERNAL_SERVER_ERROR' : 'REQUEST_ERROR' });
  }
  return res.status(status).json({ error: rawMessage || fallbackMessage });
}

export const crmRouter = Router();

// ==========================================
// AUTHENTICATION
// ==========================================

crmRouter.post(
  '/auth/login',
  rateLimit('crm_auth_login_ip_burst', Number(process.env.LOGIN_IP_RATE_LIMIT || 600), 15 * 60_000, {
    keyStrategy: 'ip',
  }),
  rateLimit('crm_auth_login_ip_failures', Number(process.env.LOGIN_IP_FAILURE_LIMIT || 60), 15 * 60_000, {
    keyStrategy: 'ip',
    onlyCountFailures: true,
    message: 'Too many failed sign-in attempts from this network. Please wait a few minutes and try again.',
  }),
  validateBody(loginSchema),
  rateLimit('crm_auth_login_failures', Number(process.env.LOGIN_RATE_LIMIT || 10), 15 * 60_000, {
    keyStrategy: 'login_account',
    skipSuccessfulRequests: true,
    message: 'Too many failed sign-in attempts. Please wait a few minutes and try again.',
  }),
  async (req: Request, res: Response) => {
  const startedNs = process.hrtime.bigint();
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      recordAuthObservabilityEvent('login_failure', {
        durationMs: Number(process.hrtime.bigint() - startedNs) / 1_000_000,
      });
      return res.status(400).json({ error: 'Username and password are required.' });
    }

    const cleanUsername = String(username).trim();
    const cleanPassword = String(password).trim();

    if (isPostgresEnabled()) {
      const result = await authenticateIndividualUser({ identifier: cleanUsername, password: cleanPassword });
      const primaryOrg = result.organizations?.[0] || null;
      const refresh = await issueRefreshSession(result.user.authSubject, primaryOrg?.organizationId || null, {
        userAgent: req.headers['user-agent'],
        ip: req.ip,
      });
      res.setHeader('Set-Cookie', buildRefreshCookieHeader(refresh.refreshToken, config.nodeEnv === 'production'));
      recordAuthObservabilityEvent('login_success', {
        durationMs: Number(process.hrtime.bigint() - startedNs) / 1_000_000,
      });
      return res.json({
        success: true,
        token: result.token,
        refreshToken: refresh.refreshToken,
        accessTokenExpiresIn: config.accessTokenExpiresIn,
        user: {
          id: result.user.authSubject,
          username: result.user.username || result.user.email,
          email: result.user.email,
          role: primaryOrg?.roleKeys?.includes('OWNER') || primaryOrg?.roleKeys?.includes('ADMIN') ? 'ADMIN' : 'CRM_STAFF',
          fullName: result.user.displayName,
        },
        organizations: result.organizations,
      });
    }

    const db = getDb();
    const user = db.prepare(`
      SELECT * FROM users 
      WHERE (LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)) AND is_active = 1
    `).get(cleanUsername, cleanUsername) as any;

    if (!user) {
      recordAuthObservabilityEvent('login_failure', {
        durationMs: Number(process.hrtime.bigint() - startedNs) / 1_000_000,
      });
      return res.status(401).json({ error: 'Invalid username or password.' });
    }

    let isValid = false;
    try {
      isValid = bcrypt.compareSync(cleanPassword, user.password_hash);
    } catch (e) {
      isValid = false;
    }

    if (!isValid) {
      recordAuthObservabilityEvent('login_failure', {
        durationMs: Number(process.hrtime.bigint() - startedNs) / 1_000_000,
      });
      return res.status(401).json({ error: 'Invalid username or password.' });
    }

    const payload = {
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role,
      fullName: user.full_name
    };

    if (!config.jwtSecret) throw new Error('Authentication is not configured.');
    const token = jwt.sign(payload, config.jwtSecret, { algorithm: 'HS256', expiresIn: config.jwtExpiresIn as jwt.SignOptions['expiresIn'] });

    recordAuthObservabilityEvent('login_success', {
      durationMs: Number(process.hrtime.bigint() - startedNs) / 1_000_000,
    });
    res.json({
      success: true,
      token,
      user: payload
    });
  } catch (err: any) {
    recordAuthObservabilityEvent('login_failure', {
      durationMs: Number(process.hrtime.bigint() - startedNs) / 1_000_000,
    });
    if (err instanceof TenantDomainError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    res.status(500).json({ error: err.message || 'Authentication error.' });
  }
});

crmRouter.get('/auth/me', authenticateToken, async (req: AuthRequest, res: Response) => {
  if (isPostgresEnabled()) {
    try {
      const organizations = await listUserOrganizations(req.user!.id);
      return res.json({ user: req.user, organizations });
    } catch {
      return res.json({ user: req.user, organizations: [] });
    }
  }
  res.json({ user: req.user });
});

// ==========================================
// PROJECTS & CONFIGURATION
// ==========================================

crmRouter.get('/projects', authenticateToken, withCrmTenant('projects:read'), async (req: AuthRequest, res: Response) => {
  try {
    const projects = usePgTenant(req)
      ? await tenantDomainService.listProjects(req.tenantContext!, true)
      : getAllProjects(true, req.tenantContext?.organizationId);
    res.json({ success: true, projects });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to fetch projects.');
  }
});

crmRouter.post('/projects', authenticateToken, withCrmTenant('projects:write'), validateBody(projectSchema), async (req: AuthRequest, res: Response) => {
  try {
    const newProject = usePgTenant(req)
      ? await tenantDomainService.createProject(req.tenantContext!, req.body)
      : createProject(req.body, req.user!.id, req.user!.role, req.tenantContext?.organizationId);
    res.status(201).json({ success: true, project: newProject, message: `Project '${newProject?.name}' created successfully.` });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to create project.', 400);
  }
});

crmRouter.get('/projects/:id', authenticateToken, withCrmTenant('projects:read'), async (req: AuthRequest, res: Response) => {
  try {
    const projectId = req.params.id as string;
    const project = usePgTenant(req)
      ? await tenantDomainService.getProjectById(req.tenantContext!, projectId, true)
      : getProjectById(projectId, true, req.tenantContext?.organizationId);
    if (!project) return res.status(404).json({ error: 'Project not found.' });
    res.json({ success: true, project });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to fetch project.');
  }
});

crmRouter.put('/projects/:id', authenticateToken, withCrmTenant('projects:write'), validateBody(projectSchema.partial()), async (req: AuthRequest, res: Response) => {
  try {
    const projectId = req.params.id as string;
    if (!usePgTenant(req)) assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId);
    const updated = usePgTenant(req)
      ? await tenantDomainService.updateProject(req.tenantContext!, projectId, req.body)
      : updateProject(projectId, req.body, req.user!.id, req.user!.role);
    res.json({ success: true, project: updated });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to update project.');
  }
});

crmRouter.delete('/projects/:id', authenticateToken, withCrmTenant('projects:write', ['ADMIN']), async (req: AuthRequest, res: Response) => {
  try {
    const projectId = req.params.id as string;
    if (!usePgTenant(req)) assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId);
    const result = usePgTenant(req)
      ? await tenantDomainService.deleteProject(req.tenantContext!, projectId)
      : deleteProject(projectId, req.user!.id, req.user!.role);
    res.json({ ...result });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to delete project.');
  }
});

const handleReconfigureProject = async (req: AuthRequest, res: Response) => {
  try {
    const { newType, reason } = req.body;
    if (!newType || !['PLOT', 'APARTMENT', 'COMMERCIAL'].includes(newType)) {
      return res.status(400).json({ error: 'Invalid project type specified.' });
    }
    if (!reason || String(reason).trim() === '') {
      return res.status(400).json({ error: 'Business reason is required for project reconfiguration.' });
    }

    const projectId = req.params.id as string;
    if (!usePgTenant(req)) assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId);
    const updated = usePgTenant(req)
      ? await tenantDomainService.reconfigureProjectType(req.tenantContext!, projectId, newType, String(reason))
      : reconfigureProjectType(projectId, newType, String(reason), req.user!.id, req.user!.role);
    res.json({ success: true, project: updated, message: `Project successfully reconfigured to ${newType}.` });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to reconfigure project type.');
  }
};

crmRouter.post('/projects/:id/reconfigure-type', authenticateToken, withCrmTenant('projects:write', ['ADMIN']), handleReconfigureProject);
crmRouter.post('/projects/:id/reconfigure', authenticateToken, withCrmTenant('projects:write', ['ADMIN']), handleReconfigureProject);

crmRouter.get('/projects/:id/health', authenticateToken, withCrmTenant('projects:read'), async (req: AuthRequest, res: Response) => {
  try {
    const projectId = req.params.id as string;
    if (!usePgTenant(req)) assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId);
    const health = usePgTenant(req)
      ? await tenantDomainService.getProjectHealth(req.tenantContext!, projectId)
      : getProjectHealth(projectId);
    res.json({ success: true, health });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to fetch project health metrics.');
  }
});

crmRouter.get('/projects/:id/versions', authenticateToken, withCrmTenant('projects:read'), async (req: AuthRequest, res: Response) => {
  try {
    const projectId = req.params.id as string;
    if (!usePgTenant(req)) assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId);
    const versions = usePgTenant(req)
      ? await tenantDomainService.getProjectVersions(req.tenantContext!, projectId)
      : getProjectVersions(projectId);
    res.json({ success: true, versions });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to fetch versions.');
  }
});

crmRouter.get('/projects/:id/layout-analysis', authenticateToken, withCrmTenant('projects:read'), async (req: AuthRequest, res: Response) => {
  try {
    const projectId = req.params.id as string;
    if (!usePgTenant(req)) assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId);
    const analysis = usePgTenant(req)
      ? await tenantDomainService.getLayoutAnalysis(req.tenantContext!, projectId)
      : layoutAnalysisService.getLayoutAnalysis(projectId);
    res.json({ success: true, analysis });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to fetch layout analysis.');
  }
});

crmRouter.post('/projects/:id/layout-analysis/approve', authenticateToken, withCrmTenant('projects:write'), async (req: AuthRequest, res: Response) => {
  try {
    const projectId = req.params.id as string;
    if (!usePgTenant(req)) assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId);
    const updated = usePgTenant(req)
      ? await tenantDomainService.approveLayoutAnalysis(req.tenantContext!, projectId, req.body || {})
      : layoutAnalysisService.approveLayoutAnalysis(projectId, req.body, req.user!.id);
    res.json({ success: true, analysis: updated, message: 'Layout analysis approved successfully.' });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to approve layout analysis.');
  }
});

crmRouter.post('/projects/:slug/sync-official', authenticateToken, withCrmTenant('projects:write'), async (req: AuthRequest, res: Response) => {
  try {
    const slug = req.params.slug as string;
    if (!usePgTenant(req)) {
      assertSqliteProjectOwnership(slug, req.tenantContext?.organizationId);
      // Stage 5.1A: Restrict NOVA official website scraper strictly to NOVA or orgs with configured officialWebsiteUrl
      if (req.tenantContext?.organizationId) {
        const orgRow = getDb()
          .prepare(
            `SELECT o.slug, s.custom_config
             FROM saas_organizations o
             LEFT JOIN saas_organization_settings s ON s.organization_id = o.id
             WHERE o.id = ? LIMIT 1`
          )
          .get(req.tenantContext.organizationId) as any;
        let hasOfficialUrl = false;
        try {
          const cfg = orgRow?.custom_config ? JSON.parse(orgRow.custom_config) : {};
          hasOfficialUrl = Boolean(cfg?.officialWebsiteUrl);
        } catch {}
        if (orgRow && orgRow.slug !== 'nova' && !hasOfficialUrl) {
          return res.status(403).json({
            error: 'Official website sync is not configured for this organization.',
            code: 'OFFICIAL_SYNC_NOT_ENABLED',
          });
        }
      }
    }
    const result = usePgTenant(req)
      ? await tenantDomainService.syncOfficialProjectContent(req.tenantContext!, slug)
      : officialWebsiteService.syncProjectContent(slug, req.user!.id, req.user!.role);
    res.json(result);
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to sync project content with official website.');
  }
});

// ==========================================
// LAYOUT VERSION MANAGEMENT & DELETION
// ==========================================

crmRouter.get('/projects/:id/layouts', authenticateToken, withCrmTenant('projects:read'), async (req: AuthRequest, res: Response) => {
  try {
    const projectId = req.params.id as string;
    if (!usePgTenant(req)) assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId);
    const layouts = usePgTenant(req)
      ? await tenantDomainService.getProjectLayouts(req.tenantContext!, projectId)
      : getProjectLayouts(projectId);
    res.json({ success: true, layouts });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to fetch project layouts.');
  }
});

// Stage 5.1A: Authenticated, tenant-scoped private layout file delivery (blocks unauthenticated & cross-tenant access + path traversal)
crmRouter.get('/projects/:id/layouts/:layoutId/file', authenticateToken, withCrmTenant('projects:read'), async (req: AuthRequest, res: Response) => {
  try {
    const projectId = String(req.params.id || '');
    const layoutId = String(req.params.layoutId || '');
    if (!usePgTenant(req)) assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId);

    const layouts = usePgTenant(req)
      ? await tenantDomainService.getProjectLayouts(req.tenantContext!, projectId)
      : getProjectLayouts(projectId);
    const layout = layouts.find((l: any) => l.id === layoutId);
    if (!layout) {
      return res.status(404).json({ error: 'Layout not found in this organization project.', code: 'LAYOUT_NOT_FOUND' });
    }

    const filename = extractLayoutFilenameFromUrl(layout.image_url);
    if (!filename) {
      return res.status(404).json({ error: 'Layout has no local file attachment.', code: 'LAYOUT_FILE_NOT_FOUND' });
    }

    const persistentLayoutsDir = path.join(config.uploadsDir, 'layouts');
    const publicLayoutsDir = path.join(process.cwd(), 'public', 'layouts');
    const resolved = resolveSafeFilePath(persistentLayoutsDir, filename) || resolveSafeFilePath(publicLayoutsDir, filename);
    if (!resolved) {
      return res.status(404).json({ error: 'Layout file not found on storage.', code: 'LAYOUT_FILE_MISSING' });
    }

    if (!usePgTenant(req)) {
      try {
        recordAuditLog({
          entity_type: 'LAYOUT',
          entity_id: layoutId,
          project_id: projectId,
          action: 'PRIVATE_LAYOUT_ACCESSED',
          performed_by: req.user!.id,
          user_role: req.user!.role,
          organization_id: req.tenantContext?.organizationId,
          new_values: { filename: resolved.filename },
        });
      } catch {}
    }

    res.setHeader('Content-Type', resolved.mimeType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=300');
    return res.sendFile(resolved.safePath);
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to stream authorized layout file.');
  }
});

crmRouter.post('/projects/:id/layout', authenticateToken, withCrmTenant('projects:write'), rateLimit('upload', Number(process.env.UPLOAD_RATE_LIMIT || 30), 60_000, { keyStrategy: 'user_or_tenant' }), layoutUpload.single('file'), async (req: AuthRequest, res: Response) => {
  try {
    const projectId = req.params.id as string;
    const { name, layoutType, status, isDraft } = req.body;

    if (!req.file && !req.body.svgContent) {
      return res.status(400).json({ error: 'Layout file or SVG content is required.' });
    }

    let imageUrl: string | undefined = undefined;
    let svgContent: string | undefined = typeof req.body.svgContent === 'string'
      ? sanitizeSvgContent(req.body.svgContent)
      : undefined;

    if (req.file) {
      const ext = path.extname(req.file.originalname).toLowerCase();
      if (!['.pdf', '.jpg', '.jpeg', '.png', '.svg'].includes(ext)) {
        return res.status(400).json({ error: 'Unsupported file format. Supported formats: PDF, JPG, JPEG, PNG, SVG.' });
      }

      let uploadBuffer = req.file.buffer;
      if (ext === '.svg') {
        svgContent = sanitizeSvgContent(req.file.buffer.toString('utf-8'));
        uploadBuffer = Buffer.from(svgContent, 'utf-8');
      }

      const storageResult = await uploadLayoutToStorage(
        projectId,
        uploadBuffer,
        req.file.originalname,
        req.file.mimetype,
        req.tenantContext?.organizationId
      );

      if (storageResult.success && storageResult.publicUrl) {
        imageUrl = storageResult.publicUrl;
      } else {
        const persistentLayoutsDir = path.join(config.uploadsDir, 'layouts');
        const publicLayoutsDir = path.join(process.cwd(), 'public', 'layouts');

        if (!fs.existsSync(persistentLayoutsDir)) fs.mkdirSync(persistentLayoutsDir, { recursive: true });

        const safeFilename = `${projectId.replace(/[^a-zA-Z0-9]/g, '_')}_layout_${Date.now()}${ext}`;
        const persistentPath = path.join(persistentLayoutsDir, safeFilename);
        fs.writeFileSync(persistentPath, uploadBuffer);

        // Stage 5.1A: Only copy PUBLISHED layouts to public/layouts; DRAFT layouts remain strictly private in uploadsDir
        const isDraftUpload = status === 'DRAFT' || isDraft === 'true' || isDraft === true;
        if (!isDraftUpload) {
          if (!fs.existsSync(publicLayoutsDir)) fs.mkdirSync(publicLayoutsDir, { recursive: true });
          const publicPath = path.join(publicLayoutsDir, safeFilename);
          try { fs.writeFileSync(publicPath, uploadBuffer); } catch (e) {}
        }
        imageUrl = `/layouts/${safeFilename}`;

        if (config.nodeEnv === 'production') {
          console.error('[Layout Upload Error] Supabase Storage upload failed:', storageResult.error);
          return res.status(500).json({ error: `Supabase Storage upload failed: ${storageResult.error}` });
        }
      }
    }

    const targetStatus = (status === 'DRAFT' || isDraft === 'true' || isDraft === true) ? 'DRAFT' : 'PUBLISHED';

    const layoutPayload = {
      name: name || 'Official Project Layout',
      layoutType: (layoutType as any) || 'MASTER_PLAN',
      imageUrl,
      svgContent,
      status: targetStatus as 'DRAFT' | 'PUBLISHED',
      referenceStats: {
        uploadedFilename: req.file?.originalname || 'vector_layout.svg',
        uploadedAt: new Date().toISOString(),
        isReviewedByCrm: true
      }
    };

    const layout = usePgTenant(req)
      ? await tenantDomainService.uploadProjectLayout(req.tenantContext!, projectId, layoutPayload)
      : (assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId), uploadProjectLayout(projectId, layoutPayload, req.user!.id, req.user!.role));

    const msg = targetStatus === 'DRAFT'
      ? 'Layout draft uploaded successfully. It is saved in CRM drafts and not yet visible to customers.'
      : 'Official project layout uploaded and published successfully.';

    res.json({ success: true, layout, message: msg });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to upload project layout.');
  }
});

crmRouter.post('/projects/:id/layouts/:layoutId/publish', authenticateToken, withCrmTenant('projects:write'), async (req: AuthRequest, res: Response) => {
  try {
    const projectId = req.params.id as string;
    const layoutId = req.params.layoutId as string;
    if (!usePgTenant(req)) assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId);
    const layout = usePgTenant(req)
      ? await tenantDomainService.publishLayout(req.tenantContext!, projectId, layoutId)
      : publishLayout(layoutId, req.user!.id, req.user!.role);
    res.json({ success: true, layout, message: 'Layout version published successfully.' });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to publish layout.');
  }
});

crmRouter.delete('/projects/:id/layouts/:layoutId', authenticateToken, withCrmTenant('projects:write'), async (req: AuthRequest, res: Response) => {
  try {
    const projectId = req.params.id as string;
    const layoutId = req.params.layoutId as string;
    if (!usePgTenant(req)) assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId);
    const result = usePgTenant(req)
      ? await tenantDomainService.deleteLayout(req.tenantContext!, projectId, layoutId)
      : deleteLayout(layoutId, req.user!.id, req.user!.role);
    res.json({ ...result });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to delete layout.');
  }
});

crmRouter.delete('/projects/:id/layout', authenticateToken, withCrmTenant('projects:write'), async (req: AuthRequest, res: Response) => {
  try {
    const projectId = req.params.id as string;
    if (usePgTenant(req)) {
      const current = await tenantDomainService.getActiveLayout(req.tenantContext!, projectId);
      if (current) {
        await tenantDomainService.deleteLayout(req.tenantContext!, projectId, current.id);
        return res.json({ success: true, message: 'Official layout deleted successfully. Customers will now see layout unavailable.' });
      }
      return res.json({ success: true, message: 'No active layout was found to delete.' });
    }
    assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId);
    const current = getProjectLayout(projectId);
    if (current) {
      deleteLayout(current.id, req.user!.id, req.user!.role);
      res.json({ success: true, message: 'Official layout deleted successfully. Customers will now see layout unavailable.' });
    } else {
      res.json({ success: true, message: 'No active layout was found to delete.' });
    }
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to delete layout.');
  }
});

// ==========================================
// INVENTORY & PROPERTY MANAGEMENT
// ==========================================

crmRouter.get('/properties', authenticateToken, withCrmTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const filter = {
      organizationId: req.tenantContext?.organizationId,
      projectId: req.query.projectId ? String(req.query.projectId) : undefined,
      status: req.query.status ? String(req.query.status) : undefined,
      facing: req.query.facing ? String(req.query.facing) : undefined,
      minArea: req.query.minArea ? parseFloat(String(req.query.minArea)) : undefined,
      maxArea: req.query.maxArea ? parseFloat(String(req.query.maxArea)) : undefined,
      propertyType: req.query.propertyType as any,
      buildingId: req.query.buildingId ? String(req.query.buildingId) : undefined,
      floorId: req.query.floorId ? String(req.query.floorId) : undefined,
      unitType: req.query.unitType ? String(req.query.unitType) : undefined,
      search: req.query.search ? String(req.query.search) : undefined,
      includeSuperseded: req.query.includeSuperseded === 'true',
      includeArchived: req.query.includeArchived === 'true',
      includeDrafts: true,
      limit: req.query.limit ? parseInt(String(req.query.limit), 10) : 500,
      offset: req.query.offset ? parseInt(String(req.query.offset), 10) : 0,
    };

    const result = usePgTenant(req)
      ? await tenantDomainService.listProperties(req.tenantContext!, filter)
      : getProperties(filter);
    res.json({ success: true, total: result.total, properties: result.properties });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to fetch properties.');
  }
});

crmRouter.post('/properties', authenticateToken, withCrmTenant('properties:write'), validateBody(propertySchema), async (req: AuthRequest, res: Response) => {
  try {
    const property = usePgTenant(req)
      ? await tenantDomainService.createProperty(req.tenantContext!, req.body)
      : createProperty(req.body, req.user!.id, req.user!.role, req.tenantContext?.organizationId);
    res.json({ success: true, property });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to create property.', 400);
  }
});

crmRouter.put('/properties/:id', authenticateToken, withCrmTenant('properties:write'), validateBody(propertyUpdateSchema), async (req: AuthRequest, res: Response) => {
  try {
    const isDraft = req.query.draft === 'true';
    const propertyId = req.params.id as string;
    if (!usePgTenant(req)) assertSqlitePropertyOwnership(propertyId, req.tenantContext?.organizationId);
    const property = usePgTenant(req)
      ? await tenantDomainService.updateProperty(req.tenantContext!, propertyId, req.body, isDraft)
      : updateProperty(propertyId, req.body, req.user!.id, req.user!.role, isDraft);
    res.json({ success: true, property });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to update property.', 400);
  }
});

crmRouter.post('/properties/:id/stage-status', authenticateToken, withCrmTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const { status } = req.body;
    if (!status) return res.status(400).json({ error: 'Status is required.' });
    const propertyId = req.params.id as string;
    if (!usePgTenant(req)) assertSqlitePropertyOwnership(propertyId, req.tenantContext?.organizationId);
    const property = usePgTenant(req)
      ? await tenantDomainService.stageStatusUpdate(req.tenantContext!, propertyId, status)
      : stageStatusUpdate(propertyId, status, req.user!.id, req.user!.role);
    res.json({ success: true, property, message: 'Status staged in draft mode. Click Publish when ready to update customer view.' });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to stage status update.', 400);
  }
});

crmRouter.post('/properties/:id/archive', authenticateToken, withCrmTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const { reason } = req.body;
    const propertyId = req.params.id as string;
    if (usePgTenant(req)) {
      await tenantDomainService.archiveProperty(req.tenantContext!, propertyId, reason || 'Archived by CRM Staff');
    } else {
      assertSqlitePropertyOwnership(propertyId, req.tenantContext?.organizationId);
      archiveProperty(propertyId, reason || 'Archived by CRM Staff', req.user!.id, req.user!.role);
    }
    res.json({ success: true, message: 'Property archived safely.' });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to archive property.', 400);
  }
});

// Stage 6.7 Phase F: Restore Archived Property
crmRouter.post('/properties/:id/restore', authenticateToken, withCrmTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const propertyId = req.params.id as string;
    const reason = req.body?.reason || 'Restored by administrator';
    if (usePgTenant(req)) {
      const property = await tenantDomainService.restoreProperty(req.tenantContext!, propertyId, reason);
      return res.json({ success: true, property, message: 'Property restored cleanly.' });
    }
    assertSqlitePropertyOwnership(propertyId, req.tenantContext?.organizationId);
    const property = restoreProperty(propertyId, reason, req.user!.id, req.user!.role);
    res.json({ success: true, property, message: 'Property restored cleanly.' });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to restore property.', 400);
  }
});

// Stage 6.7 Phase F: Safe Deletion Guard (blocks physical deletion whenever dependent business history exists)
crmRouter.delete('/properties/:id', authenticateToken, withCrmTenant('org:manage', ['ADMIN']), async (req: AuthRequest, res: Response) => {
  try {
    const propertyId = req.params.id as string;
    const input = { confirmation: String(req.body?.confirmation || ''), reason: String(req.body?.reason || '') };
    if (usePgTenant(req)) {
      const result = await tenantDomainService.safeDeleteProperty(req.tenantContext!, propertyId, input);
      return res.json({ success: true, ...result });
    }
    assertSqlitePropertyOwnership(propertyId, req.tenantContext?.organizationId);
    const result = safeDeleteProperty(
      propertyId,
      input,
      req.user!.id,
      req.user!.role
    );
    res.json({ success: true, ...result });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to safely delete property.', 400);
  }
});

// Stage 6.7 Phase F: Layout Calibration & Version Rollback
crmRouter.put('/layouts/:id/calibration', authenticateToken, withCrmTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const layoutId = String(req.params.id);
    if (usePgTenant(req)) {
      const result = await tenantDomainService.saveLayoutCalibration(req.tenantContext!, layoutId, req.body || {});
      return res.json({ success: true, ...result });
    }
    const layout = getDb().prepare(`SELECT project_id FROM layouts WHERE id = ?`).get(layoutId) as any;
    if (!layout) return res.status(404).json({ error: 'Layout not found.' });
    assertSqliteProjectOwnership(layout.project_id, req.tenantContext?.organizationId);
    const result = saveLayoutCalibration(layoutId, req.body || {}, req.user!.id, req.user!.role);
    res.json({ success: true, ...result });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to save layout calibration.', 400);
  }
});

crmRouter.post('/projects/:projectId/layouts/:layoutId/rollback', authenticateToken, withCrmTenant('org:manage', ['ADMIN']), async (req: AuthRequest, res: Response) => {
  try {
    const projectId = String(req.params.projectId);
    const layoutId = String(req.params.layoutId);
    const reason = String(req.body?.reason || 'Restored prior layout version');
    if (usePgTenant(req)) {
      const result = await tenantDomainService.rollbackLayoutVersion(req.tenantContext!, projectId, layoutId, reason);
      return res.json({ success: true, ...result });
    }
    assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId);
    const result = rollbackLayoutVersion(
      projectId,
      layoutId,
      reason,
      req.user!.id,
      req.user!.role
    );
    res.json({ success: true, ...result });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to rollback layout version.', 400);
  }
});

// Stage 6.7 Phase G: Administrative Bulk Preview, Transactional Execution & Recovery Checkpoints
crmRouter.post('/admin/bulk/preview', authenticateToken, withCrmTenant('org:manage', ['ADMIN']), async (req: AuthRequest, res: Response) => {
  try {
    const preview = await previewAdminBulkOperation(req.tenantContext!, req.body);
    res.json({ success: true, preview });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to preview bulk operation.', 400);
  }
});

crmRouter.post('/admin/bulk/execute', authenticateToken, withCrmTenant('org:manage', ['ADMIN']), async (req: AuthRequest, res: Response) => {
  try {
    const result = await executeAdminBulkOperation(req.tenantContext!, req.body);
    res.json({ success: true, ...result });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to execute bulk operation.', 400);
  }
});

crmRouter.get('/admin/bulk/checkpoints', authenticateToken, withCrmTenant('org:manage', ['ADMIN']), async (req: AuthRequest, res: Response) => {
  try {
    const checkpoints = await listAdminBulkCheckpoints(req.tenantContext!);
    res.json({ success: true, checkpoints });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to load recovery checkpoints.', 400);
  }
});

crmRouter.post('/properties/:id/geometry', authenticateToken, withCrmTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const { layoutId, geometryData } = req.body;
    if (!layoutId || !geometryData) {
      return res.status(400).json({ error: 'layoutId and geometryData are required.' });
    }
    const propertyId = req.params.id as string;
    if (!usePgTenant(req)) assertSqlitePropertyOwnership(propertyId, req.tenantContext?.organizationId);
    const result = usePgTenant(req)
      ? await tenantDomainService.savePropertyGeometry(req.tenantContext!, propertyId, layoutId, geometryData)
      : savePropertyGeometry(propertyId, layoutId, geometryData, req.user!.id, req.user!.role);
    res.json({ success: true, result });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to map geometry.', 400);
  }
});

// ==========================================
// DRAFT & PUBLISH MANAGEMENT
// ==========================================

crmRouter.get('/drafts', authenticateToken, withCrmTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const projectId = req.query.projectId ? String(req.query.projectId) : undefined;
    if (!usePgTenant(req) && projectId) assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId);
    let drafts = usePgTenant(req)
      ? await tenantDomainService.getPendingDrafts(req.tenantContext!, projectId)
      : getPendingDrafts(projectId);
    if (!usePgTenant(req) && req.tenantContext?.organizationId && !projectId) {
      const orgProjectIds = new Set(
        (getDb().prepare('SELECT id FROM projects WHERE organization_id = ?').all(req.tenantContext.organizationId) as any[]).map(r => r.id)
      );
      drafts = drafts.filter((d: any) => orgProjectIds.has(d.project_id));
    }
    res.json({ success: true, count: drafts.length, drafts });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to fetch drafts.');
  }
});

crmRouter.post('/publish', authenticateToken, withCrmTenant('drafts:publish'), async (req: AuthRequest, res: Response) => {
  try {
    const { projectId } = req.body;
    if (!projectId) return res.status(400).json({ error: 'projectId is required.' });
    if (!usePgTenant(req)) assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId);
    const result = usePgTenant(req)
      ? await tenantDomainService.publishProjectDrafts(req.tenantContext!, projectId)
      : publishProjectDrafts(projectId, req.user!.id, req.user!.role);
    res.json({ success: true, ...result });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to publish draft changes.');
  }
});

crmRouter.post('/discard-drafts', authenticateToken, withCrmTenant('drafts:publish'), async (req: AuthRequest, res: Response) => {
  try {
    const { projectId } = req.body;
    if (!projectId) return res.status(400).json({ error: 'projectId is required.' });
    if (!usePgTenant(req)) assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId);
    const result = usePgTenant(req)
      ? await tenantDomainService.discardDraftChanges(req.tenantContext!, projectId)
      : discardDraftChanges(projectId, req.user!.id, req.user!.role);
    res.json({ success: true, ...result, message: 'All draft changes discarded.' });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to discard drafts.');
  }
});

// ==========================================
// EXCEL / CSV PROPERTY IMPORT PIPELINE
// ==========================================

crmRouter.get('/excel/template', authenticateToken, withCrmTenant('imports:apply'), (_req: AuthRequest, res: Response) => {
  try {
    const buf = buildPropertyImportTemplateBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="viyaan-property-import-template.xlsx"');
    res.send(buf);
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to build property import template.');
  }
});

crmRouter.get('/excel/history', authenticateToken, withCrmTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const projectId = req.query.projectId ? String(req.query.projectId) : undefined;
    const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : 25;
    if (!usePgTenant(req) && projectId) assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId);
    const history = usePgTenant(req)
      ? await tenantDomainService.listPropertyImportHistory(req.tenantContext!, projectId, limit)
      : listSqlitePropertyImportHistory(req.tenantContext?.organizationId, projectId, limit);
    res.json({ success: true, imports: history });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to fetch property import history.');
  }
});

crmRouter.get('/excel/imports/:importId/errors.csv', authenticateToken, withCrmTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const importId = String(req.params.importId || '');
    let rows: any[] = [];
    if (usePgTenant(req)) {
      const data = await tenantDomainService.getPropertyImportWithRows(req.tenantContext!, importId);
      if (!data) return res.status(404).json({ error: 'Import batch not found.' });
      rows = data.rows || [];
    } else {
      const imp = getDb().prepare('SELECT detected_project_id FROM imports WHERE id = ?').get(importId) as any;
      if (!imp) return res.status(404).json({ error: 'Import batch not found.' });
      if (imp.detected_project_id) assertSqliteProjectOwnership(imp.detected_project_id, req.tenantContext?.organizationId);
      rows = getDb().prepare('SELECT * FROM import_rows WHERE import_id = ? ORDER BY row_index ASC').all(importId) as any[];
    }
    const csv = buildPropertyImportErrorReportCsv(rows);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="property-import-errors-${importId}.csv"`);
    res.send(csv);
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to generate import error report.');
  }
});

crmRouter.post('/excel/sheets', authenticateToken, withCrmTenant('imports:apply'), rateLimit('upload', Number(process.env.UPLOAD_RATE_LIMIT || 30), 60_000, { keyStrategy: 'user_or_tenant' }), excelUpload.single('file'), (req: AuthRequest, res: Response) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No Excel or CSV file uploaded.' });
    const sheets = parseExcelSheets(req.file.buffer, req.file.originalname);
    res.json({ success: true, sheets, filename: req.file.originalname });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to parse spreadsheet.', 400);
  }
});

crmRouter.post('/excel/preview', authenticateToken, withCrmTenant('imports:apply'), rateLimit('upload', Number(process.env.UPLOAD_RATE_LIMIT || 30), 60_000, { keyStrategy: 'user_or_tenant' }), excelUpload.single('file'), async (req: AuthRequest, res: Response) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No Excel file uploaded.' });
    const { projectId, sheetName, customMapping } = req.body;
    if (!projectId || !sheetName) {
      return res.status(400).json({ error: 'projectId and sheetName are required.' });
    }

    let parsedCustomMapping: any = undefined;
    if (customMapping) {
      try {
        parsedCustomMapping = typeof customMapping === 'string' ? JSON.parse(customMapping) : customMapping;
      } catch (e) {
        parsedCustomMapping = undefined;
      }
    }

    if (!usePgTenant(req)) assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId);
    const preview = usePgTenant(req)
      ? await tenantDomainService.generateImportPreview(req.tenantContext!, req.file.buffer, req.file.originalname, projectId, sheetName, parsedCustomMapping)
      : generateImportPreview(req.file.buffer, req.file.originalname, projectId, sheetName, req.user!.id, parsedCustomMapping);
    res.json({ success: true, preview });
  } catch (err: any) {
    if (err instanceof TenantDomainError && err.statusCode === 404) {
      return res.status(404).json({ error: err.message, code: err.code });
    }
    let availableHeaders: any[] = [];
    let identifierCandidates: any[] = [];
    try {
      if (req.file && req.body.sheetName) {
        const inspected = inspectSheetStructure(
          req.file.buffer,
          req.body.sheetName,
          req.tenantContext ? undefined : req.body.projectId,
          req.file.originalname
        );
        availableHeaders = inspected.headers;
        identifierCandidates = inspected.candidates;
      }
    } catch (_) {}

    res.status(400).json({
      error: err.message || 'Failed to generate import preview.',
      requiresMapping: Boolean(
        err.message?.includes("couldn't confidently identify") ||
        err.message?.includes('property identifier') ||
        err.code === 'MAPPING_REQUIRED'
      ),
      availableHeaders,
      identifierCandidates
    });
  }
});

crmRouter.post('/excel/apply', authenticateToken, withCrmTenant('imports:apply'), async (req: AuthRequest, res: Response) => {
  try {
    const { importId, skipInvalid, duplicatePolicy, rowActions } = req.body;
    if (!importId) return res.status(400).json({ error: 'importId is required.' });
    const cleanDupPolicy = duplicatePolicy === 'SKIP' || duplicatePolicy === 'IMPORT_NEW_ONLY' || duplicatePolicy === 'UPDATE'
      ? duplicatePolicy
      : undefined;
    if (!usePgTenant(req) && req.tenantContext?.organizationId) {
      const imp = getDb().prepare('SELECT detected_project_id FROM imports WHERE id = ?').get(importId) as any;
      if (!imp) return res.status(404).json({ error: 'Import batch not found.' });
      if (imp.detected_project_id) {
        assertSqliteProjectOwnership(imp.detected_project_id, req.tenantContext.organizationId);
      }
    }
    const result = usePgTenant(req)
      ? await tenantDomainService.applyImport(req.tenantContext!, importId, {
          skipInvalid: Boolean(skipInvalid),
          duplicatePolicy: cleanDupPolicy,
          rowActions: rowActions || undefined,
        })
      : await applyImport(importId, req.user!.id, req.user!.role, {
          skipInvalid: Boolean(skipInvalid),
          duplicatePolicy: cleanDupPolicy,
          rowActions: rowActions || undefined
        });
    if (req.tenantContext?.organizationId) {
      import('../services/intelligence/universalBusinessInsightsService.ts')
        .then(m => m.invalidateBusinessPulseCache(req.tenantContext!.organizationId))
        .catch(() => {});
      import('../services/notifications/notificationIntelligenceService.ts')
        .then(m =>
          m.notificationIntelligenceService.emitNotification(req.tenantContext!, {
            audienceType: 'STAFF',
            eventType: 'IMPORT_COMPLETED',
            priority: 'RELEVANT',
            title: `Property Excel Import Completed`,
            body: `Applied ${result.appliedCount ?? 0} property record(s) (${result.createdCount ?? 0} new, ${result.updatedCount ?? 0} updated).`,
            deepLink: `/workspaces/${req.tenantContext!.organizationId}/properties`,
          })
        )
        .catch(() => {});
    }
    res.json(result);
  } catch (err: any) {
    if (req.tenantContext?.organizationId) {
      import('../services/notifications/notificationIntelligenceService.ts')
        .then(m =>
          m.notificationIntelligenceService.emitNotification(req.tenantContext!, {
            audienceType: 'STAFF',
            eventType: 'IMPORT_FAILED',
            priority: 'IMPORTANT',
            title: `Property Excel Import Failed`,
            body: err?.message || 'An error occurred while applying the Excel property import.',
            deepLink: `/workspaces/${req.tenantContext!.organizationId}/properties`,
          })
        )
        .catch(() => {});
    }
    handleCrmError(res, err, 'Failed to apply import.', 400);
  }
});

// ==========================================
// AUDIT LOGS
// ==========================================

crmRouter.get('/audit-logs', authenticateToken, withCrmTenant('audit:read'), async (req: AuthRequest, res: Response) => {
  try {
    const projectId = req.query.projectId ? String(req.query.projectId) : undefined;
    if (!usePgTenant(req) && projectId) assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId);
    const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : 50;
    const offset = req.query.offset ? parseInt(String(req.query.offset), 10) : 0;
    const logs = usePgTenant(req)
      ? await tenantDomainService.listAuditLogs(req.tenantContext!, projectId, limit, offset)
      : getAuditLogs(projectId, limit, offset, req.tenantContext?.organizationId);
    res.json({ success: true, logs });
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to fetch audit logs.');
  }
});

crmRouter.post('/projects/:id/clear-inventory', authenticateToken, withCrmTenant('properties:write', ['ADMIN', 'CRM_STAFF']), async (req: AuthRequest, res: Response) => {
  try {
    const { confirmation } = req.body;
    const projectId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    if (!usePgTenant(req)) assertSqliteProjectOwnership(projectId, req.tenantContext?.organizationId);
    const result = usePgTenant(req)
      ? await tenantDomainService.clearProjectInventory(req.tenantContext!, projectId, confirmation)
      : await clearProjectInventory(projectId, req.user!.id, req.user!.role, confirmation);
    res.json(result);
  } catch (err: any) {
    handleCrmError(res, err, 'Failed to clear project inventory.', 400);
  }
});

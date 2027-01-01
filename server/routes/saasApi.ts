import crypto from 'crypto';
import { NextFunction, Request, Response, Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import { withPostgresTransaction } from '../db/postgres/transaction.ts';
import { authenticateToken, AuthRequest, optionalAuth, requirePermission, resolveTenantContext, revokeSessionTokenAsync } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { recordAuthObservabilityEvent } from '../utils/observability.ts';
import {
  deleteTenantLogoObject,
  getTenantLogoObject,
  MAX_LOGO_FILE_BYTES,
  putTenantLogoObject,
} from '../services/storage/objectStorage.ts';
import {
  acceptInvitationToken,
  authenticateIndividualUser,
  changeUserPassword,
  completePasswordReset,
  createInvitationToken,
  DEFAULT_ENABLED_MODULES,
  getWorkspaceLogoKey,
  initiatePasswordReset,
  issueAccessTokenForSubject,
  setWorkspaceLogoKey,
  inspectInvitationByToken,
  listOrganizationInvitations,
  listWorkspacesForSubject,
  onboardCompanyWorkspace,
  registerIndividualUser,
  revokeInvitation,
  verifyUserEmailToken,
} from '../services/tenant/saasAuthService.ts';
import {
  buildClearRefreshCookieHeader,
  buildRefreshCookieHeader,
  extractCookieValue,
  issueRefreshSession,
  revokeAllUserRefreshSessions,
  revokeRefreshSession,
  rotateRefreshSession,
} from '../services/tenant/sessionStore.ts';
import { config } from '../config.ts';
import {
  clearTenantBrandLogo,
  uploadAndPersistTenantBrandLogo,
  validateAndMergeBrandingUpdate,
} from '../services/branding/tenantBrandingService.ts';
import {
  invalidateAllOrganizationCaches,
  registerOrganizationCacheInvalidator,
  registerTenantCacheStatsProvider,
  TenantScopedLruCache,
} from '../utils/tenantCache.ts';
import {
  assertNoPrivilegeEscalation,
  invalidateTenantContextCache,
  listOrganizationMembers,
  revokeMembership,
  suspendMembership,
  activateMembership,
  SYSTEM_ROLE_TEMPLATE_MAP,
  updateOrganizationSettings,
} from '../services/tenant/index.ts';
import { recordAuditLog } from '../services/auditService.ts';
import { isValidUuid, PermissionKey, TenantContext, TenantDomainError } from '../services/tenant/types.ts';

function handleSaasError(res: Response, err: unknown, fallback = 'Request failed.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  console.error('[SaaS API Error]', { message: err instanceof Error ? err.message : 'unknown error' });
  return res.status(500).json({ error: fallback });
}

export function withSaasTenant(permission?: PermissionKey) {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (isPostgresEnabled()) {
      return resolveTenantContext(req, res, () => {
        if (!permission) return next();
        return requirePermission(permission)(req, res, next);
      });
    }

    try {
      if (!req.user?.id) {
        return res.status(401).json({ error: 'Authentication required. Please log in.' });
      }
      const paramOrgId = typeof req.params?.organizationId === 'string' ? req.params.organizationId.trim() : '';
      const headerOrgId = typeof req.headers['x-organization-id'] === 'string' ? req.headers['x-organization-id'].trim() : '';
      const orgId = paramOrgId || headerOrgId;
      if (!orgId) {
        return res.status(400).json({ error: 'Organization selection is required.' });
      }

      const db = getDb();
      let mem = db
        .prepare(
          `SELECT m.*, o.status AS org_status, u.is_active AS user_active
           FROM saas_memberships m
           JOIN saas_organizations o ON o.id = m.organization_id
           JOIN saas_users u ON u.id = m.user_id
           WHERE m.organization_id = ? AND (u.id = ? OR u.auth_subject = ?)
           LIMIT 1`
        )
        .get(orgId, req.user.id, req.user.id) as any;

      if (!mem || mem.status !== 'ACTIVE' || mem.org_status !== 'ACTIVE' || mem.user_active === 0) {
        return res.status(403).json({ error: 'Access to this organization workspace is denied.', code: 'ORGANIZATION_ACCESS_DENIED' });
      }

      if (paramOrgId && headerOrgId && paramOrgId.toLowerCase() !== headerOrgId.toLowerCase()) {
        return res.status(400).json({ error: 'Conflicting organization identifiers in route and header.', code: 'ORGANIZATION_ID_CONFLICT' });
      }

      if (!isValidUuid(orgId) || !isValidUuid(mem.id) || !isValidUuid(mem.user_id)) {
        return res.status(403).json({
          error: 'Workspace membership identity is invalid. Please sign out and sign in again or contact your administrator.',
          code: 'INVALID_TENANT_CONTEXT',
        });
      }

      const roleKeys: string[] = JSON.parse(mem.role_keys || '[]');
      const permissions: string[] = JSON.parse(mem.permissions || '[]');
      if (permission && !permissions.includes(permission) && !roleKeys.includes('OWNER')) {
        return res.status(403).json({ error: `Missing permission '${permission}'.`, code: 'PERMISSION_DENIED' });
      }

      req.tenantContext = Object.freeze({
        organizationId: orgId,
        membershipId: mem.id,
        userId: mem.user_id,
        roleKeys: Object.freeze(roleKeys),
        permissions: Object.freeze(permissions as PermissionKey[]),
        membershipVersion: Number(mem.version || 1),
        requestId: typeof (req as any).requestId === 'string' && (req as any).requestId.trim()
          ? (req as any).requestId.trim()
          : crypto.randomUUID(),
        source: 'staff' as const,
      }) as TenantContext;
      next();
    } catch (err) {
      return handleSaasError(res, err, 'Failed to authorize organization workspace.');
    }
  };
}

const registerSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(8).max(256),
  displayName: z.string().trim().min(1).max(150),
  username: z.string().trim().min(2).max(64).optional(),
}).strict();

const loginSchema = z.object({
  identifier: z.string().trim().min(1).max(254),
  password: z.string().min(1).max(256),
}).strict();

const onboardingSchema = z.object({
  companyName: z.string().trim().min(1).max(150),
  organizationSlug: z.string().trim().min(2).max(63).optional(),
  businessCategory: z.string().trim().max(80).optional(),
  businessEmail: z.string().trim().email().max(254).nullable().optional(),
  contactPhone: z.string().trim().max(40).nullable().optional(),
  country: z.string().trim().max(80).optional(),
  publicCatalogEnabled: z.boolean().optional(),
  account: registerSchema.optional(),
}).strict();

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: z.string().min(8).max(256),
}).strict();

const logoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_LOGO_FILE_BYTES, files: 1 },
});

const inviteSchema = z.object({
  email: z.string().trim().email().max(254),
  roleKeys: z.array(z.string().trim().min(2).max(50)).min(1).max(5).optional(),
  expiresInHours: z.number().int().min(1).max(336).optional(),
}).strict();

const acceptInviteSchema = z.object({
  token: z.string().trim().min(16).max(256),
}).strict();

const updateConfigSchema = z.object({
  displayName: z.string().trim().min(1).max(150).optional(),
  branding: z.record(z.string(), z.unknown()).optional(),
  publicCatalogEnabled: z.boolean().optional(),
  businessCategory: z.string().trim().min(1).max(80).optional(),
  businessEmail: z.string().trim().email().max(254).nullable().optional(),
  contactPhone: z.string().trim().max(40).nullable().optional(),
  country: z.string().trim().min(1).max(80).optional(),
  enabledModules: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  locale: z.string().trim().min(2).max(32).optional(),
  timezone: z.string().trim().min(2).max(64).optional(),
}).strict();

export const saasRouter = Router();

// Public platform metadata — STRICT COMPANY PRIVACY: never lists or enumerates companies on the platform
saasRouter.get('/platform-meta', async (_req: Request, res: Response) => {
  try {
    res.json({
      success: true,
      providerName: 'Viyaan AI',
      providerLogoUrl: '/viyaan-ai-logo.png',
      productName: 'Universal Data Intelligence Platform',
      productTagline: 'Bring your business records into one private company workspace—clean customer profiles, resolve duplicates, and make confident decisions.',
      publicShowcases: [],
    });
  } catch (err) {
    handleSaasError(res, err, 'Failed to load platform metadata.');
  }
});

// Server-side session revocation on logout (persisted in DB + clears refresh cookie even if 15m access JWT already expired)
saasRouter.post('/auth/logout', optionalAuth, async (req: AuthRequest, res: Response) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  const rawRefresh =
    extractCookieValue(req.headers.cookie, 'viyaan_refresh_token') ||
    (typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : null);

  if (!token && !rawRefresh) {
    return res.status(401).json({ error: 'Authentication required. Please log in.' });
  }

  if (token) {
    const expSec = typeof (req.user as any)?.exp === 'number' ? (req.user as any).exp : undefined;
    await revokeSessionTokenAsync(token, expSec ? expSec * 1000 : undefined, req.user?.id);
  }
  if (rawRefresh) {
    await revokeRefreshSession(rawRefresh).catch(() => undefined);
  }
  res.setHeader('Set-Cookie', buildClearRefreshCookieHeader(config.nodeEnv === 'production'));
  res.json({ success: true, message: 'Signed out cleanly.' });
});

// Revoke ALL active refresh sessions across all devices for this user
saasRouter.post('/auth/logout-all', authenticateToken, async (req: AuthRequest, res: Response) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (token) {
    const expSec = typeof (req.user as any)?.exp === 'number' ? (req.user as any).exp : undefined;
    await revokeSessionTokenAsync(token, expSec ? expSec * 1000 : undefined, req.user?.id);
  }
  await revokeAllUserRefreshSessions(req.user!.id);
  res.setHeader('Set-Cookie', buildClearRefreshCookieHeader(config.nodeEnv === 'production'));
  res.json({ success: true, message: 'Signed out across all devices.' });
});

// Rotate persistent refresh session and mint fresh short-lived access JWT (15m).
// Triple-layer NAT-safe protection:
// 1) Per-session limit prevents infinite refresh loops from a single browser/device.
// 2) Failure-only per-IP limit stops forged/stale token spraying without penalizing legitimate NAT users.
// 3) High per-IP volumetric ceiling protects against DoS while allowing 100+ simultaneous office users.
saasRouter.post(
  '/auth/refresh',
  rateLimit('auth_refresh_session', Number(process.env.REFRESH_SESSION_RATE_LIMIT || 30), 15 * 60_000, {
    keyStrategy: 'refresh_session',
  }),
  rateLimit('auth_refresh_ip_failures', Number(process.env.REFRESH_IP_FAILURE_LIMIT || 60), 15 * 60_000, {
    keyStrategy: 'ip',
    onlyCountFailures: true,
    message: 'Too many invalid session refresh attempts from this network. Please sign in again shortly.',
  }),
  rateLimit('auth_refresh_ip_burst', Number(process.env.REFRESH_IP_RATE_LIMIT || 600), 15 * 60_000, {
    keyStrategy: 'ip',
  }),
  async (req: Request, res: Response) => {
  const startedNs = process.hrtime.bigint();
  recordAuthObservabilityEvent('refresh_attempt');
  try {
    const rawRefresh = extractCookieValue(req.headers.cookie, 'viyaan_refresh_token') || (typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : '');
    const rotated = await rotateRefreshSession(rawRefresh, {
      userAgent: req.headers['user-agent'],
      ip: req.ip,
    });
    const issued = await issueAccessTokenForSubject(rotated.userId);
    res.setHeader('Set-Cookie', buildRefreshCookieHeader(rotated.nextSession.refreshToken, config.nodeEnv === 'production'));
    const durationMs = Number(process.hrtime.bigint() - startedNs) / 1_000_000;
    recordAuthObservabilityEvent('refresh_success', { durationMs });
    res.json({
      success: true,
      token: issued.token,
      accessTokenExpiresIn: config.accessTokenExpiresIn,
      refreshToken: rotated.nextSession.refreshToken,
      refreshExpiresAt: rotated.nextSession.expiresAt,
      user: issued.user,
      organizations: issued.organizations,
    });
  } catch (err) {
    const durationMs = Number(process.hrtime.bigint() - startedNs) / 1_000_000;
    recordAuthObservabilityEvent('refresh_failure', { durationMs });
    recordAuthObservabilityEvent('session_restoration_failure');
    res.setHeader('Set-Cookie', buildClearRefreshCookieHeader(config.nodeEnv === 'production'));
    handleSaasError(res, err, 'Session refresh failed.');
  }
});

// First-login or voluntary authenticated password change (revokes prior token & all refresh sessions, issues fresh session)
saasRouter.post(
  '/auth/change-password',
  authenticateToken,
  rateLimit('change_password', 15, 15 * 60_000, { keyStrategy: 'user' }),
  validateBody(changePasswordSchema),
  async (req: AuthRequest, res: Response) => {
  try {
    const result = await changeUserPassword({
      authSubject: req.user!.id,
      currentPassword: req.body.currentPassword,
      newPassword: req.body.newPassword,
    });
    const authHeader = req.headers['authorization'];
    const oldToken = authHeader && authHeader.split(' ')[1];
    if (oldToken) {
      const expSec = typeof (req.user as any)?.exp === 'number' ? (req.user as any).exp : undefined;
      await revokeSessionTokenAsync(oldToken, expSec ? expSec * 1000 : undefined, req.user?.id);
    }
    await revokeAllUserRefreshSessions(req.user!.id);
    const freshRefresh = await issueRefreshSession(req.user!.id, null, { userAgent: req.headers['user-agent'], ip: req.ip });
    res.setHeader('Set-Cookie', buildRefreshCookieHeader(freshRefresh.refreshToken, config.nodeEnv === 'production'));
    res.json({ success: true, ...result, refreshToken: freshRefresh.refreshToken, accessTokenExpiresIn: config.accessTokenExpiresIn });
  } catch (err) {
    handleSaasError(res, err, 'Failed to update password.');
  }
});

// Authentication & Registration
saasRouter.post(
  '/auth/register',
  rateLimit('auth_register_ip_burst', Number(process.env.REGISTER_IP_BURST_LIMIT || 120), 15 * 60_000, {
    keyStrategy: 'ip',
  }),
  rateLimit('auth_register_ip_failures', Number(process.env.REGISTER_IP_FAILURE_LIMIT || 30), 15 * 60_000, {
    keyStrategy: 'ip',
    onlyCountFailures: true,
  }),
  validateBody(registerSchema),
  rateLimit('register_identity', 10, 15 * 60_000, {
    keyStrategy: 'email_or_ip',
  }),
  async (req: Request, res: Response) => {
  try {
    const result = await registerIndividualUser(req.body);
    const refresh = await issueRefreshSession(result.user.authSubject, null, { userAgent: req.headers['user-agent'], ip: req.ip });
    res.setHeader('Set-Cookie', buildRefreshCookieHeader(refresh.refreshToken, config.nodeEnv === 'production'));
    res.status(201).json({ success: true, ...result, refreshToken: refresh.refreshToken, accessTokenExpiresIn: config.accessTokenExpiresIn, organizations: [] });
  } catch (err) {
    handleSaasError(res, err, 'Registration failed.');
  }
});

// Triple-layer NAT-safe login protection:
// 1) Volumetric IP DoS ceiling (600/15m) allows 100+ simultaneous legitimate logins behind shared office NAT.
// 2) Failure-only IP spray guard (60/15m, onlyCountFailures: true) blocks credential stuffing across accounts
//    without ever throttling legitimate in-flight concurrent logins on the same IP.
// 3) Per-account+IP brute-force guard (10/15m, skipSuccessfulRequests: true) blocks targeted password guessing
//    without affecting any other colleague on the same network.
saasRouter.post(
  '/auth/login',
  rateLimit('auth_login_ip_burst', Number(process.env.LOGIN_IP_RATE_LIMIT || 600), 15 * 60_000, {
    keyStrategy: 'ip',
  }),
  rateLimit('auth_login_ip_failures', Number(process.env.LOGIN_IP_FAILURE_LIMIT || 60), 15 * 60_000, {
    keyStrategy: 'ip',
    onlyCountFailures: true,
    message: 'Too many failed sign-in attempts from this network. Please wait a few minutes and try again.',
  }),
  validateBody(loginSchema),
  rateLimit('auth_login_failures', Number(process.env.LOGIN_RATE_LIMIT || 10), 15 * 60_000, {
    keyStrategy: 'login_account',
    skipSuccessfulRequests: true,
    message: 'Too many failed sign-in attempts. Please wait a few minutes and try again.',
  }),
  async (req: Request, res: Response) => {
  const startedNs = process.hrtime.bigint();
  try {
    const result = await authenticateIndividualUser(req.body);
    const refresh = await issueRefreshSession(result.user.authSubject, result.organizations?.[0]?.organizationId || null, { userAgent: req.headers['user-agent'], ip: req.ip });
    res.setHeader('Set-Cookie', buildRefreshCookieHeader(refresh.refreshToken, config.nodeEnv === 'production'));
    const durationMs = Number(process.hrtime.bigint() - startedNs) / 1_000_000;
    recordAuthObservabilityEvent('login_success', { durationMs });
    res.json({ success: true, ...result, refreshToken: refresh.refreshToken, accessTokenExpiresIn: config.accessTokenExpiresIn });
  } catch (err) {
    const durationMs = Number(process.hrtime.bigint() - startedNs) / 1_000_000;
    recordAuthObservabilityEvent('login_failure', { durationMs });
    handleSaasError(res, err, 'Login failed.');
  }
});

saasRouter.get(
  '/auth/me',
  authenticateToken,
  rateLimit('workspace_init', Number(process.env.WORKSPACE_INIT_RATE_LIMIT || 180), 60_000, { keyStrategy: 'user' }),
  async (req: AuthRequest, res: Response) => {
  try {
    const organizations = await listWorkspacesForSubject(req.user!.id);
    res.json({
      success: true,
      user: {
        authSubject: req.user!.id,
        email: req.user!.email,
        username: req.user!.username,
        displayName: req.user!.fullName,
      },
      organizations,
    });
  } catch (err) {
    handleSaasError(res, err, 'Failed to load user session.');
  }
});

saasRouter.post(
  '/auth/verify-email',
  rateLimit('verify_email_ip_burst', 120, 15 * 60_000, { keyStrategy: 'ip' }),
  validateBody(z.object({ token: z.string().trim().min(10).max(256) }).strict()),
  rateLimit('verify_email_identity', 15, 15 * 60_000, { keyStrategy: 'email_or_ip', onlyCountFailures: true }),
  async (req: Request, res: Response) => {
  try {
    const result = await verifyUserEmailToken(req.body.token);
    res.json({ success: true, ...result });
  } catch (err) {
    handleSaasError(res, err, 'Email verification failed.');
  }
});

saasRouter.post(
  '/auth/forgot-password',
  rateLimit('forgot_ip_burst', 120, 15 * 60_000, { keyStrategy: 'ip' }),
  validateBody(z.object({ email: z.string().trim().email().max(254) }).strict()),
  rateLimit('forgot_identity', 10, 15 * 60_000, { keyStrategy: 'email_or_ip' }),
  async (req: Request, res: Response) => {
  try {
    const result = await initiatePasswordReset(req.body.email);
    res.json({ success: true, ...result });
  } catch (err) {
    handleSaasError(res, err, 'Password reset request failed.');
  }
});

saasRouter.post(
  '/auth/reset-password',
  rateLimit('reset_password_ip_burst', 120, 15 * 60_000, { keyStrategy: 'ip' }),
  validateBody(z.object({ token: z.string().trim().min(10).max(256), newPassword: z.string().min(8).max(256) }).strict()),
  rateLimit('reset_password_identity', 15, 15 * 60_000, { keyStrategy: 'email_or_ip', onlyCountFailures: true }),
  async (req: Request, res: Response) => {
  try {
    const result = await completePasswordReset(req.body);
    res.json({ success: true, ...result });
  } catch (err) {
    handleSaasError(res, err, 'Password reset failed.');
  }
});

// Company Onboarding (works with existing JWT OR creates new individual owner + company atomically)
saasRouter.post('/onboarding', rateLimit('onboard', 15, 15 * 60_000), optionalAuth, validateBody(onboardingSchema), async (req: AuthRequest, res: Response) => {
  try {
    const result = await onboardCompanyWorkspace({
      existingAuthSubject: req.user?.id,
      account: req.body.account,
      companyName: req.body.companyName,
      organizationSlug: req.body.organizationSlug,
      businessCategory: req.body.businessCategory,
      businessEmail: req.body.businessEmail,
      contactPhone: req.body.contactPhone,
      country: req.body.country,
      publicCatalogEnabled: req.body.publicCatalogEnabled,
    });
    res.status(201).json({ success: true, ...result });
  } catch (err) {
    handleSaasError(res, err, 'Company workspace onboarding failed.');
  }
});

// User Workspace Selection
saasRouter.get(
  '/workspaces',
  authenticateToken,
  rateLimit('workspace_init', Number(process.env.WORKSPACE_INIT_RATE_LIMIT || 180), 60_000, { keyStrategy: 'user' }),
  async (req: AuthRequest, res: Response) => {
  try {
    const organizations = await listWorkspacesForSubject(req.user!.id);
    res.json({ success: true, organizations });
  } catch (err) {
    handleSaasError(res, err, 'Failed to load workspaces.');
  }
});

function buildApplicationProfile(org: { slug: string; display_name: string }, settings: { businessCategory: string; enabledModules: string[]; publicCatalogEnabled: boolean }) {
  const isNova = String(org.slug || '').toLowerCase() === 'nova';
  const isRealEstateTenant = String(settings.businessCategory || '').toLowerCase() === 'real_estate';
  const enabledModules = Array.isArray(settings.enabledModules) ? settings.enabledModules : [];
  const plotExplorerEnabled = isNova || isRealEstateTenant || enabledModules.includes('plot_explorer');
  const propertiesEnabled =
    plotExplorerEnabled ||
    enabledModules.includes('projects') ||
    enabledModules.includes('inventory');
  const applicationName = isNova
    ? 'NOVA Plot Explorer'
    : plotExplorerEnabled
      ? `${org.display_name} Plot Explorer`
      : `${org.display_name} Workspace`;
  return {
    isNovaTenant: isNova,
    isRealEstateTenant,
    propertiesEnabled,
    plotExplorerEnabled,
    applicationName,
    publicStorefrontEnabled: Boolean(settings.publicCatalogEnabled),
    publicStorefrontSlug: org.slug,
  };
}

interface CachedWorkspaceConfigPayload {
  organization: { id: string; slug: string; displayName: string; status: string };
  settings: {
    branding: Record<string, unknown>;
    publicCatalogEnabled: boolean;
    locale: string;
    timezone: string;
    businessCategory: string;
    businessEmail: string;
    contactPhone: string;
    hasLogo: boolean;
    country: string;
    enabledModules: string[];
  };
  applicationProfile: ReturnType<typeof buildApplicationProfile>;
}

const WORKSPACE_CONFIG_CACHE_TTL_MS = Math.max(
  5_000,
  Number(process.env.WORKSPACE_CONFIG_CACHE_TTL_MS || 30_000)
);

// Strictly tenant-scoped non-secret workspace metadata cache (NEVER caches auth/permissions/tenantContext).
const workspaceConfigCache = new TenantScopedLruCache<CachedWorkspaceConfigPayload>({
  namespace: 'workspace_config',
  maxEntries: 500,
  ttlMs: WORKSPACE_CONFIG_CACHE_TTL_MS,
  cloneOnRead: val => ({
    organization: { ...val.organization },
    settings: {
      ...val.settings,
      branding: { ...(val.settings.branding || {}) },
      enabledModules: [...(val.settings.enabledModules || [])],
    },
    applicationProfile: { ...val.applicationProfile },
  }),
});

registerOrganizationCacheInvalidator(orgId => {
  workspaceConfigCache.invalidateOrganization(orgId);
});
registerTenantCacheStatsProvider('workspace_config', () => workspaceConfigCache.getStats());

export function invalidateWorkspaceConfigCache(organizationId?: string): void {
  if (!organizationId) {
    workspaceConfigCache.clear();
    return;
  }
  workspaceConfigCache.invalidateOrganization(organizationId);
}

export function getWorkspaceConfigCacheStats() {
  return workspaceConfigCache.getStats();
}

// Layer B Organization Configuration Read/Update
saasRouter.get(
  '/workspaces/:organizationId/config',
  authenticateToken,
  withSaasTenant('org:read'),
  rateLimit('workspace_init', Number(process.env.WORKSPACE_INIT_RATE_LIMIT || 180), 60_000, { keyStrategy: 'user_or_tenant' }),
  async (req: AuthRequest, res: Response) => {
  try {
    const orgId = req.tenantContext!.organizationId;
    res.setHeader('Cache-Control', 'private, no-cache');

    const cachedPayload = workspaceConfigCache.get(`org:${orgId.toLowerCase()}`);
    if (cachedPayload) {
      return res.json({
        success: true,
        ...cachedPayload,
        tenantContext: req.tenantContext,
      });
    }

    if (isPostgresEnabled()) {
      const row = await withPostgresTransaction({ readOnly: true }, async db => {
        const resQ = await db.query<any>(
          `SELECT o.id, o.slug, o.display_name, o.status,
                  s.branding, s.public_catalog_enabled, s.locale, s.timezone,
                  s.business_category, s.business_email, s.contact_phone,
                  s.logo_storage_key, s.country, s.enabled_modules
           FROM organizations o
           LEFT JOIN organization_settings s ON s.organization_id = o.id
           WHERE o.id = $1::uuid
           LIMIT 1`,
          [orgId]
        );
        return resQ.rows[0] || null;
      });
      if (!row) {
        return res.status(404).json({ error: 'Workspace not found.', code: 'ORGANIZATION_NOT_FOUND' });
      }
      const resolvedSettings = {
        branding: row.branding || {},
        publicCatalogEnabled: Boolean(row.public_catalog_enabled),
        locale: row.locale || 'en-IN',
        timezone: row.timezone || 'Asia/Kolkata',
        businessCategory: row.business_category || 'real_estate',
        businessEmail: row.business_email || '',
        contactPhone: row.contact_phone || '',
        hasLogo: Boolean(row.logo_storage_key),
        country: row.country || 'India',
        enabledModules: Array.isArray(row.enabled_modules) ? row.enabled_modules : DEFAULT_ENABLED_MODULES,
      };
      const payload: CachedWorkspaceConfigPayload = {
        organization: {
          id: row.id,
          slug: row.slug,
          displayName: row.display_name,
          status: row.status,
        },
        settings: resolvedSettings,
        applicationProfile: buildApplicationProfile(row, resolvedSettings),
      };
      workspaceConfigCache.set(`org:${orgId.toLowerCase()}`, orgId, payload);
      return res.json({
        success: true,
        ...payload,
        tenantContext: req.tenantContext,
      });
    }

    const db = getDb();
    const row = db
      .prepare(
        `SELECT o.id, o.slug, o.display_name, o.status,
                s.branding, s.public_catalog_enabled, s.locale, s.timezone,
                s.business_category, s.business_email, s.contact_phone,
                s.logo_storage_key, s.country, s.enabled_modules
         FROM saas_organizations o
         LEFT JOIN saas_organization_settings s ON s.organization_id = o.id
         WHERE o.id = ?
         LIMIT 1`
      )
      .get(orgId) as any;
    if (!row) {
      return res.status(404).json({ error: 'Workspace not found.', code: 'ORGANIZATION_NOT_FOUND' });
    }
    const resolvedSettings = {
      branding: JSON.parse(row.branding || '{}'),
      publicCatalogEnabled: Boolean(row.public_catalog_enabled),
      locale: row.locale || 'en-IN',
      timezone: row.timezone || 'Asia/Kolkata',
      businessCategory: row.business_category || 'real_estate',
      businessEmail: row.business_email || '',
      contactPhone: row.contact_phone || '',
      hasLogo: Boolean(row.logo_storage_key),
      country: row.country || 'India',
      enabledModules: JSON.parse(row.enabled_modules || JSON.stringify(DEFAULT_ENABLED_MODULES)),
    };
    const payload: CachedWorkspaceConfigPayload = {
      organization: { id: row.id, slug: row.slug, displayName: row.display_name, status: row.status },
      settings: resolvedSettings,
      applicationProfile: buildApplicationProfile(row, resolvedSettings),
    };
    workspaceConfigCache.set(`org:${orgId.toLowerCase()}`, orgId, payload);
    res.json({
      success: true,
      ...payload,
      tenantContext: req.tenantContext,
    });
  } catch (err) {
    handleSaasError(res, err, 'Failed to load workspace configuration.');
  }
});

saasRouter.patch('/workspaces/:organizationId/config', authenticateToken, withSaasTenant('org:manage'), validateBody(updateConfigSchema), async (req: AuthRequest, res: Response) => {
  try {
    const orgId = req.tenantContext!.organizationId;
    if (isPostgresEnabled()) {
      let mergedBranding: Record<string, unknown> | undefined = undefined;
      if (req.body.branding !== undefined) {
        const curRes = await withPostgresTransaction({ readOnly: true, tenantContext: req.tenantContext }, async db => {
          const r = await db.query<{ branding: any }>(`SELECT branding FROM organization_settings WHERE organization_id = $1::uuid LIMIT 1`, [orgId]);
          return r.rows[0]?.branding || {};
        });
        mergedBranding = validateAndMergeBrandingUpdate(curRes, req.body.branding as Record<string, unknown>);
      }
      await updateOrganizationSettings(orgId, {
        displayName: req.body.displayName,
        branding: mergedBranding,
        publicCatalogEnabled: req.body.publicCatalogEnabled,
        locale: req.body.locale,
        timezone: req.body.timezone,
      });
      if (
        req.body.businessCategory !== undefined ||
        req.body.businessEmail !== undefined ||
        req.body.contactPhone !== undefined ||
        req.body.country !== undefined ||
        req.body.enabledModules !== undefined
      ) {
        await withPostgresTransaction({ tenantContext: req.tenantContext }, async db => {
          await db.query(
            `UPDATE organization_settings
             SET business_category = COALESCE($2, business_category),
                 business_email = COALESCE($3, business_email),
                 contact_phone = COALESCE($4, contact_phone),
                 country = COALESCE($5, country),
                 enabled_modules = COALESCE($6::jsonb, enabled_modules),
                 updated_at = now()
             WHERE organization_id = $1`,
            [
              orgId,
              req.body.businessCategory ?? null,
              req.body.businessEmail ?? null,
              req.body.contactPhone ?? null,
              req.body.country ?? null,
              req.body.enabledModules ? JSON.stringify(req.body.enabledModules) : null,
            ]
          );
        });
      }
      invalidateAllOrganizationCaches(orgId);
      return res.json({ success: true, branding: mergedBranding });
    }

    const db = getDb();
    const now = new Date().toISOString();
    if (req.body.displayName) {
      db.prepare(`UPDATE saas_organizations SET display_name = ?, updated_at = ? WHERE id = ?`).run(req.body.displayName, now, orgId);
    }
    const existing = db.prepare(`SELECT * FROM saas_organization_settings WHERE organization_id = ?`).get(orgId) as any;
    const nextBranding =
      req.body.branding !== undefined
        ? validateAndMergeBrandingUpdate(existing?.branding || '{}', req.body.branding as Record<string, unknown>)
        : JSON.parse(existing?.branding || '{}');
    const nextPublic = req.body.publicCatalogEnabled !== undefined ? (req.body.publicCatalogEnabled ? 1 : 0) : existing?.public_catalog_enabled;
    const nextCat = req.body.businessCategory ?? existing?.business_category ?? 'real_estate';
    const nextBusinessEmail = req.body.businessEmail !== undefined ? req.body.businessEmail : (existing?.business_email ?? null);
    const nextContactPhone = req.body.contactPhone !== undefined ? req.body.contactPhone : (existing?.contact_phone ?? null);
    const nextCountry = req.body.country ?? existing?.country ?? 'India';
    const nextModules = req.body.enabledModules !== undefined ? req.body.enabledModules : JSON.parse(existing?.enabled_modules || JSON.stringify(DEFAULT_ENABLED_MODULES));
    db.prepare(
      `UPDATE saas_organization_settings
       SET branding = ?, public_catalog_enabled = ?, business_category = ?, business_email = ?, contact_phone = ?, country = ?, enabled_modules = ?, updated_at = ?
       WHERE organization_id = ?`
    ).run(JSON.stringify(nextBranding), nextPublic, nextCat, nextBusinessEmail, nextContactPhone, nextCountry, JSON.stringify(nextModules), now, orgId);
    invalidateAllOrganizationCaches(orgId);
    return res.json({ success: true, branding: nextBranding });
  } catch (err) {
    handleSaasError(res, err, 'Failed to update workspace configuration.');
  }
});

// Organization-Isolated Company Logo Upload / Fetch / Delete (durable public brand assets + PWA/notification icon derivatives)
saasRouter.post(
  '/workspaces/:organizationId/logo',
  authenticateToken,
  withSaasTenant('org:manage'),
  logoUpload.single('logo'),
  async (req: AuthRequest, res: Response) => {
    try {
      const orgId = req.tenantContext!.organizationId;
      if (!req.file?.buffer) {
        return res.status(400).json({ error: 'Logo image file is required.', code: 'LOGO_REQUIRED' });
      }
      // 1. Store durable public brand logo + 192x192 / 512x512 / maskable 512x512 PNG icons
      //    in Supabase Storage (`public-tenant-branding` in production; fails closed if unavailable).
      const publicBrandAssets = await uploadAndPersistTenantBrandLogo({
        organizationId: orgId,
        buffer: req.file.buffer,
      });

      // 2. Persist the durable brand storage key (no ephemeral local-disk logo copy in production).
      const previousKey = await getWorkspaceLogoKey(orgId);
      const durableLogoKey = publicBrandAssets.logoStorageKey || null;
      await setWorkspaceLogoKey(orgId, durableLogoKey);
      invalidateAllOrganizationCaches(orgId);
      if (previousKey && previousKey !== durableLogoKey && previousKey.startsWith(`org/`)) {
        // Best-effort cleanup of any legacy local-private logo key
        if (previousKey.includes('/logos/')) {
          await deleteTenantLogoObject(orgId, previousKey).catch(() => {});
        }
      }
      res.status(201).json({
        success: true,
        hasLogo: true,
        mimeType: publicBrandAssets.logoMimeType || 'image/png',
        sizeBytes: req.file.buffer.length,
        publicBrandAssets,
      });
    } catch (err: any) {
      const message = err instanceof Error ? err.message : 'Failed to upload company logo.';
      const isValidation =
        message.includes('Invalid logo') ||
        message.includes('Unsupported branding image') ||
        message.includes('exceeds') ||
        message.includes('empty');
      const isStorageUnavailable = message.includes('Durable company logo storage') || message.includes('Durable object storage');
      const status = isValidation ? 400 : isStorageUnavailable ? 503 : 500;
      res.status(status).json({ error: message, code: isStorageUnavailable ? 'BRANDING_STORAGE_UNAVAILABLE' : undefined });
    }
  }
);

saasRouter.get(
  '/workspaces/:organizationId/logo',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const orgId = req.tenantContext!.organizationId;
      const key = await getWorkspaceLogoKey(orgId);
      if (!key) {
        return res.status(404).json({ error: 'No custom logo configured for this company.' });
      }
      const { getPublicTenantBrandAssetBytes } = await import('../services/storage/objectStorage.ts');
      const obj = key.includes('/brand/')
        ? await getPublicTenantBrandAssetBytes(orgId, key)
        : await getTenantLogoObject(orgId, key);
      if (!obj) {
        return res.status(404).json({ error: 'Company logo not found.' });
      }
      res.setHeader('Content-Type', obj.mimeType);
      res.setHeader('Cache-Control', 'private, no-cache, must-revalidate');
      res.send(obj.buffer);
    } catch (err: any) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Company logo not found.' });
    }
  }
);

saasRouter.delete(
  '/workspaces/:organizationId/logo',
  authenticateToken,
  withSaasTenant('org:manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const orgId = req.tenantContext!.organizationId;
      const key = await getWorkspaceLogoKey(orgId);
      if (key && key.includes('/logos/')) {
        try {
          await deleteTenantLogoObject(orgId, key);
        } catch {
          // Best-effort legacy cleanup
        }
      }
      await clearTenantBrandLogo(orgId).catch(() => {});
      await setWorkspaceLogoKey(orgId, null);
      invalidateAllOrganizationCaches(orgId);
      res.json({ success: true, hasLogo: false });
    } catch (err) {
      handleSaasError(res, err, 'Failed to remove company logo.');
    }
  }
);

// Employee Invitations Lifecycle
saasRouter.get('/invitations/inspect', rateLimit('invite_inspect', 20, 15 * 60_000), async (req: Request, res: Response) => {
  try {
    const token = String(req.query.token || '');
    const invitation = await inspectInvitationByToken(token);
    res.json({ success: true, invitation });
  } catch (err) {
    handleSaasError(res, err, 'Failed to inspect invitation.');
  }
});

saasRouter.post('/invitations/accept', authenticateToken, validateBody(acceptInviteSchema), async (req: AuthRequest, res: Response) => {
  try {
    const result = await acceptInvitationToken({
      rawToken: req.body.token,
      acceptingAuthSubject: req.user!.id,
    });
    if (result?.organizationId) invalidateTenantContextCache(result.organizationId);
    res.json({ success: true, ...result });
  } catch (err) {
    handleSaasError(res, err, 'Failed to accept invitation.');
  }
});

saasRouter.get('/workspaces/:organizationId/invitations', authenticateToken, withSaasTenant('members:read'), async (req: AuthRequest, res: Response) => {
  try {
    const invitations = await listOrganizationInvitations(req.tenantContext!.organizationId, req.tenantContext!.userId);
    res.json({ success: true, invitations });
  } catch (err) {
    handleSaasError(res, err, 'Failed to load organization invitations.');
  }
});

saasRouter.post('/workspaces/:organizationId/invitations', authenticateToken, withSaasTenant('members:manage'), validateBody(inviteSchema), async (req: AuthRequest, res: Response) => {
  try {
    const result = await createInvitationToken({
      organizationId: req.tenantContext!.organizationId,
      email: req.body.email,
      roleKeys: req.body.roleKeys,
      actorUserId: req.tenantContext!.userId,
      actorRoleKeys: req.tenantContext!.roleKeys,
      actorPermissions: req.tenantContext!.permissions,
      expiresInHours: req.body.expiresInHours,
    });
    res.status(201).json({ success: true, ...result });
  } catch (err) {
    handleSaasError(res, err, 'Failed to create invitation.');
  }
});

saasRouter.post('/workspaces/:organizationId/invitations/:invitationId/revoke', authenticateToken, withSaasTenant('members:manage'), async (req: AuthRequest, res: Response) => {
  try {
    const result = await revokeInvitation(
      req.tenantContext!.organizationId,
      String(req.params.invitationId),
      req.tenantContext!.userId
    );
    res.json({ success: true, ...result });
  } catch (err) {
    handleSaasError(res, err, 'Failed to revoke invitation.');
  }
});

// Workspace Member Directory & Status Control
saasRouter.get('/workspaces/:organizationId/members', authenticateToken, withSaasTenant('members:read'), async (req: AuthRequest, res: Response) => {
  try {
    const orgId = req.tenantContext!.organizationId;
    if (isPostgresEnabled()) {
      const members = await listOrganizationMembers(orgId);
      return res.json({ success: true, members });
    }
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT m.id AS membershipId, m.organization_id AS organizationId, m.user_id AS userId,
                u.email, u.display_name AS displayName, m.status, m.role_keys AS roleKeys,
                m.joined_at AS joinedAt, m.revoked_at AS revokedAt
         FROM saas_memberships m
         JOIN saas_users u ON u.id = m.user_id
         WHERE m.organization_id = ?
         ORDER BY m.created_at ASC`
      )
      .all(orgId) as any[];
    res.json({
      success: true,
      members: rows.map(r => ({
        membershipId: r.membershipId,
        organizationId: r.organizationId,
        userId: r.userId,
        email: r.email,
        displayName: r.displayName,
        status: r.status,
        roleKeys: JSON.parse(r.roleKeys || '[]'),
        joinedAt: r.joinedAt,
        revokedAt: r.revokedAt,
      })),
    });
  } catch (err) {
    handleSaasError(res, err, 'Failed to load workspace members.');
  }
});

saasRouter.patch(
  '/workspaces/:organizationId/members/:membershipId',
  authenticateToken,
  withSaasTenant('members:manage'),
  validateBody(
    z
      .object({
        status: z.enum(['ACTIVE', 'SUSPENDED', 'REVOKED']).optional(),
        roleKeys: z.array(z.enum(['OWNER', 'ADMIN', 'INVENTORY_EDITOR', 'SALES', 'ANALYST', 'VIEWER'])).min(1).max(3).optional(),
      })
      .strict()
      .refine(d => Boolean(d.status || d.roleKeys), { message: 'Either status or roleKeys must be provided.' })
  ),
  async (req: AuthRequest, res: Response) => {
    try {
      const orgId = req.tenantContext!.organizationId;
      const membershipId = String(req.params.membershipId);
      const nextStatus: 'ACTIVE' | 'SUSPENDED' | 'REVOKED' | undefined = req.body.status;
      const nextRoleKeys: string[] | undefined = req.body.roleKeys;

      if (nextRoleKeys) {
        // Compute target permissions from RBAC catalog and block privilege escalation
        const targetPerms = Array.from(
          new Set(nextRoleKeys.flatMap(rk => [...(SYSTEM_ROLE_TEMPLATE_MAP.get(rk)?.permissions || [])]))
        ) as PermissionKey[];
        assertNoPrivilegeEscalation({
          actorRoleKeys: req.tenantContext!.roleKeys,
          actorPermissions: req.tenantContext!.permissions,
          targetRoleKeys: nextRoleKeys,
          targetPermissions: targetPerms,
        });
      }

      if (isPostgresEnabled()) {
        if (nextRoleKeys) {
          await withPostgresTransaction(
            { tenantContext: req.tenantContext! },
            async pg => {
              // Verify target membership belongs to this organization and enforce last-active-OWNER protection
              const curMemRes = await pg.query<{ status: string; is_owner: boolean }>(
                `SELECT m.status,
                        EXISTS(
                          SELECT 1 FROM membership_roles mr
                          JOIN organization_roles r ON r.organization_id = mr.organization_id AND r.id = mr.role_id
                          WHERE mr.organization_id = m.organization_id AND mr.membership_id = m.id AND r.key = 'OWNER'
                        ) AS is_owner
                 FROM organization_memberships m
                 WHERE m.organization_id = $1::uuid AND m.id = $2::uuid
                 LIMIT 1`,
                [orgId, membershipId]
              );
              const curMem = curMemRes.rows[0];
              if (!curMem) {
                throw new TenantDomainError(404, 'MEMBERSHIP_NOT_FOUND', 'Membership not found in this organization.');
              }
              if (curMem.is_owner && curMem.status === 'ACTIVE' && !nextRoleKeys.includes('OWNER')) {
                const ownerCntRes = await pg.query<{ c: string }>(
                  `SELECT COUNT(DISTINCT m.id)::text AS c
                   FROM organization_memberships m
                   JOIN membership_roles mr ON mr.organization_id = m.organization_id AND mr.membership_id = m.id
                   JOIN organization_roles r ON r.organization_id = mr.organization_id AND r.id = mr.role_id
                   WHERE m.organization_id = $1::uuid AND m.status = 'ACTIVE' AND r.key = 'OWNER'`,
                  [orgId]
                );
                if (Number(ownerCntRes.rows[0]?.c || 0) <= 1) {
                  throw new TenantDomainError(
                    409,
                    'LAST_OWNER_PROTECTED',
                    'Cannot suspend, revoke, or demote the last active organization owner. Assign another owner first.'
                  );
                }
              }

              const roleRows = await pg.query<{ id: string; key: string }>(
                `SELECT id, key FROM organization_roles WHERE organization_id = $1::uuid AND key = ANY($2::text[])`,
                [orgId, nextRoleKeys]
              );
              if (roleRows.rows.length === 0) {
                throw new TenantDomainError(400, 'INVALID_ROLES', 'No matching organization roles found.');
              }
              await pg.query(`DELETE FROM membership_roles WHERE organization_id = $1::uuid AND membership_id = $2::uuid`, [orgId, membershipId]);
              for (const r of roleRows.rows) {
                await pg.query(
                  `INSERT INTO membership_roles (organization_id, membership_id, role_id, assigned_by) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid)`,
                  [orgId, membershipId, r.id, req.tenantContext!.userId]
                );
              }
              await pg.query(`UPDATE organization_memberships SET version = version + 1, updated_at = now() WHERE organization_id = $1::uuid AND id = $2::uuid`, [orgId, membershipId]);
            }
          );
          invalidateTenantContextCache(orgId);
        }
        let membership: any = undefined;
        if (nextStatus) {
          membership = nextStatus === 'ACTIVE'
            ? await activateMembership(orgId, membershipId)
            : nextStatus === 'SUSPENDED'
              ? await suspendMembership(orgId, membershipId, undefined, req.tenantContext!.roleKeys)
              : await revokeMembership(orgId, membershipId, undefined, req.tenantContext!.roleKeys);
          invalidateTenantContextCache(orgId);
        }
        return res.json({ success: true, membership, roleKeys: nextRoleKeys });
      }

      const db = getDb();
      const now = new Date().toISOString();
      const targetMem = db
        .prepare(`SELECT id, role_keys, permissions, status FROM saas_memberships WHERE organization_id = ? AND id = ? LIMIT 1`)
        .get(orgId, membershipId) as any;
      if (!targetMem) {
        return res.status(404).json({ error: 'Membership not found in this organization.', code: 'MEMBERSHIP_NOT_FOUND' });
      }

      const currentRoles: string[] = JSON.parse(targetMem.role_keys || '[]');
      const removingOwner =
        currentRoles.includes('OWNER') &&
        targetMem.status === 'ACTIVE' &&
        ((nextStatus && nextStatus !== 'ACTIVE') || (nextRoleKeys && !nextRoleKeys.includes('OWNER')));

      // Stage 5.1D: Never allow suspending, revoking, or demoting the last active OWNER
      if (removingOwner) {
        const allActive = db
          .prepare(`SELECT id, role_keys FROM saas_memberships WHERE organization_id = ? AND status = 'ACTIVE'`)
          .all(orgId) as any[];
        const activeOwners = allActive.filter(m => {
          try { return (JSON.parse(m.role_keys || '[]') as string[]).includes('OWNER'); } catch { return false; }
        });
        if (activeOwners.length <= 1) {
          return res.status(409).json({
            error: 'Cannot suspend, revoke, or demote the last active organization owner. Assign another owner first.',
            code: 'LAST_OWNER_PROTECTED',
          });
        }
      }

      const finalStatus = nextStatus || targetMem.status;
      const finalRoleKeys = nextRoleKeys || currentRoles;
      const finalPerms = nextRoleKeys
        ? Array.from(new Set(nextRoleKeys.flatMap(rk => [...(SYSTEM_ROLE_TEMPLATE_MAP.get(rk)?.permissions || [])])))
        : JSON.parse(targetMem.permissions || '[]');

      db.prepare(
        `UPDATE saas_memberships
         SET status = ?, role_keys = ?, permissions = ?, revoked_at = ?, version = version + 1, updated_at = ?
         WHERE organization_id = ? AND id = ?`
      ).run(
        finalStatus,
        JSON.stringify(finalRoleKeys),
        JSON.stringify(finalPerms),
        finalStatus === 'REVOKED' ? now : null,
        now,
        orgId,
        membershipId
      );

      recordAuditLog({
        entity_type: 'CONFIG',
        entity_id: membershipId,
        action: nextRoleKeys ? 'UPDATE_MEMBER_ROLE' : 'UPDATE_MEMBER_STATUS',
        old_values: { status: targetMem.status, roleKeys: currentRoles },
        new_values: { status: finalStatus, roleKeys: finalRoleKeys },
        performed_by: req.tenantContext!.userId,
        user_role: req.tenantContext!.roleKeys[0] || 'OWNER',
      });

      invalidateTenantContextCache(orgId);
      res.json({ success: true, status: finalStatus, roleKeys: finalRoleKeys });
    } catch (err) {
      handleSaasError(res, err, 'Failed to update membership.');
    }
  }
);

// Stage 5.1B: Validated, rate-limited, honeypot-protected public contact enquiry endpoint
const publicContactSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  workEmail: z.string().trim().email().max(254),
  companyName: z.string().trim().min(2).max(150),
  industry: z.string().trim().min(2).max(80).optional(),
  message: z.string().trim().min(10).max(2000),
  website: z.string().max(200).optional(), // honeypot field — must stay empty for human submissions
}).strict();

saasRouter.post(
  '/contact',
  rateLimit('public_contact', 5, 15 * 60_000),
  validateBody(publicContactSchema),
  async (req: Request, res: Response) => {
    try {
      // Silently accept honeypot bot submissions without processing
      if (req.body.website && String(req.body.website).trim().length > 0) {
        return res.status(200).json({
          success: true,
          referenceId: `inq_ack_${Date.now().toString(36)}`,
          message: 'Thank you. Your enquiry has been received by the Viyaan AI team.',
        });
      }
      const referenceId = `inq_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      console.info('[Viyaan AI Public Contact]', {
        referenceId,
        companyName: req.body.companyName,
        industry: req.body.industry || 'unspecified',
      });
      return res.status(201).json({
        success: true,
        referenceId,
        message: 'Thank you for contacting Viyaan AI. Your request has been recorded for review.',
      });
    } catch (err) {
      handleSaasError(res, err, 'Unable to submit contact request right now.');
    }
  }
);

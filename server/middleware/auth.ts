import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import {
  clearSessionMemoryCacheForTests,
  isAccessTokenRevokedPersistent,
  isAccessTokenRevokedSqliteSync,
  persistRevokedAccessToken,
} from '../services/tenant/sessionStore.ts';
import {
  clearTenantContextCacheForTests,
  isValidUuid,
  PermissionKey,
  resolveTenantContextForSubject,
  TenantContext,
  TenantDomainError,
  verifyPermissionGrant,
} from '../services/tenant/index.ts';

export interface AuthenticatedUser {
  id: string;
  username: string;
  email: string;
  role: 'ADMIN' | 'CRM_STAFF';
  fullName: string;
}

export interface AuthRequest extends Request {
  user?: AuthenticatedUser;
  tenantContext?: TenantContext;
}

// Server-side revoked session token registry (keyed by SHA-256 hash of token -> expiry epoch ms)
const revokedTokenHashes = new Map<string, number>();

function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function revokeSessionToken(token: string, expiresAtMs?: number, userId?: string): void {
  if (!token) return;
  const now = Date.now();
  // Prune expired entries opportunistically
  if (revokedTokenHashes.size > 1000) {
    for (const [hash, exp] of revokedTokenHashes.entries()) {
      if (exp <= now) revokedTokenHashes.delete(hash);
    }
  }
  revokedTokenHashes.set(hashSessionToken(token), expiresAtMs || now + 24 * 3600_000);
  void persistRevokedAccessToken(token, userId || null, expiresAtMs);
}

export async function revokeSessionTokenAsync(token: string, expiresAtMs?: number, userId?: string): Promise<void> {
  if (!token) return;
  const now = Date.now();
  if (revokedTokenHashes.size > 1000) {
    for (const [hash, exp] of revokedTokenHashes.entries()) {
      if (exp <= now) revokedTokenHashes.delete(hash);
    }
  }
  revokedTokenHashes.set(hashSessionToken(token), expiresAtMs || now + 24 * 3600_000);
  await persistRevokedAccessToken(token, userId || null, expiresAtMs);
}

export function isSessionTokenRevoked(token: string): boolean {
  const hash = hashSessionToken(token);
  const exp = revokedTokenHashes.get(hash);
  if (!exp) return false;
  if (exp <= Date.now()) {
    revokedTokenHashes.delete(hash);
    return false;
  }
  return true;
}

export function clearAuthRevocationMemoryForTests(): void {
  revokedTokenHashes.clear();
  clearSessionMemoryCacheForTests();
  clearTenantContextCacheForTests();
}

function verifyAndAttachJwt(token: string, req: AuthRequest, res: Response, next: NextFunction) {
  if (!config.jwtSecret) return res.status(503).json({ error: 'Authentication is not configured.' });
  jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }, (err, decoded) => {
    if (err) {
      return res.status(403).json({ error: 'Invalid or expired session token.' });
    }
    if (!decoded || typeof decoded !== 'object' || !(decoded as any).id || !(decoded as any).role) {
      return res.status(403).json({ error: 'Invalid session token.' });
    }
    req.user = decoded as AuthenticatedUser;
    next();
  });
}

// Optional test hook for deterministic fail-closed revocation testing
let revocationCheckerOverride: ((token: string) => Promise<boolean>) | null = null;
export function setRevocationCheckerForTests(fn: ((token: string) => Promise<boolean>) | null): void {
  revocationCheckerOverride = fn;
}

export function authenticateToken(req: AuthRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Authentication required. Please log in.' });
  }

  if (isSessionTokenRevoked(token)) {
    return res.status(401).json({ error: 'Session has been signed out. Please sign in again.', code: 'SESSION_REVOKED' });
  }

  if (!revocationCheckerOverride && !isPostgresEnabled()) {
    try {
      if (isAccessTokenRevokedSqliteSync(token)) {
        return res.status(401).json({ error: 'Session has been signed out. Please sign in again.', code: 'SESSION_REVOKED' });
      }
      return verifyAndAttachJwt(token, req, res, next);
    } catch (err: any) {
      console.error('[Auth] Revocation check failed (SQLite) — failing closed:', err?.message || err);
      return res.status(503).json({
        error: 'Authentication verification is temporarily unavailable. Please retry shortly.',
        code: 'AUTH_REVOCATION_UNAVAILABLE',
      });
    }
  }

  const checkFn = revocationCheckerOverride || isAccessTokenRevokedPersistent;
  return checkFn(token)
    .then(revoked => {
      if (revoked) {
        return res.status(401).json({ error: 'Session has been signed out. Please sign in again.', code: 'SESSION_REVOKED' });
      }
      return verifyAndAttachJwt(token, req, res, next);
    })
    .catch((err: any) => {
      // Fail closed: NEVER accept a token when revocation verification fails
      console.error('[Auth] Persistent revocation check failed — failing closed:', err?.message || err);
      return res.status(503).json({
        error: 'Authentication verification is temporarily unavailable. Please retry shortly.',
        code: 'AUTH_REVOCATION_UNAVAILABLE',
      });
    });
}

export function requireRole(allowedRoles: ('ADMIN' | 'CRM_STAFF')[]) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Unauthorized request.' });
    }
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ error: `Forbidden: requires one of roles [${allowedRoles.join(', ')}]` });
    }
    next();
  };
}

export function optionalAuth(req: AuthRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token || !config.jwtSecret || isSessionTokenRevoked(token)) {
    return next();
  }

  const verify = () => {
    jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }, (err, decoded) => {
      if (!err && decoded && typeof decoded === 'object' && (decoded as any).id) {
        req.user = decoded as AuthenticatedUser;
      }
      next();
    });
  };

  if (!revocationCheckerOverride && !isPostgresEnabled()) {
    try {
      if (isAccessTokenRevokedSqliteSync(token)) return next();
      return verify();
    } catch {
      return next();
    }
  }

  const checkFn = revocationCheckerOverride || isAccessTokenRevokedPersistent;
  void checkFn(token)
    .then(revoked => {
      if (revoked) return next();
      return verify();
    })
    .catch(() => next());
}

function readSingleString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (Array.isArray(value) && typeof value[0] === 'string' && value[0].trim()) return value[0].trim();
  return undefined;
}

export async function resolveTenantContext(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    if (!req.user?.id) {
      return res.status(401).json({ error: 'Authentication required. Please log in.' });
    }
    if (!isPostgresEnabled()) {
      return res.status(503).json({ error: 'Organization tenant service is not enabled.' });
    }

    const paramOrgId = readSingleString(req.params?.organizationId);
    const headerOrgId = readSingleString(req.headers['x-organization-id']);
    if (paramOrgId && headerOrgId && paramOrgId.toLowerCase() !== headerOrgId.toLowerCase()) {
      return res.status(400).json({ error: 'Conflicting organization identifiers in route and header.' });
    }

    const organizationId = paramOrgId || headerOrgId;
    const organizationSlug = !organizationId
      ? readSingleString(req.params?.organizationSlug) || readSingleString(req.headers['x-organization-slug'])
      : undefined;

    if (!organizationId && !organizationSlug) {
      return res.status(400).json({ error: 'Organization selection is required.' });
    }

    const rawRequestId = readSingleString(req.headers['x-request-id']);
    const requestId = isValidUuid(rawRequestId) ? rawRequestId : crypto.randomUUID();

    req.tenantContext = await resolveTenantContextForSubject({
      authSubject: req.user.id,
      organizationId,
      organizationSlug,
      requestId,
      source: 'staff',
    });

    next();
  } catch (error) {
    if (error instanceof TenantDomainError) {
      return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    console.error('[TenantContext Error]', {
      message: error instanceof Error ? error.message : 'unknown error',
    });
    return res.status(500).json({ error: 'Failed to resolve organization context.' });
  }
}

export function requirePermission(permission: PermissionKey | string) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user?.id) {
      return res.status(401).json({ error: 'Authentication required. Please log in.' });
    }
    if (!req.tenantContext) {
      return res.status(403).json({ error: 'Organization tenant context is required.' });
    }
    if (!verifyPermissionGrant(req.tenantContext, permission)) {
      return res.status(403).json({
        error: `Forbidden: requires permission '${String(permission)}'.`,
        code: 'PERMISSION_DENIED',
      });
    }
    next();
  };
}

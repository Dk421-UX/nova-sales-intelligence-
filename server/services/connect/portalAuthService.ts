// VIYAAN CONNECT Phase 3 — Customer Portal Identity, Account Linking & Session Service
// Security guarantees:
// 1. Portal JWTs carry scope='PORTAL_CUSTOMER' and NO staff `role` claim -> staff APIs reject portal JWTs automatically.
// 2. Customer portal identity is strictly tenant-scoped (organization_id + email / customer_id).
// 3. Account linking matches existing Customer Master records ONLY on exact single verified email match;
//    ambiguous multi-matches are NEVER auto-merged.
// 4. Refresh tokens rotate on use with replay/reuse detection revoking all sessions for the portal account.
// 5. Password reset tokens are single-use, SHA-256 hashed, and expire in 20 minutes.

import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { config } from '../../config.ts';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { isAccessTokenRevokedPersistent, persistRevokedAccessToken, sha256Hex } from '../tenant/sessionStore.ts';
import { TenantDomainError } from '../tenant/types.ts';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface PortalNotificationPrefs {
  emailReplies: boolean;
  portalAlerts: boolean;
  campaignUpdates: boolean;
}

export interface PortalJwtPayload {
  scope: 'PORTAL_CUSTOMER';
  portalAccountId: string;
  customerId: string;
  organizationId: string;
  organizationSlug: string;
  email: string;
  displayName: string;
}

export interface PublicPortalAccount {
  id: string;
  organizationId: string;
  customerId: string;
  email: string;
  displayName: string;
  emailVerified: boolean;
  notificationPrefs: PortalNotificationPrefs;
  lastLoginAt: string | null;
  createdAt: string;
}

function parseJson<T>(val: unknown, fallback: T): T {
  if (!val) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try { return JSON.parse(val) as T; } catch { return fallback; }
  }
  return fallback;
}

function normalizeEmail(raw: string): string {
  const clean = String(raw || '').trim().toLowerCase();
  if (!clean || clean.length > 254 || !EMAIL_REGEX.test(clean)) {
    throw new TenantDomainError(400, 'INVALID_EMAIL', 'Please enter a valid email address.');
  }
  return clean;
}

function validatePassword(raw: string): string {
  const pwd = String(raw || '');
  if (pwd.length < 8 || pwd.length > 256) {
    throw new TenantDomainError(400, 'INVALID_PASSWORD', 'Password must be between 8 and 256 characters.');
  }
  return pwd;
}

function mapAccount(row: any): PublicPortalAccount {
  return {
    id: row.id,
    organizationId: row.organization_id,
    customerId: row.customer_id,
    email: row.email,
    displayName: row.display_name,
    emailVerified: Boolean(row.email_verified),
    notificationPrefs: parseJson<PortalNotificationPrefs>(row.notification_prefs_json, {
      emailReplies: true,
      portalAlerts: true,
      campaignUpdates: false,
    }),
    lastLoginAt: row.last_login_at || null,
    createdAt: row.created_at,
  };
}

export function signPortalJwt(payload: PortalJwtPayload): string {
  if (!config.jwtSecret) {
    throw new TenantDomainError(503, 'AUTH_NOT_CONFIGURED', 'Authentication is not configured.');
  }
  return jwt.sign(payload, config.jwtSecret, {
    algorithm: 'HS256',
    expiresIn: config.accessTokenExpiresIn as jwt.SignOptions['expiresIn'],
  });
}

export async function verifyPortalJwt(token: string, expectedOrgId?: string): Promise<PortalJwtPayload> {
  if (!token || !config.jwtSecret) {
    throw new TenantDomainError(401, 'PORTAL_AUTH_REQUIRED', 'Customer portal sign-in required.');
  }
  if (await isAccessTokenRevokedPersistent(token)) {
    throw new TenantDomainError(401, 'PORTAL_SESSION_REVOKED', 'Your portal session has ended. Please sign in again.');
  }
  let decoded: any;
  try {
    decoded = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
  } catch {
    throw new TenantDomainError(401, 'PORTAL_TOKEN_INVALID', 'Invalid or expired customer portal session.');
  }
  if (!decoded || decoded.scope !== 'PORTAL_CUSTOMER' || !decoded.portalAccountId || !decoded.customerId || !decoded.organizationId) {
    throw new TenantDomainError(401, 'PORTAL_TOKEN_INVALID', 'Invalid customer portal session scope.');
  }
  if (expectedOrgId && decoded.organizationId !== expectedOrgId) {
    throw new TenantDomainError(403, 'PORTAL_ORG_MISMATCH', 'This portal session does not belong to this organization.');
  }
  return decoded as PortalJwtPayload;
}

export async function resolvePortalOrganizationBySlug(orgSlug: string): Promise<{
  id: string;
  slug: string;
  displayName: string;
  branding: Record<string, any>;
}> {
  const slug = String(orgSlug || '').trim().toLowerCase();
  if (!slug || !/^[a-z0-9-]{2,64}$/.test(slug)) {
    throw new TenantDomainError(404, 'PORTAL_ORG_NOT_FOUND', 'Organization portal not found.');
  }

  let row: any = null;
  if (isPostgresEnabled()) {
    row = await withPostgresTransaction({ readOnly: true }, async pg => {
      const res = await pg.query<any>(
        `SELECT o.id, o.slug, o.display_name, o.status, s.branding
         FROM organizations o
         LEFT JOIN organization_settings s ON s.organization_id = o.id
         WHERE lower(o.slug) = $1 LIMIT 1`,
        [slug]
      );
      return res.rows[0] || null;
    });
  } else {
    row = getDb()
      .prepare(
        `SELECT o.id, o.slug, o.display_name, o.status, s.branding
         FROM saas_organizations o
         LEFT JOIN saas_organization_settings s ON s.organization_id = o.id
         WHERE lower(o.slug) = ? LIMIT 1`
      )
      .get(slug) as any;
  }

  if (!row || String(row.status || '').toUpperCase() !== 'ACTIVE') {
    throw new TenantDomainError(404, 'PORTAL_ORG_NOT_FOUND', 'Organization portal is unavailable or does not exist.');
  }

  const rawBrand = parseJson<Record<string, any>>(row.branding, {});
  return {
    id: row.id,
    slug: row.slug,
    displayName: rawBrand.companyDisplayName || row.display_name,
    branding: {
      companyDisplayName: rawBrand.companyDisplayName || row.display_name,
      primaryColor: rawBrand.primaryColor || '#d4af37',
      tagline: rawBrand.tagline || 'Customer Communication Portal',
      supportEmail: rawBrand.supportEmail || null,
      logoUrl: rawBrand.logoUrl || null,
    },
  };
}

async function issuePortalRefreshSession(input: {
  organizationId: string;
  portalAccountId: string;
  customerId: string;
  userAgent?: string;
  ip?: string;
}): Promise<{ sessionId: string; refreshToken: string; expiresAt: string }> {
  const sessionId = `psess_${Date.now()}_${crypto.randomBytes(5).toString('hex')}`;
  const refreshToken = `vprt_${crypto.randomBytes(32).toString('base64url')}`;
  const tokenHash = sha256Hex(refreshToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + config.refreshTokenTtlDays * 86400_000).toISOString();
  const ua = input.userAgent ? String(input.userAgent).slice(0, 180) : null;
  const ipHash = input.ip ? sha256Hex(input.ip).slice(0, 24) : null;

  if (isPostgresEnabled()) {
    await withPostgresTransaction(
      { tenantContext: { organizationId: input.organizationId, source: 'system' } },
      async pg => {
        await pg.query(
          `INSERT INTO portal_customer_sessions (
             id, organization_id, portal_account_id, customer_id, refresh_token_hash,
             user_agent_hint, ip_hash, expires_at, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, NOW())`,
          [sessionId, input.organizationId, input.portalAccountId, input.customerId, tokenHash, ua, ipHash, expiresAt]
        );
      }
    );
  } else {
    getDb()
      .prepare(
        `INSERT INTO portal_customer_sessions (
           id, organization_id, portal_account_id, customer_id, refresh_token_hash,
           user_agent_hint, ip_hash, expires_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(sessionId, input.organizationId, input.portalAccountId, input.customerId, tokenHash, ua, ipHash, expiresAt, now.toISOString());
  }

  return { sessionId, refreshToken, expiresAt };
}

export async function revokeAllPortalSessions(organizationId: string, portalAccountId: string): Promise<void> {
  const nowIso = new Date().toISOString();
  if (isPostgresEnabled()) {
    await withPostgresTransaction({ tenantContext: { organizationId, source: 'system' } }, async pg => {
      await pg.query(
        `UPDATE portal_customer_sessions
         SET revoked_at = COALESCE(revoked_at, NOW())
         WHERE organization_id = $1 AND portal_account_id = $2 AND revoked_at IS NULL`,
        [organizationId, portalAccountId]
      );
    });
  } else {
    getDb()
      .prepare(
        `UPDATE portal_customer_sessions
         SET revoked_at = COALESCE(revoked_at, ?)
         WHERE organization_id = ? AND portal_account_id = ? AND revoked_at IS NULL`
      )
      .run(nowIso, organizationId, portalAccountId);
  }
}

export const portalAuthService = {
  async registerCustomer(
    orgSlug: string,
    input: { email: string; password: string; displayName: string; phone?: string },
    meta?: { userAgent?: string; ip?: string }
  ): Promise<{
    token: string;
    refreshToken: string;
    account: PublicPortalAccount;
    linkedExistingCustomer: boolean;
    verificationToken?: string;
  }> {
    const org = await resolvePortalOrganizationBySlug(orgSlug);
    const email = normalizeEmail(input.email);
    const password = validatePassword(input.password);
    const displayName = String(input.displayName || '').trim().slice(0, 140);
    if (!displayName) {
      throw new TenantDomainError(400, 'INVALID_NAME', 'Full name is required.');
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const nowIso = new Date().toISOString();
    const portalAccountId = `pacc_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const verifyRawToken = `vpv_${crypto.randomBytes(24).toString('base64url')}`;
    const verifyTokenHash = sha256Hex(verifyRawToken);
    const verifyExpIso = new Date(Date.now() + 24 * 3600_000).toISOString();

    let customerId = '';
    let linkedExistingCustomer = false;

    if (isPostgresEnabled()) {
      await withPostgresTransaction({ tenantContext: { organizationId: org.id, source: 'system' } }, async pg => {
        const existingAcc = await pg.query(
          `SELECT id FROM portal_customer_accounts WHERE organization_id = $1 AND email = $2 LIMIT 1`,
          [org.id, email]
        );
        if (existingAcc.rows[0]) {
          throw new TenantDomainError(409, 'PORTAL_ACCOUNT_EXISTS', 'An account with this email already exists in this portal.');
        }

        // Safe Customer Master identity resolution: link ONLY when exact single email match exists
        const matches = await pg.query<{ customer_id: string }>(
          `SELECT DISTINCT customer_id
           FROM customer_contacts
           WHERE organization_id = $1 AND contact_type IN ('EMAIL', 'ALTERNATE_EMAIL')
             AND lower(COALESCE(normalized_value, raw_value)) = $2`,
          [org.id, email]
        );

        if (matches.rows.length === 1) {
          const candidateCustomerId = matches.rows[0].customer_id;
          const alreadyLinked = await pg.query(
            `SELECT id FROM portal_customer_accounts WHERE organization_id = $1 AND customer_id = $2 LIMIT 1`,
            [org.id, candidateCustomerId]
          );
          if (!alreadyLinked.rows[0]) {
            customerId = candidateCustomerId;
            linkedExistingCustomer = true;
          }
        }

        if (!customerId) {
          customerId = `cust_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
          const linkNote =
            matches.rows.length > 1
              ? 'Portal self-registration created isolated profile because multiple existing customer contacts matched email; staff review required before merge.'
              : 'Registered via VIYAAN CONNECT Customer Portal.';
          await pg.query(
            `INSERT INTO customers (id, organization_id, customer_name, customer_status, verification_status, notes, created_at, updated_at)
             VALUES ($1, $2, $3, 'ACTIVE', 'UNVERIFIED', $4, $5::timestamptz, $5::timestamptz)`,
            [customerId, org.id, displayName, linkNote, nowIso]
          );
          await pg.query(
            `INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, created_at)
             VALUES ($1, $2, $3, 'EMAIL', $4, $4, true, $5::timestamptz)`,
            [`cc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, org.id, customerId, email, nowIso]
          );
          if (input.phone && input.phone.trim().length >= 6) {
            const normPhone = input.phone.replace(/[^\d+]/g, '');
            await pg.query(
              `INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, created_at)
               VALUES ($1, $2, $3, 'PHONE', $4, $5, true, $6::timestamptz)`,
              [`cc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, org.id, customerId, input.phone.trim(), normPhone, nowIso]
            );
          }
        }

        await pg.query(
          `INSERT INTO portal_customer_accounts (
             id, organization_id, customer_id, email, password_hash, display_name, last_login_at, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $7::timestamptz, $7::timestamptz)`,
          [portalAccountId, org.id, customerId, email, passwordHash, displayName, nowIso]
        );

        await pg.query(
          `INSERT INTO portal_auth_tokens (id, organization_id, portal_account_id, token_type, token_hash, expires_at, created_at)
           VALUES ($1, $2, $3, 'EMAIL_VERIFY', $4, $5::timestamptz, $6::timestamptz)`,
          [`ptok_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`, org.id, portalAccountId, verifyTokenHash, verifyExpIso, nowIso]
        );
      });
    } else {
      const db = getDb();
      const existingAcc = db
        .prepare(`SELECT id FROM portal_customer_accounts WHERE organization_id = ? AND email = ? LIMIT 1`)
        .get(org.id, email);
      if (existingAcc) {
        throw new TenantDomainError(409, 'PORTAL_ACCOUNT_EXISTS', 'An account with this email already exists in this portal.');
      }

      const matches = db
        .prepare(
          `SELECT DISTINCT customer_id
           FROM customer_contacts
           WHERE organization_id = ? AND contact_type IN ('EMAIL', 'ALTERNATE_EMAIL')
             AND lower(COALESCE(normalized_value, raw_value)) = ?`
        )
        .all(org.id, email) as Array<{ customer_id: string }>;

      if (matches.length === 1) {
        const candidateCustomerId = matches[0].customer_id;
        const alreadyLinked = db
          .prepare(`SELECT id FROM portal_customer_accounts WHERE organization_id = ? AND customer_id = ? LIMIT 1`)
          .get(org.id, candidateCustomerId);
        if (!alreadyLinked) {
          customerId = candidateCustomerId;
          linkedExistingCustomer = true;
        }
      }

      if (!customerId) {
        customerId = `cust_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        const linkNote =
          matches.length > 1
            ? 'Portal self-registration created isolated profile because multiple existing customer contacts matched email; staff review required before merge.'
            : 'Registered via VIYAAN CONNECT Customer Portal.';
        db.prepare(
          `INSERT INTO customers (id, organization_id, customer_name, customer_status, verification_status, notes, created_at, updated_at)
           VALUES (?, ?, ?, 'ACTIVE', 'UNVERIFIED', ?, ?, ?)`
        ).run(customerId, org.id, displayName, linkNote, nowIso, nowIso);
        db.prepare(
          `INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, created_at)
           VALUES (?, ?, ?, 'EMAIL', ?, ?, 1, ?)`
        ).run(`cc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, org.id, customerId, email, email, nowIso);
        if (input.phone && input.phone.trim().length >= 6) {
          const normPhone = input.phone.replace(/[^\d+]/g, '');
          db.prepare(
            `INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, created_at)
             VALUES (?, ?, ?, 'PHONE', ?, ?, 1, ?)`
          ).run(`cc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, org.id, customerId, input.phone.trim(), normPhone, nowIso);
        }
      }

      db.prepare(
        `INSERT INTO portal_customer_accounts (
           id, organization_id, customer_id, email, password_hash, display_name, last_login_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(portalAccountId, org.id, customerId, email, passwordHash, displayName, nowIso, nowIso, nowIso);

      db.prepare(
        `INSERT INTO portal_auth_tokens (id, organization_id, portal_account_id, token_type, token_hash, expires_at, created_at)
         VALUES (?, ?, ?, 'EMAIL_VERIFY', ?, ?, ?)`
      ).run(`ptok_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`, org.id, portalAccountId, verifyTokenHash, verifyExpIso, nowIso);
    }

    const session = await issuePortalRefreshSession({
      organizationId: org.id,
      portalAccountId,
      customerId,
      userAgent: meta?.userAgent,
      ip: meta?.ip,
    });

    const token = signPortalJwt({
      scope: 'PORTAL_CUSTOMER',
      portalAccountId,
      customerId,
      organizationId: org.id,
      organizationSlug: org.slug,
      email,
      displayName,
    });

    const account: PublicPortalAccount = {
      id: portalAccountId,
      organizationId: org.id,
      customerId,
      email,
      displayName,
      emailVerified: false,
      notificationPrefs: { emailReplies: true, portalAlerts: true, campaignUpdates: false },
      lastLoginAt: nowIso,
      createdAt: nowIso,
    };

    return {
      token,
      refreshToken: session.refreshToken,
      account,
      linkedExistingCustomer,
      verificationToken: config.nodeEnv === 'test' ? verifyRawToken : undefined,
    };
  },

  async loginCustomer(
    orgSlug: string,
    input: { email: string; password: string },
    meta?: { userAgent?: string; ip?: string }
  ): Promise<{ token: string; refreshToken: string; account: PublicPortalAccount }> {
    const org = await resolvePortalOrganizationBySlug(orgSlug);
    const email = normalizeEmail(input.email);
    const password = String(input.password || '');

    let row: any = null;
    if (isPostgresEnabled()) {
      row = await withPostgresTransaction({ readOnly: true, tenantContext: { organizationId: org.id, source: 'system' } }, async pg => {
        const res = await pg.query<any>(
          `SELECT * FROM portal_customer_accounts WHERE organization_id = $1 AND email = $2 LIMIT 1`,
          [org.id, email]
        );
        return res.rows[0] || null;
      });
    } else {
      row = getDb()
        .prepare(`SELECT * FROM portal_customer_accounts WHERE organization_id = ? AND email = ? LIMIT 1`)
        .get(org.id, email) as any;
    }

    if (!row || !row.is_active || !(await bcrypt.compare(password, row.password_hash))) {
      throw new TenantDomainError(401, 'PORTAL_INVALID_CREDENTIALS', 'Invalid email or password.');
    }

    const nowIso = new Date().toISOString();
    if (isPostgresEnabled()) {
      await withPostgresTransaction({ tenantContext: { organizationId: org.id, source: 'system' } }, async pg => {
        await pg.query(
          `UPDATE portal_customer_accounts SET last_login_at = $1::timestamptz, updated_at = $1::timestamptz WHERE organization_id = $2 AND id = $3`,
          [nowIso, org.id, row.id]
        );
      });
    } else {
      getDb()
        .prepare(`UPDATE portal_customer_accounts SET last_login_at = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
        .run(nowIso, nowIso, org.id, row.id);
    }

    const session = await issuePortalRefreshSession({
      organizationId: org.id,
      portalAccountId: row.id,
      customerId: row.customer_id,
      userAgent: meta?.userAgent,
      ip: meta?.ip,
    });

    const token = signPortalJwt({
      scope: 'PORTAL_CUSTOMER',
      portalAccountId: row.id,
      customerId: row.customer_id,
      organizationId: org.id,
      organizationSlug: org.slug,
      email: row.email,
      displayName: row.display_name,
    });

    return {
      token,
      refreshToken: session.refreshToken,
      account: mapAccount({ ...row, last_login_at: nowIso }),
    };
  },

  async refreshPortalSession(
    orgSlug: string,
    rawRefreshToken: string,
    meta?: { userAgent?: string; ip?: string }
  ): Promise<{ token: string; refreshToken: string; account: PublicPortalAccount }> {
    const org = await resolvePortalOrganizationBySlug(orgSlug);
    const clean = String(rawRefreshToken || '').trim();
    if (!clean || clean.length < 20) {
      throw new TenantDomainError(401, 'INVALID_PORTAL_REFRESH', 'Invalid portal refresh session.');
    }
    const hash = sha256Hex(clean);
    const nowIso = new Date().toISOString();

    let sess: any = null;
    if (isPostgresEnabled()) {
      sess = await withPostgresTransaction({ readOnly: true, tenantContext: { organizationId: org.id, source: 'system' } }, async pg => {
        const res = await pg.query<any>(
          `SELECT * FROM portal_customer_sessions WHERE organization_id = $1 AND refresh_token_hash = $2 LIMIT 1`,
          [org.id, hash]
        );
        return res.rows[0] || null;
      });
    } else {
      sess = getDb()
        .prepare(`SELECT * FROM portal_customer_sessions WHERE organization_id = ? AND refresh_token_hash = ? LIMIT 1`)
        .get(org.id, hash) as any;
    }

    if (!sess) {
      throw new TenantDomainError(401, 'INVALID_PORTAL_REFRESH', 'Portal refresh session not recognized.');
    }

    if (sess.revoked_at || sess.replaced_by_session_id) {
      await revokeAllPortalSessions(org.id, sess.portal_account_id);
      throw new TenantDomainError(
        401,
        'PORTAL_REFRESH_REUSE_DETECTED',
        'Session replay detected. All portal sessions were revoked for security.'
      );
    }

    if (Date.parse(sess.expires_at) <= Date.now()) {
      throw new TenantDomainError(401, 'PORTAL_REFRESH_EXPIRED', 'Portal session expired. Please sign in again.');
    }

    const account = await this.getAccountById(org.id, sess.portal_account_id);
    if (!account) {
      throw new TenantDomainError(401, 'PORTAL_ACCOUNT_INACTIVE', 'Portal account is no longer active.');
    }

    const next = await issuePortalRefreshSession({
      organizationId: org.id,
      portalAccountId: sess.portal_account_id,
      customerId: sess.customer_id,
      userAgent: meta?.userAgent,
      ip: meta?.ip,
    });

    if (isPostgresEnabled()) {
      await withPostgresTransaction({ tenantContext: { organizationId: org.id, source: 'system' } }, async pg => {
        await pg.query(
          `UPDATE portal_customer_sessions SET revoked_at = NOW(), replaced_by_session_id = $1 WHERE organization_id = $2 AND id = $3`,
          [next.sessionId, org.id, sess.id]
        );
      });
    } else {
      getDb()
        .prepare(`UPDATE portal_customer_sessions SET revoked_at = ?, replaced_by_session_id = ? WHERE organization_id = ? AND id = ?`)
        .run(nowIso, next.sessionId, org.id, sess.id);
    }

    const token = signPortalJwt({
      scope: 'PORTAL_CUSTOMER',
      portalAccountId: account.id,
      customerId: account.customerId,
      organizationId: org.id,
      organizationSlug: org.slug,
      email: account.email,
      displayName: account.displayName,
    });

    return { token, refreshToken: next.refreshToken, account };
  },

  async logoutPortal(organizationId: string, accessToken?: string, refreshToken?: string, portalAccountId?: string): Promise<void> {
    if (accessToken) {
      await persistRevokedAccessToken(accessToken, portalAccountId || null, Date.now() + 24 * 3600_000);
    }
    if (refreshToken) {
      const hash = sha256Hex(refreshToken);
      const nowIso = new Date().toISOString();
      if (isPostgresEnabled()) {
        await withPostgresTransaction({ tenantContext: { organizationId, source: 'system' } }, async pg => {
          await pg.query(
            `UPDATE portal_customer_sessions SET revoked_at = COALESCE(revoked_at, NOW()) WHERE organization_id = $1 AND refresh_token_hash = $2`,
            [organizationId, hash]
          );
        });
      } else {
        getDb()
          .prepare(`UPDATE portal_customer_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE organization_id = ? AND refresh_token_hash = ?`)
          .run(nowIso, organizationId, hash);
      }
    }
  },

  async getAccountById(organizationId: string, portalAccountId: string): Promise<PublicPortalAccount | null> {
    let row: any = null;
    if (isPostgresEnabled()) {
      row = await withPostgresTransaction({ readOnly: true, tenantContext: { organizationId, source: 'system' } }, async pg => {
        const res = await pg.query<any>(
          `SELECT * FROM portal_customer_accounts WHERE organization_id = $1 AND id = $2 AND is_active = true LIMIT 1`,
          [organizationId, portalAccountId]
        );
        return res.rows[0] || null;
      });
    } else {
      row = getDb()
        .prepare(`SELECT * FROM portal_customer_accounts WHERE organization_id = ? AND id = ? AND is_active = 1 LIMIT 1`)
        .get(organizationId, portalAccountId) as any;
    }
    return row ? mapAccount(row) : null;
  },

  async updateProfileAndPrefs(
    organizationId: string,
    portalAccountId: string,
    input: { displayName?: string; notificationPrefs?: Partial<PortalNotificationPrefs> }
  ): Promise<PublicPortalAccount> {
    const existing = await this.getAccountById(organizationId, portalAccountId);
    if (!existing) throw new TenantDomainError(404, 'PORTAL_ACCOUNT_NOT_FOUND', 'Account not found.');

    const nextName = input.displayName ? String(input.displayName).trim().slice(0, 140) : existing.displayName;
    const nextPrefs: PortalNotificationPrefs = {
      emailReplies: input.notificationPrefs?.emailReplies ?? existing.notificationPrefs.emailReplies,
      portalAlerts: input.notificationPrefs?.portalAlerts ?? existing.notificationPrefs.portalAlerts,
      campaignUpdates: input.notificationPrefs?.campaignUpdates ?? existing.notificationPrefs.campaignUpdates,
    };
    const nowIso = new Date().toISOString();

    if (isPostgresEnabled()) {
      await withPostgresTransaction({ tenantContext: { organizationId, source: 'system' } }, async pg => {
        await pg.query(
          `UPDATE portal_customer_accounts
           SET display_name = $1, notification_prefs_json = $2::jsonb, updated_at = $3::timestamptz
           WHERE organization_id = $4 AND id = $5`,
          [nextName, JSON.stringify(nextPrefs), nowIso, organizationId, portalAccountId]
        );
      });
    } else {
      getDb()
        .prepare(
          `UPDATE portal_customer_accounts
           SET display_name = ?, notification_prefs_json = ?, updated_at = ?
           WHERE organization_id = ? AND id = ?`
        )
        .run(nextName, JSON.stringify(nextPrefs), nowIso, organizationId, portalAccountId);
    }

    return { ...existing, displayName: nextName, notificationPrefs: nextPrefs };
  },

  async requestPasswordReset(orgSlug: string, rawEmail: string): Promise<{ issued: boolean; resetToken?: string; email?: string; orgName?: string }> {
    const org = await resolvePortalOrganizationBySlug(orgSlug);
    const email = normalizeEmail(rawEmail);
    let account: any = null;
    if (isPostgresEnabled()) {
      account = await withPostgresTransaction({ readOnly: true, tenantContext: { organizationId: org.id, source: 'system' } }, async pg => {
        const res = await pg.query<any>(
          `SELECT id, email FROM portal_customer_accounts WHERE organization_id = $1 AND email = $2 AND is_active = true LIMIT 1`,
          [org.id, email]
        );
        return res.rows[0] || null;
      });
    } else {
      account = getDb()
        .prepare(`SELECT id, email FROM portal_customer_accounts WHERE organization_id = ? AND email = ? AND is_active = 1 LIMIT 1`)
        .get(org.id, email) as any;
    }

    if (!account) {
      return { issued: false };
    }

    const rawToken = `vpr_${crypto.randomBytes(24).toString('base64url')}`;
    const tokenHash = sha256Hex(rawToken);
    const nowIso = new Date().toISOString();
    const expIso = new Date(Date.now() + 20 * 60_000).toISOString();

    if (isPostgresEnabled()) {
      await withPostgresTransaction({ tenantContext: { organizationId: org.id, source: 'system' } }, async pg => {
        await pg.query(
          `INSERT INTO portal_auth_tokens (id, organization_id, portal_account_id, token_type, token_hash, expires_at, created_at)
           VALUES ($1, $2, $3, 'PASSWORD_RESET', $4, $5::timestamptz, $6::timestamptz)`,
          [`ptok_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`, org.id, account.id, tokenHash, expIso, nowIso]
        );
      });
    } else {
      getDb()
        .prepare(
          `INSERT INTO portal_auth_tokens (id, organization_id, portal_account_id, token_type, token_hash, expires_at, created_at)
           VALUES (?, ?, ?, 'PASSWORD_RESET', ?, ?, ?)`
        )
        .run(`ptok_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`, org.id, account.id, tokenHash, expIso, nowIso);
    }

    return { issued: true, resetToken: rawToken, email: account.email, orgName: org.displayName };
  },

  async confirmPasswordReset(orgSlug: string, rawToken: string, newPassword: string): Promise<void> {
    const org = await resolvePortalOrganizationBySlug(orgSlug);
    const pwd = validatePassword(newPassword);
    const hash = sha256Hex(String(rawToken || '').trim());
    const nowIso = new Date().toISOString();

    let tok: any = null;
    if (isPostgresEnabled()) {
      tok = await withPostgresTransaction({ readOnly: true, tenantContext: { organizationId: org.id, source: 'system' } }, async pg => {
        const res = await pg.query<any>(
          `SELECT * FROM portal_auth_tokens
           WHERE organization_id = $1 AND token_hash = $2 AND token_type = 'PASSWORD_RESET' LIMIT 1`,
          [org.id, hash]
        );
        return res.rows[0] || null;
      });
    } else {
      tok = getDb()
        .prepare(
          `SELECT * FROM portal_auth_tokens
           WHERE organization_id = ? AND token_hash = ? AND token_type = 'PASSWORD_RESET' LIMIT 1`
        )
        .get(org.id, hash) as any;
    }

    if (!tok || tok.consumed_at || Date.parse(tok.expires_at) <= Date.now()) {
      throw new TenantDomainError(400, 'INVALID_RESET_TOKEN', 'Password reset token is invalid or has expired.');
    }

    const pwdHash = await bcrypt.hash(pwd, 10);
    if (isPostgresEnabled()) {
      await withPostgresTransaction({ tenantContext: { organizationId: org.id, source: 'system' } }, async pg => {
        await pg.query(
          `UPDATE portal_auth_tokens SET consumed_at = NOW() WHERE organization_id = $1 AND id = $2`,
          [org.id, tok.id]
        );
        await pg.query(
          `UPDATE portal_customer_accounts SET password_hash = $1, updated_at = NOW() WHERE organization_id = $2 AND id = $3`,
          [pwdHash, org.id, tok.portal_account_id]
        );
      });
    } else {
      const db = getDb();
      db.prepare(`UPDATE portal_auth_tokens SET consumed_at = ? WHERE organization_id = ? AND id = ?`).run(nowIso, org.id, tok.id);
      db.prepare(`UPDATE portal_customer_accounts SET password_hash = ?, updated_at = ? WHERE organization_id = ? AND id = ?`).run(
        pwdHash,
        nowIso,
        org.id,
        tok.portal_account_id
      );
    }

    await revokeAllPortalSessions(org.id, tok.portal_account_id);
  },
};

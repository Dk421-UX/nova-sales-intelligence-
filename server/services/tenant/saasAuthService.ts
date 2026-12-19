import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { config } from '../../config.ts';
import { getPilotTenantAdapterConfig } from './adapters/pilotTenantAdapter.ts';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { recordAuditLog } from '../auditService.ts';
import { SYSTEM_ROLE_TEMPLATES } from './rbacCatalog.ts';
import { assertNoPrivilegeEscalation } from './permissionService.ts';
import { seedDefaultRolesForOrganization } from './roleService.ts';
import { listUserOrganizations } from './membershipService.ts';
import { revokeAllUserRefreshSessions } from './sessionStore.ts';
import {
  assertValidSlug,
  assertValidUuid,
  isValidUuid,
  PermissionKey,
  TenantDomainError,
  UserOrganizationSummary,
} from './types.ts';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const DEFAULT_ENABLED_MODULES = [
  'ingestion',
  'data_intelligence',
  'customers',
  'purchases',
  'projects',
  'inventory',
  'analytics',
  'ai',
  'team',
  'settings',
];

export function getDefaultEnabledModulesForCategory(businessCategory?: string | null): string[] {
  const normalized = String(businessCategory || 'real_estate').trim().toLowerCase();
  if (normalized === 'real_estate') {
    return [...DEFAULT_ENABLED_MODULES, 'plot_explorer'];
  }
  return [...DEFAULT_ENABLED_MODULES];
}

export interface PublicSaasUser {
  id: string;
  authSubject: string;
  username: string | null;
  email: string;
  displayName: string;
  emailVerified: boolean;
  isActive: boolean;
}

export interface OrganizationInviteSummary {
  id: string;
  organizationId: string;
  organizationName?: string;
  organizationSlug?: string;
  email: string;
  roleKeys: string[];
  status: 'PENDING' | 'ACCEPTED' | 'REVOKED' | 'EXPIRED';
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function normalizeEmail(raw: unknown): string {
  const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!clean || clean.length > 254 || !EMAIL_REGEX.test(clean)) {
    throw new TenantDomainError(400, 'INVALID_EMAIL', 'A valid email address is required.');
  }
  return clean;
}

function assertValidPassword(raw: unknown): string {
  const pwd = typeof raw === 'string' ? raw : '';
  if (pwd.length < 8 || pwd.length > 256) {
    throw new TenantDomainError(400, 'INVALID_PASSWORD', 'Password must be between 8 and 256 characters.');
  }
  return pwd;
}

export function signUserJwt(user: PublicSaasUser, legacyRole: 'ADMIN' | 'CRM_STAFF' = 'ADMIN'): string {
  if (!config.jwtSecret) {
    throw new TenantDomainError(503, 'AUTH_NOT_CONFIGURED', 'Authentication is not configured.');
  }
  return jwt.sign(
    {
      id: user.authSubject,
      username: user.username || user.email,
      email: user.email,
      role: legacyRole,
      fullName: user.displayName,
    },
    config.jwtSecret,
    { algorithm: 'HS256', expiresIn: config.accessTokenExpiresIn as jwt.SignOptions['expiresIn'] }
  );
}

export async function issueAccessTokenForSubject(authSubject: string): Promise<{ token: string; user: PublicSaasUser; organizations: UserOrganizationSummary[] }> {
  let row: any = null;
  if (isPostgresEnabled()) {
    row = await withPostgresTransaction({ readOnly: true }, async pg => {
      const res = await pg.query<any>(
        `SELECT id, auth_subject, username, email, display_name, email_verified, is_active
         FROM platform_users WHERE auth_subject = $1 OR id::text = $1 LIMIT 1`,
        [authSubject]
      );
      return res.rows[0] || null;
    });
  } else {
    row = getDb()
      .prepare(
        `SELECT id, auth_subject, username, email, display_name, email_verified, is_active
         FROM saas_users WHERE auth_subject = ? OR id = ? LIMIT 1`
      )
      .get(authSubject, authSubject) as any;
  }

  if (!row || row.is_active === 0 || row.is_active === false) {
    throw new TenantDomainError(401, 'USER_INACTIVE', 'Account is inactive or no longer exists.');
  }

  const user: PublicSaasUser = {
    id: String(row.id),
    authSubject: String(row.auth_subject || row.id),
    username: row.username || null,
    email: String(row.email || ''),
    displayName: String(row.display_name || row.username || row.email || 'User'),
    emailVerified: Boolean(row.email_verified),
    isActive: true,
  };
  const organizations = await listWorkspacesForSubject(user.authSubject);
  const token = signUserJwt(user, 'ADMIN');
  return { token, user, organizations };
}

function getSqlitePermissionsForRoles(roleKeys: string[]): PermissionKey[] {
  const perms = new Set<PermissionKey>();
  for (const key of roleKeys) {
    const tpl = SYSTEM_ROLE_TEMPLATES.find(t => t.key === key.toUpperCase());
    if (tpl) {
      for (const p of tpl.permissions) perms.add(p);
    }
  }
  if (perms.size === 0) {
    perms.add('org:read');
    perms.add('projects:read');
    perms.add('properties:read');
  }
  return Array.from(perms);
}

export function ensureLocalNovaPilotOrg(
  sqlite: any,
  legacyUser?: { id: string; username: string; email: string; full_name: string; role: string }
): { orgId: string; saasUserId: string | null; membershipId: string | null } {
  const now = new Date().toISOString();
  const pilot = getPilotTenantAdapterConfig();

  sqlite
    .prepare(
      `INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at)
       VALUES (?, ?, ?, 'ACTIVE', ?, ?)
       ON CONFLICT(slug) DO NOTHING`
    )
    .run(pilot.organizationId, pilot.slug, pilot.displayName, now, now);

  const orgRow = sqlite.prepare(`SELECT id FROM saas_organizations WHERE slug = ?`).get(pilot.slug) as { id: string };
  sqlite
    .prepare(
      `INSERT INTO saas_organization_settings (
         organization_id, branding, public_catalog_enabled, business_category, country,
         enabled_modules, custom_config, created_at, updated_at
       ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(organization_id) DO NOTHING`
    )
    .run(
      orgRow.id,
      JSON.stringify(pilot.branding),
      pilot.businessCategory,
      pilot.country,
      JSON.stringify(getDefaultEnabledModulesForCategory(pilot.businessCategory)),
      JSON.stringify(pilot.customConfig),
      now,
      now
    );

  let saasUserId: string | null = null;
  let membershipId: string | null = null;

  if (legacyUser) {
    const emailLower = String(legacyUser.email || '').trim().toLowerCase();
    const existingSaasUser = sqlite
      .prepare(
        `SELECT id, auth_subject FROM saas_users
         WHERE auth_subject = ? OR id = ? OR LOWER(email) = LOWER(?)
         LIMIT 1`
      )
      .get(legacyUser.id, legacyUser.id, emailLower) as { id: string; auth_subject: string } | undefined;

    if (existingSaasUser && isValidUuid(existingSaasUser.id)) {
      saasUserId = existingSaasUser.id;
    } else if (existingSaasUser && !isValidUuid(existingSaasUser.id)) {
      // Upgrade legacy non-UUID saas_users.id (e.g. 'usr_staff') to a canonical UUID atomically
      const newUid = crypto.randomUUID();
      sqlite.prepare(`PRAGMA foreign_keys = OFF`).run();
      try {
        sqlite.prepare(`UPDATE saas_memberships SET user_id = ?, updated_at = ? WHERE user_id = ?`).run(newUid, now, existingSaasUser.id);
        sqlite.prepare(`UPDATE saas_users SET id = ?, updated_at = ? WHERE id = ?`).run(newUid, now, existingSaasUser.id);
      } finally {
        sqlite.prepare(`PRAGMA foreign_keys = ON`).run();
      }
      saasUserId = newUid;
    } else {
      const newUid = crypto.randomUUID();
      sqlite
        .prepare(
          `INSERT INTO saas_users (
             id, auth_subject, username, email, display_name, password_hash,
             email_verified, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?)`
        )
        .run(
          newUid,
          legacyUser.id,
          legacyUser.username,
          emailLower,
          legacyUser.full_name,
          '$legacy_delegated$',
          now,
          now
        );
      saasUserId = newUid;
    }

    const existingMem = sqlite
      .prepare(`SELECT id FROM saas_memberships WHERE organization_id = ? AND user_id = ? LIMIT 1`)
      .get(orgRow.id, saasUserId) as { id: string } | undefined;

    if (existingMem && isValidUuid(existingMem.id)) {
      membershipId = existingMem.id;
    } else if (existingMem && !isValidUuid(existingMem.id)) {
      // Upgrade legacy non-UUID membership id (e.g. 'mem_usr_staff_...') to a canonical UUID
      const newMemId = crypto.randomUUID();
      sqlite.prepare(`UPDATE saas_memberships SET id = ?, updated_at = ? WHERE id = ?`).run(newMemId, now, existingMem.id);
      membershipId = newMemId;
    } else {
      const newMemId = crypto.randomUUID();
      const roleKeys = legacyUser.role === 'ADMIN' ? ['OWNER', 'ADMIN'] : ['INVENTORY_EDITOR'];
      const permissions = getSqlitePermissionsForRoles(roleKeys);
      sqlite
        .prepare(
          `INSERT INTO saas_memberships (
             id, organization_id, user_id, status, role_keys, permissions, joined_at, version, created_at, updated_at
           ) VALUES (?, ?, ?, 'ACTIVE', ?, ?, ?, 1, ?, ?)`
        )
        .run(
          newMemId,
          orgRow.id,
          saasUserId,
          JSON.stringify(roleKeys),
          JSON.stringify(permissions),
          now,
          now,
          now
        );
      membershipId = newMemId;
    }
  }

  return { orgId: orgRow.id, saasUserId, membershipId };
}

export async function registerIndividualUser(input: {
  email: string;
  password: string;
  displayName: string;
  username?: string | null;
}): Promise<{ user: PublicSaasUser; token: string; emailVerificationToken?: string }> {
  const email = normalizeEmail(input.email);
  const password = assertValidPassword(input.password);
  const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : '';
  if (!displayName || displayName.length > 150) {
    throw new TenantDomainError(400, 'INVALID_DISPLAY_NAME', 'Display name must be 1-150 characters.');
  }
  const username = typeof input.username === 'string' && input.username.trim()
    ? input.username.trim().slice(0, 64)
    : null;

  const passwordHash = bcrypt.hashSync(password, 10);
  const rawVerifyToken = crypto.randomBytes(24).toString('base64url');
  const verifyHash = sha256(rawVerifyToken);
  const verifyExpiresIso = new Date(Date.now() + 24 * 3600_000).toISOString();

  if (isPostgresEnabled()) {
    const createdUser = await withPostgresTransaction({}, async db => {
      const existingEmail = await db.query<{ id: string }>(
        `SELECT id FROM platform_users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
        [email]
      );
      if (existingEmail.rows[0]) {
        throw new TenantDomainError(409, 'EMAIL_IN_USE', 'An account with this email already exists.');
      }
      if (username) {
        const existingUsername = await db.query<{ id: string }>(
          `SELECT id FROM platform_users WHERE LOWER(username) = LOWER($1) LIMIT 1`,
          [username]
        );
        if (existingUsername.rows[0]) {
          throw new TenantDomainError(409, 'USERNAME_IN_USE', 'This username is already taken.');
        }
      }

      const id = crypto.randomUUID();
      const res = await db.query<any>(
        `INSERT INTO platform_users (
           id, auth_subject, username, email, display_name, password_hash,
           email_verified, email_verification_token_hash, email_verification_expires_at, is_active
         ) VALUES ($1::uuid, $2::text, $3, $4, $5, $6, false, $7, $8::timestamptz, true)
         RETURNING id, auth_subject, username, email, display_name, email_verified, is_active`,
        [id, id, username, email, displayName, passwordHash, verifyHash, verifyExpiresIso]
      );
      const r = res.rows[0];
      return {
        id: r.id,
        authSubject: r.auth_subject,
        username: r.username,
        email: r.email,
        displayName: r.display_name || displayName,
        emailVerified: Boolean(r.email_verified),
        isActive: Boolean(r.is_active),
      } satisfies PublicSaasUser;
    });

    const token = signUserJwt(createdUser, 'ADMIN');
    return {
      user: createdUser,
      token,
      emailVerificationToken: config.nodeEnv !== 'production' ? rawVerifyToken : undefined,
    };
  }

  const db = getDb();
  const existingEmail = db.prepare(`SELECT id FROM saas_users WHERE LOWER(email) = LOWER(?)`).get(email);
  if (existingEmail) {
    throw new TenantDomainError(409, 'EMAIL_IN_USE', 'An account with this email already exists.');
  }
  if (username) {
    const existingU = db.prepare(`SELECT id FROM saas_users WHERE LOWER(username) = LOWER(?)`).get(username);
    if (existingU) throw new TenantDomainError(409, 'USERNAME_IN_USE', 'This username is already taken.');
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO saas_users (
       id, auth_subject, username, email, display_name, password_hash,
       email_verified, email_verification_token_hash, email_verification_expires_at, is_active, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, 1, ?, ?)`
  ).run(id, id, username, email, displayName, passwordHash, verifyHash, verifyExpiresIso, now, now);

  const user: PublicSaasUser = {
    id,
    authSubject: id,
    username,
    email,
    displayName,
    emailVerified: false,
    isActive: true,
  };
  return {
    user,
    token: signUserJwt(user, 'ADMIN'),
    emailVerificationToken: config.nodeEnv !== 'production' ? rawVerifyToken : undefined,
  };
}

export async function authenticateIndividualUser(input: {
  identifier: string;
  password: string;
}): Promise<{ user: PublicSaasUser; token: string; organizations: UserOrganizationSummary[]; legacyMode?: boolean; mustChangePassword?: boolean }> {
  const identifier = typeof input.identifier === 'string' ? input.identifier.trim() : '';
  const password = typeof input.password === 'string' ? input.password : '';
  if (!identifier || !password) {
    throw new TenantDomainError(400, 'MISSING_CREDENTIALS', 'Email/username and password are required.');
  }

  if (isPostgresEnabled()) {
    const userRow = await withPostgresTransaction({}, async db => {
      const res = await db.query<any>(
        `SELECT id, auth_subject, username, email, display_name, password_hash, email_verified, is_active, COALESCE(must_change_password, false) AS must_change_password
         FROM platform_users
         WHERE (LOWER(email) = LOWER($1) OR LOWER(username) = LOWER($1))
         LIMIT 1`,
        [identifier]
      );
      const row = res.rows[0];
      if (!row || !row.password_hash || !bcrypt.compareSync(password, row.password_hash)) {
        throw new TenantDomainError(401, 'INVALID_CREDENTIALS', 'Invalid email/username or password.');
      }
      if (!row.is_active) {
        throw new TenantDomainError(403, 'USER_INACTIVE', 'User account is suspended or inactive.');
      }
      await db.query(`UPDATE platform_users SET last_login_at = now(), updated_at = now() WHERE id = $1`, [row.id]);
      return row;
    });

    const user: PublicSaasUser & { mustChangePassword?: boolean } = {
      id: userRow.id,
      authSubject: userRow.auth_subject,
      username: userRow.username,
      email: userRow.email || '',
      displayName: userRow.display_name || userRow.username || userRow.email || 'User',
      emailVerified: Boolean(userRow.email_verified),
      isActive: Boolean(userRow.is_active),
      mustChangePassword: Boolean(userRow.must_change_password),
    };
    const organizations = await listUserOrganizations(user.authSubject);
    return { user, token: signUserJwt(user, 'ADMIN'), organizations, mustChangePassword: Boolean(userRow.must_change_password) };
  }

  const db = getDb();
  const saasRow = db
    .prepare(
      `SELECT id, auth_subject, username, email, display_name, password_hash, email_verified, is_active, COALESCE(must_change_password, 0) AS must_change_password
       FROM saas_users
       WHERE (LOWER(email) = LOWER(?) OR LOWER(username) = LOWER(?))
         AND password_hash <> '$legacy_delegated$'
       LIMIT 1`
    )
    .get(identifier, identifier) as any;

  if (saasRow) {
    if (!bcrypt.compareSync(password, saasRow.password_hash)) {
      throw new TenantDomainError(401, 'INVALID_CREDENTIALS', 'Invalid email/username or password.');
    }
    if (!saasRow.is_active) {
      throw new TenantDomainError(403, 'USER_INACTIVE', 'User account is inactive.');
    }
    db.prepare(`UPDATE saas_users SET last_login_at = ?, updated_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), new Date().toISOString(), saasRow.id);

    const user: PublicSaasUser & { mustChangePassword?: boolean } = {
      id: saasRow.id,
      authSubject: saasRow.auth_subject,
      username: saasRow.username,
      email: saasRow.email,
      displayName: saasRow.display_name,
      emailVerified: Boolean(saasRow.email_verified),
      isActive: true,
      mustChangePassword: Boolean(saasRow.must_change_password),
    };
    const organizations = await listWorkspacesForSubject(user.authSubject);
    return { user, token: signUserJwt(user, 'ADMIN'), organizations, mustChangePassword: Boolean(saasRow.must_change_password) };
  }

  // Fallback compatibility with legacy SQLite NOVA seeded users (admin / staff)
  const legacyUser = db
    .prepare(`SELECT * FROM users WHERE (LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)) AND is_active = 1 LIMIT 1`)
    .get(identifier, identifier) as any;

  if (!legacyUser || !bcrypt.compareSync(password, legacyUser.password_hash)) {
    throw new TenantDomainError(401, 'INVALID_CREDENTIALS', 'Invalid email/username or password.');
  }

  const ensured = ensureLocalNovaPilotOrg(db, legacyUser);
  const canonicalUserId = ensured.saasUserId || legacyUser.id;
  const user: PublicSaasUser = {
    id: canonicalUserId,
    authSubject: canonicalUserId,
    username: legacyUser.username,
    email: legacyUser.email,
    displayName: legacyUser.full_name,
    emailVerified: true,
    isActive: true,
  };
  const organizations = await listWorkspacesForSubject(user.id);
  return {
    user,
    token: signUserJwt(user, legacyUser.role === 'CRM_STAFF' ? 'CRM_STAFF' : 'ADMIN'),
    organizations,
    legacyMode: true,
  };
}

export async function verifyUserEmailToken(rawToken: string): Promise<{ verified: boolean }> {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!token) throw new TenantDomainError(400, 'TOKEN_REQUIRED', 'Verification token is required.');
  const tokenHash = sha256(token);

  if (isPostgresEnabled()) {
    return withPostgresTransaction({}, async db => {
      const res = await db.query<{ id: string }>(
        `UPDATE platform_users
         SET email_verified = true,
             email_verification_token_hash = NULL,
             email_verification_expires_at = NULL,
             updated_at = now()
         WHERE email_verification_token_hash = $1
           AND (email_verification_expires_at IS NULL OR email_verification_expires_at > now())
         RETURNING id`,
        [tokenHash]
      );
      if (!res.rows[0]) {
        throw new TenantDomainError(400, 'INVALID_OR_EXPIRED_TOKEN', 'Verification token is invalid or expired.');
      }
      return { verified: true };
    });
  }

  const db = getDb();
  const row = db
    .prepare(
      `SELECT id, email_verification_expires_at FROM saas_users WHERE email_verification_token_hash = ? LIMIT 1`
    )
    .get(tokenHash) as any;
  if (!row || (row.email_verification_expires_at && row.email_verification_expires_at < new Date().toISOString())) {
    throw new TenantDomainError(400, 'INVALID_OR_EXPIRED_TOKEN', 'Verification token is invalid or expired.');
  }
  db.prepare(
    `UPDATE saas_users SET email_verified = 1, email_verification_token_hash = NULL, email_verification_expires_at = NULL, updated_at = ? WHERE id = ?`
  ).run(new Date().toISOString(), row.id);
  return { verified: true };
}

export async function initiatePasswordReset(emailRaw: string): Promise<{ requested: boolean; resetToken?: string }> {
  const email = normalizeEmail(emailRaw);
  const rawToken = crypto.randomBytes(24).toString('base64url');
  const tokenHash = sha256(rawToken);
  const expiresIso = new Date(Date.now() + 3600_000).toISOString();

  let found = false;
  if (isPostgresEnabled()) {
    found = await withPostgresTransaction({}, async db => {
      const res = await db.query<{ id: string }>(
        `UPDATE platform_users
         SET password_reset_token_hash = $2, password_reset_expires_at = $3::timestamptz, updated_at = now()
         WHERE LOWER(email) = LOWER($1) AND is_active = true
         RETURNING id`,
        [email, tokenHash, expiresIso]
      );
      return Boolean(res.rows[0]);
    });
  } else {
    const db = getDb();
    const res = db
      .prepare(
        `UPDATE saas_users SET password_reset_token_hash = ?, password_reset_expires_at = ?, updated_at = ?
         WHERE LOWER(email) = LOWER(?) AND is_active = 1`
      )
      .run(tokenHash, expiresIso, new Date().toISOString(), email);
    found = res.changes > 0;
  }

  return {
    requested: true,
    resetToken: found && config.nodeEnv !== 'production' ? rawToken : undefined,
  };
}

export async function completePasswordReset(input: { token: string; newPassword: string }): Promise<{ reset: boolean }> {
  const token = typeof input.token === 'string' ? input.token.trim() : '';
  if (!token) throw new TenantDomainError(400, 'TOKEN_REQUIRED', 'Reset token is required.');
  const newPassword = assertValidPassword(input.newPassword);
  const tokenHash = sha256(token);
  const nextHash = bcrypt.hashSync(newPassword, 10);

  if (isPostgresEnabled()) {
    const resetUserId = await withPostgresTransaction({}, async db => {
      const res = await db.query<{ id: string }>(
        `UPDATE platform_users
         SET password_hash = $2,
             password_reset_token_hash = NULL,
             password_reset_expires_at = NULL,
             updated_at = now()
         WHERE password_reset_token_hash = $1
           AND password_reset_expires_at > now()
         RETURNING id`,
        [tokenHash, nextHash]
      );
      if (!res.rows[0]) {
        throw new TenantDomainError(400, 'INVALID_OR_EXPIRED_TOKEN', 'Password reset token is invalid or expired.');
      }
      return res.rows[0].id;
    });
    await revokeAllUserRefreshSessions(resetUserId).catch(() => undefined);
    return { reset: true };
  }

  const db = getDb();
  const row = db
    .prepare(`SELECT id, password_reset_expires_at FROM saas_users WHERE password_reset_token_hash = ? LIMIT 1`)
    .get(tokenHash) as any;
  if (!row || !row.password_reset_expires_at || row.password_reset_expires_at < new Date().toISOString()) {
    throw new TenantDomainError(400, 'INVALID_OR_EXPIRED_TOKEN', 'Password reset token is invalid or expired.');
  }
  db.prepare(
    `UPDATE saas_users SET password_hash = ?, password_reset_token_hash = NULL, password_reset_expires_at = NULL, updated_at = ? WHERE id = ?`
  ).run(nextHash, new Date().toISOString(), row.id);
  await revokeAllUserRefreshSessions(row.id).catch(() => undefined);
  return { reset: true };
}

export async function onboardCompanyWorkspace(input: {
  existingAuthSubject?: string;
  account?: { email: string; password: string; displayName: string; username?: string | null };
  companyName: string;
  organizationSlug?: string;
  businessCategory?: string;
  businessEmail?: string | null;
  contactPhone?: string | null;
  country?: string;
  publicCatalogEnabled?: boolean;
}) {
  const displayName = typeof input.companyName === 'string' ? input.companyName.trim() : '';
  if (!displayName || displayName.length > 150) {
    throw new TenantDomainError(400, 'INVALID_COMPANY_NAME', 'Company name must be 1-150 characters.');
  }
  const autoSlugBase = displayName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 42) || 'company';
  const rawSlug =
    typeof input.organizationSlug === 'string' && input.organizationSlug.trim()
      ? input.organizationSlug.trim()
      : `${autoSlugBase}-${crypto.randomBytes(3).toString('hex')}`;
  const slug = assertValidSlug(rawSlug);
  const businessCategory = (input.businessCategory || 'real_estate').trim().slice(0, 80);
  const businessEmail = typeof input.businessEmail === 'string' && input.businessEmail.trim()
    ? input.businessEmail.trim().toLowerCase().slice(0, 254)
    : (input.account?.email ? input.account.email.trim().toLowerCase() : null);
  const contactPhone = typeof input.contactPhone === 'string' && input.contactPhone.trim()
    ? input.contactPhone.trim().slice(0, 40)
    : null;
  const country = (input.country || 'India').trim().slice(0, 80);
  const publicCatalogEnabled = Boolean(input.publicCatalogEnabled);

  let activeUser: PublicSaasUser | null = null;
  let token: string | null = null;

  // Fail closed on duplicate slug BEFORE provisioning a new individual user account
  if (isPostgresEnabled()) {
    const slugExists = await withPostgresTransaction({ readOnly: true }, async db => {
      const r = await db.query(`SELECT 1 FROM organizations WHERE slug = $1 LIMIT 1`, [slug]);
      return Boolean(r.rows[0]);
    });
    if (slugExists) {
      throw new TenantDomainError(409, 'DUPLICATE_SLUG', `Organization identifier '${slug}' is already taken.`);
    }
  } else {
    const existingOrg = getDb().prepare(`SELECT id FROM saas_organizations WHERE slug = ?`).get(slug);
    if (existingOrg) {
      throw new TenantDomainError(409, 'DUPLICATE_SLUG', `Organization identifier '${slug}' is already taken.`);
    }
  }

  if (!input.existingAuthSubject) {
    if (!input.account) {
      throw new TenantDomainError(400, 'ACCOUNT_REQUIRED', 'Individual administrator account details or authenticated session required.');
    }
    // Validate the requested workspace identifier before creating an account in
    // the combined public onboarding flow. This avoids leaving a local account
    // behind when a known duplicate slug rejects the workspace creation.
    if (isPostgresEnabled()) {
      const duplicate = await withPostgresTransaction({ readOnly: true }, async db => {
        const res = await db.query<{ id: string }>('SELECT id FROM organizations WHERE slug = $1 LIMIT 1', [slug]);
        return Boolean(res.rows[0]);
      });
      if (duplicate) throw new TenantDomainError(409, 'DUPLICATE_SLUG', `Organization identifier '${slug}' is already taken.`);
    } else {
      const duplicate = getDb().prepare('SELECT id FROM saas_organizations WHERE slug = ? LIMIT 1').get(slug);
      if (duplicate) throw new TenantDomainError(409, 'DUPLICATE_SLUG', `Organization identifier '${slug}' is already taken.`);
    }
    const reg = await registerIndividualUser(input.account);
    activeUser = reg.user;
    token = reg.token;
  }

  if (isPostgresEnabled()) {
    const result = await withPostgresTransaction({}, async db => {
      let ownerUserId: string;
      let ownerAuthSubject: string;
      if (activeUser) {
        ownerUserId = activeUser.id;
        ownerAuthSubject = activeUser.authSubject;
      } else {
        const uRes = await db.query<any>(
          `SELECT id, auth_subject, username, email, display_name, email_verified, is_active
           FROM platform_users WHERE auth_subject = $1`,
          [input.existingAuthSubject]
        );
        const u = uRes.rows[0];
        if (!u || !u.is_active) {
          throw new TenantDomainError(403, 'USER_INACTIVE', 'Active user account required to create organization.');
        }
        ownerUserId = u.id;
        ownerAuthSubject = u.auth_subject;
        activeUser = {
          id: u.id,
          authSubject: u.auth_subject,
          username: u.username,
          email: u.email || '',
          displayName: u.display_name || 'Administrator',
          emailVerified: Boolean(u.email_verified),
          isActive: true,
        };
      }

      const orgId = crypto.randomUUID();
      let orgRow: any;
      try {
        const oRes = await db.query<any>(
          `INSERT INTO organizations (id, slug, display_name, status)
           VALUES ($1, $2, $3, 'ACTIVE')
           RETURNING id, slug, display_name, status, created_at, updated_at`,
          [orgId, slug, displayName]
        );
        orgRow = oRes.rows[0];
      } catch (err: any) {
        if (err?.code === '23505') {
          throw new TenantDomainError(409, 'DUPLICATE_SLUG', `Organization identifier '${slug}' is already taken.`);
        }
        throw err;
      }

      await db.query(
        `INSERT INTO organization_settings (
           organization_id, branding, public_catalog_enabled, locale, timezone,
           business_category, business_email, contact_phone, country, enabled_modules, custom_config
         ) VALUES ($1, $2::jsonb, $3, 'en-IN', 'Asia/Kolkata', $4, $5, $6, $7, $8::jsonb, '{}'::jsonb)`,
        [
          orgId,
          JSON.stringify({ brandName: displayName, tagline: `${displayName} Workspace` }),
          publicCatalogEnabled,
          businessCategory,
          businessEmail,
          contactPhone,
          country,
          JSON.stringify(getDefaultEnabledModulesForCategory(businessCategory)),
        ]
      );

      const roleIds = await seedDefaultRolesForOrganization(orgId, db);
      const ownerRoleId = roleIds.get('OWNER');
      if (!ownerRoleId) throw new Error('Failed to provision OWNER role.');

      const memId = crypto.randomUUID();
      await db.query(
        `INSERT INTO organization_memberships (id, organization_id, user_id, status, invited_by, joined_at, version)
         VALUES ($1, $2, $3, 'ACTIVE', $3, now(), 1)`,
        [memId, orgId, ownerUserId]
      );
      await db.query(
        `INSERT INTO membership_roles (organization_id, membership_id, role_id, assigned_by)
         VALUES ($1, $2, $3, $4)`,
        [orgId, memId, ownerRoleId, ownerUserId]
      );

      return {
        organization: {
          id: orgRow.id,
          slug: orgRow.slug,
          displayName: orgRow.display_name,
          status: orgRow.status,
          businessCategory,
          country,
          publicCatalogEnabled,
        },
        membershipId: memId,
        ownerAuthSubject,
      };
    });

    const organizations = await listUserOrganizations(result.ownerAuthSubject);
    return {
      token: token || signUserJwt(activeUser!, 'ADMIN'),
      user: activeUser,
      organization: result.organization,
      organizations,
    };
  }

  // SQLite dev onboarding
  const db = getDb();
  const existingOrg = db.prepare(`SELECT id FROM saas_organizations WHERE slug = ?`).get(slug);
  if (existingOrg) {
    throw new TenantDomainError(409, 'DUPLICATE_SLUG', `Organization identifier '${slug}' is already taken.`);
  }

  const subjectToUse = activeUser?.authSubject || input.existingAuthSubject!;
  const saasUser = db.prepare(`SELECT * FROM saas_users WHERE auth_subject = ?`).get(subjectToUse) as any;
  if (!saasUser) {
    throw new TenantDomainError(404, 'USER_NOT_FOUND', 'User account not found.');
  }
  activeUser = {
    id: saasUser.id,
    authSubject: saasUser.auth_subject,
    username: saasUser.username,
    email: saasUser.email,
    displayName: saasUser.display_name,
    emailVerified: Boolean(saasUser.email_verified),
    isActive: Boolean(saasUser.is_active),
  };

  const orgId = crypto.randomUUID();
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`)
      .run(orgId, slug, displayName, now, now);
    db.prepare(
      `INSERT INTO saas_organization_settings (
         organization_id, branding, public_catalog_enabled, business_category, business_email, contact_phone, country, enabled_modules, custom_config, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)`
    ).run(
      orgId,
      JSON.stringify({ brandName: displayName, tagline: `${displayName} Workspace` }),
      publicCatalogEnabled ? 1 : 0,
      businessCategory,
      businessEmail,
      contactPhone,
      country,
      JSON.stringify(getDefaultEnabledModulesForCategory(businessCategory)),
      now,
      now
    );
    const ownerPerms = getSqlitePermissionsForRoles(['OWNER']);
    db.prepare(
      `INSERT INTO saas_memberships (id, organization_id, user_id, status, role_keys, permissions, invited_by, joined_at, version, created_at, updated_at)
       VALUES (?, ?, ?, 'ACTIVE', '["OWNER"]', ?, ?, ?, 1, ?, ?)`
    ).run(crypto.randomUUID(), orgId, saasUser.id, JSON.stringify(ownerPerms), saasUser.id, now, now, now);
  })();

  const organizations = await listWorkspacesForSubject(activeUser.authSubject);
  return {
    token: token || signUserJwt(activeUser, 'ADMIN'),
    user: activeUser,
    organization: { id: orgId, slug, displayName, status: 'ACTIVE', businessCategory, country, publicCatalogEnabled },
    organizations,
  };
}

export async function listWorkspacesForSubject(authSubject: string): Promise<UserOrganizationSummary[]> {
  if (isPostgresEnabled()) {
    return listUserOrganizations(authSubject);
  }
  const db = getDb();
  let user = db
    .prepare(`SELECT id FROM saas_users WHERE id = ? OR auth_subject = ? LIMIT 1`)
    .get(authSubject, authSubject) as { id: string } | undefined;
  if (!user) {
    const legacy = db.prepare(`SELECT * FROM users WHERE id = ? AND is_active = 1`).get(authSubject) as any;
    if (legacy) {
      const ensured = ensureLocalNovaPilotOrg(db, legacy);
      if (ensured.saasUserId) user = { id: ensured.saasUserId };
    } else {
      return [];
    }
  }
  const targetUserId = user?.id || authSubject;
  const rows = db
    .prepare(
      `SELECT o.id as organizationId, o.slug, o.display_name as displayName, o.status as organizationStatus,
              m.id as membershipId, m.status as membershipStatus, m.version as membershipVersion,
              m.role_keys as roleKeys, m.permissions as permissions
       FROM saas_memberships m
       JOIN saas_organizations o ON o.id = m.organization_id
       WHERE m.user_id = ?
       ORDER BY o.display_name ASC`
    )
    .all(targetUserId) as any[];
  return rows.map(r => ({
    organizationId: r.organizationId,
    slug: r.slug,
    displayName: r.displayName,
    organizationStatus: r.organizationStatus,
      membershipId: r.membershipId,
    membershipStatus: r.membershipStatus,
      membershipVersion: r.membershipVersion,
    roleKeys: Object.freeze(JSON.parse(r.roleKeys || '[]')),
    permissions: Object.freeze(JSON.parse(r.permissions || '[]')),
  }));
}

export async function createInvitationToken(input: {
  organizationId: string;
  email: string;
  roleKeys?: string[];
  actorUserId: string;
  actorRoleKeys: readonly string[];
  actorPermissions: readonly string[];
  expiresInHours?: number;
}): Promise<{ invitation: OrganizationInviteSummary; inviteToken: string }> {
  const orgId = assertValidUuid(input.organizationId, 'organizationId');
  const email = normalizeEmail(input.email);
  const roleKeys = input.roleKeys && input.roleKeys.length > 0
    ? [...new Set(input.roleKeys.map(r => r.trim().toUpperCase()))]
    : ['VIEWER'];

  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = sha256(rawToken);
  const hours = Math.max(1, Math.min(336, input.expiresInHours || 72));
  const expiresAtIso = new Date(Date.now() + hours * 3600_000).toISOString();

  if (isPostgresEnabled()) {
    const invitation = await withPostgresTransaction(
      {
        tenantContext: {
          organizationId: orgId,
          userId: input.actorUserId,
          source: 'system',
        },
      },
      async db => {
        const rolesRes = await db.query<{ id: string; key: string }>(
          `SELECT id, key FROM organization_roles WHERE organization_id = $1 AND key = ANY($2::text[])`,
          [orgId, roleKeys]
        );
        if (rolesRes.rows.length !== roleKeys.length) {
          throw new TenantDomainError(400, 'UNKNOWN_ROLE', 'One or more invited roles do not exist in organization.');
        }
        const permsRes = await db.query<{ permission_key: string }>(
          `SELECT DISTINCT permission_key FROM role_permissions WHERE organization_id = $1 AND role_id = ANY($2::uuid[])`,
          [orgId, rolesRes.rows.map(r => r.id)]
        );
        assertNoPrivilegeEscalation({
          actorRoleKeys: input.actorRoleKeys,
          actorPermissions: input.actorPermissions,
          targetRoleKeys: rolesRes.rows.map(r => r.key),
          targetPermissions: permsRes.rows.map(r => r.permission_key),
        });

        const res = await db.query<any>(
          `INSERT INTO organization_invitations (
             id, organization_id, email, role_keys, token_hash, status, invited_by, expires_at
           ) VALUES ($1, $2, $3, $4::text[], $5, 'PENDING', $6, $7::timestamptz)
           RETURNING *`,
          [crypto.randomUUID(), orgId, email, roleKeys, tokenHash, input.actorUserId, expiresAtIso]
        );
        const r = res.rows[0];
        return {
          id: r.id,
          organizationId: r.organization_id,
          email: r.email,
          roleKeys: r.role_keys || [],
          status: r.status,
          expiresAt: new Date(r.expires_at).toISOString(),
          acceptedAt: null,
          revokedAt: null,
          createdAt: new Date(r.created_at).toISOString(),
        } satisfies OrganizationInviteSummary;
      }
    );
    return { invitation, inviteToken: rawToken };
  }

  assertNoPrivilegeEscalation({
    actorRoleKeys: input.actorRoleKeys,
    actorPermissions: input.actorPermissions,
    targetRoleKeys: roleKeys,
    targetPermissions: getSqlitePermissionsForRoles(roleKeys),
  });
  const db = getDb();
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO organization_invitations (
       id, organization_id, email, role_keys, token_hash, status, invited_by, expires_at, created_at
     ) VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`
  ).run(id, orgId, email, JSON.stringify(roleKeys), tokenHash, input.actorUserId, expiresAtIso, now);

  return {
    invitation: {
      id,
      organizationId: orgId,
      email,
      roleKeys,
      status: 'PENDING',
      expiresAt: expiresAtIso,
      acceptedAt: null,
      revokedAt: null,
      createdAt: now,
    },
    inviteToken: rawToken,
  };
}

export async function listOrganizationInvitations(organizationId: string, actorUserId?: string): Promise<OrganizationInviteSummary[]> {
  const orgId = assertValidUuid(organizationId, 'organizationId');
  if (isPostgresEnabled()) {
    return withPostgresTransaction(
      {
        readOnly: true,
        tenantContext: { organizationId: orgId, userId: actorUserId, source: 'system' },
      },
      async db => {
        const res = await db.query<any>(
          `SELECT * FROM organization_invitations WHERE organization_id = $1 ORDER BY created_at DESC`,
          [orgId]
        );
        return res.rows.map(r => ({
          id: r.id,
          organizationId: r.organization_id,
          email: r.email,
          roleKeys: r.role_keys || [],
          status: r.status,
          expiresAt: new Date(r.expires_at).toISOString(),
          acceptedAt: r.accepted_at ? new Date(r.accepted_at).toISOString() : null,
          revokedAt: r.revoked_at ? new Date(r.revoked_at).toISOString() : null,
          createdAt: new Date(r.created_at).toISOString(),
        }));
      }
    );
  }
  const db = getDb();
  const rows = db.prepare(`SELECT * FROM organization_invitations WHERE organization_id = ? ORDER BY created_at DESC`).all(orgId) as any[];
  return rows.map(r => ({
    id: r.id,
    organizationId: r.organization_id,
    email: r.email,
    roleKeys: JSON.parse(r.role_keys || '[]'),
    status: r.status,
    expiresAt: r.expires_at,
    acceptedAt: r.accepted_at || null,
    revokedAt: r.revoked_at || null,
    createdAt: r.created_at,
  }));
}

export async function revokeInvitation(organizationId: string, invitationId: string, actorUserId?: string): Promise<{ revoked: boolean }> {
  const orgId = assertValidUuid(organizationId, 'organizationId');
  const invId = assertValidUuid(invitationId, 'invitationId');

  if (isPostgresEnabled()) {
    return withPostgresTransaction(
      { tenantContext: { organizationId: orgId, userId: actorUserId, source: 'system' } },
      async db => {
        const res = await db.query<{ id: string }>(
          `UPDATE organization_invitations
           SET status = 'REVOKED', revoked_at = now()
           WHERE organization_id = $1 AND id = $2 AND status = 'PENDING'
           RETURNING id`,
          [orgId, invId]
        );
        if (!res.rows[0]) {
          throw new TenantDomainError(404, 'INVITATION_NOT_REVOCABLE', 'Pending invitation not found.');
        }
        return { revoked: true };
      }
    );
  }
  const db = getDb();
  const res = db
    .prepare(`UPDATE organization_invitations SET status = 'REVOKED', revoked_at = ? WHERE organization_id = ? AND id = ? AND status = 'PENDING'`)
    .run(new Date().toISOString(), orgId, invId);
  if (res.changes === 0) throw new TenantDomainError(404, 'INVITATION_NOT_REVOCABLE', 'Pending invitation not found.');
  return { revoked: true };
}

export async function inspectInvitationByToken(rawToken: string): Promise<OrganizationInviteSummary> {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!token || token.length < 16) {
    throw new TenantDomainError(400, 'INVALID_INVITATION_TOKEN', 'Invalid invitation token.');
  }
  const tokenHash = sha256(token);

  if (isPostgresEnabled()) {
    return withPostgresTransaction({}, async db => {
      await db.query(`SELECT set_config('app.invitation_token_hash', $1, true)`, [tokenHash]);
      const res = await db.query<any>(
        `SELECT i.*, o.display_name AS org_name, o.slug AS org_slug
         FROM organization_invitations i
         JOIN organizations o ON o.id = i.organization_id
         WHERE i.token_hash = $1
         LIMIT 1`,
        [tokenHash]
      );
      const r = res.rows[0];
      if (!r) throw new TenantDomainError(404, 'INVITATION_NOT_FOUND', 'Invitation not found.');
      const expired = r.status === 'PENDING' && new Date(r.expires_at).getTime() <= Date.now();
      return {
        id: r.id,
        organizationId: r.organization_id,
        organizationName: r.org_name,
        organizationSlug: r.org_slug,
        email: r.email,
        roleKeys: r.role_keys || [],
        status: expired ? 'EXPIRED' : r.status,
        expiresAt: new Date(r.expires_at).toISOString(),
        acceptedAt: r.accepted_at ? new Date(r.accepted_at).toISOString() : null,
        revokedAt: r.revoked_at ? new Date(r.revoked_at).toISOString() : null,
        createdAt: new Date(r.created_at).toISOString(),
      };
    });
  }

  const db = getDb();
  const r = db
    .prepare(
      `SELECT i.*, o.display_name AS org_name, o.slug AS org_slug
       FROM organization_invitations i
       LEFT JOIN saas_organizations o ON o.id = i.organization_id
       WHERE i.token_hash = ? LIMIT 1`
    )
    .get(tokenHash) as any;
  if (!r) throw new TenantDomainError(404, 'INVITATION_NOT_FOUND', 'Invitation not found.');
  const expired = r.status === 'PENDING' && new Date(r.expires_at).getTime() <= Date.now();
  return {
    id: r.id,
    organizationId: r.organization_id,
    organizationName: r.org_name || 'Organization',
    organizationSlug: r.org_slug || '',
    email: r.email,
    roleKeys: JSON.parse(r.role_keys || '[]'),
    status: expired ? 'EXPIRED' : r.status,
    expiresAt: r.expires_at,
    acceptedAt: r.accepted_at || null,
    revokedAt: r.revoked_at || null,
    createdAt: r.created_at,
  };
}

export async function acceptInvitationToken(input: {
  rawToken: string;
  acceptingAuthSubject: string;
}): Promise<{ organizationId: string; roleKeys: string[]; organizations: UserOrganizationSummary[] }> {
  const token = typeof input.rawToken === 'string' ? input.rawToken.trim() : '';
  if (!token || token.length < 16) {
    throw new TenantDomainError(400, 'INVALID_INVITATION_TOKEN', 'Invalid invitation token.');
  }
  const tokenHash = sha256(token);

  if (isPostgresEnabled()) {
    const accepted = await withPostgresTransaction({}, async db => {
      await db.query(`SELECT set_config('app.invitation_token_hash', $1, true)`, [tokenHash]);

      const userRes = await db.query<{ id: string; email: string | null; is_active: boolean }>(
        `SELECT id, email, is_active FROM platform_users WHERE auth_subject = $1 LIMIT 1`,
        [input.acceptingAuthSubject]
      );
      const user = userRes.rows[0];
      if (!user || !user.is_active) {
        throw new TenantDomainError(403, 'USER_INACTIVE', 'Authenticated active user account required.');
      }

      const invRes = await db.query<any>(
        `SELECT * FROM organization_invitations WHERE token_hash = $1 FOR UPDATE`,
        [tokenHash]
      );
      const inv = invRes.rows[0];
      if (!inv) {
        throw new TenantDomainError(404, 'INVITATION_NOT_FOUND', 'Invitation does not exist.');
      }
      if (inv.status === 'REVOKED') {
        throw new TenantDomainError(410, 'INVITATION_REVOKED', 'This invitation has been revoked.');
      }
      if (inv.status === 'ACCEPTED') {
        throw new TenantDomainError(409, 'INVITATION_ALREADY_ACCEPTED', 'This invitation has already been accepted.');
      }
      if (inv.status === 'EXPIRED' || new Date(inv.expires_at).getTime() <= Date.now()) {
        await db.query(`UPDATE organization_invitations SET status = 'EXPIRED' WHERE id = $1`, [inv.id]);
        throw new TenantDomainError(410, 'INVITATION_EXPIRED', 'This invitation has expired.');
      }
      if (!user.email || user.email.trim().toLowerCase() !== inv.email.trim().toLowerCase()) {
        throw new TenantDomainError(
          403,
          'INVITATION_EMAIL_MISMATCH',
          'Invitation can only be accepted by the account matching the invited email address.'
        );
      }

      // Activate/create membership cleanly inside same transaction
      const roleKeys: string[] = Array.isArray(inv.role_keys) ? inv.role_keys : ['VIEWER'];
      const rolesRes = await db.query<{ id: string }>(
        `SELECT id FROM organization_roles WHERE organization_id = $1 AND key = ANY($2::text[])`,
        [inv.organization_id, roleKeys]
      );

      const memRes = await db.query<{ id: string }>(
        `INSERT INTO organization_memberships (
           id, organization_id, user_id, status, invited_by, joined_at, revoked_at, version
         ) VALUES ($1, $2, $3, 'ACTIVE', $4, now(), NULL, 1)
         ON CONFLICT (organization_id, user_id) DO UPDATE
           SET status = 'ACTIVE',
               revoked_at = NULL,
               joined_at = COALESCE(organization_memberships.joined_at, now()),
               version = organization_memberships.version + 1,
               updated_at = now()
         RETURNING id`,
        [crypto.randomUUID(), inv.organization_id, user.id, inv.invited_by]
      );
      const membershipId = memRes.rows[0].id;
      for (const r of rolesRes.rows) {
        await db.query(
          `INSERT INTO membership_roles (organization_id, membership_id, role_id, assigned_by)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (membership_id, role_id) DO NOTHING`,
          [inv.organization_id, membershipId, r.id, inv.invited_by]
        );
      }

      await db.query(
        `UPDATE organization_invitations
         SET status = 'ACCEPTED', accepted_by = $2, accepted_at = now()
         WHERE id = $1`,
        [inv.id, user.id]
      );

      return { organizationId: inv.organization_id as string, roleKeys };
    });

    const organizations = await listUserOrganizations(input.acceptingAuthSubject);
    return { ...accepted, organizations };
  }

  const db = getDb();
  const user = db.prepare(`SELECT id, email, is_active FROM saas_users WHERE auth_subject = ? LIMIT 1`).get(input.acceptingAuthSubject) as any;
  if (!user || !user.is_active) throw new TenantDomainError(403, 'USER_INACTIVE', 'Active user account required.');

  const inv = db.prepare(`SELECT * FROM organization_invitations WHERE token_hash = ? LIMIT 1`).get(tokenHash) as any;
  if (!inv) throw new TenantDomainError(404, 'INVITATION_NOT_FOUND', 'Invitation not found.');
  if (inv.status === 'REVOKED') throw new TenantDomainError(410, 'INVITATION_REVOKED', 'This invitation has been revoked.');
  if (inv.status === 'ACCEPTED') throw new TenantDomainError(409, 'INVITATION_ALREADY_ACCEPTED', 'Invitation already accepted.');
  if (inv.status === 'EXPIRED' || new Date(inv.expires_at).getTime() <= Date.now()) {
    db.prepare(`UPDATE organization_invitations SET status = 'EXPIRED' WHERE id = ?`).run(inv.id);
    throw new TenantDomainError(410, 'INVITATION_EXPIRED', 'This invitation has expired.');
  }
  if (!user.email || user.email.trim().toLowerCase() !== inv.email.trim().toLowerCase()) {
    throw new TenantDomainError(403, 'INVITATION_EMAIL_MISMATCH', 'Invitation can only be accepted by the intended email account.');
  }

  const roleKeys: string[] = JSON.parse(inv.role_keys || '["VIEWER"]');
  const permissions = getSqlitePermissionsForRoles(roleKeys);
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO saas_memberships (id, organization_id, user_id, status, role_keys, permissions, invited_by, joined_at, revoked_at, version, created_at, updated_at)
       VALUES (?, ?, ?, 'ACTIVE', ?, ?, ?, ?, NULL, 1, ?, ?)
       ON CONFLICT(organization_id, user_id) DO UPDATE SET
         status = 'ACTIVE', role_keys = excluded.role_keys, permissions = excluded.permissions, revoked_at = NULL, version = saas_memberships.version + 1, updated_at = excluded.updated_at`
    ).run(crypto.randomUUID(), inv.organization_id, user.id, JSON.stringify(roleKeys), JSON.stringify(permissions), inv.invited_by, now, now, now);
    db.prepare(`UPDATE organization_invitations SET status = 'ACCEPTED', accepted_by = ?, accepted_at = ? WHERE id = ?`)
      .run(user.id, now, inv.id);
  })();
  recordAuditLog({
    entity_type: 'CONFIG',
    entity_id: inv.organization_id,
    action: 'ACCEPT_INVITATION',
    new_values: { invitationId: inv.id, roleKeys },
    performed_by: user.id,
    user_role: roleKeys[0] || 'VIEWER',
  });

  return {
    organizationId: inv.organization_id,
    roleKeys,
    organizations: await listWorkspacesForSubject(input.acceptingAuthSubject),
  };
}

export async function changeUserPassword(input: {
  authSubject: string;
  currentPassword: string;
  newPassword: string;
}): Promise<{ changed: boolean; token: string }> {
  const newPassword = assertValidPassword(input.newPassword);
  if (!input.currentPassword) {
    throw new TenantDomainError(400, 'CURRENT_PASSWORD_REQUIRED', 'Current password is required.');
  }
  if (input.currentPassword === newPassword) {
    throw new TenantDomainError(400, 'PASSWORD_UNCHANGED', 'New password must be different from your current password.');
  }
  const nextHash = bcrypt.hashSync(newPassword, 10);

  if (isPostgresEnabled()) {
    const user = await withPostgresTransaction({}, async db => {
      const res = await db.query<any>(
        `SELECT id, auth_subject, username, email, display_name, password_hash, email_verified, is_active
         FROM platform_users WHERE auth_subject = $1 LIMIT 1`,
        [input.authSubject]
      );
      const row = res.rows[0];
      if (!row || !row.password_hash || !bcrypt.compareSync(input.currentPassword, row.password_hash)) {
        throw new TenantDomainError(401, 'INVALID_CURRENT_PASSWORD', 'Current password is incorrect.');
      }
      await db.query(
        `UPDATE platform_users SET password_hash = $2, must_change_password = false, updated_at = now() WHERE id = $1`,
        [row.id, nextHash]
      );
      return {
        id: row.id,
        authSubject: row.auth_subject,
        username: row.username,
        email: row.email || '',
        displayName: row.display_name || 'User',
        emailVerified: Boolean(row.email_verified),
        isActive: Boolean(row.is_active),
      } satisfies PublicSaasUser;
    });
    return { changed: true, token: signUserJwt(user, 'ADMIN') };
  }

  const db = getDb();
  const row = db
    .prepare(`SELECT id, auth_subject, username, email, display_name, password_hash, email_verified, is_active FROM saas_users WHERE auth_subject = ? LIMIT 1`)
    .get(input.authSubject) as any;
  if (!row || !row.password_hash || row.password_hash === '$legacy_delegated$' || !bcrypt.compareSync(input.currentPassword, row.password_hash)) {
    throw new TenantDomainError(401, 'INVALID_CURRENT_PASSWORD', 'Current password is incorrect.');
  }
  db.prepare(`UPDATE saas_users SET password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = ?`)
    .run(nextHash, new Date().toISOString(), row.id);

  const user: PublicSaasUser = {
    id: row.id,
    authSubject: row.auth_subject,
    username: row.username,
    email: row.email,
    displayName: row.display_name,
    emailVerified: Boolean(row.email_verified),
    isActive: Boolean(row.is_active),
  };
  return { changed: true, token: signUserJwt(user, 'ADMIN') };
}

export async function getWorkspaceLogoKey(organizationId: string): Promise<string | null> {
  if (isPostgresEnabled()) {
    return withPostgresTransaction({ readOnly: true }, async db => {
      const res = await db.query<{ logo_storage_key: string | null }>(
        `SELECT logo_storage_key FROM organization_settings WHERE organization_id = $1 LIMIT 1`,
        [organizationId]
      );
      return res.rows[0]?.logo_storage_key || null;
    });
  }
  const row = getDb()
    .prepare(`SELECT logo_storage_key FROM saas_organization_settings WHERE organization_id = ? LIMIT 1`)
    .get(organizationId) as { logo_storage_key: string | null } | undefined;
  return row?.logo_storage_key || null;
}

export async function setWorkspaceLogoKey(organizationId: string, logoStorageKey: string | null): Promise<void> {
  if (isPostgresEnabled()) {
    await withPostgresTransaction({}, async db => {
      await db.query(
        `UPDATE organization_settings SET logo_storage_key = $2, updated_at = now() WHERE organization_id = $1`,
        [organizationId, logoStorageKey]
      );
    });
    return;
  }
  getDb()
    .prepare(`UPDATE saas_organization_settings SET logo_storage_key = ?, updated_at = ? WHERE organization_id = ?`)
    .run(logoStorageKey, new Date().toISOString(), organizationId);
}

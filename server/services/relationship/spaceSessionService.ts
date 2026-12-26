/**
 * Customer Relationship Space Device Session Service
 *
 * Enables an installable, company-branded PWA (`/s/:orgSlug`) to reopen directly into the
 * customer's Relationship Space WITHOUT storing raw `/r/:token` credentials in manifests,
 * `start_url`, `localStorage`, URLs, or logs.
 *
 * Security invariants:
 * - Stores ONLY SHA-256 hashes of >=256-bit random session IDs in `relationship_space_device_sessions`.
 * - Cookie is `HttpOnly; SameSite=Lax` (+ `Secure` in production/HTTPS), strictly path-scoped
 *   to `/api/public/space-session/<orgSlug>`.
 * - Every resolution validates: active org matching `<orgSlug>`, active space, active customer
 *   (not deleted/merged), unexpired session, and `space.active_token_version === session.token_version`.
 * - Rotating or revoking the customer's Relationship Space token instantly invalidates ALL sessions.
 * - "Sign out of this device" revokes ONLY the current device session without breaking other devices.
 */
import crypto from 'crypto';
import type { Request } from 'express';
import { config } from '../../config.ts';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { extractCookieValue } from '../tenant/sessionStore.ts';
import { TenantContext, TenantDomainError } from '../tenant/types.ts';
import { hashRelationshipToken } from './relationshipSpaceService.ts';
import { RelationshipSpaceStatus } from './types.ts';

export const SPACE_SESSION_COOKIE_NAME = 'viyaan_space_session';
export const DEFAULT_SPACE_SESSION_TTL_DAYS = 90;

export interface ResolvedSpaceDeviceSession {
  sessionId: string;
  organizationId: string;
  orgSlug: string;
  orgName: string;
  relationshipSpaceId: string;
  customerId: string;
  customerName: string;
  customerCity: string | null;
  spaceStatus: RelationshipSpaceStatus;
  requiresVerification: boolean;
  tokenVersion: number;
  expiresAt: string;
  systemCtx: TenantContext;
}

export function hashSpaceSessionToken(rawSessionToken: string): string {
  return crypto.createHash('sha256').update(String(rawSessionToken || '')).digest('hex');
}

function hashUserAgent(ua?: string | null): string | null {
  const clean = String(ua || '').trim();
  if (!clean) return null;
  return crypto.createHash('sha256').update(clean).digest('hex').slice(0, 24);
}

export function buildSpaceSessionCookiePath(orgSlug: string): string {
  const safeSlug = encodeURIComponent(String(orgSlug || '').trim().toLowerCase());
  return `/api/public/space-session/${safeSlug}`;
}

export function buildSpaceSessionCookieHeader(input: {
  orgSlug: string;
  rawSessionToken: string;
  isSecure: boolean;
  ttlSeconds?: number;
}): string {
  const maxAge = Math.max(300, Math.floor(input.ttlSeconds ?? DEFAULT_SPACE_SESSION_TTL_DAYS * 86400));
  const parts = [
    `${SPACE_SESSION_COOKIE_NAME}=${encodeURIComponent(input.rawSessionToken)}`,
    `Path=${buildSpaceSessionCookiePath(input.orgSlug)}`,
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (input.isSecure) parts.push('Secure');
  return parts.join('; ');
}

export function buildClearSpaceSessionCookieHeader(orgSlug: string, isSecure: boolean): string {
  const parts = [
    `${SPACE_SESSION_COOKIE_NAME}=`,
    `Path=${buildSpaceSessionCookiePath(orgSlug)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (isSecure) parts.push('Secure');
  return parts.join('; ');
}

export function isRequestSecureForCookie(req: Request): boolean {
  if (config.nodeEnv === 'production') return true;
  if (req.secure) return true;
  const fwd = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return fwd === 'https';
}

export function readSpaceSessionCookie(req: Request): string | null {
  const raw = extractCookieValue(req.headers.cookie, SPACE_SESSION_COOKIE_NAME);
  if (!raw) return null;
  try {
    return decodeURIComponent(raw).trim() || null;
  } catch {
    return raw.trim() || null;
  }
}

/**
 * Defense-in-depth CSRF guard for state-changing cookie-authenticated `/api/public/space-session/:orgSlug/*` calls.
 * Requires the custom non-simple header `X-Requested-With: viyaan-space` (blocks simple HTML form CSRF)
 * and rejects cross-site Sec-Fetch-Site values when present.
 */
export function assertSpaceSessionCsrf(req: Request): void {
  const xrw = String(req.headers['x-requested-with'] || '').trim().toLowerCase();
  if (xrw !== 'viyaan-space') {
    throw new TenantDomainError(
      403,
      'CSRF_HEADER_REQUIRED',
      'Missing required security header for customer session action.'
    );
  }
  const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'same-site' && fetchSite !== 'none') {
    throw new TenantDomainError(403, 'CROSS_SITE_REQUEST_BLOCKED', 'Cross-site customer session mutation is not permitted.');
  }
}

/**
 * Validates an active `/r/:token` credential and issues a new device-bound server session.
 */
export async function createDeviceSessionFromRawToken(input: {
  rawToken: string;
  deviceLabel?: string | null;
  userAgent?: string | null;
  ttlDays?: number;
}): Promise<{
  sessionId: string;
  rawSessionToken: string;
  organizationId: string;
  orgSlug: string;
  orgName: string;
  relationshipSpaceId: string;
  customerId: string;
  customerName: string;
  customerCity: string | null;
  spaceStatus: RelationshipSpaceStatus;
  requiresVerification: boolean;
  tokenVersion: number;
  purchaseCount: number;
  expiresAt: string;
}> {
  const rawToken = String(input.rawToken || '').trim();
  if (!rawToken || rawToken.length < 16 || rawToken.length > 128) {
    throw new TenantDomainError(404, 'RELATIONSHIP_URL_INVALID', 'This relationship link is invalid or no longer active.');
  }
  const tokenHash = hashRelationshipToken(rawToken);
  const rawSessionToken = crypto.randomBytes(32).toString('base64url');
  const sessionTokenHash = hashSpaceSessionToken(rawSessionToken);
  const sessionId = `rses_${crypto.randomUUID().slice(0, 12)}`;
  const now = new Date();
  const ttlDays = Math.max(1, Math.min(180, input.ttlDays ?? DEFAULT_SPACE_SESSION_TTL_DAYS));
  const expiresAt = new Date(now.getTime() + ttlDays * 86400 * 1000).toISOString();
  const nowIso = now.toISOString();
  const cleanLabel = input.deviceLabel ? String(input.deviceLabel).trim().slice(0, 120) : null;
  const uaHash = hashUserAgent(input.userAgent);

  if (isPostgresEnabled()) {
    return withPostgresTransaction({}, async db => {
      const tRes = await db.query<any>(
        `SELECT token_id, token_status, organization_id, relationship_space_id,
                customer_id, space_status, requires_verification,
                org_slug, org_name, customer_name, customer_city
         FROM public.resolve_relationship_token($1)`,
        [tokenHash]
      );
      const row = tRes.rows[0];
      if (!row || row.token_status !== 'ACTIVE' || row.space_status !== 'ACTIVE') {
        throw new TenantDomainError(404, 'RELATIONSHIP_URL_INVALID', 'This relationship link is invalid or no longer active.');
      }

      await db.query(`SELECT set_config('app.organization_id', $1, true)`, [row.organization_id]);
      await db.query(`SELECT set_config('app.current_organization_id', $1, true)`, [row.organization_id]);
      await db.query(`SELECT set_config('app.tenant_mode', 'system', true)`);

      const spRes = await db.query<{ active_token_version: number }>(
        `SELECT active_token_version FROM customer_relationship_spaces WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
        [row.organization_id, row.relationship_space_id]
      );
      const tokenVersion = Number(spRes.rows[0]?.active_token_version || 1);

      await db.query(
        `INSERT INTO relationship_space_device_sessions (
           id, organization_id, relationship_space_id, customer_id, token_version,
           session_token_hash, device_label, user_agent_hash, status,
           expires_at, last_seen_at, created_at, updated_at
         ) VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8, 'ACTIVE', $9::timestamptz, $10::timestamptz, $10::timestamptz, $10::timestamptz)`,
        [
          sessionId,
          row.organization_id,
          row.relationship_space_id,
          row.customer_id,
          tokenVersion,
          sessionTokenHash,
          cleanLabel,
          uaHash,
          expiresAt,
          nowIso,
        ]
      );

      const pCnt = await db.query<{ c: number }>(
        `SELECT COUNT(*)::int AS c FROM customer_purchases WHERE organization_id = $1::uuid AND customer_id = $2`,
        [row.organization_id, row.customer_id]
      );

      return {
        sessionId,
        rawSessionToken,
        organizationId: String(row.organization_id),
        orgSlug: String(row.org_slug),
        orgName: String(row.org_name),
        relationshipSpaceId: String(row.relationship_space_id),
        customerId: String(row.customer_id),
        customerName: String(row.customer_name || 'Customer'),
        customerCity: row.customer_city ? String(row.customer_city) : null,
        spaceStatus: row.space_status as RelationshipSpaceStatus,
        requiresVerification: Boolean(row.requires_verification),
        tokenVersion,
        purchaseCount: Number(pCnt.rows[0]?.c || 0),
        expiresAt,
      };
    });
  }

  const db = getDb();
  const row = db
    .prepare(
      `SELECT t.id AS token_id, t.status AS token_status, t.organization_id, t.relationship_space_id,
              s.customer_id, s.status AS space_status, s.active_token_version, s.requires_verification,
              o.slug AS org_slug, o.display_name AS org_name,
              c.customer_name, c.city AS customer_city, c.deleted_at, c.customer_status
       FROM relationship_space_tokens t
       JOIN customer_relationship_spaces s ON s.id = t.relationship_space_id AND s.organization_id = t.organization_id
       JOIN saas_organizations o ON o.id = t.organization_id
       JOIN customers c ON c.id = s.customer_id AND c.organization_id = s.organization_id
       WHERE t.token_hash = ?`
    )
    .get(tokenHash) as any;

  if (
    !row ||
    row.token_status !== 'ACTIVE' ||
    row.space_status !== 'ACTIVE' ||
    row.deleted_at ||
    ['DELETED', 'MERGED'].includes(String(row.customer_status || 'ACTIVE').toUpperCase())
  ) {
    throw new TenantDomainError(404, 'RELATIONSHIP_URL_INVALID', 'This relationship link is invalid or no longer active.');
  }

  const tokenVersion = Number(row.active_token_version || 1);
  db.prepare(
    `INSERT INTO relationship_space_device_sessions (
       id, organization_id, relationship_space_id, customer_id, token_version,
       session_token_hash, device_label, user_agent_hash, status,
       expires_at, last_seen_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?)`
  ).run(
    sessionId,
    row.organization_id,
    row.relationship_space_id,
    row.customer_id,
    tokenVersion,
    sessionTokenHash,
    cleanLabel,
    uaHash,
    expiresAt,
    nowIso,
    nowIso,
    nowIso
  );

  const pCnt = db
    .prepare(`SELECT COUNT(*) AS c FROM customer_purchases WHERE organization_id = ? AND customer_id = ?`)
    .get(row.organization_id, row.customer_id) as { c: number };

  return {
    sessionId,
    rawSessionToken,
    organizationId: String(row.organization_id),
    orgSlug: String(row.org_slug),
    orgName: String(row.org_name),
    relationshipSpaceId: String(row.relationship_space_id),
    customerId: String(row.customer_id),
    customerName: String(row.customer_name || 'Customer'),
    customerCity: row.customer_city ? String(row.customer_city) : null,
    spaceStatus: row.space_status as RelationshipSpaceStatus,
    requiresVerification: Boolean(row.requires_verification),
    tokenVersion,
    purchaseCount: Number(pCnt?.c || 0),
    expiresAt,
  };
}

/**
 * Resolves and strictly authorizes a device session cookie scoped to `orgSlug`.
 * Fails closed on expiration, revocation, tenant mismatch, customer deletion, or token rotation.
 */
export async function resolveActiveDeviceSession(input: {
  rawSessionToken: string | null | undefined;
  orgSlug: string;
}): Promise<ResolvedSpaceDeviceSession | null> {
  const raw = String(input.rawSessionToken || '').trim();
  const slug = String(input.orgSlug || '').trim().toLowerCase();
  if (!raw || raw.length < 24 || raw.length > 256 || !slug) {
    return null;
  }

  const sessionHash = hashSpaceSessionToken(raw);
  const nowIso = new Date().toISOString();

  if (isPostgresEnabled()) {
    return withPostgresTransaction({}, async db => {
      const res = await db.query<any>(
        `SELECT * FROM public.resolve_space_device_session($1, $2)`,
        [sessionHash, slug]
      );
      const r = res.rows[0];
      if (!r) return null;

      await db.query(`SELECT set_config('app.organization_id', $1, true)`, [r.organization_id]);
      await db.query(`SELECT set_config('app.current_organization_id', $1, true)`, [r.organization_id]);
      await db.query(`SELECT set_config('app.tenant_mode', 'system', true)`);
      await db
        .query(
          `UPDATE relationship_space_device_sessions SET last_seen_at = $1::timestamptz, updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3`,
          [nowIso, r.organization_id, r.session_id]
        )
        .catch(() => {});

      const uid = crypto.randomUUID();
      return {
        sessionId: String(r.session_id),
        organizationId: String(r.organization_id),
        orgSlug: String(r.org_slug),
        orgName: String(r.org_name),
        relationshipSpaceId: String(r.relationship_space_id),
        customerId: String(r.customer_id),
        customerName: String(r.customer_name || 'Customer'),
        customerCity: r.customer_city ? String(r.customer_city) : null,
        spaceStatus: r.space_status as RelationshipSpaceStatus,
        requiresVerification: Boolean(r.requires_verification),
        tokenVersion: Number(r.token_version || 1),
        expiresAt: new Date(r.expires_at).toISOString(),
        systemCtx: {
          source: 'staff',
          organizationId: String(r.organization_id),
          userId: uid,
          membershipId: uid,
          membershipVersion: 1,
          roleKeys: ['CUSTOMER_SELF'],
          permissions: ['org:read'] as any,
          requestId: crypto.randomUUID(),
        },
      };
    });
  }

  const db = getDb();
  const row = db
    .prepare(
      `SELECT ds.id AS session_id, ds.organization_id, ds.relationship_space_id, ds.customer_id,
              ds.token_version, ds.expires_at,
              o.slug AS org_slug, o.display_name AS org_name,
              sp.status AS space_status, sp.active_token_version, sp.requires_verification,
              c.customer_name, c.city AS customer_city, c.deleted_at, c.customer_status
       FROM relationship_space_device_sessions ds
       JOIN saas_organizations o ON o.id = ds.organization_id AND o.status = 'ACTIVE' AND LOWER(o.slug) = LOWER(?)
       JOIN customer_relationship_spaces sp
         ON sp.id = ds.relationship_space_id
        AND sp.organization_id = ds.organization_id
        AND sp.customer_id = ds.customer_id
        AND sp.status = 'ACTIVE'
        AND sp.active_token_version = ds.token_version
       JOIN customers c
         ON c.id = ds.customer_id
        AND c.organization_id = ds.organization_id
        AND c.deleted_at IS NULL
        AND COALESCE(UPPER(c.customer_status), 'ACTIVE') NOT IN ('DELETED', 'MERGED')
       WHERE ds.session_token_hash = ?
         AND ds.status = 'ACTIVE'
         AND ds.expires_at > ?
       LIMIT 1`
    )
    .get(slug, sessionHash, nowIso) as any;

  if (!row) return null;

  try {
    db.prepare(`UPDATE relationship_space_device_sessions SET last_seen_at = ?, updated_at = ? WHERE id = ?`).run(
      nowIso,
      nowIso,
      row.session_id
    );
  } catch {}

  const uid = crypto.randomUUID();
  return {
    sessionId: String(row.session_id),
    organizationId: String(row.organization_id),
    orgSlug: String(row.org_slug),
    orgName: String(row.org_name),
    relationshipSpaceId: String(row.relationship_space_id),
    customerId: String(row.customer_id),
    customerName: String(row.customer_name || 'Customer'),
    customerCity: row.customer_city ? String(row.customer_city) : null,
    spaceStatus: row.space_status as RelationshipSpaceStatus,
    requiresVerification: Boolean(row.requires_verification),
    tokenVersion: Number(row.token_version || 1),
    expiresAt: String(row.expires_at),
    systemCtx: {
      source: 'staff',
      organizationId: String(row.organization_id),
      userId: uid,
      membershipId: uid,
      membershipVersion: 1,
      roleKeys: ['CUSTOMER_SELF'],
      permissions: ['org:read'] as any,
      requestId: crypto.randomUUID(),
    },
  };
}

/**
 * Revokes ONLY the current device session ("Sign out of this device") without revoking
 * the customer's Relationship Space or sessions on other devices.
 */
export async function revokeDeviceSession(input: {
  rawSessionToken: string | null | undefined;
  orgSlug: string;
  reason?: string;
}): Promise<boolean> {
  const session = await resolveActiveDeviceSession({
    rawSessionToken: input.rawSessionToken,
    orgSlug: input.orgSlug,
  });
  if (!session) return false;
  const nowIso = new Date().toISOString();
  const cleanReason = String(input.reason || 'CUSTOMER_DEVICE_SIGN_OUT').slice(0, 160);

  if (isPostgresEnabled()) {
    await withPostgresTransaction(
      { tenantContext: { organizationId: session.organizationId, source: 'system' } },
      async db => {
        await db.query(
          `UPDATE relationship_space_device_sessions
           SET status = 'REVOKED', revoked_at = $1::timestamptz, revoke_reason = $2, updated_at = $1::timestamptz
           WHERE organization_id = $3::uuid AND id = $4`,
          [nowIso, cleanReason, session.organizationId, session.sessionId]
        );
      }
    );
    return true;
  }

  const info = getDb()
    .prepare(
      `UPDATE relationship_space_device_sessions
       SET status = 'REVOKED', revoked_at = ?, revoke_reason = ?, updated_at = ?
       WHERE organization_id = ? AND id = ?`
    )
    .run(nowIso, cleanReason, nowIso, session.organizationId, session.sessionId);
  return info.changes > 0;
}

/**
 * Defense-in-depth revocation of all active device sessions for a Relationship Space
 * when staff rotates or revokes the customer's Relationship Space token.
 */
export async function revokeAllSpaceDeviceSessions(
  organizationId: string,
  relationshipSpaceId: string,
  reason = 'RELATIONSHIP_TOKEN_ROTATED_OR_REVOKED'
): Promise<number> {
  const nowIso = new Date().toISOString();
  if (isPostgresEnabled()) {
    try {
      return await withPostgresTransaction(
        { tenantContext: { organizationId, source: 'system' } },
        async db => {
          const res = await db.query(
            `UPDATE relationship_space_device_sessions
             SET status = 'REVOKED', revoked_at = $1::timestamptz, revoke_reason = $2, updated_at = $1::timestamptz
             WHERE organization_id = $3::uuid AND relationship_space_id = $4 AND status = 'ACTIVE'`,
            [nowIso, reason, organizationId, relationshipSpaceId]
          );
          return res.rowCount || 0;
        }
      );
    } catch {
      return 0;
    }
  }
  try {
    const info = getDb()
      .prepare(
        `UPDATE relationship_space_device_sessions
         SET status = 'REVOKED', revoked_at = ?, revoke_reason = ?, updated_at = ?
         WHERE organization_id = ? AND relationship_space_id = ? AND status = 'ACTIVE'`
      )
      .run(nowIso, reason, nowIso, organizationId, relationshipSpaceId);
    return info.changes;
  } catch {
    return 0;
  }
}

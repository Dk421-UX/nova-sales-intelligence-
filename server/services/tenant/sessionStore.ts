import crypto from 'crypto';
import { config } from '../../config.ts';
import { getDb } from '../../db/database.ts';
import { getPostgresPool, isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { TenantDomainError } from './types.ts';

// Fast in-process L1 caches backed by persistent DB table (revoked_access_tokens).
// - revokedAccessCache: positive cache (stays until JWT expiry; revoked tokens always rejected immediately)
// - verifiedActiveCache: short-TTL (15s) negative cache eliminating redundant per-request DB round trips
//   under concurrent dashboard loads while still failing closed on DB errors on cold check and
//   immediately evicting on logout/password-change/revocation.
const revokedAccessCache = new Map<string, number>();
const verifiedActiveCache = new Map<string, number>();
const VERIFIED_ACTIVE_TTL_MS = 15_000;
const MAX_ACTIVE_CACHE_ENTRIES = 5000;

export function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function clearSessionMemoryCacheForTests(): void {
  revokedAccessCache.clear();
  verifiedActiveCache.clear();
}

export async function persistRevokedAccessToken(
  rawAccessToken: string,
  userId?: string | null,
  expiresAtMs?: number
): Promise<void> {
  if (!rawAccessToken) return;
  const hash = sha256Hex(rawAccessToken);
  const expMs = expiresAtMs || Date.now() + 24 * 3600_000;
  const expIso = new Date(expMs).toISOString();
  const nowIso = new Date().toISOString();

  if (revokedAccessCache.size > 2000) {
    const now = Date.now();
    for (const [k, v] of revokedAccessCache.entries()) {
      if (v <= now) revokedAccessCache.delete(k);
    }
  }
  revokedAccessCache.set(hash, expMs);
  verifiedActiveCache.delete(hash);

  try {
    if (isPostgresEnabled()) {
      await withPostgresTransaction({}, async pg => {
        await pg.query(
          `INSERT INTO revoked_access_tokens (token_hash, user_id, expires_at, revoked_at)
           VALUES ($1, $2, $3::timestamptz, NOW())
           ON CONFLICT (token_hash) DO NOTHING`,
          [hash, userId || null, expIso]
        );
      });
    } else {
      const db = getDb();
      db.prepare(
        `INSERT OR IGNORE INTO revoked_access_tokens (token_hash, user_id, expires_at, revoked_at)
         VALUES (?, ?, ?, ?)`
      ).run(hash, userId || null, expIso, nowIso);
    }
  } catch {
    // Graceful fallback if table not yet migrated in minimal unit tests
  }
}

export function isAccessTokenRevokedSqliteSync(rawAccessToken: string): boolean {
  if (!rawAccessToken) return false;
  const hash = sha256Hex(rawAccessToken);
  const cachedExp = revokedAccessCache.get(hash);
  if (cachedExp) {
    if (cachedExp > Date.now()) return true;
    revokedAccessCache.delete(hash);
    return false;
  }

  try {
    const db = getDb();
    const row = db
      .prepare(`SELECT expires_at FROM revoked_access_tokens WHERE token_hash = ? LIMIT 1`)
      .get(hash) as { expires_at: string } | undefined;
    if (row) {
      const expMs = Date.parse(row.expires_at);
      if (Number.isFinite(expMs) && expMs > Date.now()) {
        revokedAccessCache.set(hash, expMs);
  verifiedActiveCache.delete(hash);
        return true;
      }
    }
    return false;
  } catch (err: any) {
    // Only tolerate missing table in minimal unmigrated legacy unit tests;
    // fail closed on all genuine database outages or errors.
    const msg = String(err?.message || '');
    if (process.env.NODE_ENV === 'test' && /no such table:\s*revoked_access_tokens/i.test(msg)) {
      return false;
    }
    throw err;
  }
}

export async function isAccessTokenRevokedPersistent(rawAccessToken: string): Promise<boolean> {
  if (!rawAccessToken) return false;
  if (!isPostgresEnabled()) {
    return isAccessTokenRevokedSqliteSync(rawAccessToken);
  }
  const hash = sha256Hex(rawAccessToken);
  const now = Date.now();
  const cachedRevokedExp = revokedAccessCache.get(hash);
  if (cachedRevokedExp) {
    if (cachedRevokedExp > now) return true;
    revokedAccessCache.delete(hash);
  }

  // Short-TTL verified-active L1 cache (bypassed in unit tests to keep revocation tests deterministic)
  if (config.nodeEnv !== 'test') {
    const activeUntil = verifiedActiveCache.get(hash);
    if (activeUntil && activeUntil > now) {
      return false;
    }
    if (activeUntil) verifiedActiveCache.delete(hash);
  }

  // Single autocommit query via pool.query (1 round trip instead of BEGIN + SELECT + COMMIT = 3 round trips)
  const res = await getPostgresPool().query<{ expires_at: string }>(
    `SELECT expires_at FROM revoked_access_tokens WHERE token_hash = $1 AND expires_at > NOW() LIMIT 1`,
    [hash]
  );
  const found = res.rows[0] || null;
  if (found) {
    verifiedActiveCache.delete(hash);
    revokedAccessCache.set(hash, Date.parse(found.expires_at) || now + 3600_000);
    return true;
  }

  if (config.nodeEnv !== 'test') {
    if (verifiedActiveCache.size >= MAX_ACTIVE_CACHE_ENTRIES) {
      for (const [k, exp] of verifiedActiveCache.entries()) {
        if (exp <= now) verifiedActiveCache.delete(k);
      }
      if (verifiedActiveCache.size >= MAX_ACTIVE_CACHE_ENTRIES) {
        verifiedActiveCache.clear();
      }
    }
    verifiedActiveCache.set(hash, now + VERIFIED_ACTIVE_TTL_MS);
  }
  return false;
}

export interface IssuedRefreshSession {
  sessionId: string;
  refreshToken: string;
  expiresAt: string;
}

export async function issueRefreshSession(
  userId: string,
  organizationId?: string | null,
  meta?: { userAgent?: string; ip?: string }
): Promise<IssuedRefreshSession> {
  const sessionId = `rsess_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
  const refreshToken = `vrt_${crypto.randomBytes(32).toString('base64url')}`;
  const tokenHash = sha256Hex(refreshToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + config.refreshTokenTtlDays * 86400_000).toISOString();
  const uaHint = meta?.userAgent ? String(meta.userAgent).slice(0, 180) : null;
  const ipHash = meta?.ip ? sha256Hex(String(meta.ip)).slice(0, 24) : null;

  if (isPostgresEnabled()) {
    await withPostgresTransaction({}, async pg => {
      await pg.query(
        `INSERT INTO staff_refresh_sessions (
           id, user_id, organization_id, refresh_token_hash, user_agent_hint, ip_hash, expires_at, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, NOW())`,
        [sessionId, userId, organizationId || null, tokenHash, uaHint, ipHash, expiresAt]
      );
    });
  } else {
    const db = getDb();
    db.prepare(
      `INSERT INTO staff_refresh_sessions (
         id, user_id, organization_id, refresh_token_hash, user_agent_hint, ip_hash, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(sessionId, userId, organizationId || null, tokenHash, uaHint, ipHash, expiresAt, now.toISOString());
  }

  return { sessionId, refreshToken, expiresAt };
}

export async function rotateRefreshSession(
  rawRefreshToken: string,
  meta?: { userAgent?: string; ip?: string }
): Promise<{ userId: string; organizationId: string | null; nextSession: IssuedRefreshSession }> {
  const clean = String(rawRefreshToken || '').trim();
  if (!clean || clean.length < 20) {
    throw new TenantDomainError(401, 'INVALID_REFRESH_TOKEN', 'Refresh session token is missing or invalid.');
  }
  const hash = sha256Hex(clean);
  const nowIso = new Date().toISOString();

  let row: any = null;
  if (isPostgresEnabled()) {
    row = await withPostgresTransaction({ readOnly: true }, async pg => {
      const res = await pg.query<any>(
        `SELECT * FROM staff_refresh_sessions WHERE refresh_token_hash = $1 LIMIT 1`,
        [hash]
      );
      return res.rows[0] || null;
    });
  } else {
    row = getDb()
      .prepare(`SELECT * FROM staff_refresh_sessions WHERE refresh_token_hash = ? LIMIT 1`)
      .get(hash) as any;
  }

  if (!row) {
    throw new TenantDomainError(401, 'INVALID_REFRESH_TOKEN', 'Refresh session not recognized. Please sign in again.');
  }

  // Reuse detection: if an already-revoked or already-rotated refresh token is replayed, revoke ALL sessions for this user!
  if (row.revoked_at || row.replaced_by_session_id) {
    await revokeAllUserRefreshSessions(row.user_id);
    throw new TenantDomainError(
      401,
      'REFRESH_TOKEN_REUSE_DETECTED',
      'Refresh token reuse detected. All active sessions have been revoked for security. Please sign in again.'
    );
  }

  if (Date.parse(row.expires_at) <= Date.now()) {
    await revokeRefreshSession(clean);
    throw new TenantDomainError(401, 'REFRESH_TOKEN_EXPIRED', 'Session expired. Please sign in again.');
  }

  const nextSession = await issueRefreshSession(row.user_id, row.organization_id || null, meta);

  if (isPostgresEnabled()) {
    await withPostgresTransaction({}, async pg => {
      await pg.query(
        `UPDATE staff_refresh_sessions SET revoked_at = NOW(), replaced_by_session_id = $1 WHERE id = $2`,
        [nextSession.sessionId, row.id]
      );
    });
  } else {
    getDb()
      .prepare(`UPDATE staff_refresh_sessions SET revoked_at = ?, replaced_by_session_id = ? WHERE id = ?`)
      .run(nowIso, nextSession.sessionId, row.id);
  }

  return { userId: row.user_id, organizationId: row.organization_id || null, nextSession };
}

export async function revokeRefreshSession(rawRefreshToken: string): Promise<void> {
  const clean = String(rawRefreshToken || '').trim();
  if (!clean) return;
  const hash = sha256Hex(clean);
  const nowIso = new Date().toISOString();
  try {
    if (isPostgresEnabled()) {
      await withPostgresTransaction({}, async pg => {
        await pg.query(
          `UPDATE staff_refresh_sessions SET revoked_at = COALESCE(revoked_at, NOW()) WHERE refresh_token_hash = $1`,
          [hash]
        );
      });
    } else {
      getDb()
        .prepare(`UPDATE staff_refresh_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE refresh_token_hash = ?`)
        .run(nowIso, hash);
    }
  } catch {}
}

export async function revokeAllUserRefreshSessions(userId: string): Promise<void> {
  if (!userId) return;
  const nowIso = new Date().toISOString();
  try {
    if (isPostgresEnabled()) {
      await withPostgresTransaction({}, async pg => {
        await pg.query(
          `UPDATE staff_refresh_sessions SET revoked_at = COALESCE(revoked_at, NOW()) WHERE user_id = $1 AND revoked_at IS NULL`,
          [userId]
        );
      });
    } else {
      getDb()
        .prepare(`UPDATE staff_refresh_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ? AND revoked_at IS NULL`)
        .run(nowIso, userId);
    }
  } catch {}
}

export function extractCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

export function buildRefreshCookieHeader(refreshToken: string, isProduction: boolean): string {
  const maxAgeSec = config.refreshTokenTtlDays * 86400;
  const attrs = [
    `viyaan_refresh_token=${encodeURIComponent(refreshToken)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/api/saas/auth',
    `Max-Age=${maxAgeSec}`,
  ];
  if (isProduction) attrs.push('Secure');
  return attrs.join('; ');
}

export function buildClearRefreshCookieHeader(isProduction: boolean): string {
  const attrs = [
    'viyaan_refresh_token=',
    'HttpOnly',
    'SameSite=Lax',
    'Path=/api/saas/auth',
    'Max-Age=0',
  ];
  if (isProduction) attrs.push('Secure');
  return attrs.join('; ');
}

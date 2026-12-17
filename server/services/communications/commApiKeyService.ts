/**
 * Tenant-Scoped Communication API Key Service.
 * - Cryptographically generated 256-bit keys (`vyk_<base64url>`).
 * - Stored strictly as SHA-256 hashes (plaintext returned once on create/rotate).
 * - Scoped to permissions (`comm:send`, `comm:read`, `comm:providers`, `comm:analytics`).
 * - Revocable, rotatable, tenant-bound, and auditable.
 */
import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from '../../repositories/types.ts';
import { TenantDomainError } from '../tenant/types.ts';

export type CommApiKeyScope =
  | 'comm:send'
  | 'comm:read'
  | 'comm:providers'
  | 'comm:analytics'
  | 'customers:read'
  | 'catalog:read'
  | 'campaigns:read'
  | 'analytics:read'
  | 'notifications:write'
  | 'webhooks:manage';

export const ALL_API_KEY_SCOPES: CommApiKeyScope[] = [
  'comm:send',
  'comm:read',
  'comm:providers',
  'comm:analytics',
  'customers:read',
  'catalog:read',
  'campaigns:read',
  'analytics:read',
  'notifications:write',
  'webhooks:manage',
];

export interface CommApiKeyMetadata {
  id: string;
  organizationId: string;
  name: string;
  keyPrefix: string;
  scopes: CommApiKeyScope[];
  rateLimitPerMin: number;
  status: 'ACTIVE' | 'ROTATED' | 'REVOKED';
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdBy: string;
  createdAt: string;
}

export function generateTenantApiKey(): string {
  return `vyk_${crypto.randomBytes(32).toString('base64url')}`;
}

export function hashApiKey(rawKey: string): string {
  return crypto.createHash('sha256').update(String(rawKey || '')).digest('hex');
}

function parseScopes(raw: unknown): CommApiKeyScope[] {
  if (Array.isArray(raw)) return raw as CommApiKeyScope[];
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return ['comm:send', 'comm:read'];
}

function mapKeyRow(r: any): CommApiKeyMetadata {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    name: String(r.name),
    keyPrefix: String(r.key_prefix),
    scopes: parseScopes(r.scopes_json),
    rateLimitPerMin: Number(r.rate_limit_per_min || 60),
    status: r.status,
    lastUsedAt: r.last_used_at ? String(r.last_used_at) : null,
    revokedAt: r.revoked_at ? String(r.revoked_at) : null,
    createdBy: String(r.created_by || 'system'),
    createdAt: String(r.created_at),
  };
}

export const commApiKeyService = {
  async createApiKey(
    ctx: ScopeContext,
    input: { name: string; scopes?: CommApiKeyScope[]; rateLimitPerMin?: number }
  ): Promise<{ metadata: CommApiKeyMetadata; plaintextKey: string }> {
    assertStaffContext(ctx);
    const id = `cak_${crypto.randomUUID().slice(0, 12)}`;
    const plaintextKey = generateTenantApiKey();
    const keyHash = hashApiKey(plaintextKey);
    const keyPrefix = plaintextKey.slice(0, 10);
    const scopes: CommApiKeyScope[] = input.scopes && input.scopes.length > 0 ? input.scopes : ['comm:send', 'comm:read'];
    const rateLimit = Math.max(5, Math.min(1000, Number(input.rateLimitPerMin || 60)));
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `INSERT INTO comm_api_keys (id, organization_id, name, key_prefix, key_hash, scopes_json, rate_limit_per_min, status, created_by, created_at)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, 'ACTIVE', $8, $9::timestamptz) RETURNING *`,
          [id, ctx.organizationId, input.name.trim(), keyPrefix, keyHash, JSON.stringify(scopes), rateLimit, actor, now]
        );
        return { metadata: mapKeyRow(res.rows[0]), plaintextKey };
      });
    }

    const db = getDb();
    db.prepare(
      `INSERT INTO comm_api_keys (id, organization_id, name, key_prefix, key_hash, scopes_json, rate_limit_per_min, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`
    ).run(id, ctx.organizationId, input.name.trim(), keyPrefix, keyHash, JSON.stringify(scopes), rateLimit, actor, now);
    const row = db.prepare(`SELECT * FROM comm_api_keys WHERE id = ?`).get(id);
    return { metadata: mapKeyRow(row), plaintextKey };
  },

  async listApiKeys(ctx: ScopeContext): Promise<CommApiKeyMetadata[]> {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM comm_api_keys WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 50`,
          [ctx.organizationId]
        );
        return res.rows.map(mapKeyRow);
      });
    }
    const rows = getDb()
      .prepare(`SELECT * FROM comm_api_keys WHERE organization_id = ? ORDER BY created_at DESC LIMIT 50`)
      .all(ctx.organizationId) as any[];
    return rows.map(mapKeyRow);
  },

  async rotateApiKey(ctx: ScopeContext, keyId: string): Promise<{ metadata: CommApiKeyMetadata; plaintextKey: string }> {
    assertStaffContext(ctx);
    const existingList = await this.listApiKeys(ctx);
    const existing = existingList.find(k => k.id === keyId);
    if (!existing) {
      throw new TenantDomainError(404, 'API_KEY_NOT_FOUND', 'API key not found in this organization.');
    }
    await this.revokeApiKey(ctx, keyId, 'ROTATED');
    return this.createApiKey(ctx, {
      name: existing.name,
      scopes: existing.scopes,
      rateLimitPerMin: existing.rateLimitPerMin,
    });
  },

  async revokeApiKey(ctx: ScopeContext, keyId: string, nextStatus: 'REVOKED' | 'ROTATED' = 'REVOKED'): Promise<void> {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        const res = await db.query(
          `UPDATE comm_api_keys SET status = $3, revoked_at = $4::timestamptz
           WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, keyId, nextStatus, now]
        );
        if ((res.rowCount || 0) === 0) {
          throw new TenantDomainError(404, 'API_KEY_NOT_FOUND', 'API key not found in this organization.');
        }
      });
      return;
    }
    const info = getDb()
      .prepare(`UPDATE comm_api_keys SET status = ?, revoked_at = ? WHERE organization_id = ? AND id = ?`)
      .run(nextStatus, now, ctx.organizationId, keyId);
    if (info.changes === 0) {
      throw new TenantDomainError(404, 'API_KEY_NOT_FOUND', 'API key not found in this organization.');
    }
  },

  /**
   * Verifies an incoming tenant API key by SHA-256 hash and enforces required scope.
   */
  async authenticateApiKey(
    rawKey: string,
    requiredScope: CommApiKeyScope
  ): Promise<{ organizationId: string; apiKeyId: string; scopes: CommApiKeyScope[]; rateLimitPerMin: number }> {
    if (!rawKey || !rawKey.startsWith('vyk_') || rawKey.length < 40) {
      throw new TenantDomainError(401, 'INVALID_API_KEY', 'Invalid communication API key.');
    }
    const keyHash = hashApiKey(rawKey);
    const now = new Date().toISOString();

    let row: any = null;
    if (isPostgresEnabled()) {
      row = await withPostgresTransaction({}, async db => {
        const r = await db.query<any>(`SELECT * FROM comm_api_keys WHERE key_hash = $1 LIMIT 1`, [keyHash]);
        if (r.rows[0] && r.rows[0].status === 'ACTIVE') {
          await db.query(`SELECT set_config('app.current_organization_id', $1, true)`, [r.rows[0].organization_id]);
          await db.query(`UPDATE comm_api_keys SET last_used_at = $2::timestamptz WHERE id = $1`, [r.rows[0].id, now]);
        }
        return r.rows[0] || null;
      });
    } else {
      const db = getDb();
      row = db.prepare(`SELECT * FROM comm_api_keys WHERE key_hash = ? LIMIT 1`).get(keyHash);
      if (row && row.status === 'ACTIVE') {
        db.prepare(`UPDATE comm_api_keys SET last_used_at = ? WHERE id = ?`).run(now, row.id);
      }
    }

    if (!row || row.status !== 'ACTIVE') {
      throw new TenantDomainError(401, 'API_KEY_REVOKED_OR_INVALID', 'API key is invalid or has been revoked.');
    }
    const scopes = parseScopes(row.scopes_json);
    if (!scopes.includes(requiredScope)) {
      throw new TenantDomainError(403, 'API_KEY_SCOPE_DENIED', `API key lacks required scope '${requiredScope}'.`);
    }
    return {
      organizationId: String(row.organization_id),
      apiKeyId: String(row.id),
      scopes,
      rateLimitPerMin: Number(row.rate_limit_per_min || 60),
    };
  },
};

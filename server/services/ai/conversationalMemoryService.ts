/**
 * Phase 6 — Privacy-Aware, Tenant-Scoped Conversational Memory Service.
 * Rules:
 * - Every memory item has tenant ownership, scope, provenance, confidence, retention & audit metadata.
 * - AI interpretations (`AI_INTERPRETATION`) can NEVER be auto-promoted to `VERIFIED_FACT`.
 * - Supports explicit correction, deletion, retention expiry, and strict cross-tenant/cross-customer isolation.
 */
import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { assertStaffContext, runScopedWrite, ScopeContext } from '../../repositories/types.ts';
import { TenantDomainError } from '../tenant/types.ts';
import { sanitizeUntrustedContext } from './universalAiGateway.ts';

export type MemoryScopeType = 'CUSTOMER' | 'STAFF' | 'ORGANIZATION';
export type MemoryKind =
  | 'VERIFIED_FACT'
  | 'RECORDED_EVENT'
  | 'CUSTOMER_PROVIDED'
  | 'PREFERENCE'
  | 'INTERACTION_SUMMARY'
  | 'AI_INTERPRETATION';

export interface AiMemoryItemRecord {
  id: string;
  organizationId: string;
  scopeType: MemoryScopeType;
  customerId: string | null;
  userId: string | null;
  memoryKind: MemoryKind;
  content: string;
  provenanceSource: string;
  provenanceRef: string | null;
  confidence: number;
  verifiedAt: string | null;
  retentionExpiresAt: string | null;
  status: 'ACTIVE' | 'CORRECTED' | 'DELETED';
  correctedBy: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

function mapMemoryRow(r: any): AiMemoryItemRecord {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    scopeType: r.scope_type as MemoryScopeType,
    customerId: r.customer_id ? String(r.customer_id) : null,
    userId: r.user_id ? String(r.user_id) : null,
    memoryKind: r.memory_kind as MemoryKind,
    content: String(r.content),
    provenanceSource: String(r.provenance_source),
    provenanceRef: r.provenance_ref ?? null,
    confidence: Number(r.confidence ?? 0.7),
    verifiedAt: r.verified_at ? String(r.verified_at) : null,
    retentionExpiresAt: r.retention_expires_at ? String(r.retention_expires_at) : null,
    status: r.status,
    correctedBy: r.corrected_by ?? null,
    createdBy: String(r.created_by || 'system'),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export const conversationalMemoryService = {
  async createMemory(
    ctx: ScopeContext,
    input: {
      scopeType: MemoryScopeType;
      customerId?: string | null;
      userId?: string | null;
      memoryKind: MemoryKind;
      content: string;
      provenanceSource: string;
      provenanceRef?: string | null;
      confidence?: number;
      retentionDays?: number | null;
      sourceIsAiGenerated?: boolean;
    }
  ): Promise<AiMemoryItemRecord> {
    assertStaffContext(ctx);
    // Strict anti-hallucination invariant: AI-generated content can NEVER be stored as VERIFIED_FACT
    const effectiveKind: MemoryKind =
      input.sourceIsAiGenerated && input.memoryKind === 'VERIFIED_FACT' ? 'AI_INTERPRETATION' : input.memoryKind;

    const id = `aimem_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
    const cleanContent = sanitizeUntrustedContext(input.content).trim().slice(0, 1000);
    if (!cleanContent) {
      throw new TenantDomainError(400, 'INVALID_MEMORY_CONTENT', 'Memory content cannot be empty.');
    }

    const confidence = Math.max(0, Math.min(1, Number(input.confidence ?? (effectiveKind === 'VERIFIED_FACT' ? 1 : 0.7))));
    const verifiedAt = effectiveKind === 'VERIFIED_FACT' && !input.sourceIsAiGenerated ? now : null;
    const retentionExpiresAt =
      input.retentionDays && input.retentionDays > 0
        ? new Date(Date.now() + input.retentionDays * 86_400_000).toISOString()
        : null;

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `INSERT INTO ai_memory_items (
             id, organization_id, scope_type, customer_id, user_id, memory_kind, content,
             provenance_source, provenance_ref, confidence, verified_at, retention_expires_at,
             status, created_by, created_at, updated_at
           ) VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz, $12::timestamptz, 'ACTIVE', $13, $14::timestamptz, $14::timestamptz)
           RETURNING *`,
          [
            id,
            ctx.organizationId,
            input.scopeType,
            input.customerId ?? null,
            input.userId ?? null,
            effectiveKind,
            cleanContent,
            input.provenanceSource.trim().slice(0, 120),
            input.provenanceRef ?? null,
            confidence,
            verifiedAt,
            retentionExpiresAt,
            actor,
            now,
          ]
        );
        return mapMemoryRow(res.rows[0]);
      });
    }

    const db = getDb();
    db.prepare(
      `INSERT INTO ai_memory_items (
         id, organization_id, scope_type, customer_id, user_id, memory_kind, content,
         provenance_source, provenance_ref, confidence, verified_at, retention_expires_at,
         status, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`
    ).run(
      id,
      ctx.organizationId,
      input.scopeType,
      input.customerId ?? null,
      input.userId ?? null,
      effectiveKind,
      cleanContent,
      input.provenanceSource.trim().slice(0, 120),
      input.provenanceRef ?? null,
      confidence,
      verifiedAt,
      retentionExpiresAt,
      actor,
      now,
      now
    );

    return mapMemoryRow(db.prepare(`SELECT * FROM ai_memory_items WHERE id = ?`).get(id));
  },

  async listActiveMemories(
    organizationId: string,
    filters: { scopeType?: MemoryScopeType; customerId?: string; userId?: string; limit?: number } = {}
  ): Promise<AiMemoryItemRecord[]> {
    const now = new Date().toISOString();
    const limit = Math.max(1, Math.min(100, filters.limit || 25));

    if (isPostgresEnabled()) {
      return withPostgresTransaction(
        { readOnly: true, tenantContext: { source: 'system', organizationId } },
        async db => {
          const clauses = [
            'organization_id = $1::uuid',
            `status IN ('ACTIVE', 'CORRECTED')`,
            '(retention_expires_at IS NULL OR retention_expires_at > $2::timestamptz)',
          ];
          const params: unknown[] = [organizationId, now];
          if (filters.scopeType) {
            params.push(filters.scopeType);
            clauses.push(`scope_type = $${params.length}`);
          }
          if (filters.customerId) {
            params.push(filters.customerId);
            clauses.push(`customer_id = $${params.length}`);
          }
          if (filters.userId) {
            params.push(filters.userId);
            clauses.push(`user_id = $${params.length}`);
          }
          params.push(limit);
          const res = await db.query<any>(
            `SELECT * FROM ai_memory_items WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT $${params.length}`,
            params
          );
          return res.rows.map(mapMemoryRow);
        }
      );
    }

    const db = getDb();
    const clauses = [
      'organization_id = ?',
      `status IN ('ACTIVE', 'CORRECTED')`,
      '(retention_expires_at IS NULL OR retention_expires_at > ?)',
    ];
    const params: unknown[] = [organizationId, now];
    if (filters.scopeType) {
      clauses.push('scope_type = ?');
      params.push(filters.scopeType);
    }
    if (filters.customerId) {
      clauses.push('customer_id = ?');
      params.push(filters.customerId);
    }
    if (filters.userId) {
      clauses.push('user_id = ?');
      params.push(filters.userId);
    }
    params.push(limit);

    const rows = db
      .prepare(`SELECT * FROM ai_memory_items WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params) as any[];
    return rows.map(mapMemoryRow);
  },

  async correctMemory(
    ctx: ScopeContext,
    memoryId: string,
    input: { content: string; memoryKind?: MemoryKind; markVerified?: boolean }
  ): Promise<AiMemoryItemRecord> {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
    const nextContent = sanitizeUntrustedContext(input.content).trim().slice(0, 1000);

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const existingRes = await db.query<any>(
          `SELECT * FROM ai_memory_items WHERE organization_id = $1::uuid AND id = $2 AND status <> 'DELETED'`,
          [ctx.organizationId, memoryId]
        );
        const existing = existingRes.rows[0];
        if (!existing) {
          throw new TenantDomainError(404, 'MEMORY_NOT_FOUND', 'Memory item not found in this organization.');
        }
        const nextKind = input.memoryKind || existing.memory_kind;
        const nextVerifiedAt = input.markVerified ? now : existing.verified_at;
        const upd = await db.query<any>(
          `UPDATE ai_memory_items
           SET content = $1, memory_kind = $2, status = 'CORRECTED', verified_at = $3::timestamptz, corrected_by = $4, updated_at = $5::timestamptz
           WHERE organization_id = $6::uuid AND id = $7
           RETURNING *`,
          [nextContent, nextKind, nextVerifiedAt, actor, now, ctx.organizationId, memoryId]
        );
        return mapMemoryRow(upd.rows[0]);
      });
    }

    const db = getDb();
    const existing = db
      .prepare(`SELECT * FROM ai_memory_items WHERE organization_id = ? AND id = ? AND status != 'DELETED'`)
      .get(ctx.organizationId, memoryId) as any;
    if (!existing) {
      throw new TenantDomainError(404, 'MEMORY_NOT_FOUND', 'Memory item not found in this organization.');
    }
    const nextKind = input.memoryKind || existing.memory_kind;
    const nextVerifiedAt = input.markVerified ? now : existing.verified_at;

    db.prepare(
      `UPDATE ai_memory_items
       SET content = ?, memory_kind = ?, status = 'CORRECTED', verified_at = ?, corrected_by = ?, updated_at = ?
       WHERE organization_id = ? AND id = ?`
    ).run(nextContent, nextKind, nextVerifiedAt, actor, now, ctx.organizationId, memoryId);

    return mapMemoryRow(db.prepare(`SELECT * FROM ai_memory_items WHERE id = ?`).get(memoryId));
  },

  async deleteMemory(ctx: ScopeContext, memoryId: string): Promise<void> {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        const res = await db.query(
          `UPDATE ai_memory_items SET status = 'DELETED', updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3`,
          [now, ctx.organizationId, memoryId]
        );
        if ((res.rowCount || 0) === 0) {
          throw new TenantDomainError(404, 'MEMORY_NOT_FOUND', 'Memory item not found in this organization.');
        }
      });
      return;
    }
    const info = getDb()
      .prepare(`UPDATE ai_memory_items SET status = 'DELETED', updated_at = ? WHERE organization_id = ? AND id = ?`)
      .run(now, ctx.organizationId, memoryId);
    if (info.changes === 0) {
      throw new TenantDomainError(404, 'MEMORY_NOT_FOUND', 'Memory item not found in this organization.');
    }
  },
};

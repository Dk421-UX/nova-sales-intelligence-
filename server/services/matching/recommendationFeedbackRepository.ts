import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { auditRepository } from '../../repositories/auditRepository.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from '../../repositories/types.ts';
import {
  RecommendationFeedbackRecord,
  RecommendationFeedbackStatus,
  RecommendationOutcomeStatus,
} from './types.ts';

function mapRow(r: any): RecommendationFeedbackRecord {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    customerId: String(r.customer_id),
    catalogItemId: String(r.catalog_item_id),
    industry: String(r.industry || 'real_estate'),
    runId: r.run_id ? String(r.run_id) : null,
    feedbackStatus: r.feedback_status as RecommendationFeedbackStatus,
    outcomeStatus: r.outcome_status as RecommendationOutcomeStatus,
    notes: r.notes ?? null,
    mismatchReason: r.mismatch_reason ?? null,
    matchScoreSnapshot:
      r.match_score_snapshot !== null && r.match_score_snapshot !== undefined ? Number(r.match_score_snapshot) : null,
    confidenceSnapshot:
      r.confidence_snapshot !== null && r.confidence_snapshot !== undefined ? Number(r.confidence_snapshot) : null,
    recordedBy: String(r.recorded_by || 'system'),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export const recommendationFeedbackRepository = {
  async recordFeedback(
    ctx: ScopeContext,
    input: {
      customerId: string;
      catalogItemId: string;
      industry?: string;
      runId?: string | null;
      feedbackStatus: RecommendationFeedbackStatus;
      outcomeStatus?: RecommendationOutcomeStatus;
      notes?: string | null;
      mismatchReason?: string | null;
      matchScoreSnapshot?: number | null;
      confidenceSnapshot?: number | null;
    }
  ): Promise<RecommendationFeedbackRecord> {
    assertStaffContext(ctx);
    const id = `mfb_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
    const industry = (input.industry || 'real_estate').trim().toLowerCase();
    const outcomeStatus: RecommendationOutcomeStatus =
      input.outcomeStatus ||
      (input.feedbackStatus === 'CONVERTED'
        ? 'WON'
        : input.feedbackStatus === 'NOT_INTERESTED' ||
          input.feedbackStatus === 'REJECTED_PRICE' ||
          input.feedbackStatus === 'REJECTED_LOCATION' ||
          input.feedbackStatus === 'REJECTED_SIZE'
        ? 'LOST'
        : input.feedbackStatus === 'INTERESTED' ||
          input.feedbackStatus === 'SHORTLISTED' ||
          input.feedbackStatus === 'SITE_VISIT_SCHEDULED'
        ? 'FOLLOW_UP_NEEDED'
        : 'OPEN');

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `INSERT INTO matching_recommendation_feedback (
             id, organization_id, customer_id, catalog_item_id, industry, run_id,
             feedback_status, outcome_status, notes, mismatch_reason,
             match_score_snapshot, confidence_snapshot, recorded_by, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, $9, $10,
             $11, $12, $13, $14::timestamptz, $14::timestamptz
           ) RETURNING *`,
          [
            id,
            ctx.organizationId,
            input.customerId,
            input.catalogItemId,
            industry,
            input.runId ?? null,
            input.feedbackStatus,
            outcomeStatus,
            input.notes ?? null,
            input.mismatchReason ?? null,
            input.matchScoreSnapshot ?? null,
            input.confidenceSnapshot ?? null,
            actor,
            now,
          ]
        );
        await auditRepository.recordAuditLog(
          ctx,
          {
            entityType: 'CONFIG',
            entityId: id,
            action: 'MATCHING_FEEDBACK_RECORDED',
            newValues: {
              customerId: input.customerId,
              catalogItemId: input.catalogItemId,
              feedbackStatus: input.feedbackStatus,
              outcomeStatus,
            },
          },
          db
        );
        return mapRow(res.rows[0]);
      });
    }

    const db = getDb();
    db.prepare(
      `INSERT INTO matching_recommendation_feedback (
         id, organization_id, customer_id, catalog_item_id, industry, run_id,
         feedback_status, outcome_status, notes, mismatch_reason,
         match_score_snapshot, confidence_snapshot, recorded_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      ctx.organizationId,
      input.customerId,
      input.catalogItemId,
      industry,
      input.runId ?? null,
      input.feedbackStatus,
      outcomeStatus,
      input.notes ?? null,
      input.mismatchReason ?? null,
      input.matchScoreSnapshot ?? null,
      input.confidenceSnapshot ?? null,
      actor,
      now,
      now
    );

    const row = db
      .prepare(`SELECT * FROM matching_recommendation_feedback WHERE id = ? AND organization_id = ?`)
      .get(id, ctx.organizationId);
    return mapRow(row);
  },

  async listFeedback(
    ctx: ScopeContext,
    filters: { customerId?: string; catalogItemId?: string; outcomeStatus?: string; limit?: number } = {}
  ): Promise<RecommendationFeedbackRecord[]> {
    assertStaffContext(ctx);
    const limit = Math.max(1, Math.min(200, filters.limit || 50));

    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const clauses = ['organization_id = $1'];
        const params: unknown[] = [ctx.organizationId];
        if (filters.customerId) {
          params.push(filters.customerId);
          clauses.push(`customer_id = $${params.length}`);
        }
        if (filters.catalogItemId) {
          params.push(filters.catalogItemId);
          clauses.push(`catalog_item_id = $${params.length}`);
        }
        if (filters.outcomeStatus) {
          params.push(filters.outcomeStatus);
          clauses.push(`outcome_status = $${params.length}`);
        }
        params.push(limit);
        const res = await db.query<any>(
          `SELECT * FROM matching_recommendation_feedback
           WHERE ${clauses.join(' AND ')}
           ORDER BY created_at DESC LIMIT $${params.length}`,
          params
        );
        return res.rows.map(mapRow);
      });
    }

    const db = getDb();
    const clauses = ['organization_id = ?'];
    const params: unknown[] = [ctx.organizationId];
    if (filters.customerId) {
      clauses.push('customer_id = ?');
      params.push(filters.customerId);
    }
    if (filters.catalogItemId) {
      clauses.push('catalog_item_id = ?');
      params.push(filters.catalogItemId);
    }
    if (filters.outcomeStatus) {
      clauses.push('outcome_status = ?');
      params.push(filters.outcomeStatus);
    }
    params.push(limit);
    const rows = db
      .prepare(
        `SELECT * FROM matching_recommendation_feedback
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at DESC LIMIT ?`
      )
      .all(...params) as any[];
    return rows.map(mapRow);
  },

  async getLatestFeedbackMapForCustomer(
    ctx: ScopeContext,
    customerId: string
  ): Promise<Map<string, RecommendationFeedbackRecord>> {
    const list = await this.listFeedback(ctx, { customerId, limit: 200 });
    const map = new Map<string, RecommendationFeedbackRecord>();
    for (const item of list) {
      if (!map.has(item.catalogItemId)) {
        map.set(item.catalogItemId, item);
      }
    }
    return map;
  },
};

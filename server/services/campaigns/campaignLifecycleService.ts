/**
 * Phase 7 — Complete Campaign Management Lifecycle, Safe Deletion, Recovery & Performance Service
 *
 * Extends existing `campaign_studio_campaigns` (no parallel campaign system!).
 * Enforces explicit state transitions:
 *   DRAFT | SCHEDULED | ACTIVE | PAUSED | COMPLETED | ARCHIVED | DELETED
 * Prevents invalid transitions (e.g., COMPLETED cannot resume; PAUSED/ARCHIVED/DELETED cannot execute).
 * Safe deletion cancels scheduled future sends while strictly preserving sent messages,
 * delivery history, customer records, consents/suppressions, and audit logs.
 */
import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { auditRepository } from '../../repositories/auditRepository.ts';
import { assertStaffContext, ScopeContext } from '../../repositories/types.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { TenantDomainError } from '../tenant/types.ts';

export type ManagedCampaignStatus =
  | 'DRAFT'
  | 'READY'
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'SCHEDULED'
  | 'ACTIVE'
  | 'EXECUTING'
  | 'PAUSED'
  | 'COMPLETED'
  | 'ARCHIVED'
  | 'DELETED';

export interface CampaignPerformanceSummary {
  campaignId: string;
  name: string;
  purpose: string;
  status: string;
  channels: string[];
  createdAt: string;
  scheduledAt: string | null;
  pausedAt: string | null;
  archivedAt: string | null;
  deletedAt: string | null;
  audienceCount: number;
  metrics: {
    attempted: number;
    sent: number;
    delivered: number;
    failed: number;
    cancelled: number;
    suppressed: number;
    engagementResponses: number;
    measurableConversions: number | null;
  };
  dataAvailabilityNotice: string;
}

function parseJsonSafe<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try { return JSON.parse(val) as T; } catch { return fallback; }
  }
  return fallback;
}

async function recordCampaignAudit(
  ctx: ScopeContext,
  campaignId: string,
  action: string,
  details: Record<string, unknown>
) {
  if (isPostgresEnabled()) {
    await auditRepository.recordAuditLog(ctx, { entityType: 'CONFIG', entityId: campaignId, action, newValues: details });
    return;
  }
  try {
    getDb()
      .prepare(
        `INSERT INTO audit_logs (id, entity_type, entity_id, project_id, action, new_values, performed_by, user_role, created_at)
         VALUES (?, 'CONFIG', ?, NULL, ?, ?, ?, ?, ?)`
      )
      .run(
        `aud_${crypto.randomUUID().slice(0, 12)}`,
        campaignId,
        action,
        JSON.stringify(details),
        'userId' in ctx && ctx.userId ? ctx.userId : 'system',
        'roleKeys' in ctx && ctx.roleKeys?.[0] ? ctx.roleKeys[0] : 'ADMIN',
        new Date().toISOString()
      );
  } catch {}
}

/**
 * Cancels any pending/retry-wait future sends linked to a paused/archived/deleted campaign
 * while strictly preserving already SENT/DELIVERED historical records.
 */
function cancelFutureScheduledSendsForCampaign(organizationId: string, campaignId: string, reason: string): number {
  const db = getDb();
  const now = new Date().toISOString();
  let cancelled = 0;

  // 1. Cancel pending Phase 5 outbox messages referencing this campaign in payload_json
  try {
    const info = db
      .prepare(
        `UPDATE comm_outbox_messages
         SET status = 'CANCELLED', next_retry_at = NULL, error_code = 'CAMPAIGN_STOPPED', error_message = ?, updated_at = ?
         WHERE organization_id = ? AND status IN ('PENDING', 'RETRY_WAIT') AND payload_json LIKE ?`
      )
      .run(reason, now, organizationId, `%${campaignId}%`);
    cancelled += info.changes;
  } catch {}

  // 2. Cancel queued Stage 5.6 execution items if present (never touching SENT/DELIVERED rows)
  try {
    const info = db
      .prepare(
        `UPDATE comm_execution_items
         SET status = 'CANCELLED', updated_at = ?
         WHERE organization_id = ? AND campaign_id = ? AND status IN ('QUEUED', 'PENDING', 'RETRY_WAIT')`
      )
      .run(now, organizationId, campaignId);
    cancelled += info.changes;
  } catch {}

  return cancelled;
}

export const campaignLifecycleService = {
  async listManagedCampaigns(
    ctx: ScopeContext,
    filters: {
      search?: string;
      status?: string;
      fromDate?: string;
      toDate?: string;
      includeArchived?: boolean;
      includeDeleted?: boolean;
      limit?: number;
    } = {}
  ) {
    assertStaffContext(ctx);
    const db = getDb();
    const clauses = ['organization_id = ?'];
    const params: unknown[] = [ctx.organizationId];

    if (!filters.includeDeleted) {
      clauses.push(`deleted_at IS NULL AND status != 'DELETED'`);
    }
    if (!filters.includeArchived && (!filters.status || filters.status.toUpperCase() !== 'ARCHIVED')) {
      clauses.push(`status != 'ARCHIVED'`);
    }
    if (filters.status && filters.status.trim() && filters.status.toUpperCase() !== 'ALL') {
      clauses.push('UPPER(status) = ?');
      params.push(filters.status.trim().toUpperCase());
    }
    if (filters.search && filters.search.trim()) {
      clauses.push('(LOWER(name) LIKE ? OR LOWER(COALESCE(objective, \'\')) LIKE ? OR LOWER(COALESCE(description, \'\')) LIKE ?)');
      const pat = `%${filters.search.trim().toLowerCase()}%`;
      params.push(pat, pat, pat);
    }
    if (filters.fromDate && !Number.isNaN(Date.parse(filters.fromDate))) {
      clauses.push('created_at >= ?');
      params.push(new Date(filters.fromDate).toISOString());
    }
    if (filters.toDate && !Number.isNaN(Date.parse(filters.toDate))) {
      clauses.push('created_at <= ?');
      params.push(new Date(filters.toDate).toISOString());
    }

    const limit = Math.max(1, Math.min(200, filters.limit || 50));
    const rows = db
      .prepare(`SELECT * FROM campaign_studio_campaigns WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, limit) as any[];

    return rows.map(r => ({
      id: String(r.id),
      organizationId: String(r.organization_id),
      name: String(r.name),
      objective: String(r.objective || ''),
      campaignType: String(r.campaign_type || 'GENERAL'),
      description: r.description ?? null,
      status: String(r.status || 'DRAFT'),
      channels: parseJsonSafe<string[]>(r.selected_channels, [r.primary_channel || 'WHATSAPP_OFFICIAL']),
      primaryChannel: String(r.primary_channel || 'WHATSAPP_OFFICIAL'),
      scheduledAt: r.scheduled_at ?? null,
      pausedAt: r.paused_at ?? null,
      archivedAt: r.archived_at ?? null,
      deletedAt: r.deleted_at ?? null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  },

  async getCampaignPerformance(ctx: ScopeContext, campaignId: string): Promise<CampaignPerformanceSummary> {
    assertStaffContext(ctx);
    const db = getDb();
    const row = db
      .prepare(`SELECT * FROM campaign_studio_campaigns WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, campaignId) as any;
    if (!row) {
      throw new TenantDomainError(404, 'CAMPAIGN_NOT_FOUND', "We couldn't find that campaign in your workspace.");
    }

    let audienceCount = 0;
    try {
      if (row.latest_snapshot_id) {
        const snap = db
          .prepare(`SELECT eligible_count, total_matched FROM campaign_audience_snapshots WHERE organization_id = ? AND id = ?`)
          .get(ctx.organizationId, row.latest_snapshot_id) as any;
        audienceCount = Number(snap?.eligible_count ?? snap?.total_matched ?? 0);
      }
    } catch {}

    let attempted = 0;
    let sent = 0;
    let delivered = 0;
    let failed = 0;
    let cancelled = 0;
    let suppressed = 0;

    try {
      const outboxRows = db
        .prepare(`SELECT status, COUNT(*) AS c FROM comm_outbox_messages WHERE organization_id = ? AND payload_json LIKE ? GROUP BY status`)
        .all(ctx.organizationId, `%${campaignId}%`) as Array<{ status: string; c: number }>;
      for (const r of outboxRows) {
        const count = Number(r.c || 0);
        attempted += count;
        if (r.status === 'SENT' || r.status === 'DELIVERED') sent += count;
        if (r.status === 'DELIVERED') delivered += count;
        if (r.status === 'FAILED') failed += count;
        if (r.status === 'CANCELLED') cancelled += count;
        if (r.status === 'SUPPRESSED') suppressed += count;
      }
    } catch {}

    const notice =
      attempted === 0
        ? 'No messages have been sent for this campaign yet. Delivery and engagement details will appear once messages are sent.'
        : delivered === 0 && sent > 0
        ? `${sent} message(s) were submitted to the delivery service, waiting for delivery confirmation.`
        : `${delivered} of ${sent} sent message(s) confirmed delivered.`;

    return {
      campaignId: String(row.id),
      name: String(row.name),
      purpose: String(row.objective || row.description || 'Customer outreach'),
      status: String(row.status),
      channels: parseJsonSafe<string[]>(row.selected_channels, [row.primary_channel || 'WHATSAPP_OFFICIAL']),
      createdAt: String(row.created_at),
      scheduledAt: row.scheduled_at ?? null,
      pausedAt: row.paused_at ?? null,
      archivedAt: row.archived_at ?? null,
      deletedAt: row.deleted_at ?? null,
      audienceCount,
      metrics: {
        attempted,
        sent,
        delivered,
        failed,
        cancelled,
        suppressed,
        engagementResponses: 0,
        measurableConversions: null, // Never fabricate conversion counts
      },
      dataAvailabilityNotice: notice,
    };
  },

  async duplicateCampaign(ctx: ScopeContext, campaignId: string, customName?: string) {
    assertStaffContext(ctx);
    const db = getDb();
    const src = db
      .prepare(`SELECT * FROM campaign_studio_campaigns WHERE organization_id = ? AND id = ? AND deleted_at IS NULL`)
      .get(ctx.organizationId, campaignId) as any;
    if (!src) {
      throw new TenantDomainError(404, 'CAMPAIGN_NOT_FOUND', "We couldn't find that campaign to duplicate.");
    }
    const newId = `cmp_${crypto.randomUUID().slice(0, 12)}`;
    const newName = (customName?.trim() || `${src.name} (Copy)`).slice(0, 140);
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';

    db.prepare(
      `INSERT INTO campaign_studio_campaigns (
         id, organization_id, name, objective, campaign_type, description,
         selected_channels, primary_channel, audience_config, template_id, template_version,
         language_code, tone_style, status, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?)`
    ).run(
      newId,
      ctx.organizationId,
      newName,
      src.objective,
      src.campaign_type,
      src.description,
      src.selected_channels,
      src.primary_channel,
      src.audience_config,
      src.template_id,
      src.template_version,
      src.language_code,
      src.tone_style,
      actor,
      now,
      now
    );

    await recordCampaignAudit(ctx, newId, 'CAMPAIGN_DUPLICATED', { sourceCampaignId: campaignId, name: newName });
    return db.prepare(`SELECT * FROM campaign_studio_campaigns WHERE id = ?`).get(newId);
  },

  async pauseCampaign(ctx: ScopeContext, campaignId: string) {
    assertStaffContext(ctx);
    const db = getDb();
    const cur = db
      .prepare(`SELECT * FROM campaign_studio_campaigns WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, campaignId) as any;
    if (!cur || cur.deleted_at || cur.status === 'DELETED') {
      throw new TenantDomainError(404, 'CAMPAIGN_NOT_FOUND', "We couldn't find that campaign.");
    }
    const status = String(cur.status).toUpperCase();
    if (status === 'COMPLETED' || status === 'ARCHIVED') {
      throw new TenantDomainError(409, 'INVALID_CAMPAIGN_TRANSITION', `A ${status.toLowerCase()} campaign cannot be paused.`);
    }
    if (status === 'PAUSED') {
      return { campaign: cur, cancelledScheduledMessages: 0 };
    }

    const now = new Date().toISOString();
    const cancelledScheduledMessages = cancelFutureScheduledSendsForCampaign(
      ctx.organizationId,
      campaignId,
      'Paused by campaign manager'
    );
    db.prepare(
      `UPDATE campaign_studio_campaigns
       SET previous_status = status, status = 'PAUSED', paused_at = ?, updated_at = ?
       WHERE organization_id = ? AND id = ?`
    ).run(now, now, ctx.organizationId, campaignId);

    await recordCampaignAudit(ctx, campaignId, 'CAMPAIGN_PAUSED', { previousStatus: status, cancelledScheduledMessages });
    return {
      campaign: db.prepare(`SELECT * FROM campaign_studio_campaigns WHERE id = ?`).get(campaignId),
      cancelledScheduledMessages,
    };
  },

  async resumeCampaign(ctx: ScopeContext, campaignId: string) {
    assertStaffContext(ctx);
    const db = getDb();
    const cur = db
      .prepare(`SELECT * FROM campaign_studio_campaigns WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, campaignId) as any;
    if (!cur || cur.deleted_at || cur.status === 'DELETED') {
      throw new TenantDomainError(404, 'CAMPAIGN_NOT_FOUND', "We couldn't find that campaign.");
    }
    const status = String(cur.status).toUpperCase();
    if (status !== 'PAUSED') {
      throw new TenantDomainError(
        409,
        'INVALID_CAMPAIGN_TRANSITION',
        status === 'COMPLETED'
          ? 'Completed campaigns cannot be resumed. Duplicate the campaign instead if you want to run it again.'
          : `Only paused campaigns can be resumed (current status: ${status}).`
      );
    }
    const nextStatus = cur.previous_status && !['PAUSED', 'ARCHIVED', 'DELETED', 'COMPLETED'].includes(String(cur.previous_status))
      ? String(cur.previous_status)
      : 'ACTIVE';
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE campaign_studio_campaigns
       SET status = ?, paused_at = NULL, updated_at = ?
       WHERE organization_id = ? AND id = ?`
    ).run(nextStatus, now, ctx.organizationId, campaignId);

    await recordCampaignAudit(ctx, campaignId, 'CAMPAIGN_RESUMED', { resumedToStatus: nextStatus });
    return db.prepare(`SELECT * FROM campaign_studio_campaigns WHERE id = ?`).get(campaignId);
  },

  async archiveCampaign(ctx: ScopeContext, campaignId: string) {
    assertStaffContext(ctx);
    const db = getDb();
    const cur = db
      .prepare(`SELECT * FROM campaign_studio_campaigns WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, campaignId) as any;
    if (!cur || cur.deleted_at || cur.status === 'DELETED') {
      throw new TenantDomainError(404, 'CAMPAIGN_NOT_FOUND', "We couldn't find that campaign.");
    }
    const now = new Date().toISOString();
    const cancelledScheduledMessages = cancelFutureScheduledSendsForCampaign(
      ctx.organizationId,
      campaignId,
      'Campaign archived'
    );
    db.prepare(
      `UPDATE campaign_studio_campaigns
       SET previous_status = CASE WHEN status != 'ARCHIVED' THEN status ELSE previous_status END,
           status = 'ARCHIVED', archived_at = ?, updated_at = ?
       WHERE organization_id = ? AND id = ?`
    ).run(now, now, ctx.organizationId, campaignId);

    await recordCampaignAudit(ctx, campaignId, 'CAMPAIGN_ARCHIVED', { cancelledScheduledMessages });
    return {
      campaign: db.prepare(`SELECT * FROM campaign_studio_campaigns WHERE id = ?`).get(campaignId),
      cancelledScheduledMessages,
    };
  },

  async restoreCampaign(ctx: ScopeContext, campaignId: string) {
    assertStaffContext(ctx);
    const db = getDb();
    const cur = db
      .prepare(`SELECT * FROM campaign_studio_campaigns WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, campaignId) as any;
    if (!cur) {
      throw new TenantDomainError(404, 'CAMPAIGN_NOT_FOUND', "We couldn't find that campaign.");
    }
    const status = String(cur.status).toUpperCase();
    if (status !== 'ARCHIVED' && status !== 'DELETED' && !cur.deleted_at) {
      throw new TenantDomainError(409, 'INVALID_CAMPAIGN_TRANSITION', 'Only archived or deleted campaigns can be restored.');
    }
    const now = new Date().toISOString();
    // Restored campaigns always return safely to DRAFT (or COMPLETED if it was already completed) so they never fire unexpectedly
    const restoredStatus = cur.previous_status === 'COMPLETED' ? 'COMPLETED' : 'DRAFT';
    db.prepare(
      `UPDATE campaign_studio_campaigns
       SET status = ?, archived_at = NULL, deleted_at = NULL, deleted_by = NULL, deleted_reason = NULL, updated_at = ?
       WHERE organization_id = ? AND id = ?`
    ).run(restoredStatus, now, ctx.organizationId, campaignId);

    await recordCampaignAudit(ctx, campaignId, 'CAMPAIGN_RESTORED', { restoredStatus });
    return db.prepare(`SELECT * FROM campaign_studio_campaigns WHERE id = ?`).get(campaignId);
  },

  /**
   * Safe campaign deletion:
   * - Cancels any pending/scheduled future messages so the campaign cannot keep running.
   * - Soft-deletes the campaign so it disappears immediately from normal campaign lists.
   * - Strictly preserves sent messages, delivery logs, customers, consents/suppressions, and audit history.
   */
  async safeDeleteCampaign(ctx: ScopeContext, campaignId: string, reason = 'Removed by user') {
    assertStaffContext(ctx);
    const db = getDb();
    const cur = db
      .prepare(`SELECT * FROM campaign_studio_campaigns WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, campaignId) as any;
    if (!cur) {
      throw new TenantDomainError(404, 'CAMPAIGN_NOT_FOUND', "We couldn't find that campaign.");
    }
    if (cur.deleted_at || cur.status === 'DELETED') {
      return { deleted: true, alreadyDeleted: true, cancelledScheduledMessages: 0, preservedHistory: true };
    }
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
    const cancelledScheduledMessages = cancelFutureScheduledSendsForCampaign(
      ctx.organizationId,
      campaignId,
      'Campaign deleted'
    );

    db.prepare(
      `UPDATE campaign_studio_campaigns
       SET previous_status = status, status = 'DELETED', deleted_at = ?, deleted_by = ?, deleted_reason = ?, updated_at = ?
       WHERE organization_id = ? AND id = ?`
    ).run(now, actor, reason.slice(0, 300), now, ctx.organizationId, campaignId);

    await recordCampaignAudit(ctx, campaignId, 'CAMPAIGN_SAFE_DELETED', {
      previousStatus: cur.status,
      cancelledScheduledMessages,
      reason,
      preservedSentMessagesAndCustomers: true,
    });

    return {
      deleted: true,
      alreadyDeleted: false,
      cancelledScheduledMessages,
      preservedHistory: true,
      canRestore: true,
    };
  },

  /**
   * Phase 9 — Campaign Audience Intelligence backed strictly by authoritative operational records.
   * Evaluates eligibility and explicit exclusions (consent/suppression) without fabricating reach.
   */
  async evaluateAudienceIntelligence(
    ctx: ScopeContext,
    input: {
      segmentRule: 'INTERESTED_IN_PROJECT' | 'OVERDUE_FOLLOWUPS' | 'EXISTING_BUYERS' | 'REPEAT_BUYERS' | 'NO_RECENT_INTERACTION';
      channel: 'WHATSAPP' | 'EMAIL' | 'SMS' | 'TELEGRAM' | 'WEB_PUSH';
      projectId?: string | null;
      inactiveDays?: number;
    }
  ) {
    assertStaffContext(ctx);
    const db = getDb();
    const orgId = ctx.organizationId;
    const nowIso = new Date().toISOString();
    const inactiveDays = Math.max(7, Math.min(365, Number(input.inactiveDays || 30)));
    const cutoffIso = new Date(Date.now() - inactiveDays * 86_400_000).toISOString();

    let matchedRows: Array<{ id: string; customer_name: string }> = [];

    if (input.segmentRule === 'OVERDUE_FOLLOWUPS') {
      matchedRows = db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name
           FROM customers c
           JOIN customer_followups f ON f.organization_id = c.organization_id AND f.customer_id = c.id
           WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') <> 'MERGED'
             AND UPPER(f.status) IN ('OPEN', 'PENDING') AND f.due_at < ?`
        )
        .all(orgId, nowIso) as any[];
    } else if (input.segmentRule === 'EXISTING_BUYERS') {
      matchedRows = db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name
           FROM customers c
           JOIN customer_purchases p ON p.organization_id = c.organization_id AND p.customer_id = c.id
           WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') <> 'MERGED'`
        )
        .all(orgId) as any[];
    } else if (input.segmentRule === 'REPEAT_BUYERS') {
      matchedRows = db
        .prepare(
          `SELECT c.id, c.customer_name
           FROM customers c
           JOIN customer_purchases p ON p.organization_id = c.organization_id AND p.customer_id = c.id
           WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') <> 'MERGED'
           GROUP BY c.id, c.customer_name HAVING COUNT(p.id) >= 2`
        )
        .all(orgId) as any[];
    } else if (input.segmentRule === 'NO_RECENT_INTERACTION') {
      matchedRows = db
        .prepare(
          `SELECT c.id, c.customer_name
           FROM customers c
           WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') <> 'MERGED'
             AND (c.last_interaction_at IS NULL OR c.last_interaction_at < ?)`
        )
        .all(orgId, cutoffIso) as any[];
    } else {
      // INTERESTED_IN_PROJECT (purchases, matching feedback, or activities mentioning the project)
      const pid = String(input.projectId || '').trim();
      matchedRows = db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name
           FROM customers c
           WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') <> 'MERGED'
             AND (
               EXISTS (SELECT 1 FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id AND (? = '' OR cp.project_id = ?))
               OR EXISTS (SELECT 1 FROM matching_recommendation_feedback mf WHERE mf.organization_id = c.organization_id AND mf.customer_id = c.id AND mf.feedback_status IN ('INTERESTED', 'SHORTLISTED', 'SITE_VISIT_SCHEDULED'))
               OR EXISTS (SELECT 1 FROM customer_activities ca WHERE ca.organization_id = c.organization_id AND ca.customer_id = c.id AND (? = '' OR ca.details LIKE ?))
             )`
        )
        .all(orgId, pid, pid, pid, `%${pid}%`) as any[];
    }

    const channelCandidates =
      input.channel === 'EMAIL'
        ? ['EMAIL', 'EMAIL_SMTP']
        : input.channel === 'WHATSAPP'
          ? ['WHATSAPP', 'WHATSAPP_OFFICIAL']
          : [input.channel];

    const eligibleCustomers: Array<{ customerId: string; customerName: string; status: 'ELIGIBLE' }> = [];
    const excludedCustomers: Array<{ customerId: string; customerName: string; reason: string }> = [];

    for (const c of matchedRows) {
      const consent = db
        .prepare(
          `SELECT consent_status FROM customer_comm_consents
           WHERE organization_id = ? AND customer_id = ? AND channel_type IN (${channelCandidates.map(() => '?').join(',')})
           ORDER BY updated_at DESC LIMIT 1`
        )
        .get(orgId, c.id, ...channelCandidates) as { consent_status?: string } | undefined;

      if (consent?.consent_status === 'OPTED_OUT') {
        excludedCustomers.push({ customerId: c.id, customerName: c.customer_name, reason: 'Customer opted out of this channel' });
      } else if (consent?.consent_status !== 'OPTED_IN' && input.channel !== 'WEB_PUSH') {
        excludedCustomers.push({ customerId: c.id, customerName: c.customer_name, reason: 'Missing confirmed opt-in consent' });
      } else {
        eligibleCustomers.push({ customerId: c.id, customerName: c.customer_name, status: 'ELIGIBLE' });
      }
    }

    return {
      segmentRule: input.segmentRule,
      channel: input.channel,
      totalMatched: matchedRows.length,
      eligibleCount: eligibleCustomers.length,
      excludedCount: excludedCustomers.length,
      eligibleCustomers,
      excludedCustomers,
    };
  },
};

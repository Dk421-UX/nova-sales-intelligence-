/**
 * Intelligent Customer Recall Engine & Truthful Update Engagement Service
 *
 * Lifecycle:
 * 1. When a company publishes an important update with Smart Recall enabled, schedules
 *    idempotent reminder steps (`update_recall_jobs`, max 3 steps).
 * 2. Distinguishes genuine customer engagement states on `business_update_deliveries`:
 *    - `opened_at`: customer opened the update card / arrived via notification deep link
 *    - `viewed_at`: customer viewed full update details
 *    - `acknowledged_at`: customer explicitly tapped "Acknowledge Update"
 * 3. Automatically cancels pending reminders the instant the customer satisfies `stop_on`.
 * 4. Integrated directly into `DurableCommunicationWorker` via atomic `FOR UPDATE SKIP LOCKED`
 *    claiming under FORCE ROW LEVEL SECURITY.
 * 5. Enforces consent, quiet hours (defers rather than burns step), per-customer frequency caps
 *    (cooldownHours & maxPer7Days), verified provider readiness (`liveReady`), and zero simulation.
 */
import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { assertStaffContext, ScopeContext } from '../../repositories/types.ts';
import {
  DEFAULT_RECALL_DEFAULTS,
  resolveTenantBrandingByOrgId,
  TenantRecallDefaults,
} from '../branding/tenantBrandingService.ts';
import { fcmPushService } from '../communications/fcmPushService.ts';
import { getProviderAdapter } from '../communications/providers/providerRegistry.ts';
import {
  isWithinQuietHours,
  loadTenantProviderConfig,
  universalCommEngine,
} from '../communications/universalCommEngine.ts';
import { webPushService } from '../communications/webPushService.ts';
import { notificationIntelligenceService } from '../notifications/notificationIntelligenceService.ts';
import { isValidUuid, TenantContext } from '../tenant/types.ts';

export type RecallChannel = 'WEB_PUSH' | 'EMAIL' | 'WHATSAPP' | 'SMS';
export type RecallStopCondition = 'OPENED' | 'VIEWED' | 'ACKNOWLEDGED';
export type UpdateEngagementAction = 'OPENED' | 'VIEWED' | 'ACKNOWLEDGED';

export interface UpdateRecallPolicy {
  enabled: boolean;
  steps: Array<{
    delayHours: number;
    channels?: RecallChannel[];
  }>;
  stopOn: RecallStopCondition;
  channels: RecallChannel[];
  whatsappTemplateName?: string | null;
  dltTemplateId?: string | null;
}

export interface UpdateRecallJobRecord {
  id: string;
  organizationId: string;
  updateId: string;
  customerId: string;
  stepNumber: number;
  channels: RecallChannel[];
  stopOn: RecallStopCondition;
  scheduledFor: string;
  status: 'PENDING' | 'PROCESSING' | 'QUEUED' | 'SUPPRESSED' | 'CANCELLED' | 'FAILED';
  outboxMessageId: string | null;
  selectedChannel: string | null;
  stopReason: string | null;
  attemptCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateEngagementFunnel {
  updateId: string;
  totalRecipients: number;
  queued: number;
  providerAccepted: number;
  delivered: number;
  opened: number;
  viewed: number;
  acknowledged: number;
  suppressed: number;
  failed: number;
  recalls: {
    pending: number;
    queued: number;
    cancelledByEngagement: number;
    suppressed: number;
    failed: number;
  };
}

const VALID_RECALL_CHANNELS: readonly RecallChannel[] = ['WEB_PUSH', 'EMAIL', 'WHATSAPP', 'SMS'];

function parseJsonSafe<T>(val: unknown, fallback: T): T {
  if (val && typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

export function normalizeUpdateRecallPolicy(
  raw: unknown,
  tenantDefaults: TenantRecallDefaults = DEFAULT_RECALL_DEFAULTS
): UpdateRecallPolicy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      enabled: false,
      steps: [],
      stopOn: tenantDefaults.stopOn,
      channels: [...tenantDefaults.channels],
    };
  }
  const obj = raw as Record<string, unknown>;
  const enabled = Boolean(obj.enabled);
  const stopRaw = String(obj.stopOn || tenantDefaults.stopOn).toUpperCase();
  const stopOn: RecallStopCondition =
    stopRaw === 'OPENED' || stopRaw === 'ACKNOWLEDGED' ? stopRaw : 'VIEWED';

  const channels = Array.isArray(obj.channels)
    ? Array.from(
        new Set(
          obj.channels
            .map(c => String(c || '').toUpperCase())
            .filter((c): c is RecallChannel => (VALID_RECALL_CHANNELS as readonly string[]).includes(c))
        )
      )
    : [...tenantDefaults.channels];
  const effectiveChannels: RecallChannel[] = channels.length > 0 ? channels : ['WEB_PUSH', 'EMAIL'];

  const maxSteps = Math.min(3, Math.max(1, tenantDefaults.maxRemindersPerUpdate || 2));
  let steps: Array<{ delayHours: number; channels?: RecallChannel[] }> = [];
  if (Array.isArray(obj.steps) && obj.steps.length > 0) {
    steps = obj.steps.slice(0, maxSteps).map((s: any, idx: number) => {
      const delay = Number(s?.delayHours);
      const safeDelay = Number.isFinite(delay) && delay >= 0.01 ? Math.min(336, delay) : idx === 0 ? tenantDefaults.firstReminderHours : tenantDefaults.secondReminderHours;
      const stepChannels = Array.isArray(s?.channels)
        ? s.channels
            .map((c: any) => String(c || '').toUpperCase())
            .filter((c: string): c is RecallChannel => (VALID_RECALL_CHANNELS as readonly string[]).includes(c))
        : undefined;
      return { delayHours: safeDelay, ...(stepChannels && stepChannels.length > 0 ? { channels: stepChannels } : {}) };
    });
  } else if (enabled) {
    steps = [{ delayHours: tenantDefaults.firstReminderHours }];
    if (maxSteps >= 2) {
      steps.push({ delayHours: Math.max(tenantDefaults.firstReminderHours + 1, tenantDefaults.secondReminderHours) });
    }
  }

  return {
    enabled,
    steps,
    stopOn,
    channels: effectiveChannels,
    whatsappTemplateName: typeof obj.whatsappTemplateName === 'string' && obj.whatsappTemplateName.trim() ? obj.whatsappTemplateName.trim().slice(0, 120) : null,
    dltTemplateId: typeof obj.dltTemplateId === 'string' && obj.dltTemplateId.trim() ? obj.dltTemplateId.trim().slice(0, 80) : null,
  };
}

function engagementSatisfiesStopCondition(
  stopOn: RecallStopCondition,
  state: { openedAt?: string | null; viewedAt?: string | null; acknowledgedAt?: string | null }
): boolean {
  if (state.acknowledgedAt) return true;
  if (stopOn === 'ACKNOWLEDGED') return false;
  if (state.viewedAt) return true;
  if (stopOn === 'VIEWED') return false;
  return Boolean(state.openedAt);
}

function actionSatisfiesStopCondition(action: UpdateEngagementAction, stopOn: RecallStopCondition): boolean {
  if (action === 'ACKNOWLEDGED') return true;
  if (action === 'VIEWED') return stopOn === 'OPENED' || stopOn === 'VIEWED';
  return stopOn === 'OPENED';
}

function computeNextAllowedAfterQuietHours(now: Date, quietEnd: string | null | undefined): string {
  const m = String(quietEnd || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) {
    return new Date(now.getTime() + 60 * 60 * 1000).toISOString();
  }
  const endH = Math.min(23, Math.max(0, Number(m[1])));
  const endM = Math.min(59, Math.max(0, Number(m[2])));
  const candidate = new Date(now);
  candidate.setHours(endH, endM + 5, 0, 0);
  if (candidate.getTime() <= now.getTime()) {
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate.toISOString();
}

function buildSystemTenantCtx(organizationId: string): TenantContext {
  const uid = '00000000-0000-4000-8000-000000000002';
  return {
    source: 'staff',
    organizationId,
    userId: uid,
    membershipId: uid,
    membershipVersion: 1,
    roleKeys: Object.freeze(['SYSTEM_RECALL_WORKER']),
    permissions: Object.freeze(['org:read', 'projects:write'] as any),
    requestId: crypto.randomUUID(),
  };
}

function mapRecallJobRow(r: any): UpdateRecallJobRecord {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    updateId: String(r.update_id),
    customerId: String(r.customer_id),
    stepNumber: Number(r.step_number),
    channels: parseJsonSafe<RecallChannel[]>(r.channels_json, ['WEB_PUSH', 'EMAIL']),
    stopOn: (String(r.stop_on || 'VIEWED').toUpperCase() as RecallStopCondition),
    scheduledFor: new Date(r.scheduled_for).toISOString(),
    status: String(r.status) as UpdateRecallJobRecord['status'],
    outboxMessageId: r.outbox_message_id ? String(r.outbox_message_id) : null,
    selectedChannel: r.selected_channel ? String(r.selected_channel) : null,
    stopReason: r.stop_reason ? String(r.stop_reason) : null,
    attemptCount: Number(r.attempt_count || 0),
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

export const updateRecallService = {
  /**
   * Schedules idempotent Smart Recall jobs for an update and set of customers.
   * Respects tenant defaults and enforces hard max 3 steps per update per customer.
   */
  async scheduleRecallsForUpdate(input: {
    organizationId: string;
    updateId: string;
    customerIds: string[];
    policyRaw: unknown;
    nowDate?: Date;
  }): Promise<{ scheduledCount: number }> {
    const branding = await resolveTenantBrandingByOrgId(input.organizationId).catch(() => null);
    const tenantDefaults = branding?.recallDefaults || DEFAULT_RECALL_DEFAULTS;
    const policy = normalizeUpdateRecallPolicy(input.policyRaw, tenantDefaults);
    if (!policy.enabled || policy.steps.length === 0 || input.customerIds.length === 0) {
      return { scheduledCount: 0 };
    }

    const now = input.nowDate || new Date();
    const nowIso = now.toISOString();
    const uniqueCustomers = Array.from(new Set(input.customerIds.map(c => String(c || '').trim()).filter(Boolean)));
    let scheduledCount = 0;

    if (isPostgresEnabled()) {
      await withPostgresTransaction(
        { tenantContext: { organizationId: input.organizationId, source: 'system' } },
        async db => {
          for (const custId of uniqueCustomers) {
            for (let i = 0; i < policy.steps.length; i++) {
              const step = policy.steps[i];
              const stepNum = i + 1;
              const channels = step.channels && step.channels.length > 0 ? step.channels : policy.channels;
              const scheduledFor = new Date(now.getTime() + step.delayHours * 3600 * 1000).toISOString();
              const res = await db.query(
                `INSERT INTO update_recall_jobs (
                   id, organization_id, update_id, customer_id, step_number,
                   channels_json, stop_on, scheduled_for, status, created_at, updated_at
                 ) VALUES ($1, $2::uuid, $3, $4, $5, $6::jsonb, $7, $8::timestamptz, 'PENDING', $9::timestamptz, $9::timestamptz)
                 ON CONFLICT (organization_id, update_id, customer_id, step_number) DO NOTHING`,
                [
                  `urj_${crypto.randomUUID().slice(0, 12)}`,
                  input.organizationId,
                  input.updateId,
                  custId,
                  stepNum,
                  JSON.stringify(channels),
                  policy.stopOn,
                  scheduledFor,
                  nowIso,
                ]
              );
              scheduledCount += res.rowCount || 0;
            }
          }
        }
      );
      return { scheduledCount };
    }

    const db = getDb();
    const stmt = db.prepare(
      `INSERT OR IGNORE INTO update_recall_jobs (
         id, organization_id, update_id, customer_id, step_number,
         channels_json, stop_on, scheduled_for, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`
    );
    db.transaction(() => {
      for (const custId of uniqueCustomers) {
        for (let i = 0; i < policy.steps.length; i++) {
          const step = policy.steps[i];
          const stepNum = i + 1;
          const channels = step.channels && step.channels.length > 0 ? step.channels : policy.channels;
          const scheduledFor = new Date(now.getTime() + step.delayHours * 3600 * 1000).toISOString();
          const info = stmt.run(
            `urj_${crypto.randomUUID().slice(0, 12)}`,
            input.organizationId,
            input.updateId,
            custId,
            stepNum,
            JSON.stringify(channels),
            policy.stopOn,
            scheduledFor,
            nowIso,
            nowIso
          );
          scheduledCount += info.changes;
        }
      }
    })();

    return { scheduledCount };
  },

  /**
   * Records genuine customer engagement (`OPENED`, `VIEWED`, or `ACKNOWLEDGED`) with distinct
   * timestamps, logs a customer-safe activity timeline entry, and atomically cancels pending
   * Smart Recall reminders whose `stop_on` condition is now satisfied.
   */
  async recordUpdateEngagement(input: {
    organizationId: string;
    customerId: string;
    updateId: string;
    action: UpdateEngagementAction;
    nowDate?: Date;
  }): Promise<{
    recorded: boolean;
    openedAt: string | null;
    viewedAt: string | null;
    acknowledgedAt: string | null;
    cancelledRecallJobs: number;
  }> {
    const nowIso = (input.nowDate || new Date()).toISOString();
    const stopCandidates: RecallStopCondition[] =
      input.action === 'ACKNOWLEDGED'
        ? ['OPENED', 'VIEWED', 'ACKNOWLEDGED']
        : input.action === 'VIEWED'
          ? ['OPENED', 'VIEWED']
          : ['OPENED'];

    let recorded = false;
    let openedAt: string | null = null;
    let viewedAt: string | null = null;
    let acknowledgedAt: string | null = null;
    let cancelledRecallJobs = 0;

    if (isPostgresEnabled()) {
      await withPostgresTransaction(
        { tenantContext: { organizationId: input.organizationId, source: 'system' } },
        async db => {
          const setClause =
            input.action === 'ACKNOWLEDGED'
              ? `opened_at = COALESCE(opened_at, $1::timestamptz), viewed_at = COALESCE(viewed_at, $1::timestamptz), acknowledged_at = COALESCE(acknowledged_at, $1::timestamptz)`
              : input.action === 'VIEWED'
                ? `opened_at = COALESCE(opened_at, $1::timestamptz), viewed_at = COALESCE(viewed_at, $1::timestamptz)`
                : `opened_at = COALESCE(opened_at, $1::timestamptz)`;
          const upd = await db.query<any>(
            `UPDATE business_update_deliveries
             SET ${setClause}, updated_at = $1::timestamptz
             WHERE organization_id = $2::uuid AND update_id = $3 AND customer_id = $4 AND channel = 'PERSONAL_SPACE'
             RETURNING opened_at, viewed_at, acknowledged_at`,
            [nowIso, input.organizationId, input.updateId, input.customerId]
          );
          if (upd.rows[0]) {
            recorded = true;
            openedAt = upd.rows[0].opened_at ? new Date(upd.rows[0].opened_at).toISOString() : null;
            viewedAt = upd.rows[0].viewed_at ? new Date(upd.rows[0].viewed_at).toISOString() : null;
            acknowledgedAt = upd.rows[0].acknowledged_at ? new Date(upd.rows[0].acknowledged_at).toISOString() : null;
          }

          const cancelRes = await db.query(
            `UPDATE update_recall_jobs
             SET status = 'CANCELLED', stop_reason = $1, lease_owner = NULL, lease_expires_at = NULL, updated_at = $2::timestamptz
             WHERE organization_id = $3::uuid
               AND update_id = $4
               AND customer_id = $5
               AND status = 'PENDING'
               AND stop_on = ANY($6::text[])`,
            [`CUSTOMER_${input.action}`, nowIso, input.organizationId, input.updateId, input.customerId, stopCandidates]
          );
          cancelledRecallJobs = cancelRes.rowCount || 0;

          if (recorded) {
            const actType = `UPDATE_${input.action}`;
            const actTitle =
              input.action === 'ACKNOWLEDGED'
                ? 'Customer acknowledged an update'
                : input.action === 'VIEWED'
                  ? 'Customer viewed a published update'
                  : 'Customer opened an update';
            await db.query(
              `INSERT INTO customer_activities (
                 id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
               ) VALUES ($1, $2::uuid, $3, $4, $5, $6::jsonb, 'RELATIONSHIP_SPACE', $7, NULL, $8::timestamptz, $8::timestamptz)
               ON CONFLICT (organization_id, dedupe_key) DO NOTHING`,
              [
                `act_${crypto.randomUUID().slice(0, 12)}`,
                input.organizationId,
                input.customerId,
                actType,
                actTitle,
                JSON.stringify({ updateId: input.updateId, action: input.action }),
                `upd_${input.action.toLowerCase()}:${input.updateId}:${input.customerId}`,
                nowIso,
              ]
            );
          }
        }
      );
      return { recorded, openedAt, viewedAt, acknowledgedAt, cancelledRecallJobs };
    }

    const db = getDb();
    db.transaction(() => {
      const setClause =
        input.action === 'ACKNOWLEDGED'
          ? `opened_at = COALESCE(opened_at, ?), viewed_at = COALESCE(viewed_at, ?), acknowledged_at = COALESCE(acknowledged_at, ?)`
          : input.action === 'VIEWED'
            ? `opened_at = COALESCE(opened_at, ?), viewed_at = COALESCE(viewed_at, ?)`
            : `opened_at = COALESCE(opened_at, ?)`;
      const tsArgs =
        input.action === 'ACKNOWLEDGED'
          ? [nowIso, nowIso, nowIso]
          : input.action === 'VIEWED'
            ? [nowIso, nowIso]
            : [nowIso];

      const info = db
        .prepare(
          `UPDATE business_update_deliveries
           SET ${setClause}, updated_at = ?
           WHERE organization_id = ? AND update_id = ? AND customer_id = ? AND channel = 'PERSONAL_SPACE'`
        )
        .run(...tsArgs, nowIso, input.organizationId, input.updateId, input.customerId);
      recorded = info.changes > 0;

      if (recorded) {
        const row = db
          .prepare(
            `SELECT opened_at, viewed_at, acknowledged_at FROM business_update_deliveries
             WHERE organization_id = ? AND update_id = ? AND customer_id = ? AND channel = 'PERSONAL_SPACE' LIMIT 1`
          )
          .get(input.organizationId, input.updateId, input.customerId) as any;
        openedAt = row?.opened_at || null;
        viewedAt = row?.viewed_at || null;
        acknowledgedAt = row?.acknowledged_at || null;

        const actType = `UPDATE_${input.action}`;
        const actTitle =
          input.action === 'ACKNOWLEDGED'
            ? 'Customer acknowledged an update'
            : input.action === 'VIEWED'
              ? 'Customer viewed a published update'
              : 'Customer opened an update';
        db.prepare(
          `INSERT OR IGNORE INTO customer_activities (
             id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'RELATIONSHIP_SPACE', ?, 'customer', ?, ?)`
        ).run(
          `act_${crypto.randomUUID().slice(0, 12)}`,
          input.organizationId,
          input.customerId,
          actType,
          actTitle,
          JSON.stringify({ updateId: input.updateId, action: input.action }),
          `upd_${input.action.toLowerCase()}:${input.updateId}:${input.customerId}`,
          nowIso,
          nowIso
        );
      }

      const placeholders = stopCandidates.map(() => '?').join(',');
      const cancelInfo = db
        .prepare(
          `UPDATE update_recall_jobs
           SET status = 'CANCELLED', stop_reason = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE organization_id = ? AND update_id = ? AND customer_id = ? AND status = 'PENDING' AND stop_on IN (${placeholders})`
        )
        .run(`CUSTOMER_${input.action}`, nowIso, input.organizationId, input.updateId, input.customerId, ...stopCandidates);
      cancelledRecallJobs = cancelInfo.changes;
    })();

    return { recorded, openedAt, viewedAt, acknowledgedAt, cancelledRecallJobs };
  },

  /**
   * Cancels all pending recall jobs for an update (e.g. when campaign is paused/cancelled/archived).
   */
  async cancelPendingRecallsForUpdate(organizationId: string, updateId: string, reason: string): Promise<number> {
    const nowIso = new Date().toISOString();
    if (isPostgresEnabled()) {
      return withPostgresTransaction(
        { tenantContext: { organizationId, source: 'system' } },
        async db => {
          const res = await db.query(
            `UPDATE update_recall_jobs
             SET status = 'CANCELLED', stop_reason = $1, lease_owner = NULL, lease_expires_at = NULL, updated_at = $2::timestamptz
             WHERE organization_id = $3::uuid AND update_id = $4 AND status = 'PENDING'`,
            [reason, nowIso, organizationId, updateId]
          );
          return res.rowCount || 0;
        }
      );
    }
    const info = getDb()
      .prepare(
        `UPDATE update_recall_jobs
         SET status = 'CANCELLED', stop_reason = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE organization_id = ? AND update_id = ? AND status = 'PENDING'`
      )
      .run(reason, nowIso, organizationId, updateId);
    return info.changes;
  },

  /**
   * Worker tick: recovers expired leases, atomically claims due PENDING recall jobs,
   * validates consent, engagement, quiet hours, frequency caps, and verified channel readiness,
   * and dispatches eligible reminders via the existing durable outbox.
   */
  async processDueUpdateRecalls(
    workerId = 'recall-worker',
    limit = 10,
    nowDate = new Date()
  ): Promise<{ claimed: number; queued: number; cancelled: number; suppressed: number; deferred: number; failed: number }> {
    const nowIso = nowDate.toISOString();
    const leaseUntil = new Date(nowDate.getTime() + 30_000).toISOString();
    let jobs: UpdateRecallJobRecord[] = [];

    if (isPostgresEnabled()) {
      await withPostgresTransaction({}, async db => {
        await db.query(`SELECT public.recover_expired_update_recall_leases()`);
        const res = await db.query<any>(
          `SELECT * FROM public.claim_due_update_recall_jobs($1, $2, $3)`,
          [workerId, limit, 30]
        );
        jobs = res.rows.map(mapRecallJobRow);
      });
    } else {
      const db = getDb();
      db.prepare(
        `UPDATE update_recall_jobs
         SET status = 'PENDING', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE status = 'PROCESSING' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`
      ).run(nowIso, nowIso);

      jobs = db.transaction(() => {
        const due = db
          .prepare(
            `SELECT * FROM update_recall_jobs
             WHERE status = 'PENDING' AND scheduled_for <= ?
             ORDER BY scheduled_for ASC, created_at ASC
             LIMIT ?`
          )
          .all(nowIso, limit) as any[];
        const claimed: UpdateRecallJobRecord[] = [];
        const claimStmt = db.prepare(
          `UPDATE update_recall_jobs
           SET status = 'PROCESSING', lease_owner = ?, lease_expires_at = ?, attempt_count = attempt_count + 1, updated_at = ?
           WHERE id = ? AND status = 'PENDING'`
        );
        for (const r of due) {
          const info = claimStmt.run(workerId, leaseUntil, nowIso, r.id);
          if (info.changes === 1) {
            claimed.push(mapRecallJobRow({ ...r, status: 'PROCESSING', attempt_count: Number(r.attempt_count || 0) + 1 }));
          }
        }
        return claimed;
      })();
    }

    let queued = 0;
    let cancelled = 0;
    let suppressed = 0;
    let deferred = 0;
    let failed = 0;

    for (const job of jobs) {
      try {
        const outcome = await this.executeClaimedRecallJob(job, nowDate);
        if (outcome === 'QUEUED') queued++;
        else if (outcome === 'CANCELLED') cancelled++;
        else if (outcome === 'SUPPRESSED') suppressed++;
        else if (outcome === 'DEFERRED') deferred++;
        else failed++;
      } catch (err: any) {
        failed++;
        await this.finishRecallJob(job.organizationId, job.id, {
          status: 'FAILED',
          stopReason: String(err?.message || 'RECALL_EXECUTION_ERROR').slice(0, 180),
        }).catch(() => {});
      }
    }

    return { claimed: jobs.length, queued, cancelled, suppressed, deferred, failed };
  },

  async finishRecallJob(
    organizationId: string,
    jobId: string,
    patch: {
      status: UpdateRecallJobRecord['status'];
      outboxMessageId?: string | null;
      selectedChannel?: string | null;
      stopReason?: string | null;
      scheduledFor?: string | null;
    }
  ): Promise<void> {
    const nowIso = new Date().toISOString();
    if (isPostgresEnabled()) {
      await withPostgresTransaction(
        { tenantContext: { organizationId, source: 'system' } },
        async db => {
          await db.query(
            `UPDATE update_recall_jobs
             SET status = $1,
                 outbox_message_id = COALESCE($2, outbox_message_id),
                 selected_channel = COALESCE($3, selected_channel),
                 stop_reason = $4,
                 scheduled_for = COALESCE($5::timestamptz, scheduled_for),
                 lease_owner = NULL,
                 lease_expires_at = NULL,
                 updated_at = $6::timestamptz
             WHERE organization_id = $7::uuid AND id = $8`,
            [
              patch.status,
              patch.outboxMessageId ?? null,
              patch.selectedChannel ?? null,
              patch.stopReason ?? null,
              patch.scheduledFor ?? null,
              nowIso,
              organizationId,
              jobId,
            ]
          );
        }
      );
      return;
    }

    getDb()
      .prepare(
        `UPDATE update_recall_jobs
         SET status = ?,
             outbox_message_id = COALESCE(?, outbox_message_id),
             selected_channel = COALESCE(?, selected_channel),
             stop_reason = ?,
             scheduled_for = COALESCE(?, scheduled_for),
             lease_owner = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE organization_id = ? AND id = ?`
      )
      .run(
        patch.status,
        patch.outboxMessageId ?? null,
        patch.selectedChannel ?? null,
        patch.stopReason ?? null,
        patch.scheduledFor ?? null,
        nowIso,
        organizationId,
        jobId
      );
  },

  async executeClaimedRecallJob(
    job: UpdateRecallJobRecord,
    nowDate: Date
  ): Promise<'QUEUED' | 'CANCELLED' | 'SUPPRESSED' | 'DEFERRED' | 'FAILED'> {
    const nowIso = nowDate.toISOString();
    const ctx = buildSystemTenantCtx(job.organizationId);
    const branding = await resolveTenantBrandingByOrgId(job.organizationId).catch(() => null);
    const defaults = branding?.recallDefaults || DEFAULT_RECALL_DEFAULTS;

    // 1. Load update, personal-space delivery state, customer contact, active space, and recall history strictly inside tenant scope
    let state: {
      updateStatus: string | null;
      updateExpiresAt: string | null;
      updateCategory: string;
      updateImageUrl: string | null;
      recallPolicy: UpdateRecallPolicy;
      deliveryTitle: string | null;
      deliveryBody: string | null;
      spaceUrl: string | null;
      openedAt: string | null;
      viewedAt: string | null;
      acknowledgedAt: string | null;
      customerActive: boolean;
      spaceActive: boolean;
      email: string | null;
      phone: string | null;
      recentRecallLastSentAt: string | null;
      recallCountLast7d: number;
    };

    const sevenDaysAgoIso = new Date(nowDate.getTime() - 7 * 86400 * 1000).toISOString();

    if (isPostgresEnabled()) {
      state = await withPostgresTransaction(
        { readOnly: true, tenantContext: { organizationId: job.organizationId, source: 'system' } },
        async db => {
          const uRes = await db.query<any>(
            `SELECT status, expires_at, category, image_url, recall_policy_json FROM business_updates WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
            [job.organizationId, job.updateId]
          );
          const dRes = await db.query<any>(
            `SELECT rendered_title, rendered_body, relationship_space_url, opened_at, viewed_at, acknowledged_at
             FROM business_update_deliveries
             WHERE organization_id = $1::uuid AND update_id = $2 AND customer_id = $3 AND channel = 'PERSONAL_SPACE' LIMIT 1`,
            [job.organizationId, job.updateId, job.customerId]
          );
          const cRes = await db.query<any>(
            `SELECT c.deleted_at, c.customer_status,
                    (SELECT 1 FROM customer_relationship_spaces s WHERE s.organization_id = c.organization_id AND s.customer_id = c.id AND s.status = 'ACTIVE' LIMIT 1) AS space_ok,
                    (SELECT COALESCE(normalized_value, raw_value) FROM customer_contacts cc WHERE cc.organization_id = c.organization_id AND cc.customer_id = c.id AND cc.contact_type IN ('EMAIL','ALTERNATE_EMAIL') ORDER BY cc.is_primary DESC, cc.created_at ASC LIMIT 1) AS email,
                    (SELECT COALESCE(normalized_value, raw_value) FROM customer_contacts cc WHERE cc.organization_id = c.organization_id AND cc.customer_id = c.id AND cc.contact_type IN ('PHONE','ALTERNATE_PHONE') ORDER BY cc.is_primary DESC, cc.created_at ASC LIMIT 1) AS phone
             FROM customers c
             WHERE c.organization_id = $1::uuid AND c.id = $2 LIMIT 1`,
            [job.organizationId, job.customerId]
          );
          const capRes = await db.query<any>(
            `SELECT COUNT(*)::int AS cnt_7d, MAX(updated_at) AS last_sent_at
             FROM update_recall_jobs
             WHERE organization_id = $1::uuid AND customer_id = $2 AND status = 'QUEUED' AND updated_at >= $3::timestamptz AND id <> $4`,
            [job.organizationId, job.customerId, sevenDaysAgoIso, job.id]
          );
          const u = uRes.rows[0];
          const d = dRes.rows[0];
          const c = cRes.rows[0];
          const cap = capRes.rows[0];
          return {
            updateStatus: u ? String(u.status) : null,
            updateExpiresAt: u?.expires_at ? new Date(u.expires_at).toISOString() : null,
            updateCategory: u ? String(u.category || 'CUSTOMER_UPDATE') : 'CUSTOMER_UPDATE',
            updateImageUrl: u?.image_url ? String(u.image_url) : null,
            recallPolicy: normalizeUpdateRecallPolicy(u?.recall_policy_json, defaults),
            deliveryTitle: d ? String(d.rendered_title) : null,
            deliveryBody: d ? String(d.rendered_body) : null,
            spaceUrl: d?.relationship_space_url ? String(d.relationship_space_url) : null,
            openedAt: d?.opened_at ? new Date(d.opened_at).toISOString() : null,
            viewedAt: d?.viewed_at ? new Date(d.viewed_at).toISOString() : null,
            acknowledgedAt: d?.acknowledged_at ? new Date(d.acknowledged_at).toISOString() : null,
            customerActive: Boolean(c && !c.deleted_at && !['DELETED', 'MERGED'].includes(String(c.customer_status || 'ACTIVE').toUpperCase())),
            spaceActive: Boolean(c?.space_ok),
            email: c?.email ? String(c.email).trim() : null,
            phone: c?.phone ? String(c.phone).trim() : null,
            recentRecallLastSentAt: cap?.last_sent_at ? new Date(cap.last_sent_at).toISOString() : null,
            recallCountLast7d: Number(cap?.cnt_7d || 0),
          };
        }
      );
    } else {
      const db = getDb();
      const u = db.prepare(`SELECT status, expires_at, category, image_url, recall_policy_json FROM business_updates WHERE organization_id = ? AND id = ? LIMIT 1`).get(job.organizationId, job.updateId) as any;
      const d = db.prepare(`SELECT rendered_title, rendered_body, relationship_space_url, opened_at, viewed_at, acknowledged_at FROM business_update_deliveries WHERE organization_id = ? AND update_id = ? AND customer_id = ? AND channel = 'PERSONAL_SPACE' LIMIT 1`).get(job.organizationId, job.updateId, job.customerId) as any;
      const c = db.prepare(`SELECT deleted_at, customer_status FROM customers WHERE organization_id = ? AND id = ? LIMIT 1`).get(job.organizationId, job.customerId) as any;
      const sp = db.prepare(`SELECT 1 AS ok FROM customer_relationship_spaces WHERE organization_id = ? AND customer_id = ? AND status = 'ACTIVE' LIMIT 1`).get(job.organizationId, job.customerId) as any;
      const em = db.prepare(`SELECT COALESCE(normalized_value, raw_value) AS v FROM customer_contacts WHERE organization_id = ? AND customer_id = ? AND contact_type IN ('EMAIL','ALTERNATE_EMAIL') ORDER BY is_primary DESC, created_at ASC LIMIT 1`).get(job.organizationId, job.customerId) as any;
      const ph = db.prepare(`SELECT COALESCE(normalized_value, raw_value) AS v FROM customer_contacts WHERE organization_id = ? AND customer_id = ? AND contact_type IN ('PHONE','ALTERNATE_PHONE') ORDER BY is_primary DESC, created_at ASC LIMIT 1`).get(job.organizationId, job.customerId) as any;
      const cap = db.prepare(`SELECT COUNT(*) AS cnt_7d, MAX(updated_at) AS last_sent_at FROM update_recall_jobs WHERE organization_id = ? AND customer_id = ? AND status = 'QUEUED' AND updated_at >= ? AND id <> ?`).get(job.organizationId, job.customerId, sevenDaysAgoIso, job.id) as any;

      state = {
        updateStatus: u ? String(u.status) : null,
        updateExpiresAt: u?.expires_at ? String(u.expires_at) : null,
        updateCategory: u ? String(u.category || 'CUSTOMER_UPDATE') : 'CUSTOMER_UPDATE',
        updateImageUrl: u?.image_url ? String(u.image_url) : null,
        recallPolicy: normalizeUpdateRecallPolicy(parseJsonSafe(u?.recall_policy_json, {}), defaults),
        deliveryTitle: d ? String(d.rendered_title) : null,
        deliveryBody: d ? String(d.rendered_body) : null,
        spaceUrl: d?.relationship_space_url ? String(d.relationship_space_url) : null,
        openedAt: d?.opened_at || null,
        viewedAt: d?.viewed_at || null,
        acknowledgedAt: d?.acknowledged_at || null,
        customerActive: Boolean(c && !c.deleted_at && !['DELETED', 'MERGED'].includes(String(c.customer_status || 'ACTIVE').toUpperCase())),
        spaceActive: Boolean(sp?.ok),
        email: em?.v ? String(em.v).trim() : null,
        phone: ph?.v ? String(ph.v).trim() : null,
        recentRecallLastSentAt: cap?.last_sent_at || null,
        recallCountLast7d: Number(cap?.cnt_7d || 0),
      };
    }

    // 2. Stop conditions
    if (state.updateStatus !== 'PUBLISHED' || (state.updateExpiresAt && state.updateExpiresAt <= nowIso)) {
      await this.finishRecallJob(job.organizationId, job.id, { status: 'CANCELLED', stopReason: 'UPDATE_NO_LONGER_ACTIVE' });
      return 'CANCELLED';
    }
    if (!state.customerActive || !state.spaceActive) {
      await this.finishRecallJob(job.organizationId, job.id, { status: 'CANCELLED', stopReason: 'CUSTOMER_OR_SPACE_INACTIVE' });
      return 'CANCELLED';
    }
    if (!state.deliveryTitle) {
      await this.finishRecallJob(job.organizationId, job.id, { status: 'CANCELLED', stopReason: 'PERSONAL_SPACE_DELIVERY_MISSING' });
      return 'CANCELLED';
    }
    if (
      engagementSatisfiesStopCondition(job.stopOn, {
        openedAt: state.openedAt,
        viewedAt: state.viewedAt,
        acknowledgedAt: state.acknowledgedAt,
      })
    ) {
      await this.finishRecallJob(job.organizationId, job.id, { status: 'CANCELLED', stopReason: 'CUSTOMER_ALREADY_ENGAGED' });
      return 'CANCELLED';
    }

    // 3. Preferences, Opt-out & Quiet Hours
    const prefs = await universalCommEngine.getNotificationPreferences(ctx, job.customerId);
    if (prefs.optedOutAll) {
      await this.finishRecallJob(job.organizationId, job.id, { status: 'SUPPRESSED', stopReason: 'CUSTOMER_OPTED_OUT_ALL' });
      return 'SUPPRESSED';
    }
    if (isWithinQuietHours(prefs.quietHoursStart, prefs.quietHoursEnd, nowDate)) {
      const nextWindow = computeNextAllowedAfterQuietHours(nowDate, prefs.quietHoursEnd);
      await this.finishRecallJob(job.organizationId, job.id, {
        status: 'PENDING',
        scheduledFor: nextWindow,
        stopReason: 'DEFERRED_QUIET_HOURS',
      });
      return 'DEFERRED';
    }

    // 4. Per-customer frequency governance (cooldownHours & maxPer7Days)
    if (state.recallCountLast7d >= defaults.maxPer7Days) {
      await this.finishRecallJob(job.organizationId, job.id, { status: 'SUPPRESSED', stopReason: 'FREQUENCY_CAP_7D_REACHED' });
      return 'SUPPRESSED';
    }
    if (state.recentRecallLastSentAt) {
      const lastSentMs = Date.parse(state.recentRecallLastSentAt);
      const cooldownMs = defaults.cooldownHours * 3600 * 1000;
      if (!Number.isNaN(lastSentMs) && nowDate.getTime() - lastSentMs < cooldownMs) {
        const nextEligible = new Date(lastSentMs + cooldownMs + 60_000).toISOString();
        await this.finishRecallJob(job.organizationId, job.id, {
          status: 'PENDING',
          scheduledFor: nextEligible,
          stopReason: 'DEFERRED_CUSTOMER_COOLDOWN',
        });
        return 'DEFERRED';
      }
    }

    // 5. Evaluate enabled & consented channels in priority order (never simulate unconfigured channels!)
    const companyName = branding?.displayName || 'Your Company';
    const reminderSubject = `Reminder from ${companyName}: ${state.deliveryTitle}`.slice(0, 180);
    const reminderBody = `You have an unread update from ${companyName}: ${state.deliveryBody || state.deliveryTitle}`.slice(0, 900);
    const reminderBodyWithLink = state.spaceUrl
      ? `${reminderBody}\n\nOpen your personal space: ${state.spaceUrl}`
      : reminderBody;

    const reasons: string[] = [];

    for (const ch of job.channels) {
      if (ch === 'WEB_PUSH') {
        if (!prefs.webPushEnabled) {
          reasons.push('WEB_PUSH:disabled_by_customer');
          continue;
        }
        const [fcmTokens, vapidSubs] = await Promise.all([
          fcmPushService.listActiveCustomerTokens(ctx, job.customerId),
          webPushService.listActiveSubscriptions(ctx, job.customerId),
        ]);
        if (fcmTokens.length === 0 && vapidSubs.length === 0) {
          reasons.push('WEB_PUSH:no_active_devices');
          continue;
        }
        const emitted = await notificationIntelligenceService.emitNotification(ctx, {
          audienceType: 'CUSTOMER',
          customerId: job.customerId,
          eventType: state.updateCategory,
          title: reminderSubject,
          body: reminderBody,
          imageUrl: state.updateImageUrl,
          deepLink: '#updates',
          groupKey: `bupd:${job.updateId}`,
          dedupeKey: `recall:${job.updateId}:${job.customerId}:step${job.stepNumber}:WEB_PUSH`,
          metadata: {
            updateId: job.updateId,
            recallJobId: job.id,
            recallStep: job.stepNumber,
            category: state.updateCategory,
          },
          nowDate,
        });
        if (emitted.webPushQueued) {
          await this.finishRecallJob(job.organizationId, job.id, {
            status: 'QUEUED',
            selectedChannel: 'WEB_PUSH',
            outboxMessageId: emitted.notification.outboxMessageId || emitted.queuedOutboxMessageIds?.[0] || null,
            stopReason: null,
          });
          return 'QUEUED';
        }
        reasons.push(`WEB_PUSH:${emitted.fallbackReason || 'not_queued'}`);
        continue;
      }

      if (ch === 'EMAIL') {
        if (!prefs.emailEnabled) {
          reasons.push('EMAIL:disabled_by_customer');
          continue;
        }
        if (!state.email) {
          reasons.push('EMAIL:no_customer_email');
          continue;
        }
        const cfg = await loadTenantProviderConfig(job.organizationId, 'EMAIL');
        const provider = getProviderAdapter('configurable_email');
        const validation = cfg ? provider.validateConfig(cfg) : { liveReady: false, errors: ['not_configured'] };
        if (!cfg || !validation.liveReady) {
          reasons.push('EMAIL:provider_not_live_ready');
          continue;
        }
        const queuedMsg = await universalCommEngine.enqueueMessage(ctx, {
          customerId: job.customerId,
          campaignId: job.updateId,
          channel: 'EMAIL',
          providerName: 'configurable_email',
          messageCategory: 'NOTIFICATION',
          recipientAddress: state.email,
          subject: reminderSubject,
          bodyText: reminderBodyWithLink,
          payload: {
            updateId: job.updateId,
            recallJobId: job.id,
            recallStep: job.stepNumber,
            companyName,
            logoUrl: branding?.logoUrl || null,
            primaryColor: branding?.primaryColor || '#d4af37',
          },
          idempotencyKey: `recall:${job.updateId}:${job.customerId}:step${job.stepNumber}:EMAIL`,
        });
        await this.finishRecallJob(job.organizationId, job.id, {
          status: 'QUEUED',
          selectedChannel: 'EMAIL',
          outboxMessageId: queuedMsg.message.id,
          stopReason: null,
        });
        return 'QUEUED';
      }

      if (ch === 'WHATSAPP') {
        if (!prefs.whatsappEnabled) {
          reasons.push('WHATSAPP:disabled_by_customer');
          continue;
        }
        if (!state.phone) {
          reasons.push('WHATSAPP:no_customer_phone');
          continue;
        }
        const cfg = await loadTenantProviderConfig(job.organizationId, 'WHATSAPP');
        const provider = getProviderAdapter('meta_whatsapp');
        const validation = cfg ? provider.validateConfig(cfg) : { liveReady: false, errors: ['not_configured'] };
        if (!cfg || !validation.liveReady) {
          reasons.push('WHATSAPP:provider_not_live_ready');
          continue;
        }
        const templateName = state.recallPolicy.whatsappTemplateName;
        if (!templateName) {
          reasons.push('WHATSAPP:approved_template_required');
          continue;
        }
        const queuedMsg = await universalCommEngine.enqueueMessage(ctx, {
          customerId: job.customerId,
          campaignId: job.updateId,
          channel: 'WHATSAPP',
          providerName: 'meta_whatsapp',
          messageCategory: 'NOTIFICATION',
          recipientAddress: state.phone,
          subject: reminderSubject,
          bodyText: reminderBodyWithLink.slice(0, 1000),
          payload: {
            updateId: job.updateId,
            recallJobId: job.id,
            recallStep: job.stepNumber,
            providerTemplateName: templateName,
            templateVariables: [companyName, state.deliveryTitle, state.spaceUrl || ''],
          },
          idempotencyKey: `recall:${job.updateId}:${job.customerId}:step${job.stepNumber}:WHATSAPP`,
        });
        await this.finishRecallJob(job.organizationId, job.id, {
          status: 'QUEUED',
          selectedChannel: 'WHATSAPP',
          outboxMessageId: queuedMsg.message.id,
          stopReason: null,
        });
        return 'QUEUED';
      }

      if (ch === 'SMS') {
        if (!prefs.smsEnabled) {
          reasons.push('SMS:disabled_by_customer');
          continue;
        }
        if (!state.phone) {
          reasons.push('SMS:no_customer_phone');
          continue;
        }
        const cfg = await loadTenantProviderConfig(job.organizationId, 'SMS');
        const provider = getProviderAdapter('india_dlt_sms');
        const validation = cfg ? provider.validateConfig(cfg) : { liveReady: false, errors: ['not_configured'] };
        if (!cfg || !validation.liveReady) {
          reasons.push('SMS:provider_not_live_ready');
          continue;
        }
        const dltTemplateId = state.recallPolicy.dltTemplateId;
        if (!dltTemplateId) {
          reasons.push('SMS:dlt_template_required');
          continue;
        }
        const queuedMsg = await universalCommEngine.enqueueMessage(ctx, {
          customerId: job.customerId,
          campaignId: job.updateId,
          channel: 'SMS',
          providerName: 'india_dlt_sms',
          messageCategory: 'NOTIFICATION',
          recipientAddress: state.phone,
          bodyText: reminderBodyWithLink.slice(0, 320),
          payload: {
            updateId: job.updateId,
            recallJobId: job.id,
            recallStep: job.stepNumber,
            dltTemplateId,
          },
          idempotencyKey: `recall:${job.updateId}:${job.customerId}:step${job.stepNumber}:SMS`,
        });
        await this.finishRecallJob(job.organizationId, job.id, {
          status: 'QUEUED',
          selectedChannel: 'SMS',
          outboxMessageId: queuedMsg.message.id,
          stopReason: null,
        });
        return 'QUEUED';
      }
    }

    await this.finishRecallJob(job.organizationId, job.id, {
      status: 'SUPPRESSED',
      stopReason: `NO_ELIGIBLE_CHANNEL(${reasons.join(';')})`.slice(0, 220),
    });
    return 'SUPPRESSED';
  },

  /**
   * Truthful engagement funnel for a published update (strictly scoped to tenant).
   * Distinguishes queued, provider-accepted, delivered, opened, viewed, acknowledged,
   * suppressed, failed, and Smart Recall job outcomes.
   */
  async getUpdateEngagementFunnel(ctx: ScopeContext, updateId: string): Promise<UpdateEngagementFunnel> {
    assertStaffContext(ctx);
    const out: UpdateEngagementFunnel = {
      updateId,
      totalRecipients: 0,
      queued: 0,
      providerAccepted: 0,
      delivered: 0,
      opened: 0,
      viewed: 0,
      acknowledged: 0,
      suppressed: 0,
      failed: 0,
      recalls: {
        pending: 0,
        queued: 0,
        cancelledByEngagement: 0,
        suppressed: 0,
        failed: 0,
      },
    };

    const tallyDeliveries = (rows: any[]) => {
      const uniqueCustomers = new Set<string>();
      for (const r of rows) {
        uniqueCustomers.add(String(r.customer_id));
        const ch = String(r.channel || '').toUpperCase();
        const st = String(r.delivery_status || '').toUpperCase();
        if (ch === 'PERSONAL_SPACE') {
          if (r.opened_at) out.opened++;
          if (r.viewed_at) out.viewed++;
          if (r.acknowledged_at) out.acknowledged++;
        } else {
          if (st === 'QUEUED' || st === 'PROCESSING') out.queued++;
          else if (st === 'ACCEPTED_BY_PUSH_SERVICE' || st === 'SENT') out.providerAccepted++;
          else if (st === 'DELIVERED') out.delivered++;
          else if (st === 'SUPPRESSED') out.suppressed++;
          else if (st === 'FAILED' || st === 'EXPIRED') out.failed++;
        }
      }
      out.totalRecipients = uniqueCustomers.size;
    };

    const tallyRecalls = (rows: any[]) => {
      for (const r of rows) {
        const st = String(r.status || '').toUpperCase();
        const reason = String(r.stop_reason || '').toUpperCase();
        if (st === 'PENDING' || st === 'PROCESSING') out.recalls.pending++;
        else if (st === 'QUEUED') out.recalls.queued++;
        else if (st === 'CANCELLED' && reason.includes('CUSTOMER_')) out.recalls.cancelledByEngagement++;
        else if (st === 'SUPPRESSED') out.recalls.suppressed++;
        else if (st === 'FAILED') out.recalls.failed++;
      }
    };

    if (isPostgresEnabled()) {
      await withPostgresTransaction({ readOnly: true, tenantContext: ctx }, async db => {
        const dRes = await db.query<any>(
          `SELECT customer_id, channel, delivery_status, opened_at, viewed_at, acknowledged_at
           FROM business_update_deliveries
           WHERE organization_id = $1::uuid AND update_id = $2`,
          [ctx.organizationId, updateId]
        );
        tallyDeliveries(dRes.rows);
        try {
          await db.query(`SAVEPOINT sp_recall_funnel`);
          const rRes = await db.query<any>(
            `SELECT status, stop_reason FROM update_recall_jobs WHERE organization_id = $1::uuid AND update_id = $2`,
            [ctx.organizationId, updateId]
          );
          await db.query(`RELEASE SAVEPOINT sp_recall_funnel`);
          tallyRecalls(rRes.rows);
        } catch {
          try { await db.query(`ROLLBACK TO SAVEPOINT sp_recall_funnel`); } catch {}
        }
      });
      return out;
    }

    const db = getDb();
    const dRows = db
      .prepare(
        `SELECT customer_id, channel, delivery_status, opened_at, viewed_at, acknowledged_at
         FROM business_update_deliveries
         WHERE organization_id = ? AND update_id = ?`
      )
      .all(ctx.organizationId, updateId) as any[];
    tallyDeliveries(dRows);
    try {
      const rRows = db
        .prepare(`SELECT status, stop_reason FROM update_recall_jobs WHERE organization_id = ? AND update_id = ?`)
        .all(ctx.organizationId, updateId) as any[];
      tallyRecalls(rRows);
    } catch {}
    return out;
  },

  /**
   * Lists verified per-tenant channel readiness (`liveReady`) so staff UIs honestly
   * show which channels are ready vs unconfigured.
   */
  async getTenantChannelReadiness(organizationId: string): Promise<{
    webPush: { ready: boolean; detail: string };
    email: { ready: boolean; detail: string };
    whatsapp: { ready: boolean; detail: string };
    sms: { ready: boolean; detail: string };
  }> {
    const checkProvider = async (ch: 'EMAIL' | 'WHATSAPP' | 'SMS', providerName: 'configurable_email' | 'meta_whatsapp' | 'india_dlt_sms') => {
      const cfg = await loadTenantProviderConfig(organizationId, ch);
      if (!cfg) return { ready: false, detail: 'Not configured for this organization.' };
      const provider = getProviderAdapter(providerName);
      const res = provider.validateConfig(cfg);
      return {
        ready: Boolean(res.liveReady),
        detail: res.liveReady
          ? 'Configured and verified.'
          : res.errors.join(' ') || 'Provider disabled or sender unverified.',
      };
    };

    const [email, whatsapp, sms] = await Promise.all([
      checkProvider('EMAIL', 'configurable_email'),
      checkProvider('WHATSAPP', 'meta_whatsapp'),
      checkProvider('SMS', 'india_dlt_sms'),
    ]);
    const fcmStatus = (await import('../communications/fcmPushService.ts')).getFcmRuntimeStatus();
    const vapid = (await import('../communications/webPushService.ts')).getRuntimeVapidKeys();
    const webPushReady = Boolean(fcmStatus.productionReady || (vapid.publicKey && vapid.publicKey.length >= 80));

    return {
      webPush: {
        ready: webPushReady,
        detail: fcmStatus.productionReady
          ? 'Firebase Cloud Messaging ready.'
          : webPushReady
            ? 'Standard VAPID Web Push ready.'
            : 'Push transport not configured.',
      },
      email,
      whatsapp,
      sms,
    };
  },
};

export { actionSatisfiesStopCondition, isValidUuid };

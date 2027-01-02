/**
 * Phase 5 — Durable Production Communication Background Worker
 *
 * Capabilities:
 * - Continuous queue polling separated from HTTP request handling.
 * - PostgreSQL `FOR UPDATE SKIP LOCKED` safe job claiming (and SQLite transactional lease claiming in local/test).
 * - Lease management & expired-lease crash recovery (a crashed worker never loses messages).
 * - Exponential backoff with jitter, max attempts, and dead-letter handling.
 * - Concurrency control, graceful SIGINT/SIGTERM shutdown, and heartbeat telemetry.
 *
 * Run standalone: `npm run worker:comm`
 */
import 'dotenv/config';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { config } from '../config.ts';
import { closeDb, getDb } from '../db/database.ts';
import { runMigrations } from '../db/migrations.ts';
import {
  acquirePostgresClient,
  assertRestrictedApplicationRole,
  classifyPostgresError,
  closePostgresPool,
  isPostgresEnabled,
  isPostgresSslEnabled,
  isRestrictedRoleEnforced,
  validateConfiguredAppConnection,
} from '../db/postgres/pool.ts';
import { withPostgresTransaction } from '../db/postgres/transaction.ts';
import { runScopedRead, ScopeContext } from '../repositories/types.ts';
import { OutboxMessageRecord, universalCommEngine } from '../services/communications/universalCommEngine.ts';
import { classifyOperationalError, logOperationalEvent } from '../utils/observability.ts';

export interface CommWorkerOptions {
  workerId?: string;
  pollIntervalMs?: number;
  leaseDurationMs?: number;
  batchSize?: number;
  concurrency?: number;
}

export class DurableCommunicationWorker {
  readonly workerId: string;
  private readonly pollIntervalMs: number;
  private readonly leaseDurationMs: number;
  private readonly batchSize: number;
  private readonly concurrency: number;

  private running = false;
  private activeJobs = 0;
  private processedCount = 0;
  private failedCount = 0;
  private retryCount = 0;
  private totalLatencyMs = 0;
  private recentLatencySamples: number[] = [];
  private startedAt = new Date().toISOString();
  private timer: NodeJS.Timeout | null = null;

  private getRollingAverageLatencyMs(): number {
    if (this.recentLatencySamples.length === 0) return 0;
    const sum = this.recentLatencySamples.reduce((acc, v) => acc + v, 0);
    return sum / this.recentLatencySamples.length;
  }

  private recordLatencySample(ms: number): void {
    this.recentLatencySamples.push(ms);
    if (this.recentLatencySamples.length > 20) {
      this.recentLatencySamples.shift();
    }
  }

  constructor(opts: CommWorkerOptions = {}) {
    this.workerId = opts.workerId || `comm-worker-${crypto.randomUUID().slice(0, 8)}`;
    this.pollIntervalMs = Math.max(250, opts.pollIntervalMs ?? Number(process.env.COMM_WORKER_POLL_MS || 2000));
    this.leaseDurationMs = Math.max(5000, opts.leaseDurationMs ?? Number(process.env.COMM_WORKER_LEASE_MS || 30_000));
    this.batchSize = Math.max(1, Math.min(100, opts.batchSize ?? Number(process.env.COMM_WORKER_BATCH_SIZE || 25)));
    this.concurrency = Math.max(1, Math.min(20, opts.concurrency ?? Number(process.env.COMM_WORKER_CONCURRENCY || 10)));
  }

  /**
   * Recovers stuck PROCESSING jobs whose lease has expired (crash recovery).
   */
  async recoverExpiredLeases(nowIso = new Date().toISOString()): Promise<number> {
    if (isPostgresEnabled()) {
      return withPostgresTransaction({}, async db => {
        // Uses narrow SECURITY DEFINER function (migration 0040) so nova_worker/nova_app
        // can recover expired leases across tenants under FORCE ROW LEVEL SECURITY.
        const res = await db.query<{ recovered: number }>(
          `SELECT public.recover_expired_comm_outbox_leases() AS recovered`
        );
        return Number(res.rows[0]?.recovered || 0);
      });
    }
    const db = getDb();
    const info = db
      .prepare(
        `UPDATE comm_outbox_messages
         SET status = 'RETRY_WAIT', lease_owner = NULL, lease_expires_at = NULL, next_retry_at = ?, updated_at = ?
         WHERE status = 'PROCESSING' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`
      )
      .run(nowIso, nowIso, nowIso);
    return info.changes;
  }

  /**
   * Atomically claims up to `limit` eligible PENDING / RETRY_WAIT jobs with a lease.
   * Uses `FOR UPDATE SKIP LOCKED` on PostgreSQL so multiple workers scale safely without duplicate sends.
   */
  async claimNextBatch(limit = this.batchSize, nowIso = new Date().toISOString()): Promise<OutboxMessageRecord[]> {
    const leaseUntil = new Date(Date.parse(nowIso) + this.leaseDurationMs).toISOString();
    const leaseSeconds = Math.max(10, Math.round(this.leaseDurationMs / 1000));

    if (isPostgresEnabled()) {
      return withPostgresTransaction({}, async db => {
        // Uses narrow SECURITY DEFINER function (migration 0040) implementing FOR UPDATE SKIP LOCKED
        // cleanly under FORCE ROW LEVEL SECURITY without granting BYPASSRLS.
        const res = await db.query<any>(
          `SELECT * FROM public.claim_comm_outbox_batch($1, $2, $3)`,
          [this.workerId, limit, leaseSeconds]
        );
        const toIsoOrNull = (v: unknown): string | null => {
          if (!v) return null;
          if (v instanceof Date) return v.toISOString();
          const s = String(v);
          const ms = Date.parse(s);
          return Number.isFinite(ms) ? new Date(ms).toISOString() : s;
        };
        return res.rows.map((r: any) => ({
          id: String(r.id),
          organizationId: String(r.organization_id),
          customerId: r.customer_id ? String(r.customer_id) : null,
          campaignId: r.campaign_id ? String(r.campaign_id) : null,
          scheduledFor: toIsoOrNull(r.scheduled_for),
          priority: Number(r.priority ?? 50),
          channel: r.channel,
          providerName: String(r.provider_name),
          messageCategory: r.message_category,
          recipientAddress: String(r.recipient_address),
          templateId: r.template_id ?? null,
          subject: r.subject ?? null,
          bodyText: String(r.body_text),
          payload: typeof r.payload_json === 'object' && r.payload_json ? r.payload_json : {},
          idempotencyKey: String(r.idempotency_key),
          status: 'PROCESSING',
          attemptCount: Number(r.attempt_count || 0),
          maxAttempts: Number(r.max_attempts || 5),
          nextRetryAt: toIsoOrNull(r.next_retry_at),
          leaseOwner: this.workerId,
          leaseExpiresAt: toIsoOrNull(r.lease_expires_at) || leaseUntil,
          providerMessageId: r.provider_message_id ?? null,
          errorClass: r.error_class ?? null,
          errorCode: r.error_code ?? null,
          errorMessage: r.error_message ?? null,
          deadLetteredAt: toIsoOrNull(r.dead_lettered_at),
          sentAt: toIsoOrNull(r.sent_at),
          deliveredAt: toIsoOrNull(r.delivered_at),
          createdBy: String(r.created_by || 'system'),
          createdAt: toIsoOrNull(r.created_at) || nowIso,
          updatedAt: nowIso,
        }));
      });
    }

    const db = getDb();
    return db.transaction(() => {
      // True multi-tenant fair + priority-aware claiming (mirrors PG migration 0042 LATERAL):
      // 1. Discover distinct active organizations first so Org A's huge backlog can NEVER hide Org B.
      // 2. Pull up to `limit` due rows per org ordered by priority DESC, created_at ASC.
      // 3. Interleave fairly across orgs within each priority tier (TRANSACTIONAL=100 > CAMPAIGN=25).
      const activeOrgs = db
        .prepare(
          `SELECT organization_id
           FROM comm_outbox_messages
           WHERE (status = 'PENDING' OR (status = 'RETRY_WAIT' AND (next_retry_at IS NULL OR next_retry_at <= ?)))
             AND (scheduled_for IS NULL OR scheduled_for <= ?)
           GROUP BY organization_id
           ORDER BY MAX(COALESCE(priority, 50)) DESC, MIN(created_at) ASC
           LIMIT 50`
        )
        .all(nowIso, nowIso) as Array<{ organization_id: string }>;

      const perOrgStmt = db.prepare(
        `SELECT * FROM comm_outbox_messages
         WHERE organization_id = ?
           AND (status = 'PENDING' OR (status = 'RETRY_WAIT' AND (next_retry_at IS NULL OR next_retry_at <= ?)))
           AND (scheduled_for IS NULL OR scheduled_for <= ?)
         ORDER BY COALESCE(priority, 50) DESC, created_at ASC
         LIMIT ?`
      );
      const rawDue: any[] = [];
      for (const org of activeOrgs) {
        const rows = perOrgStmt.all(org.organization_id, nowIso, nowIso, limit) as any[];
        rawDue.push(...rows);
      }

      // Interleave fairly by organization within each priority tier
      const byPriorityOrg = new Map<number, Map<string, any[]>>();
      for (const r of rawDue) {
        const prio = Number(r.priority ?? 50);
        const orgId = String(r.organization_id);
        if (!byPriorityOrg.has(prio)) byPriorityOrg.set(prio, new Map());
        const orgMap = byPriorityOrg.get(prio)!;
        if (!orgMap.has(orgId)) orgMap.set(orgId, []);
        orgMap.get(orgId)!.push(r);
      }
      const due: any[] = [];
      const sortedPrios = Array.from(byPriorityOrg.keys()).sort((a, b) => b - a);
      for (const prio of sortedPrios) {
        const orgQueues = Array.from(byPriorityOrg.get(prio)!.values());
        let added = true;
        while (due.length < limit && added) {
          added = false;
          for (const q of orgQueues) {
            if (due.length >= limit) break;
            if (q.length > 0) {
              due.push(q.shift()!);
              added = true;
            }
          }
        }
        if (due.length >= limit) break;
      }

      const claimed: OutboxMessageRecord[] = [];
      const upd = db.prepare(
        `UPDATE comm_outbox_messages
         SET status = 'PROCESSING', lease_owner = ?, lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND status IN ('PENDING', 'RETRY_WAIT')`
      );
      for (const r of due) {
        const info = upd.run(this.workerId, leaseUntil, nowIso, r.id);
        if (info.changes === 1) {
          claimed.push({
            id: String(r.id),
            organizationId: String(r.organization_id),
            customerId: r.customer_id ? String(r.customer_id) : null,
            campaignId: r.campaign_id ? String(r.campaign_id) : null,
            scheduledFor: r.scheduled_for ? String(r.scheduled_for) : null,
            priority: Number(r.priority ?? 50),
            channel: r.channel,
            providerName: String(r.provider_name),
            messageCategory: r.message_category,
            recipientAddress: String(r.recipient_address),
            templateId: r.template_id ?? null,
            subject: r.subject ?? null,
            bodyText: String(r.body_text),
            payload: typeof r.payload_json === 'string' ? JSON.parse(r.payload_json || '{}') : {},
            idempotencyKey: String(r.idempotency_key),
            status: 'PROCESSING',
            attemptCount: Number(r.attempt_count || 0),
            maxAttempts: Number(r.max_attempts || 5),
            nextRetryAt: r.next_retry_at ?? null,
            leaseOwner: this.workerId,
            leaseExpiresAt: leaseUntil,
            providerMessageId: r.provider_message_id ?? null,
            errorClass: r.error_class ?? null,
            errorCode: r.error_code ?? null,
            errorMessage: r.error_message ?? null,
            deadLetteredAt: r.dead_lettered_at ?? null,
            sentAt: r.sent_at ?? null,
            deliveredAt: r.delivered_at ?? null,
            createdBy: String(r.created_by || 'system'),
            createdAt: String(r.created_at),
            updatedAt: nowIso,
          });
        }
      }
      return claimed;
    })();
  }

  async recordHeartbeat(status: 'RUNNING' | 'DRAINING' | 'STOPPED' = 'RUNNING'): Promise<void> {
    const now = new Date().toISOString();
    const avgLatency = this.processedCount > 0 ? Number((this.totalLatencyMs / this.processedCount).toFixed(2)) : 0;
    if (isPostgresEnabled()) {
      await withPostgresTransaction({}, async db => {
        await db.query(
          `INSERT INTO comm_worker_heartbeats (worker_id, status, active_jobs, processed_count, failed_count, retry_count, avg_latency_ms, last_heartbeat_at, started_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz)
           ON CONFLICT (worker_id) DO UPDATE SET
             status = EXCLUDED.status, active_jobs = EXCLUDED.active_jobs, processed_count = EXCLUDED.processed_count,
             failed_count = EXCLUDED.failed_count, retry_count = EXCLUDED.retry_count, avg_latency_ms = EXCLUDED.avg_latency_ms,
             last_heartbeat_at = EXCLUDED.last_heartbeat_at`,
          [this.workerId, status, this.activeJobs, this.processedCount, this.failedCount, this.retryCount, avgLatency, now, this.startedAt]
        );
      });
      return;
    }
    try {
      getDb()
        .prepare(
          `INSERT INTO comm_worker_heartbeats (worker_id, status, active_jobs, processed_count, failed_count, retry_count, avg_latency_ms, last_heartbeat_at, started_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(worker_id) DO UPDATE SET
             status = excluded.status, active_jobs = excluded.active_jobs, processed_count = excluded.processed_count,
             failed_count = excluded.failed_count, retry_count = excluded.retry_count, avg_latency_ms = excluded.avg_latency_ms,
             last_heartbeat_at = excluded.last_heartbeat_at`
        )
        .run(this.workerId, status, this.activeJobs, this.processedCount, this.failedCount, this.retryCount, avgLatency, now, this.startedAt);
    } catch {}
  }

  private lastScheduleCheckMs = 0;
  private lastLeaseRecoveryMs = 0;
  private lastHeartbeatWriteMs = 0;

  /**
   * Atomically claims and triggers due SCHEDULED campaigns/business updates and Stage 3E active automations.
   * Runs inside the background worker so scheduled campaigns and automations execute without user interaction.
   */
  async runScheduledCampaignsTick(force = false): Promise<number> {
    const nowMs = Date.now();
    const minIntervalMs = process.env.NODE_ENV === 'test' ? 1500 : 10_000;
    if (!force && nowMs - this.lastScheduleCheckMs < minIntervalMs) return 0;
    this.lastScheduleCheckMs = nowMs;
    let triggered = 0;
    try {
      const { businessUpdateService } = await import('../services/connect/businessUpdateService.ts');
      triggered += await businessUpdateService.processDueScheduledUpdates();
    } catch (err: any) {
      console.error(`[CommWorker ${this.workerId}] Scheduled/async business update processing error:`, err?.message || err);
    }
    try {
      const { campaignAutomationService } = await import('../services/intelligence/campaignAutomationService.ts');
      triggered += await campaignAutomationService.processActiveAutomations(10);
    } catch (err: any) {
      console.error(`[CommWorker ${this.workerId}] Active automation processing error:`, err?.message || err);
    }
    try {
      const { updateRecallService } = await import('../services/connect/updateRecallService.ts');
      const recallRes = await updateRecallService.processDueUpdateRecalls(this.workerId, 10);
      triggered += recallRes.queued;
    } catch (err: any) {
      console.error(`[CommWorker ${this.workerId}] Due update recall processing error:`, err?.message || err);
    }
    return triggered;
  }

  /**
   * Runs one complete poll cycle: trigger due scheduled campaigns, recover expired leases,
   * claim due jobs fairly, and dispatch concurrently.
   */
  async runOnce(opts?: {
    simulateFailure?: 'RETRYABLE' | 'NON_RETRYABLE' | null;
    forceScheduleCheck?: boolean;
  }): Promise<{
    recovered: number;
    claimed: number;
    sent: number;
    retried: number;
    failed: number;
    scheduledTriggered: number;
  }> {
    const scheduledTriggered = await this.runScheduledCampaignsTick(Boolean(opts?.forceScheduleCheck));
    let recovered = 0;
    const nowMs = Date.now();
    const leaseRecoveryMinMs = process.env.NODE_ENV === 'test' ? 0 : 15_000;
    if (opts?.forceScheduleCheck || nowMs - this.lastLeaseRecoveryMs >= leaseRecoveryMinMs) {
      this.lastLeaseRecoveryMs = nowMs;
      try {
        recovered = await this.recoverExpiredLeases();
      } catch (err: any) {
        const classified = classifyOperationalError(err, 500);
        logOperationalEvent('error', 'comm_worker.lease_recovery_error', {
          workerId: this.workerId,
          category: classified.category,
          message: err instanceof Error ? err.message : 'Unknown error',
        });
      }
    }
    const availableSlots = Math.max(0, this.concurrency - this.activeJobs);
    if (availableSlots === 0) {
      await this.recordHeartbeat(this.running ? 'RUNNING' : 'DRAINING');
      return { recovered, claimed: 0, sent: 0, retried: 0, failed: 0, scheduledTriggered };
    }

    // Bounded backpressure: halve claim batch when recent rolling dispatch latency exceeds 1500ms
    const underLatencyPressure = this.recentLatencySamples.length >= 5 && this.getRollingAverageLatencyMs() > 1500;
    const effectiveClaimLimit = underLatencyPressure
      ? Math.max(1, Math.min(availableSlots, Math.ceil(this.batchSize / 2)))
      : Math.min(this.batchSize, availableSlots);

    let batch: OutboxMessageRecord[] = [];
    try {
      batch = await this.claimNextBatch(effectiveClaimLimit);
    } catch (err: any) {
      const classified = classifyOperationalError(err, 500);
      logOperationalEvent('error', 'comm_worker.claim_batch_error', {
        workerId: this.workerId,
        category: classified.category,
        claimLimit: effectiveClaimLimit,
        message: err instanceof Error ? err.message : 'Unknown error',
      });
      await this.recordHeartbeat(this.running ? 'RUNNING' : 'STOPPED');
      return { recovered, claimed: 0, sent: 0, retried: 0, failed: 0, scheduledTriggered };
    }
    let sent = 0;
    let retried = 0;
    let failed = 0;

    await Promise.all(
      batch.map(async msg => {
        this.activeJobs++;
        const t0 = Date.now();
        try {
          const res = await universalCommEngine.dispatchClaimedMessage(msg, opts);
          const elapsed = Date.now() - t0;
          this.processedCount++;
          this.totalLatencyMs += elapsed;
          this.recordLatencySample(elapsed);
          if (res.finalStatus === 'SENT') sent++;
          else if (res.finalStatus === 'RETRY_WAIT') {
            retried++;
            this.retryCount++;
          } else {
            failed++;
            this.failedCount++;
          }
        } catch (err: any) {
          failed++;
          this.failedCount++;
          const classified = classifyOperationalError(err, 500);
          logOperationalEvent('error', 'comm_worker.dispatch_exception', {
            workerId: this.workerId,
            messageId: msg.id,
            organizationId: msg.organizationId,
            channel: msg.channel,
            category: classified.category,
            correlationRequestId:
              msg.payload && typeof (msg.payload as any).correlationRequestId === 'string'
                ? (msg.payload as any).correlationRequestId
                : null,
            message: err instanceof Error ? err.message : 'Unknown error',
          });
        } finally {
          this.activeJobs--;
        }
      })
    );

    const hbMinMs = process.env.NODE_ENV === 'test' ? 0 : 30_000;
    const didWork = batch.length > 0 || recovered > 0 || scheduledTriggered > 0;
    if (didWork || !this.running || Date.now() - this.lastHeartbeatWriteMs >= hbMinMs) {
      this.lastHeartbeatWriteMs = Date.now();
      await this.recordHeartbeat(this.running ? 'RUNNING' : 'STOPPED');
    }
    return { recovered, claimed: batch.length, sent, retried, failed, scheduledTriggered };
  }

  private drainInFlight = false;
  private drainPending = false;
  private pendingForceScheduleCheck = false;

  /**
   * Triggers an immediate bounded cycle when new jobs or bulk updates are enqueued.
   * Coalesces concurrent triggers cleanly and forces a schedule/materialization check so
   * newly published updates are never skipped by the periodic 1500ms throttle.
   */
  triggerImmediateDrain(opts?: { forceScheduleCheck?: boolean }) {
    if (!this.running) return;
    if (opts?.forceScheduleCheck !== false) {
      this.pendingForceScheduleCheck = true;
    }
    if (this.drainInFlight) {
      this.drainPending = true;
      return;
    }
    this.drainInFlight = true;
    setImmediate(async () => {
      try {
        let safetyIterations = 0;
        const maxBurstIterations = 25;
        do {
          this.drainPending = false;
          const forceSchedule = this.pendingForceScheduleCheck;
          this.pendingForceScheduleCheck = false;
          if (!this.running) break;
          const res = await this.runOnce({ forceScheduleCheck: forceSchedule });
          safetyIterations++;
          const hasMoreWork = res.claimed > 0 || res.scheduledTriggered > 0 || res.recovered > 0;
          if (hasMoreWork && this.running && safetyIterations < maxBurstIterations) {
            // Brief event-loop yield so HTTP requests remain responsive while draining multi-recipient updates rapidly
            await new Promise(r => setTimeout(r, 25));
            this.drainPending = true;
            if (res.scheduledTriggered > 0) this.pendingForceScheduleCheck = true;
          }
        } while (this.running && this.drainPending && safetyIterations < maxBurstIterations);
      } catch (err: any) {
        console.error(`[CommWorker ${this.workerId}] Immediate drain error:`, err?.message || err);
      } finally {
        this.drainInFlight = false;
        if (this.running && this.drainPending) {
          this.triggerImmediateDrain({ forceScheduleCheck: this.pendingForceScheduleCheck });
        }
      }
    });
  }

  isRunning(): boolean {
    return this.running;
  }

  start() {
    if (this.running) return;
    this.running = true;
    // Immediately record startup heartbeat so health diagnostics reflect actual execution without waiting for poll delay
    void this.recordHeartbeat('RUNNING').catch(err => {
      console.error(`[CommWorker ${this.workerId}] Initial heartbeat error:`, err?.message || err);
    });
    const loop = async () => {
      if (!this.running) return;
      let hadWork = false;
      try {
        const res = await this.runOnce({ forceScheduleCheck: false });
        hadWork = res.claimed > 0 || res.scheduledTriggered > 0 || res.recovered > 0;
      } catch (err: any) {
        console.error(`[CommWorker ${this.workerId}] Cycle error:`, err?.message || err);
      }
      if (this.running) {
        // When active work was processed, re-poll quickly (50ms yield) so large bulk updates drain continuously;
        // when idle, sleep the full pollIntervalMs to conserve DB connections.
        const nextDelayMs = hadWork ? 50 : this.pollIntervalMs;
        this.timer = setTimeout(loop, nextDelayMs);
      }
    };
    void loop();
  }

  async stopGracefully(timeoutMs = 15_000): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.recordHeartbeat('DRAINING');
    const deadline = Date.now() + timeoutMs;
    while (this.activeJobs > 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 100));
    }
    await this.recordHeartbeat('STOPPED');
  }
}

let activeInProcessWorker: DurableCommunicationWorker | null = null;
let onDemandDrainInFlight = false;
let lastOnDemandDrainAtMs = 0;
const ON_DEMAND_DRAIN_MIN_INTERVAL_MS = 1500;
const WORKER_HEARTBEAT_STALE_MS = 120_000;

export type WorkerOperationalStatus = 'WORKER_RUNNING' | 'WORKER_DEGRADED' | 'WORKER_NOT_RUNNING';

export function registerInProcessCommWorker(worker: DurableCommunicationWorker | null): void {
  activeInProcessWorker = worker;
}

export function isInProcessCommWorkerRunning(): boolean {
  return Boolean(activeInProcessWorker?.isRunning());
}

/**
 * Bounded, lease-backed, idempotent on-demand outbox drain used ONLY when no in-process
 * worker loop is running (`activeInProcessWorker === null`).
 * - Never blocks the caller's HTTP request (`setImmediate`).
 * - Enforces a singleton lock + minimum interval so concurrent requests cannot spawn unbounded loops.
 * - Uses existing `DurableCommunicationWorker.runOnce()` with `FOR UPDATE SKIP LOCKED` / leases
 *   so multiple instances or an external worker can never duplicate delivery.
 */
export async function runBoundedOnDemandDrainNow(opts?: {
  batchSize?: number;
  maxCycles?: number;
  maxDurationMs?: number;
}): Promise<{
  executed: boolean;
  recovered: number;
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  scheduledTriggered: number;
}> {
  if (onDemandDrainInFlight) {
    return { executed: false, recovered: 0, claimed: 0, sent: 0, retried: 0, failed: 0, scheduledTriggered: 0 };
  }
  onDemandDrainInFlight = true;
  lastOnDemandDrainAtMs = Date.now();
  const ephemeralWorker = new DurableCommunicationWorker({
    workerId: `ondemand-drain-${crypto.randomUUID().slice(0, 8)}`,
    batchSize: Math.min(25, Math.max(1, opts?.batchSize ?? 25)),
    concurrency: 10,
    leaseDurationMs: 30_000,
  });
  const maxCycles = Math.max(1, Math.min(20, opts?.maxCycles ?? 8));
  const deadline = Date.now() + Math.max(2000, Math.min(20_000, opts?.maxDurationMs ?? 12_000));
  let recovered = 0;
  let claimed = 0;
  let sent = 0;
  let retried = 0;
  let failed = 0;
  let scheduledTriggered = 0;
  try {
    for (let cycle = 0; cycle < maxCycles && Date.now() < deadline; cycle++) {
      const res = await ephemeralWorker.runOnce({ forceScheduleCheck: cycle === 0 || scheduledTriggered > 0 });
      recovered += res.recovered;
      claimed += res.claimed;
      sent += res.sent;
      retried += res.retried;
      failed += res.failed;
      scheduledTriggered += res.scheduledTriggered;
      if (res.claimed === 0 && res.scheduledTriggered === 0 && res.recovered === 0) {
        break;
      }
      await new Promise(r => setTimeout(r, 25));
    }
    return {
      executed: true,
      recovered,
      claimed,
      sent,
      retried,
      failed,
      scheduledTriggered,
    };
  } finally {
    onDemandDrainInFlight = false;
  }
}

export function triggerInProcessCommWorkerDrain(): void {
  if (activeInProcessWorker?.isRunning()) {
    activeInProcessWorker.triggerImmediateDrain({ forceScheduleCheck: true });
    return;
  }
  // Safe production safeguard: if the persistent in-process worker is disabled (`ENABLE_IN_PROCESS_COMM_WORKER=false`)
  // and on-demand fallback is not explicitly disabled, schedule bounded non-blocking lease-safe drain cycles
  // so transactional notifications and published updates are never stranded indefinitely.
  if (
    process.env.NODE_ENV !== 'test' &&
    process.env.COMM_DISABLE_ONDEMAND_FALLBACK !== 'true' &&
    !onDemandDrainInFlight &&
    Date.now() - lastOnDemandDrainAtMs >= ON_DEMAND_DRAIN_MIN_INTERVAL_MS
  ) {
    setImmediate(() => {
      void runBoundedOnDemandDrainNow({ batchSize: 25, maxCycles: 8 }).catch(err => {
        console.error('[CommWorker] Bounded on-demand drain error:', err?.message || err);
      });
    });
  }
}

export function summarizeWorkerHealth(
  workers: Array<{ status: string; lastHeartbeatAt: string; activeJobs?: number }>,
  queueDepth: { pending: number; processing: number; retryWait: number; failedDeadLetter: number },
  nowMs = Date.now()
): {
  workerStatus: WorkerOperationalStatus;
  activeWorkers: number;
  staleWorkers: number;
  inProcessRunning: boolean;
  lastHeartbeatAt: string | null;
  onDemandFallbackAvailable: boolean;
  diagnosticMessage: string | null;
} {
  const inProcessRunning = isInProcessCommWorkerRunning();
  let activeWorkers = 0;
  let staleWorkers = 0;
  let latestTs = 0;
  let lastHeartbeatAt: string | null = null;

  for (const w of workers) {
    const ts = Date.parse(String(w.lastHeartbeatAt || ''));
    if (Number.isFinite(ts) && ts > latestTs) {
      latestTs = ts;
      lastHeartbeatAt = new Date(ts).toISOString();
    }
    if (String(w.status || '').toUpperCase() === 'RUNNING') {
      if (Number.isFinite(ts) && nowMs - ts <= WORKER_HEARTBEAT_STALE_MS) {
        activeWorkers++;
      } else {
        staleWorkers++;
      }
    }
  }

  const onDemandFallbackAvailable = process.env.COMM_DISABLE_ONDEMAND_FALLBACK !== 'true';
  let workerStatus: WorkerOperationalStatus;
  let diagnosticMessage: string | null = null;

  if (activeWorkers > 0) {
    workerStatus = queueDepth.failedDeadLetter > 0 && queueDepth.pending > 25 ? 'WORKER_DEGRADED' : 'WORKER_RUNNING';
    if (workerStatus === 'WORKER_DEGRADED') {
      diagnosticMessage = `Worker active (${activeWorkers}) but ${queueDepth.pending} pending and ${queueDepth.failedDeadLetter} failed dead-letter jobs require attention.`;
    }
  } else if (inProcessRunning) {
    workerStatus = 'WORKER_DEGRADED';
    diagnosticMessage =
      'In-process communication worker started, but no fresh database heartbeat (<120s) has been recorded yet.';
  } else if (staleWorkers > 0) {
    workerStatus = 'WORKER_DEGRADED';
    diagnosticMessage =
      `Found ${staleWorkers} stale worker heartbeat(s) older than 2 minutes with 0 active workers. Ensure ENABLE_IN_PROCESS_COMM_WORKER=true on Render or run a dedicated npm run worker:comm service.`;
  } else {
    workerStatus = 'WORKER_NOT_RUNNING';
    diagnosticMessage =
      'No persistent communication worker is running (activeWorkers=0). Set ENABLE_IN_PROCESS_COMM_WORKER=true in Render Environment Variables or deploy a dedicated worker running npm run worker:comm.';
  }

  return {
    workerStatus,
    activeWorkers,
    staleWorkers,
    inProcessRunning,
    lastHeartbeatAt,
    onDemandFallbackAvailable,
    diagnosticMessage,
  };
}

export function getWorkerHealthMetrics() {
  const db = getDb();
  const workers = db
    .prepare(`SELECT * FROM comm_worker_heartbeats ORDER BY last_heartbeat_at DESC LIMIT 20`)
    .all() as any[];
  const queueDepthRow = db
    .prepare(
      `SELECT
         SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'PROCESSING' THEN 1 ELSE 0 END) AS processing,
         SUM(CASE WHEN status = 'RETRY_WAIT' THEN 1 ELSE 0 END) AS retry_wait,
         SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) AS failed_dead_letter
       FROM comm_outbox_messages`
    )
    .get() as any;

  const queueDepth = {
    pending: Number(queueDepthRow?.pending || 0),
    processing: Number(queueDepthRow?.processing || 0),
    retryWait: Number(queueDepthRow?.retry_wait || 0),
    failedDeadLetter: Number(queueDepthRow?.failed_dead_letter || 0),
  };
  const mappedWorkers = workers.map(w => ({
    workerId: String(w.worker_id),
    status: String(w.status),
    activeJobs: Number(w.active_jobs || 0),
    processedCount: Number(w.processed_count || 0),
    failedCount: Number(w.failed_count || 0),
    retryCount: Number(w.retry_count || 0),
    avgLatencyMs: Number(w.avg_latency_ms || 0),
    lastHeartbeatAt: String(w.last_heartbeat_at),
    startedAt: String(w.started_at),
  }));
  const summary = summarizeWorkerHealth(mappedWorkers, queueDepth);

  return {
    ...summary,
    queueDepth,
    workers: mappedWorkers,
  };
}

export async function getWorkerHealthMetricsAsync(ctx?: ScopeContext) {
  if (!isPostgresEnabled()) {
    return getWorkerHealthMetrics();
  }

  const workers = await withPostgresTransaction({ readOnly: true }, async db => {
    const res = await db.query<any>(
      `SELECT * FROM comm_worker_heartbeats ORDER BY last_heartbeat_at DESC LIMIT 20`
    );
    return res.rows;
  });

  let queueDepth = { pending: 0, processing: 0, retryWait: 0, failedDeadLetter: 0 };
  if (ctx?.organizationId) {
    queueDepth = await runScopedRead(ctx, async db => {
      const res = await db.query<any>(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END), 0) AS pending,
           COALESCE(SUM(CASE WHEN status = 'PROCESSING' THEN 1 ELSE 0 END), 0) AS processing,
           COALESCE(SUM(CASE WHEN status = 'RETRY_WAIT' THEN 1 ELSE 0 END), 0) AS retry_wait,
           COALESCE(SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END), 0) AS failed_dead_letter
         FROM comm_outbox_messages
         WHERE organization_id = $1::uuid`,
        [ctx.organizationId]
      );
      const r = res.rows[0] || {};
      return {
        pending: Number(r.pending || 0),
        processing: Number(r.processing || 0),
        retryWait: Number(r.retry_wait || 0),
        failedDeadLetter: Number(r.failed_dead_letter || 0),
      };
    });
  }

  const mappedWorkers = workers.map((w: any) => ({
    workerId: String(w.worker_id),
    status: String(w.status),
    activeJobs: Number(w.active_jobs || 0),
    processedCount: Number(w.processed_count || 0),
    failedCount: Number(w.failed_count || 0),
    retryCount: Number(w.retry_count || 0),
    avgLatencyMs: Number(w.avg_latency_ms || 0),
    lastHeartbeatAt: String(w.last_heartbeat_at),
    startedAt: String(w.started_at),
  }));
  const summary = summarizeWorkerHealth(mappedWorkers, queueDepth);

  return {
    ...summary,
    queueDepth,
    workers: mappedWorkers,
  };
}

// Standalone entrypoint when executed via `npm run worker:comm`
async function startStandaloneWorker() {
  if (isPostgresEnabled()) {
    const validation = validateConfiguredAppConnection(true);
    if (!validation.valid) {
      throw new Error(
        `[${validation.code || 'INVALID_CONNECTION_URL'}] ${validation.error || 'DATABASE_WORKER_URL / DATABASE_APP_URL is invalid.'}${validation.hint ? ` Hint: ${validation.hint}` : ''}`
      );
    }
    if (config.nodeEnv === 'production' && !isPostgresSslEnabled()) {
      throw new Error('DATABASE_SSL=true is required in production for communication worker.');
    }
    if (isRestrictedRoleEnforced()) {
      const client = await acquirePostgresClient(true);
      try {
        const role = await assertRestrictedApplicationRole(client);
        console.log(`[CommWorker] Verified restricted PostgreSQL role '${role.roleName}' (NOBYPASSRLS).`);
      } finally {
        client.release();
      }
    }
  } else {
    if (config.nodeEnv === 'production') {
      throw new Error('Production communication worker requires POSTGRES_ENABLED=true.');
    }
    runMigrations(getDb());
  }

  const worker = new DurableCommunicationWorker();
  console.log(`[CommWorker] Starting durable communication worker ${worker.workerId}...`);
  worker.start();

  let shuttingDown = false;
  const shutdown = async (sig: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[CommWorker] Received ${sig}; draining active jobs and closing database pool...`);
    const forceTimer = setTimeout(() => {
      console.error('[CommWorker] Forced shutdown after 20s grace window.');
      process.exit(1);
    }, 20_000);
    forceTimer.unref();

    try {
      await worker.stopGracefully(15_000);
      if (isPostgresEnabled()) {
        await closePostgresPool();
      } else {
        closeDb();
      }
      clearTimeout(forceTimer);
      console.log('[CommWorker] Graceful shutdown complete.');
      process.exit(0);
    } catch (err: any) {
      console.error('[CommWorker] Error during shutdown:', err?.message || err);
      clearTimeout(forceTimer);
      process.exit(1);
    }
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

const isDirectMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectMain) {
  startStandaloneWorker().catch(async err => {
    const classified = isPostgresEnabled() ? classifyPostgresError(err) : null;
    console.error('[CommWorker] Fatal startup error:', classified ? `${classified.code}: ${classified.message}` : err?.message || err);
    if (classified?.hint) console.error('[CommWorker] Diagnostic hint:', classified.hint);
    try {
      if (isPostgresEnabled()) await closePostgresPool();
    } catch {}
    process.exit(1);
  });
}

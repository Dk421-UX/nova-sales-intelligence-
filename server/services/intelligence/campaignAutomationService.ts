/**
 * Stage 3E — Intelligent Campaign Automation Service
 *
 * Trigger-based customer retention automations built strictly on top of the existing
 * VIYAAN AI communication & intelligence backbone:
 *   - Explainable Retention Engine (Stage 3D)
 *   - Customer Engagement & Reply Understanding (Stage 3C)
 *   - Retention Campaign Engine (Stage 3B personalization, consent & channel routing)
 *   - Universal Communication Engine + DurableCommunicationWorker (Stage 3B outbox, rate limits, quiet hours)
 *
 * Governance guarantees:
 *   - Defaults to `REVIEW_BEFORE_SEND` so humans approve before external dispatch unless explicitly configured `AUTO_SEND_ELIGIBLE`.
 *   - Never bypasses `universalCommEngine` consent, suppression, quiet hours, or tenant provider config.
 *   - Idempotent per `(organization_id, rule_id, dedupe_key)` so worker restarts never send duplicate messages.
 *   - Full `DRAFT | ACTIVE | PAUSED | CANCELLED` lifecycle control and per-run execution history.
 */
import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from '../../repositories/types.ts';
import {
  ChannelRoutingMode,
  evaluateSingleChannelEligibility,
  loadCustomerChunkContext,
  OmnichannelDeliveryChannel,
  renderRetentionCampaignMessage,
  renderSafeCampaignEmailHtml,
  sanitizeCampaignDestinationUrl,
  selectChannelsForRecipient,
} from '../campaigns/retentionCampaignEngine.ts';
import {
  NotificationCategoryPreferences,
  UniversalCommChannel,
  universalCommEngine,
} from '../communications/universalCommEngine.ts';
import { TenantDomainError } from '../tenant/types.ts';
import { explainableRetentionEngine } from './explainableRetentionEngine.ts';

export type AutomationTriggerType =
  | 'INACTIVE_CUSTOMER'
  | 'POST_PURCHASE_FOLLOWUP'
  | 'APPOINTMENT_REMINDER'
  | 'UNRESOLVED_FOLLOWUP'
  | 'LIFECYCLE_TRANSITION'
  | 'REPEAT_PURCHASE_OPPORTUNITY'
  | 'BEHAVIOUR_REPLY_TRIGGERED';

export type AutomationApprovalMode = 'REVIEW_BEFORE_SEND' | 'AUTO_SEND_ELIGIBLE';
export type AutomationStatus = 'DRAFT' | 'ACTIVE' | 'PAUSED' | 'CANCELLED';
export type AutomationRunOutcome = 'PENDING_APPROVAL' | 'QUEUED' | 'SUPPRESSED' | 'FAILED' | 'SKIPPED' | 'CANCELLED';

export interface AutomationRuleRecord {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  triggerType: AutomationTriggerType;
  triggerConfig: Record<string, unknown>;
  channels: OmnichannelDeliveryChannel[];
  routingMode: ChannelRoutingMode;
  approvalMode: AutomationApprovalMode;
  messageTitle: string;
  messageTemplate: string;
  destinationUrl: string | null;
  templateId: string | null;
  status: AutomationStatus;
  lastEvaluatedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationRunRecord {
  id: string;
  organizationId: string;
  ruleId: string;
  customerId: string;
  dedupeKey: string;
  channel: string;
  outcome: AutomationRunOutcome;
  outboxMessageId: string | null;
  reason: string | null;
  evidence: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAutomationInput {
  name: string;
  description?: string | null;
  triggerType: AutomationTriggerType;
  triggerConfig?: Record<string, unknown>;
  channels?: OmnichannelDeliveryChannel[];
  routingMode?: ChannelRoutingMode;
  approvalMode?: AutomationApprovalMode;
  messageTitle: string;
  messageTemplate: string;
  destinationUrl?: string | null;
  templateId?: string | null;
  activateImmediately?: boolean;
}

interface MatchedAutomationCandidate {
  customerId: string;
  customerName: string;
  city: string | null;
  matchReason: string;
  evidence: Record<string, unknown>;
  dedupeBucket: string;
}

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

function mapRuleRow(r: any): AutomationRuleRecord {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    name: String(r.name),
    description: r.description ? String(r.description) : null,
    triggerType: String(r.trigger_type) as AutomationTriggerType,
    triggerConfig: parseJsonSafe<Record<string, unknown>>(r.trigger_config_json, {}),
    channels: parseJsonSafe<OmnichannelDeliveryChannel[]>(r.channels_json, ['EMAIL']),
    routingMode: (String(r.routing_mode || 'EXPLICIT') as ChannelRoutingMode),
    approvalMode: (String(r.approval_mode || 'REVIEW_BEFORE_SEND') as AutomationApprovalMode),
    messageTitle: String(r.message_title),
    messageTemplate: String(r.message_template),
    destinationUrl: r.destination_url ? String(r.destination_url) : null,
    templateId: r.template_id ? String(r.template_id) : null,
    status: String(r.status) as AutomationStatus,
    lastEvaluatedAt: r.last_evaluated_at ? String(r.last_evaluated_at) : null,
    createdBy: String(r.created_by || 'system'),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapRunRow(r: any): AutomationRunRecord {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    ruleId: String(r.rule_id),
    customerId: String(r.customer_id),
    dedupeKey: String(r.dedupe_key),
    channel: String(r.channel),
    outcome: String(r.outcome) as AutomationRunOutcome,
    outboxMessageId: r.outbox_message_id ? String(r.outbox_message_id) : null,
    reason: r.reason ? String(r.reason) : null,
    evidence: parseJsonSafe<Record<string, unknown>>(r.evidence_json, {}),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function isoDateBucket(nowMs = Date.now(), windowDays = 7): string {
  const bucketMs = Math.max(1, windowDays) * 86_400_000;
  return `w${Math.floor(nowMs / bucketMs)}`;
}

async function loadConsentAndPrefsForCustomer(
  ctx: ScopeContext,
  customerId: string
): Promise<{
  consentMap: Map<string, string>;
  optedOutAll: boolean;
  webPushEnabled: boolean;
  emailEnabled: boolean;
  smsEnabled: boolean;
  whatsappEnabled: boolean;
  telegramEnabled: boolean;
  activePushSubCount: number;
  categoryAllowed: boolean;
}> {
  const consentMap = new Map<string, string>();
  let optedOutAll = false;
  let webPushEnabled = true;
  let emailEnabled = true;
  let smsEnabled = true;
  let whatsappEnabled = true;
  let telegramEnabled = true;
  let activePushSubCount = 0;

  if (isPostgresEnabled()) {
    await runScopedRead(ctx, async db => {
      const [consents, prefs, subs] = await Promise.all([
        db.query<any>(
          `SELECT channel_type, consent_status FROM customer_comm_consents WHERE organization_id = $1::uuid AND customer_id = $2`,
          [ctx.organizationId, customerId]
        ),
        db
          .query<any>(
            `SELECT opted_out_all, web_push_enabled, email_enabled, sms_enabled, whatsapp_enabled, telegram_enabled
             FROM customer_notification_preferences
             WHERE organization_id = $1::uuid AND customer_id = $2 LIMIT 1`,
            [ctx.organizationId, customerId]
          )
          .catch(() => ({ rows: [] })),
        db
          .query<any>(
            `SELECT COUNT(*)::int AS cnt FROM customer_web_push_subscriptions
             WHERE organization_id = $1::uuid AND customer_id = $2 AND status = 'ACTIVE'`,
            [ctx.organizationId, customerId]
          )
          .catch(() => ({ rows: [{ cnt: 0 }] })),
      ]);
      for (const c of consents.rows) {
        consentMap.set(String(c.channel_type || '').toUpperCase(), String(c.consent_status || '').toUpperCase());
      }
      const p = prefs.rows[0];
      if (p) {
        optedOutAll = Boolean(p.opted_out_all);
        if (p.web_push_enabled !== null && p.web_push_enabled !== undefined) webPushEnabled = Boolean(p.web_push_enabled);
        if (p.email_enabled !== null && p.email_enabled !== undefined) emailEnabled = Boolean(p.email_enabled);
        if (p.sms_enabled !== null && p.sms_enabled !== undefined) smsEnabled = Boolean(p.sms_enabled);
        if (p.whatsapp_enabled !== null && p.whatsapp_enabled !== undefined) whatsappEnabled = Boolean(p.whatsapp_enabled);
        if (p.telegram_enabled !== null && p.telegram_enabled !== undefined) telegramEnabled = Boolean(p.telegram_enabled);
      }
      activePushSubCount = Number(subs.rows[0]?.cnt || 0);
      try {
        await db.query(`SAVEPOINT sp_ca_fcm_cnt`);
        const fcmRes = await db.query<any>(
          `SELECT COUNT(*)::int AS cnt FROM customer_fcm_tokens
           WHERE organization_id = $1::uuid AND customer_id = $2 AND status = 'ACTIVE'`,
          [ctx.organizationId, customerId]
        );
        await db.query(`RELEASE SAVEPOINT sp_ca_fcm_cnt`);
        activePushSubCount += Number(fcmRes.rows[0]?.cnt || 0);
      } catch {
        try { await db.query(`ROLLBACK TO SAVEPOINT sp_ca_fcm_cnt`); } catch {}
      }
    });
  } else {
    const db = getDb();
    const consents = db
      .prepare(`SELECT channel_type, consent_status FROM customer_comm_consents WHERE organization_id = ? AND customer_id = ?`)
      .all(ctx.organizationId, customerId) as any[];
    for (const c of consents) {
      consentMap.set(String(c.channel_type || '').toUpperCase(), String(c.consent_status || '').toUpperCase());
    }
    try {
      const p = db
        .prepare(
          `SELECT opted_out_all, web_push_enabled, email_enabled, sms_enabled, whatsapp_enabled, telegram_enabled
           FROM customer_notification_preferences
           WHERE organization_id = ? AND customer_id = ? LIMIT 1`
        )
        .get(ctx.organizationId, customerId) as any;
      if (p) {
        optedOutAll = Boolean(p.opted_out_all);
        if (p.web_push_enabled !== null && p.web_push_enabled !== undefined) webPushEnabled = Boolean(p.web_push_enabled);
        if (p.email_enabled !== null && p.email_enabled !== undefined) emailEnabled = Boolean(p.email_enabled);
        if (p.sms_enabled !== null && p.sms_enabled !== undefined) smsEnabled = Boolean(p.sms_enabled);
        if (p.whatsapp_enabled !== null && p.whatsapp_enabled !== undefined) whatsappEnabled = Boolean(p.whatsapp_enabled);
        if (p.telegram_enabled !== null && p.telegram_enabled !== undefined) telegramEnabled = Boolean(p.telegram_enabled);
      }
    } catch {}
    try {
      const s = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM customer_web_push_subscriptions
           WHERE organization_id = ? AND customer_id = ? AND status = 'ACTIVE'`
        )
        .get(ctx.organizationId, customerId) as any;
      activePushSubCount = Number(s?.cnt || 0);
    } catch {}
    try {
      const f = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM customer_fcm_tokens
           WHERE organization_id = ? AND customer_id = ? AND status = 'ACTIVE'`
        )
        .get(ctx.organizationId, customerId) as any;
      activePushSubCount += Number(f?.cnt || 0);
    } catch {}
  }

  // Also honor global ALL opt-out inside customer_comm_consents
  if (consentMap.get('ALL') === 'OPTED_OUT' || consentMap.get('ALL') === 'SUPPRESSED') {
    optedOutAll = true;
  }

  return {
    consentMap,
    optedOutAll,
    webPushEnabled,
    emailEnabled,
    smsEnabled,
    whatsappEnabled,
    telegramEnabled,
    activePushSubCount,
    categoryAllowed: true,
  };
}

async function resolveCandidatesForRule(
  ctx: ScopeContext,
  rule: AutomationRuleRecord,
  maxCandidates = 50
): Promise<MatchedAutomationCandidate[]> {
  const cfg = rule.triggerConfig || {};
  const nowMs = Date.now();
  const cooldownDays = Math.max(1, Math.min(90, Number(cfg.cooldownDays ?? 7)));
  const bucket = isoDateBucket(nowMs, cooldownDays);

  if (
    rule.triggerType === 'INACTIVE_CUSTOMER' ||
    rule.triggerType === 'UNRESOLVED_FOLLOWUP' ||
    rule.triggerType === 'LIFECYCLE_TRANSITION' ||
    rule.triggerType === 'REPEAT_PURCHASE_OPPORTUNITY'
  ) {
    const assessment = await explainableRetentionEngine.assessWorkspace(ctx, { limit: 250 });
    const matched: MatchedAutomationCandidate[] = [];

    for (const a of assessment.assessments) {
      if (matched.length >= maxCandidates) break;

      if (rule.triggerType === 'INACTIVE_CUSTOMER') {
        const minDays = Math.max(7, Number(cfg.minInactivityDays ?? 30));
        if (a.churnRiskBand !== 'INSUFFICIENT_DATA' && a.inactivityDays !== null && a.inactivityDays >= minDays) {
          matched.push({
            customerId: a.customerId,
            customerName: a.customerName,
            city: a.city,
            matchReason: `No recorded interaction for ${a.inactivityDays} days (threshold: ${minDays} days).`,
            evidence: {
              triggerType: rule.triggerType,
              inactivityDays: a.inactivityDays,
              churnRiskBand: a.churnRiskBand,
              humanSummary: a.humanSummary,
            },
            dedupeBucket: bucket,
          });
        }
      } else if (rule.triggerType === 'UNRESOLVED_FOLLOWUP') {
        if (a.overdueFollowupCount > 0) {
          matched.push({
            customerId: a.customerId,
            customerName: a.customerName,
            city: a.city,
            matchReason: `${a.overdueFollowupCount} overdue open follow-up(s) pending resolution.`,
            evidence: {
              triggerType: rule.triggerType,
              overdueFollowupCount: a.overdueFollowupCount,
              humanSummary: a.humanSummary,
            },
            dedupeBucket: bucket,
          });
        }
      } else if (rule.triggerType === 'LIFECYCLE_TRANSITION') {
        const targetStage = String(cfg.targetLifecycleStage || 'AT_RISK').toUpperCase();
        if (a.lifecycleStage.toUpperCase() === targetStage || a.churnRiskBand === targetStage) {
          matched.push({
            customerId: a.customerId,
            customerName: a.customerName,
            city: a.city,
            matchReason: `Customer matches lifecycle/risk stage ${targetStage}.`,
            evidence: {
              triggerType: rule.triggerType,
              lifecycleStage: a.lifecycleStage,
              churnRiskBand: a.churnRiskBand,
            },
            dedupeBucket: bucket,
          });
        }
      } else if (rule.triggerType === 'REPEAT_PURCHASE_OPPORTUNITY') {
        if (a.repeatPurchaseOpportunity) {
          matched.push({
            customerId: a.customerId,
            customerName: a.customerName,
            city: a.city,
            matchReason: `Verified buyer (${a.purchaseCount} purchase(s)) with low risk and active relationship signals.`,
            evidence: {
              triggerType: rule.triggerType,
              purchaseCount: a.purchaseCount,
              estimatedLifetimeValue: a.estimatedLifetimeValue,
              humanSummary: a.humanSummary,
            },
            dedupeBucket: bucket,
          });
        }
      }
    }
    return matched;
  }

  if (rule.triggerType === 'POST_PURCHASE_FOLLOWUP') {
    const windowDays = Math.max(1, Math.min(90, Number(cfg.withinDaysAfterPurchase ?? 14)));
    const cutoffIso = new Date(nowMs - windowDays * 86_400_000).toISOString();
    const rows = isPostgresEnabled()
      ? await runScopedRead(ctx, async db => {
          const r = await db.query<any>(
            `SELECT DISTINCT ON (c.id) c.id, c.customer_name, c.city, p.id AS purchase_id, p.project_name_raw, COALESCE(p.purchase_date::text, p.created_at::text) AS purchased_at
             FROM customers c
             JOIN customer_purchases p ON p.organization_id = c.organization_id AND p.customer_id = c.id
             WHERE c.organization_id = $1::uuid AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED')
               AND UPPER(COALESCE(p.transaction_status, 'RECORDED')) != 'CANCELLED'
               AND COALESCE(p.purchase_date::timestamptz, p.created_at) >= $2::timestamptz
             ORDER BY c.id, COALESCE(p.purchase_date::timestamptz, p.created_at) DESC
             LIMIT $3`,
            [ctx.organizationId, cutoffIso, maxCandidates]
          );
          return r.rows;
        })
      : (getDb()
          .prepare(
            `SELECT c.id, c.customer_name, c.city, p.id AS purchase_id, p.project_name_raw, COALESCE(p.purchase_date, p.created_at) AS purchased_at
             FROM customers c
             JOIN customer_purchases p ON p.organization_id = c.organization_id AND p.customer_id = c.id
             WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED')
               AND UPPER(COALESCE(p.transaction_status, 'RECORDED')) != 'CANCELLED'
               AND COALESCE(p.purchase_date, p.created_at) >= ?
             GROUP BY c.id
             ORDER BY purchased_at DESC
             LIMIT ?`
          )
          .all(ctx.organizationId, cutoffIso, maxCandidates) as any[]);

    return rows.map(r => ({
      customerId: String(r.id),
      customerName: String(r.customer_name),
      city: r.city ? String(r.city) : null,
      matchReason: `Recent purchase recorded (${String(r.purchased_at).slice(0, 10)}).`,
      evidence: {
        triggerType: rule.triggerType,
        purchaseId: String(r.purchase_id),
        projectName: r.project_name_raw || null,
        purchasedAt: String(r.purchased_at),
      },
      dedupeBucket: `purchase:${String(r.purchase_id)}`,
    }));
  }

  if (rule.triggerType === 'APPOINTMENT_REMINDER') {
    const withinHours = Math.max(1, Math.min(168, Number(cfg.withinHours ?? 48)));
    const nowIso = new Date(nowMs).toISOString();
    const horizonIso = new Date(nowMs + withinHours * 3_600_000).toISOString();
    const rows = isPostgresEnabled()
      ? await runScopedRead(ctx, async db => {
          const r = await db.query<any>(
            `SELECT DISTINCT ON (c.id) c.id, c.customer_name, c.city, f.id AS followup_id, f.title, f.due_at
             FROM customers c
             JOIN customer_followups f ON f.organization_id = c.organization_id AND f.customer_id = c.id
             WHERE c.organization_id = $1::uuid AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED')
               AND UPPER(f.status) IN ('OPEN', 'PENDING')
               AND f.due_at >= $2::timestamptz AND f.due_at <= $3::timestamptz
             ORDER BY c.id, f.due_at ASC
             LIMIT $4`,
            [ctx.organizationId, nowIso, horizonIso, maxCandidates]
          );
          return r.rows;
        })
      : (getDb()
          .prepare(
            `SELECT c.id, c.customer_name, c.city, f.id AS followup_id, f.title, f.due_at
             FROM customers c
             JOIN customer_followups f ON f.organization_id = c.organization_id AND f.customer_id = c.id
             WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED')
               AND UPPER(f.status) IN ('OPEN', 'PENDING')
               AND f.due_at >= ? AND f.due_at <= ?
             GROUP BY c.id
             ORDER BY f.due_at ASC
             LIMIT ?`
          )
          .all(ctx.organizationId, nowIso, horizonIso, maxCandidates) as any[]);

    return rows.map(r => ({
      customerId: String(r.id),
      customerName: String(r.customer_name),
      city: r.city ? String(r.city) : null,
      matchReason: `Upcoming appointment/follow-up "${r.title}" scheduled for ${String(r.due_at).slice(0, 16)}.`,
      evidence: {
        triggerType: rule.triggerType,
        followupId: String(r.followup_id),
        title: String(r.title),
        dueAt: String(r.due_at),
      },
      dedupeBucket: `appt:${String(r.followup_id)}`,
    }));
  }

  // BEHAVIOUR_REPLY_TRIGGERED
  const allowedIntentsRaw = Array.isArray(cfg.triggerIntents) && cfg.triggerIntents.length > 0
    ? cfg.triggerIntents.map(x => String(x).toUpperCase())
    : ['INTERESTED', 'WANTS_MORE_INFO', 'REQUESTS_CALLBACK', 'WANTS_MEETING'];
  // Never auto-trigger marketing outreach on NOT_INTERESTED or UNCERTAIN
  const safeIntents = allowedIntentsRaw.filter(i => i !== 'NOT_INTERESTED' && i !== 'UNCERTAIN');
  if (safeIntents.length === 0) return [];

  const lookbackHours = Math.max(1, Math.min(720, Number(cfg.lookbackHours ?? 72)));
  const sinceIso = new Date(nowMs - lookbackHours * 3_600_000).toISOString();

  const rows = isPostgresEnabled()
    ? await runScopedRead(ctx, async db => {
        const r = await db.query<any>(
          `SELECT DISTINCT ON (c.id) c.id, c.customer_name, c.city, crc.id AS reply_id,
                  COALESCE(crc.reviewed_intent, crc.intent) AS effective_intent,
                  crc.confidence, crc.requires_human_review, crc.review_status, crc.created_at
           FROM customers c
           JOIN customer_reply_classifications crc ON crc.organization_id = c.organization_id AND crc.customer_id = c.id
           WHERE c.organization_id = $1::uuid AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED')
             AND crc.created_at >= $2::timestamptz
             AND (crc.requires_human_review = FALSE OR crc.review_status IN ('CONFIRMED', 'OVERRIDDEN'))
           ORDER BY c.id, crc.created_at DESC
           LIMIT $3`,
          [ctx.organizationId, sinceIso, maxCandidates]
        );
        return r.rows;
      })
    : (getDb()
        .prepare(
          `SELECT c.id, c.customer_name, c.city, crc.id AS reply_id,
                  COALESCE(crc.reviewed_intent, crc.intent) AS effective_intent,
                  crc.confidence, crc.requires_human_review, crc.review_status, crc.created_at
           FROM customers c
           JOIN customer_reply_classifications crc ON crc.organization_id = c.organization_id AND crc.customer_id = c.id
           WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED')
             AND crc.created_at >= ?
             AND (crc.requires_human_review = 0 OR crc.review_status IN ('CONFIRMED', 'OVERRIDDEN'))
           GROUP BY c.id
           ORDER BY crc.created_at DESC
           LIMIT ?`
        )
        .all(ctx.organizationId, sinceIso, maxCandidates) as any[]);

  return rows
    .filter(r => safeIntents.includes(String(r.effective_intent || '').toUpperCase()))
    .map(r => ({
      customerId: String(r.id),
      customerName: String(r.customer_name),
      city: r.city ? String(r.city) : null,
      matchReason: `Customer replied with classified intent ${String(r.effective_intent)} (confidence ${Number(r.confidence || 0).toFixed(2)}).`,
      evidence: {
        triggerType: rule.triggerType,
        replyClassificationId: String(r.reply_id),
        intent: String(r.effective_intent),
        confidence: Number(r.confidence || 0),
        repliedAt: String(r.created_at),
      },
      dedupeBucket: `reply:${String(r.reply_id)}`,
    }));
}

async function dispatchAutomationOutbox(
  ctx: ScopeContext,
  rule: AutomationRuleRecord,
  customer: {
    customerId: string;
    customerName: string;
    city: string | null;
    recipientAddress: string;
  },
  channel: OmnichannelDeliveryChannel,
  renderedTitle: string,
  renderedBody: string,
  dedupeKey: string
): Promise<{ outcome: AutomationRunOutcome; outboxMessageId: string | null; reason: string }> {
  const safeDest = sanitizeCampaignDestinationUrl(rule.destinationUrl);
  assertStaffContext(ctx);
  if (channel === 'PERSONAL_SPACE') {
    // Persists a safe in-workspace record without calling external paid providers
    const nowIso = new Date().toISOString();
    const actId = `auto_act_${crypto.randomUUID()}`;
    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO customer_activities (id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at)
           VALUES ($1, $2::uuid, $3, 'AUTOMATION_UPDATE', $4, $5::jsonb, 'CAMPAIGN_AUTOMATION', $6, NULL, $7::timestamptz, $7::timestamptz)
           ON CONFLICT (organization_id, dedupe_key) DO NOTHING`,
          [actId, ctx.organizationId, customer.customerId, renderedTitle, JSON.stringify({ ruleId: rule.id, body: renderedBody, dedupeKey }), `auto:${rule.id}:${dedupeKey}`, nowIso]
        );
      });
    } else {
      getDb()
        .prepare(
          `INSERT OR IGNORE INTO customer_activities (id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at)
           VALUES (?, ?, ?, 'AUTOMATION_UPDATE', ?, ?, 'CAMPAIGN_AUTOMATION', ?, ?, ?, ?)`
        )
        .run(actId, ctx.organizationId, customer.customerId, renderedTitle, JSON.stringify({ ruleId: rule.id, body: renderedBody, dedupeKey }), `auto:${rule.id}:${dedupeKey}`, ctx.userId || 'automation', nowIso, nowIso);
    }
    return {
      outcome: 'QUEUED',
      outboxMessageId: actId,
      reason: 'Posted to customer Personal Space / activity timeline.',
    };
  }

  const htmlBody = channel === 'EMAIL'
    ? renderSafeCampaignEmailHtml({
        title: renderedTitle,
        bodyText: renderedBody,
        companyName: 'Your Team',
        ctaUrl: safeDest,
        ctaLabel: 'Open Personal Space',
      })
    : undefined;

  const enq = await universalCommEngine.enqueueMessage(ctx, {
    customerId: customer.customerId,
    campaignId: null,
    channel: channel as UniversalCommChannel,
    messageCategory: 'CAMPAIGN',
    recipientAddress: customer.recipientAddress,
    templateId: rule.templateId || null,
    subject: renderedTitle,
    bodyText: renderedBody,
    payload: {
      automationRuleId: rule.id,
      automationTriggerType: rule.triggerType,
      deepLink: safeDest || '/',
      ...(htmlBody ? { htmlBody } : {}),
    },
    idempotencyKey: `auto:${rule.id}:${dedupeKey}`,
    priority: 30,
  });

  if (enq.suppressed) {
    return {
      outcome: 'SUPPRESSED',
      outboxMessageId: enq.message?.id || null,
      reason: enq.message?.errorMessage || 'Blocked by communication consent/suppression policy.',
    };
  }
  return {
    outcome: 'QUEUED',
    outboxMessageId: enq.message?.id || null,
    reason: enq.deduplicated ? 'Already queued in communication outbox (idempotent replay).' : 'Queued in durable communication outbox.',
  };
}

export const campaignAutomationService = {
  async createAutomation(ctx: ScopeContext, input: CreateAutomationInput): Promise<AutomationRuleRecord> {
    assertStaffContext(ctx);
    const id = `autorule_${crypto.randomUUID()}`;
    const nowIso = new Date().toISOString();
    const channels: OmnichannelDeliveryChannel[] =
      Array.isArray(input.channels) && input.channels.length > 0 ? Array.from(new Set(input.channels)) : ['EMAIL'];
    const routingMode: ChannelRoutingMode = input.routingMode || 'EXPLICIT';
    const approvalMode: AutomationApprovalMode = input.approvalMode || 'REVIEW_BEFORE_SEND';
    const status: AutomationStatus = input.activateImmediately ? 'ACTIVE' : 'DRAFT';
    const safeDest = sanitizeCampaignDestinationUrl(input.destinationUrl);

    if (isPostgresEnabled()) {
      const row = await runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `INSERT INTO retention_automation_rules
           (id, organization_id, name, description, trigger_type, trigger_config_json, channels_json, routing_mode, approval_mode,
            message_title, message_template, destination_url, template_id, status, created_by, created_at, updated_at)
           VALUES ($1, $2::uuid, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11, $12, $13, $14, $15, $16::timestamptz, $16::timestamptz)
           RETURNING *`,
          [
            id,
            ctx.organizationId,
            input.name.trim(),
            input.description ? input.description.trim() : null,
            input.triggerType,
            JSON.stringify(input.triggerConfig || {}),
            JSON.stringify(channels),
            routingMode,
            approvalMode,
            input.messageTitle.trim(),
            input.messageTemplate.trim(),
            safeDest,
            input.templateId || null,
            status,
            ctx.userId || 'system',
            nowIso,
          ]
        );
        return res.rows[0];
      });
      return mapRuleRow(row);
    }

    getDb()
      .prepare(
        `INSERT INTO retention_automation_rules
         (id, organization_id, name, description, trigger_type, trigger_config_json, channels_json, routing_mode, approval_mode,
          message_title, message_template, destination_url, template_id, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        ctx.organizationId,
        input.name.trim(),
        input.description ? input.description.trim() : null,
        input.triggerType,
        JSON.stringify(input.triggerConfig || {}),
        JSON.stringify(channels),
        routingMode,
        approvalMode,
        input.messageTitle.trim(),
        input.messageTemplate.trim(),
        safeDest,
        input.templateId || null,
        status,
        ctx.userId || 'system',
        nowIso,
        nowIso
      );
    const saved = getDb()
      .prepare(`SELECT * FROM retention_automation_rules WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, id);
    return mapRuleRow(saved);
  },

  async listAutomations(ctx: ScopeContext): Promise<AutomationRuleRecord[]> {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const r = await db.query<any>(
          `SELECT * FROM retention_automation_rules WHERE organization_id = $1::uuid ORDER BY updated_at DESC LIMIT 100`,
          [ctx.organizationId]
        );
        return r.rows.map(mapRuleRow);
      });
    }
    const rows = getDb()
      .prepare(`SELECT * FROM retention_automation_rules WHERE organization_id = ? ORDER BY updated_at DESC LIMIT 100`)
      .all(ctx.organizationId) as any[];
    return rows.map(mapRuleRow);
  },

  async getAutomation(ctx: ScopeContext, ruleId: string): Promise<AutomationRuleRecord> {
    assertStaffContext(ctx);
    const row = isPostgresEnabled()
      ? await runScopedRead(ctx, async db => {
          const r = await db.query<any>(
            `SELECT * FROM retention_automation_rules WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
            [ctx.organizationId, ruleId]
          );
          return r.rows[0] || null;
        })
      : getDb()
          .prepare(`SELECT * FROM retention_automation_rules WHERE organization_id = ? AND id = ? LIMIT 1`)
          .get(ctx.organizationId, ruleId);
    if (!row) {
      throw new TenantDomainError(404, 'AUTOMATION_NOT_FOUND', 'Campaign automation rule not found in this workspace.');
    }
    return mapRuleRow(row);
  },

  async setAutomationStatus(ctx: ScopeContext, ruleId: string, nextStatus: AutomationStatus): Promise<AutomationRuleRecord> {
    assertStaffContext(ctx);
    const existing = await this.getAutomation(ctx, ruleId);
    if (existing.status === 'CANCELLED' && nextStatus !== 'CANCELLED') {
      throw new TenantDomainError(409, 'AUTOMATION_CANCELLED', 'A cancelled automation cannot be reactivated. Create a new rule instead.');
    }
    const nowIso = new Date().toISOString();
    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `UPDATE retention_automation_rules SET status = $3, updated_at = $4::timestamptz WHERE organization_id = $1::uuid AND id = $2`,
          [ctx.organizationId, ruleId, nextStatus, nowIso]
        );
        if (nextStatus === 'CANCELLED') {
          await db.query(
            `UPDATE retention_automation_runs SET outcome = 'CANCELLED', reason = 'Parent automation cancelled', updated_at = $3::timestamptz
             WHERE organization_id = $1::uuid AND rule_id = $2 AND outcome = 'PENDING_APPROVAL'`,
            [ctx.organizationId, ruleId, nowIso]
          );
        }
      });
    } else {
      getDb()
        .prepare(`UPDATE retention_automation_rules SET status = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
        .run(nextStatus, nowIso, ctx.organizationId, ruleId);
      if (nextStatus === 'CANCELLED') {
        getDb()
          .prepare(
            `UPDATE retention_automation_runs SET outcome = 'CANCELLED', reason = 'Parent automation cancelled', updated_at = ?
             WHERE organization_id = ? AND rule_id = ? AND outcome = 'PENDING_APPROVAL'`
          )
          .run(nowIso, ctx.organizationId, ruleId);
      }
    }
    return this.getAutomation(ctx, ruleId);
  },

  async pauseAutomation(ctx: ScopeContext, ruleId: string): Promise<AutomationRuleRecord> {
    return this.setAutomationStatus(ctx, ruleId, 'PAUSED');
  },

  async resumeAutomation(ctx: ScopeContext, ruleId: string): Promise<AutomationRuleRecord> {
    return this.setAutomationStatus(ctx, ruleId, 'ACTIVE');
  },

  async cancelAutomation(ctx: ScopeContext, ruleId: string): Promise<AutomationRuleRecord> {
    return this.setAutomationStatus(ctx, ruleId, 'CANCELLED');
  },

  async getAutomationHistory(ctx: ScopeContext, ruleId: string, limit = 100): Promise<AutomationRunRecord[]> {
    assertStaffContext(ctx);
    await this.getAutomation(ctx, ruleId);
    const safeLimit = Math.max(1, Math.min(200, Number(limit || 100)));
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const r = await db.query<any>(
          `SELECT * FROM retention_automation_runs WHERE organization_id = $1::uuid AND rule_id = $2 ORDER BY created_at DESC LIMIT $3`,
          [ctx.organizationId, ruleId, safeLimit]
        );
        return r.rows.map(mapRunRow);
      });
    }
    const rows = getDb()
      .prepare(`SELECT * FROM retention_automation_runs WHERE organization_id = ? AND rule_id = ? ORDER BY created_at DESC LIMIT ?`)
      .all(ctx.organizationId, ruleId, safeLimit) as any[];
    return rows.map(mapRunRow);
  },

  /**
   * Evaluates one automation rule against live workspace customer intelligence.
   * Respects `status === 'ACTIVE'` unless `allowDraftPreview` is set, enforces idempotency per
   * `(organization_id, rule_id, dedupe_key)`, and honors `REVIEW_BEFORE_SEND` vs `AUTO_SEND_ELIGIBLE`.
   */
  async evaluateAutomationRule(
    ctx: ScopeContext,
    ruleId: string,
    opts?: { maxRecipients?: number }
  ): Promise<{
    rule: AutomationRuleRecord;
    matchedCount: number;
    pendingApprovalCount: number;
    queuedCount: number;
    suppressedCount: number;
    skippedDuplicateCount: number;
    failedCount: number;
    runs: AutomationRunRecord[];
  }> {
    assertStaffContext(ctx);
    const rule = await this.getAutomation(ctx, ruleId);
    if (rule.status !== 'ACTIVE') {
      return {
        rule,
        matchedCount: 0,
        pendingApprovalCount: 0,
        queuedCount: 0,
        suppressedCount: 0,
        skippedDuplicateCount: 0,
        failedCount: 0,
        runs: [],
      };
    }

    const candidates = await resolveCandidatesForRule(ctx, rule, Math.max(1, Math.min(100, Number(opts?.maxRecipients ?? 50))));
    const enrichedMap = await loadCustomerChunkContext(
      ctx,
      candidates.map(c => ({ id: c.customerId, customer_name: c.customerName, city: c.city }))
    );

    const createdRuns: AutomationRunRecord[] = [];
    let pendingApprovalCount = 0;
    let queuedCount = 0;
    let suppressedCount = 0;
    let skippedDuplicateCount = 0;
    let failedCount = 0;
    const nowIso = new Date().toISOString();

    for (const cand of candidates) {
      const enriched = enrichedMap.get(cand.customerId);
      if (!enriched) continue;

      const prefs = await loadConsentAndPrefsForCustomer(ctx, cand.customerId);
      const eligMap = new Map<OmnichannelDeliveryChannel, { eligible: boolean; recipientAddress: string | null; reasonCode?: string; reason?: string }>();
      for (const ch of rule.channels) {
        eligMap.set(
          ch,
          evaluateSingleChannelEligibility({
            channel: ch,
            customer: enriched,
            ...prefs,
          })
        );
      }

      const selectedChannels = selectChannelsForRecipient(rule.channels, eligMap, rule.routingMode);
      const channelsToRecord: Array<{ channel: OmnichannelDeliveryChannel; eligible: boolean; recipientAddress: string | null; reason?: string }> =
        selectedChannels.length > 0
          ? selectedChannels.map(ch => ({
              channel: ch,
              eligible: true,
              recipientAddress: eligMap.get(ch)?.recipientAddress || null,
            }))
          : [
              {
                channel: rule.channels[0] || 'EMAIL',
                eligible: false,
                recipientAddress: null,
                reason: eligMap.get(rule.channels[0] || 'EMAIL')?.reason || 'Customer ineligible or missing channel consent.',
              },
            ];

      for (const item of channelsToRecord) {
        const dedupeKey = `${cand.customerId}:${item.channel}:${cand.dedupeBucket}`;

        // Idempotency check before enqueueing anything
        const alreadyExists = isPostgresEnabled()
          ? await runScopedRead(ctx, async db => {
              const r = await db.query<any>(
                `SELECT id FROM retention_automation_runs WHERE organization_id = $1::uuid AND rule_id = $2 AND dedupe_key = $3 LIMIT 1`,
                [ctx.organizationId, rule.id, dedupeKey]
              );
              return r.rows.length > 0;
            })
          : Boolean(
              getDb()
                .prepare(`SELECT id FROM retention_automation_runs WHERE organization_id = ? AND rule_id = ? AND dedupe_key = ? LIMIT 1`)
                .get(ctx.organizationId, rule.id, dedupeKey)
            );

        if (alreadyExists) {
          skippedDuplicateCount++;
          continue;
        }

        const renderedTitle = renderRetentionCampaignMessage(rule.messageTitle, {
          customerName: enriched.customerName,
          companyName: 'Your Team',
          customerCity: enriched.city,
          projectName: enriched.projectName,
          campaignName: rule.name,
        }).rendered;

        const renderedBody = renderRetentionCampaignMessage(rule.messageTemplate, {
          customerName: enriched.customerName,
          companyName: 'Your Team',
          customerCity: enriched.city,
          projectName: enriched.projectName,
          campaignName: rule.name,
        }).rendered;

        const runId = `autorun_${crypto.randomUUID()}`;
        let outcome: AutomationRunOutcome = 'SKIPPED';
        let outboxMessageId: string | null = null;
        let reason = cand.matchReason;

        if (!item.eligible || !item.recipientAddress) {
          outcome = 'SUPPRESSED';
          reason = item.reason || 'Customer is opted out or missing verified consent for this channel.';
          suppressedCount++;
        } else if (rule.approvalMode === 'REVIEW_BEFORE_SEND') {
          outcome = 'PENDING_APPROVAL';
          reason = `Awaiting staff review before sending via ${item.channel}. ${cand.matchReason}`;
          pendingApprovalCount++;
        } else {
          try {
            const dispatched = await dispatchAutomationOutbox(
              ctx,
              rule,
              {
                customerId: enriched.customerId,
                customerName: enriched.customerName,
                city: enriched.city,
                recipientAddress: item.recipientAddress,
              },
              item.channel,
              renderedTitle,
              renderedBody,
              dedupeKey
            );
            outcome = dispatched.outcome;
            outboxMessageId = dispatched.outboxMessageId;
            reason = dispatched.reason;
            if (outcome === 'QUEUED') queuedCount++;
            else if (outcome === 'SUPPRESSED') suppressedCount++;
            else if (outcome === 'FAILED') failedCount++;
          } catch (err) {
            outcome = 'FAILED';
            reason = err instanceof Error ? err.message.slice(0, 240) : 'Automation dispatch failed.';
            failedCount++;
          }
        }

        const evidencePayload = {
          ...cand.evidence,
          customerName: enriched.customerName,
          matchReason: cand.matchReason,
          recipientAddress: item.recipientAddress,
          renderedTitle,
          renderedBody,
        };

        if (isPostgresEnabled()) {
          const inserted = await runScopedWrite(ctx, async db => {
            const res = await db.query<any>(
              `INSERT INTO retention_automation_runs
               (id, organization_id, rule_id, customer_id, dedupe_key, channel, outcome, outbox_message_id, reason, evidence_json, created_at, updated_at)
               VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::timestamptz, $11::timestamptz)
               ON CONFLICT (organization_id, rule_id, dedupe_key) DO NOTHING
               RETURNING *`,
              [
                runId,
                ctx.organizationId,
                rule.id,
                cand.customerId,
                dedupeKey,
                item.channel,
                outcome,
                outboxMessageId,
                reason,
                JSON.stringify(evidencePayload),
                nowIso,
              ]
            );
            return res.rows[0] || null;
          });
          if (inserted) createdRuns.push(mapRunRow(inserted));
        } else {
          const info = getDb()
            .prepare(
              `INSERT OR IGNORE INTO retention_automation_runs
               (id, organization_id, rule_id, customer_id, dedupe_key, channel, outcome, outbox_message_id, reason, evidence_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              runId,
              ctx.organizationId,
              rule.id,
              cand.customerId,
              dedupeKey,
              item.channel,
              outcome,
              outboxMessageId,
              reason,
              JSON.stringify(evidencePayload),
              nowIso,
              nowIso
            );
          if (info.changes === 1) {
            const saved = getDb()
              .prepare(`SELECT * FROM retention_automation_runs WHERE organization_id = ? AND id = ?`)
              .get(ctx.organizationId, runId);
            if (saved) createdRuns.push(mapRunRow(saved));
          }
        }
      }
    }

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `UPDATE retention_automation_rules SET last_evaluated_at = $3::timestamptz, evaluation_claimed_at = NULL, updated_at = $3::timestamptz WHERE organization_id = $1::uuid AND id = $2`,
          [ctx.organizationId, rule.id, nowIso]
        );
      });
    } else {
      getDb()
        .prepare(`UPDATE retention_automation_rules SET last_evaluated_at = ?, evaluation_claimed_at = NULL, updated_at = ? WHERE organization_id = ? AND id = ?`)
        .run(nowIso, nowIso, ctx.organizationId, rule.id);
    }

    return {
      rule: await this.getAutomation(ctx, rule.id),
      matchedCount: candidates.length,
      pendingApprovalCount,
      queuedCount,
      suppressedCount,
      skippedDuplicateCount,
      failedCount,
      runs: createdRuns,
    };
  },

  /**
   * Approves a `PENDING_APPROVAL` run after human review, re-checking live consent and routing
   * through `universalCommEngine` so consent changes between evaluation and approval are always honored.
   */
  async approvePendingRun(ctx: ScopeContext, runId: string): Promise<AutomationRunRecord> {
    assertStaffContext(ctx);
    const runRow = isPostgresEnabled()
      ? await runScopedRead(ctx, async db => {
          const r = await db.query<any>(
            `SELECT * FROM retention_automation_runs WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
            [ctx.organizationId, runId]
          );
          return r.rows[0] || null;
        })
      : getDb()
          .prepare(`SELECT * FROM retention_automation_runs WHERE organization_id = ? AND id = ? LIMIT 1`)
          .get(ctx.organizationId, runId);

    if (!runRow) {
      throw new TenantDomainError(404, 'AUTOMATION_RUN_NOT_FOUND', 'Automation run not found in this workspace.');
    }
    const run = mapRunRow(runRow);
    if (run.outcome !== 'PENDING_APPROVAL') {
      return run;
    }

    const rule = await this.getAutomation(ctx, run.ruleId);
    if (rule.status === 'CANCELLED') {
      throw new TenantDomainError(409, 'AUTOMATION_CANCELLED', 'Cannot approve a run belonging to a cancelled automation.');
    }

    const channel = run.channel as OmnichannelDeliveryChannel;
    const enrichedMap = await loadCustomerChunkContext(ctx, [
      { id: run.customerId, customer_name: String(run.evidence.customerName || 'Customer'), city: null },
    ]);
    const enriched = enrichedMap.get(run.customerId);
    const prefs = await loadConsentAndPrefsForCustomer(ctx, run.customerId);
    const elig = enriched
      ? evaluateSingleChannelEligibility({ channel, customer: enriched, ...prefs })
      : { eligible: false, recipientAddress: null, reason: 'Customer record no longer available.' };

    const nowIso = new Date().toISOString();
    let outcome: AutomationRunOutcome = 'SUPPRESSED';
    let outboxMessageId: string | null = null;
    let reason = elig.reason || 'Customer opted out or missing verified consent at approval time.';

    if (elig.eligible && elig.recipientAddress && enriched) {
      try {
        const dispatched = await dispatchAutomationOutbox(
          ctx,
          rule,
          {
            customerId: enriched.customerId,
            customerName: enriched.customerName,
            city: enriched.city,
            recipientAddress: elig.recipientAddress,
          },
          channel,
          String(run.evidence.renderedTitle || rule.messageTitle),
          String(run.evidence.renderedBody || rule.messageTemplate),
          run.dedupeKey
        );
        outcome = dispatched.outcome;
        outboxMessageId = dispatched.outboxMessageId;
        reason = dispatched.reason;
      } catch (err) {
        outcome = 'FAILED';
        reason = err instanceof Error ? err.message.slice(0, 240) : 'Approval dispatch failed.';
      }
    }

    if (isPostgresEnabled()) {
      const updated = await runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `UPDATE retention_automation_runs
           SET outcome = $3, outbox_message_id = $4, reason = $5, updated_at = $6::timestamptz
           WHERE organization_id = $1::uuid AND id = $2
           RETURNING *`,
          [ctx.organizationId, run.id, outcome, outboxMessageId, reason, nowIso]
        );
        return res.rows[0];
      });
      return mapRunRow(updated);
    }

    getDb()
      .prepare(
        `UPDATE retention_automation_runs
         SET outcome = ?, outbox_message_id = ?, reason = ?, updated_at = ?
         WHERE organization_id = ? AND id = ?`
      )
      .run(outcome, outboxMessageId, reason, nowIso, ctx.organizationId, run.id);
    const updated = getDb()
      .prepare(`SELECT * FROM retention_automation_runs WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, run.id);
    return mapRunRow(updated);
  },

  /**
   * Background worker tick: atomically claims due `ACTIVE` rules across organizations in bounded batches.
   * - PostgreSQL: calls SECURITY DEFINER `claim_due_retention_automation_rules()` (FOR UPDATE SKIP LOCKED +
   *   5-minute stale lease recovery) so restricted NOBYPASSRLS worker roles claim safely without bypassing table RLS.
   * - SQLite: atomically sets `evaluation_claimed_at` inside a transaction before evaluating each rule.
   */
  async processActiveAutomations(limit = 10, staleSeconds = 300): Promise<number> {
    const safeLimit = Math.max(1, Math.min(50, Number(limit || 10)));
    const safeStale = Math.max(30, Math.min(3600, Number(staleSeconds || 300)));
    const nowIso = new Date().toISOString();
    const cutoffIso = new Date(Date.now() - 60_000).toISOString();
    const staleCutoffIso = new Date(Date.now() - safeStale * 1000).toISOString();
    let dueRules: Array<{ id: string; organization_id: string }> = [];

    if (isPostgresEnabled()) {
      try {
        dueRules = await withPostgresTransaction({}, async db => {
          const r = await db.query<any>(
            `SELECT id, organization_id FROM public.claim_due_retention_automation_rules($1, $2)`,
            [safeLimit, safeStale]
          );
          return r.rows;
        });
      } catch {
        return 0;
      }
    } else {
      try {
        const db = getDb();
        dueRules = db.transaction(() => {
          const rows = db
            .prepare(
              `SELECT id, organization_id FROM retention_automation_rules
               WHERE status = 'ACTIVE'
                 AND (last_evaluated_at IS NULL OR last_evaluated_at <= ?)
                 AND (evaluation_claimed_at IS NULL OR evaluation_claimed_at <= ?)
               ORDER BY COALESCE(last_evaluated_at, '1970-01-01') ASC
               LIMIT ?`
            )
            .all(cutoffIso, staleCutoffIso, safeLimit) as Array<{ id: string; organization_id: string }>;
          const upd = db.prepare(
            `UPDATE retention_automation_rules SET evaluation_claimed_at = ?, updated_at = ?
             WHERE id = ? AND status = 'ACTIVE' AND (evaluation_claimed_at IS NULL OR evaluation_claimed_at <= ?)`
          );
          const claimed: Array<{ id: string; organization_id: string }> = [];
          for (const row of rows) {
            const res = upd.run(nowIso, nowIso, row.id, staleCutoffIso);
            if (res.changes === 1) claimed.push(row);
          }
          return claimed;
        })();
      } catch {
        return 0;
      }
    }

    let evaluated = 0;
    for (const r of dueRules) {
      const workerCtx: ScopeContext = Object.freeze({
        organizationId: String(r.organization_id),
        userId: '',
        membershipId: '',
        membershipVersion: 1,
        roleKeys: Object.freeze(['SYSTEM_WORKER']),
        source: 'system' as const,
        permissions: Object.freeze(['org:read', 'projects:read', 'properties:read', 'properties:write']),
        requestId: crypto.randomUUID(),
      }) as unknown as ScopeContext;
      try {
        await this.evaluateAutomationRule(workerCtx, String(r.id), { maxRecipients: 50 });
        evaluated++;
      } catch {
        // Isolate per-rule failures so one tenant/rule never stalls other automations
      }
    }
    return evaluated;
  },
};

/**
 * Stage 3D — Explainable AI Retention Intelligence Engine
 *
 * Strictly deterministic, evidence-grounded retention intelligence built directly on
 * existing multi-tenant customer records (`customers`, `customer_purchases`, `customer_activities`,
 * `customer_followups`, `customer_reply_classifications`, `comm_outbox_messages`).
 *
 * Guarantees:
 * - Zero fabricated predictive accuracy or invented ML probabilities.
 * - Explicitly returns `INSUFFICIENT_DATA` with honest uncertainty explanations when records are sparse.
 * - Every recommendation provides all 5 required explanation dimensions:
 *   1. whatWeNoticed   2. whyItMatters   3. supportingEvidence   4. recommendedAction   5. confidence
 * - Never presents correlation as causation.
 */
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { assertStaffContext, runScopedRead, ScopeContext } from '../../repositories/types.ts';
import { daysSince } from '../retention/lifecycleAndRetentionEngine.ts';
import { TenantDomainError } from '../tenant/types.ts';

export type RiskBand = 'LOW' | 'MODERATE' | 'HIGH' | 'INSUFFICIENT_DATA';
export type ConfidenceTier = 'HIGH' | 'MODERATE' | 'LOW' | 'INSUFFICIENT_DATA';

export interface ExplainableRecommendation {
  customerId?: string;
  retentionIndicator?: string;
  recommendationType:
    | 'RESOLVE_COMPLAINT'
    | 'OVERDUE_FOLLOWUP_CALL'
    | 'REENGAGE_AT_RISK'
    | 'REPEAT_PURCHASE_OPPORTUNITY'
    | 'PERSONAL_CHECK_IN'
    | 'CAPTURE_BASELINE_DATA';
  whatWeNoticed: string;
  whyItMatters: string;
  supportingEvidence: Array<{ source: string; recordId?: string; detail: string; occurredAt?: string | null }>;
  recommendedAction: string;
  recommendedChannel?: 'PHONE' | 'PERSONAL_SPACE' | 'WEB_PUSH' | 'EMAIL' | 'WHATSAPP' | null;
  expectedBusinessRelevance?: string;
  actionStatus?: 'INSUFFICIENT_DATA' | 'LOW_CONFIDENCE' | 'REVIEW_REQUIRED' | 'ACTIONABLE';
  requiresHumanApproval?: boolean;
  confidence: ConfidenceTier;
  confidenceReason: string;
}

export interface CustomerRetentionAssessment {
  customerId: string;
  customerName: string;
  city: string | null;
  lifecycleStage: string;
  modelType: 'DETERMINISTIC_RULES_V1';
  churnRiskBand: RiskBand;
  churnRiskScore: number | null; // null when insufficient data
  engagementScore: number | null; // 0..100 or null when insufficient data
  repeatPurchaseOpportunity: boolean;
  estimatedLifetimeValue: number | null; // Sum of verified purchase amounts only; null if no recorded amounts
  inactivityDays: number | null;
  overdueFollowupCount: number;
  unansweredOutboundCount: number;
  openComplaintCount: number;
  purchaseCount: number;
  humanSummary: string;
  recommendations: ExplainableRecommendation[];
  uncertaintyNotice: string | null;
}

interface RawCustomerSignals {
  id: string;
  customerName: string;
  city: string | null;
  status: string;
  createdAt: string;
  purchases: Array<{ id: string; amount: number | null; projectName: string | null; occurredAt: string; status: string }>;
  activities: Array<{ id: string; activityType: string; title: string; occurredAt: string }>;
  followups: Array<{ id: string; title: string; status: string; dueAt: string; priority: string }>;
  replies: Array<{ id: string; intent: string; channel: string; createdAt: string; messageText: string }>;
  outboundMessages: Array<{ id: string; channel: string; status: string; createdAt: string }>;
}

/**
 * Pure deterministic evaluator so tests and runtime share identical explainable logic.
 */
export function evaluateExplainableRetention(raw: RawCustomerSignals, nowMs = Date.now()): CustomerRetentionAssessment {
  const validPurchases = raw.purchases.filter(p => String(p.status || '').toUpperCase() !== 'CANCELLED');
  const purchaseCount = validPurchases.length;
  const recordedAmounts = validPurchases.map(p => p.amount).filter((a): a is number => typeof a === 'number' && Number.isFinite(a) && a > 0);
  const estimatedLifetimeValue = recordedAmounts.length > 0 ? recordedAmounts.reduce((sum, a) => sum + a, 0) : null;

  const openFollowups = raw.followups.filter(f => ['OPEN', 'PENDING'].includes(String(f.status || '').toUpperCase()));
  const overdueFollowups = openFollowups.filter(f => {
    const ms = Date.parse(f.dueAt);
    return !Number.isNaN(ms) && ms < nowMs;
  });
  const openComplaints = raw.replies.filter(r => r.intent === 'COMPLAINT');
  const recentOutbound = raw.outboundMessages.filter(m => ['SENT', 'DELIVERED'].includes(String(m.status || '').toUpperCase()));
  const latestInboundMs = raw.replies.reduce((max, r) => Math.max(max, Date.parse(r.createdAt) || 0), 0);
  const unansweredOutbound = recentOutbound.filter(m => (Date.parse(m.createdAt) || 0) > latestInboundMs);

  // Latest genuine engagement timestamp (excludes account creation alone)
  const interactionDates = [
    ...validPurchases.map(p => p.occurredAt),
    ...raw.activities.map(a => a.occurredAt),
    ...raw.replies.map(r => r.createdAt),
  ].filter(Boolean);
  let latestInteractionIso: string | null = null;
  let latestInteractionMs = 0;
  for (const d of interactionDates) {
    const ms = Date.parse(d);
    if (!Number.isNaN(ms) && ms > latestInteractionMs) {
      latestInteractionMs = ms;
      latestInteractionIso = new Date(ms).toISOString();
    }
  }

  const inactivityDays = daysSince(latestInteractionIso, nowMs);
  const totalSignalCount = validPurchases.length + raw.activities.length + raw.followups.length + raw.replies.length + recentOutbound.length;

  // Honest insufficient-data branch (never fabricates churn/engagement scores with zero history)
  if (totalSignalCount === 0) {
    const accountAgeDays = daysSince(raw.createdAt, nowMs);
    return {
      customerId: raw.id,
      customerName: raw.customerName,
      city: raw.city,
      lifecycleStage: 'NEW_CUSTOMER',
      modelType: 'DETERMINISTIC_RULES_V1',
      churnRiskBand: 'INSUFFICIENT_DATA',
      churnRiskScore: null,
      engagementScore: null,
      repeatPurchaseOpportunity: false,
      estimatedLifetimeValue: null,
      inactivityDays: accountAgeDays,
      overdueFollowupCount: 0,
      unansweredOutboundCount: 0,
      openComplaintCount: 0,
      purchaseCount: 0,
      humanSummary: `We don't have enough interaction history for ${raw.customerName} yet to judge retention risk. Starting with a brief welcome check-in will establish baseline engagement.`,
      recommendations: [
        {
          customerId: raw.id,
          retentionIndicator: 'NO_RECORDED_HISTORY',
          recommendationType: 'CAPTURE_BASELINE_DATA',
          whatWeNoticed: `${raw.customerName} has no recorded calls, messages, follow-ups, or purchases yet.`,
          whyItMatters: 'Without recorded interactions, retention risk cannot be assessed reliably.',
          supportingEvidence: [{ source: 'CUSTOMER', recordId: raw.id, detail: `Profile created on ${raw.createdAt.slice(0, 10)} with 0 recorded activities.`, occurredAt: raw.createdAt }],
          recommendedAction: 'Reach out with an introductory check-in and log the conversation in Customer 360.',
          recommendedChannel: 'PHONE',
          expectedBusinessRelevance: 'Establishes baseline relationship context before automated outreach.',
          actionStatus: 'INSUFFICIENT_DATA',
          requiresHumanApproval: true,
          confidence: 'INSUFFICIENT_DATA',
          confidenceReason: 'Zero interactions or purchases recorded; heuristic scoring is withheld to avoid fabricated predictions.',
        },
      ],
      uncertaintyNotice: 'Insufficient interaction history — churn risk and engagement scores are intentionally omitted rather than guessed.',
    };
  }

  // Deterministic transparent scoring (rule-based heuristics, clearly disclosed)
  let riskPoints = 15;
  if (inactivityDays !== null) {
    if (inactivityDays >= 60) riskPoints += 40;
    else if (inactivityDays >= 30) riskPoints += 25;
    else if (inactivityDays >= 14) riskPoints += 10;
  }
  if (overdueFollowups.length >= 2) riskPoints += 25;
  else if (overdueFollowups.length === 1) riskPoints += 15;
  if (unansweredOutbound.length >= 2) riskPoints += 15;
  if (openComplaints.length > 0) riskPoints += 35;
  if (raw.replies.some(r => r.intent === 'NOT_INTERESTED')) riskPoints += 20;
  if (inactivityDays !== null && inactivityDays <= 7 && openComplaints.length === 0) riskPoints -= 15;

  const churnRiskScore = Math.max(5, Math.min(95, riskPoints));
  const churnRiskBand: RiskBand = churnRiskScore >= 65 ? 'HIGH' : churnRiskScore >= 40 ? 'MODERATE' : 'LOW';

  let engagement = 50;
  if (inactivityDays !== null) {
    if (inactivityDays <= 7) engagement += 30;
    else if (inactivityDays <= 21) engagement += 15;
    else if (inactivityDays >= 60) engagement -= 35;
    else if (inactivityDays >= 30) engagement -= 20;
  }
  engagement += Math.min(20, raw.replies.length * 10);
  engagement += Math.min(15, purchaseCount * 8);
  engagement -= Math.min(25, overdueFollowups.length * 10);
  const engagementScore = Math.max(5, Math.min(100, engagement));

  const lifecycleStage =
    purchaseCount >= 2
      ? inactivityDays !== null && inactivityDays >= 60
        ? 'REENGAGEMENT_OPPORTUNITY'
        : 'REPEAT_CUSTOMER'
      : purchaseCount === 1
        ? inactivityDays !== null && inactivityDays >= 60
          ? 'REENGAGEMENT_OPPORTUNITY'
          : 'PURCHASED'
        : inactivityDays !== null && inactivityDays >= 60
          ? 'INACTIVE'
          : 'ACTIVE_CUSTOMER';

  const repeatPurchaseOpportunity =
    purchaseCount >= 1 &&
    openComplaints.length === 0 &&
    !raw.replies.some(r => r.intent === 'NOT_INTERESTED') &&
    (purchaseCount >= 2 || (inactivityDays !== null && inactivityDays >= 21 && inactivityDays <= 180));

  const recommendations: ExplainableRecommendation[] = [];

  if (openComplaints.length > 0) {
    recommendations.push({
      recommendationType: 'RESOLVE_COMPLAINT',
      whatWeNoticed: `${raw.customerName} raised ${openComplaints.length} complaint/concern message(s) that need resolution.`,
      whyItMatters: 'Unresolved complaints sharply increase churn risk and make promotional messages counterproductive.',
      supportingEvidence: openComplaints.slice(0, 3).map(c => ({
        source: 'INBOUND_REPLY',
        recordId: c.id,
        detail: `${c.channel} reply: "${c.messageText.slice(0, 120)}"`,
        occurredAt: c.createdAt,
      })),
      recommendedAction: 'Pause promotional campaigns for this customer and have an account owner call to resolve the issue directly.',
      confidence: 'HIGH',
      confidenceReason: 'Based directly on verified inbound complaint messages.',
    });
  }

  if (overdueFollowups.length > 0) {
    recommendations.push({
      recommendationType: 'OVERDUE_FOLLOWUP_CALL',
      whatWeNoticed: `${raw.customerName} has ${overdueFollowups.length} overdue follow-up task(s)${unansweredOutbound.length > 0 ? ` and ${unansweredOutbound.length} unanswered outbound message(s)` : ''}.`,
      whyItMatters: 'Missed follow-ups weaken trust and allow active buyers to go cold.',
      supportingEvidence: overdueFollowups.slice(0, 3).map(f => ({
        source: 'FOLLOWUP',
        recordId: f.id,
        detail: `Overdue follow-up "${f.title}" (due ${f.dueAt.slice(0, 10)}, priority ${f.priority})`,
        occurredAt: f.dueAt,
      })),
      recommendedAction: 'Give the customer a quick personal call before sending another automated promotional message.',
      confidence: 'HIGH',
      confidenceReason: 'Directly observed from open overdue follow-up tasks in the workspace.',
    });
  }

  if (churnRiskBand === 'HIGH' && overdueFollowups.length === 0 && openComplaints.length === 0) {
    recommendations.push({
      recommendationType: 'REENGAGE_AT_RISK',
      whatWeNoticed: `${raw.customerName} has had no recorded activity for ${inactivityDays ?? 'an extended number of'} days${unansweredOutbound.length >= 2 ? ` and hasn't replied to the last ${unansweredOutbound.length} messages` : ''}.`,
      whyItMatters: 'Extended silence often precedes disengagement; a relevant personal check-in performs better than generic blasts.',
      supportingEvidence: [
        {
          source: 'ACTIVITY_HISTORY',
          detail: `Last recorded interaction: ${latestInteractionIso ? latestInteractionIso.slice(0, 10) : 'none'} (${inactivityDays ?? 'unknown'} days ago).`,
          occurredAt: latestInteractionIso,
        },
      ],
      recommendedAction: 'Review their past project interests and reach out personally with a tailored update.',
      confidence: totalSignalCount >= 3 ? 'MODERATE' : 'LOW',
      confidenceReason: 'Heuristic inactivity signal based on recorded workspace activity; silence does not prove lost intent.',
    });
  }

  if (repeatPurchaseOpportunity) {
    const latestP = validPurchases[0];
    recommendations.push({
      recommendationType: 'REPEAT_PURCHASE_OPPORTUNITY',
      whatWeNoticed: `${raw.customerName} has ${purchaseCount} completed purchase(s)${latestP?.projectName ? ` (most recently ${latestP.projectName})` : ''} with no open complaints.`,
      whyItMatters: 'Satisfied existing buyers are strong candidates for repeat investments, upgrades, or new launches.',
      supportingEvidence: validPurchases.slice(0, 3).map(p => ({
        source: 'PURCHASE',
        recordId: p.id,
        detail: `Recorded purchase${p.projectName ? ` in ${p.projectName}` : ''}${p.amount ? ` (INR ${p.amount.toLocaleString('en-IN')})` : ''} on ${p.occurredAt.slice(0, 10)}`,
        occurredAt: p.occurredAt,
      })),
      recommendedAction: 'Share a personalized relationship update highlighting relevant new launches or referral benefits.',
      confidence: purchaseCount >= 2 ? 'HIGH' : 'MODERATE',
      confidenceReason: 'Supported by verified prior purchase history; interest in a repeat purchase should be confirmed directly.',
    });
  }

  if (recommendations.length === 0) {
    recommendations.push({
      recommendationType: 'PERSONAL_CHECK_IN',
      whatWeNoticed: `${raw.customerName}'s relationship looks steady, with recent activity ${inactivityDays !== null ? `${inactivityDays} day(s) ago` : 'on record'}.`,
      whyItMatters: 'Light, helpful check-ins maintain trust without over-messaging.',
      supportingEvidence: [{ source: 'ACTIVITY_HISTORY', detail: `${raw.activities.length} activity record(s), ${purchaseCount} purchase(s).`, occurredAt: latestInteractionIso }],
      recommendedAction: 'Keep their Relationship Space updated when relevant milestones occur.',
      confidence: 'MODERATE',
      confidenceReason: 'Based on recent recorded interactions and absence of overdue issues.',
    });
  }

  // Human-like summary (ordinary language first, zero raw jargon)
  const summaryBits: string[] = [];
  if (openComplaints.length > 0) {
    summaryBits.push(`${raw.customerName} has an unresolved concern that should be addressed first.`);
  } else if (overdueFollowups.length > 0) {
    summaryBits.push(
      `${raw.customerName} has ${overdueFollowups.length} overdue follow-up${overdueFollowups.length > 1 ? 's' : ''}${inactivityDays !== null && inactivityDays >= 14 ? ` and hasn't had any recorded activity for ${inactivityDays} days` : ''}.`
    );
  } else if (inactivityDays !== null && inactivityDays >= 30) {
    summaryBits.push(
      `${raw.customerName} has been quiet for ${inactivityDays} days${unansweredOutbound.length >= 2 ? ` after ${unansweredOutbound.length} recent messages` : ''}.`
    );
  } else if (repeatPurchaseOpportunity) {
    summaryBits.push(`${raw.customerName} is an existing buyer (${purchaseCount} purchase${purchaseCount > 1 ? 's' : ''}) who looks like a good fit for a personalized follow-up.`);
  } else {
    summaryBits.push(`${raw.customerName} is actively engaged with no urgent blockers right now.`);
  }
  summaryBits.push(recommendations[0].recommendedAction);

  // Enrich every recommendation with consistent structured Stage 3D metadata
  const enrichedRecommendations: ExplainableRecommendation[] = recommendations.map(rec => ({
    ...rec,
    customerId: rec.customerId || raw.id,
    retentionIndicator: rec.retentionIndicator || rec.recommendationType,
    recommendedChannel:
      rec.recommendedChannel ??
      (rec.recommendationType === 'RESOLVE_COMPLAINT' || rec.recommendationType === 'OVERDUE_FOLLOWUP_CALL'
        ? 'PHONE'
        : 'PERSONAL_SPACE'),
    expectedBusinessRelevance:
      rec.expectedBusinessRelevance ||
      (rec.recommendationType === 'RESOLVE_COMPLAINT'
        ? 'High — resolving open issues directly protects customer retention and reputation.'
        : rec.recommendationType === 'REPEAT_PURCHASE_OPPORTUNITY'
          ? 'High — existing buyers with healthy engagement represent lower-cost repeat revenue potential.'
          : 'Moderate — timely relationship follow-up reduces preventable drop-off.'),
    actionStatus:
      rec.actionStatus ||
      (rec.confidence === 'INSUFFICIENT_DATA'
        ? 'INSUFFICIENT_DATA'
        : rec.confidence === 'LOW'
          ? 'LOW_CONFIDENCE'
          : rec.recommendationType === 'RESOLVE_COMPLAINT'
            ? 'REVIEW_REQUIRED'
            : 'ACTIONABLE'),
    requiresHumanApproval: rec.requiresHumanApproval ?? true,
  }));

  return {
    customerId: raw.id,
    customerName: raw.customerName,
    city: raw.city,
    lifecycleStage,
    modelType: 'DETERMINISTIC_RULES_V1',
    churnRiskBand,
    churnRiskScore,
    engagementScore,
    repeatPurchaseOpportunity,
    estimatedLifetimeValue,
    inactivityDays,
    overdueFollowupCount: overdueFollowups.length,
    unansweredOutboundCount: unansweredOutbound.length,
    openComplaintCount: openComplaints.length,
    purchaseCount,
    humanSummary: summaryBits.join(' '),
    recommendations: enrichedRecommendations,
    uncertaintyNotice:
      totalSignalCount < 3
        ? 'Limited interaction history available; risk estimates are rule-based heuristics and should be confirmed by your team.'
        : null,
  };
}

async function loadWorkspaceCustomerSignals(
  ctx: ScopeContext,
  opts: { customerId?: string | null; limit?: number } = {}
): Promise<RawCustomerSignals[]> {
  const limit = Math.max(1, Math.min(200, opts.limit || 100));
  let customers: Array<{ id: string; customer_name: string; city: string | null; customer_status: string; created_at: string }> = [];
  let purchases: any[] = [];
  let activities: any[] = [];
  let followups: any[] = [];
  let replies: any[] = [];
  let outbox: any[] = [];

  if (isPostgresEnabled()) {
    await runScopedRead(ctx, async pg => {
      const cRes = opts.customerId
        ? await pg.query<any>(
            `SELECT id, customer_name, city, COALESCE(customer_status, 'ACTIVE') AS customer_status, created_at
             FROM customers WHERE organization_id = $1::uuid AND id = $2 AND COALESCE(customer_status,'ACTIVE') NOT IN ('MERGED','DELETED') AND deleted_at IS NULL`,
            [ctx.organizationId, opts.customerId]
          )
        : await pg.query<any>(
            `SELECT id, customer_name, city, COALESCE(customer_status, 'ACTIVE') AS customer_status, created_at
             FROM customers WHERE organization_id = $1::uuid AND COALESCE(customer_status,'ACTIVE') NOT IN ('MERGED','DELETED') AND deleted_at IS NULL
             ORDER BY updated_at DESC LIMIT $2`,
            [ctx.organizationId, limit]
          );
      customers = cRes.rows;
      const ids = customers.map(c => c.id);
      if (ids.length === 0) return;

      const [pRes, aRes, fRes, oRes] = await Promise.all([
        pg.query<any>(
          `SELECT id, customer_id, amount, project_name_raw, COALESCE(purchase_date::timestamptz, created_at) AS occurred_at, COALESCE(transaction_status, 'RECORDED') AS transaction_status
           FROM customer_purchases WHERE organization_id = $1::uuid AND customer_id = ANY($2::text[]) ORDER BY occurred_at DESC`,
          [ctx.organizationId, ids]
        ),
        pg.query<any>(
          `SELECT id, customer_id, activity_type, title, COALESCE(occurred_at, created_at) AS occurred_at
           FROM customer_activities WHERE organization_id = $1::uuid AND customer_id = ANY($2::text[]) ORDER BY occurred_at DESC LIMIT 1000`,
          [ctx.organizationId, ids]
        ),
        pg.query<any>(
          `SELECT id, customer_id, title, status, due_at, COALESCE(category, 'General Follow-up') AS category
           FROM customer_followups WHERE organization_id = $1::uuid AND customer_id = ANY($2::text[])`,
          [ctx.organizationId, ids]
        ),
        pg.query<any>(
          `SELECT id, customer_id, channel, status, created_at
           FROM comm_outbox_messages WHERE organization_id = $1::uuid AND customer_id = ANY($2::text[]) ORDER BY created_at DESC LIMIT 1000`,
          [ctx.organizationId, ids]
        ),
      ]);
      purchases = pRes.rows;
      activities = aRes.rows;
      followups = fRes.rows;
      outbox = oRes.rows;

      try {
        await pg.query(`SAVEPOINT sp_crc_read`);
        const rRes = await pg.query<any>(
          `SELECT id, customer_id, intent, channel, message_text, created_at
           FROM customer_reply_classifications WHERE organization_id = $1::uuid AND customer_id = ANY($2::text[]) ORDER BY created_at DESC`,
          [ctx.organizationId, ids]
        );
        replies = rRes.rows;
        await pg.query(`RELEASE SAVEPOINT sp_crc_read`);
      } catch {
        try { await pg.query(`ROLLBACK TO SAVEPOINT sp_crc_read`); } catch {}
      }
    });
  } else {
    const db = getDb();
    customers = opts.customerId
      ? (db
          .prepare(
            `SELECT id, customer_name, city, COALESCE(customer_status, 'ACTIVE') AS customer_status, created_at
             FROM customers WHERE organization_id = ? AND id = ? AND COALESCE(customer_status,'ACTIVE') NOT IN ('MERGED','DELETED') AND deleted_at IS NULL`
          )
          .all(ctx.organizationId, opts.customerId) as any[])
      : (db
          .prepare(
            `SELECT id, customer_name, city, COALESCE(customer_status, 'ACTIVE') AS customer_status, created_at
             FROM customers WHERE organization_id = ? AND COALESCE(customer_status,'ACTIVE') NOT IN ('MERGED','DELETED') AND deleted_at IS NULL
             ORDER BY updated_at DESC LIMIT ?`
          )
          .all(ctx.organizationId, limit) as any[]);
    const ids = customers.map(c => c.id);
    if (ids.length > 0) {
      const ph = ids.map(() => '?').join(',');
      purchases = db
        .prepare(
          `SELECT id, customer_id, amount, project_name_raw, COALESCE(purchase_date, created_at) AS occurred_at, COALESCE(transaction_status, 'RECORDED') AS transaction_status
           FROM customer_purchases WHERE organization_id = ? AND customer_id IN (${ph}) ORDER BY occurred_at DESC`
        )
        .all(ctx.organizationId, ...ids) as any[];
      activities = db
        .prepare(
          `SELECT id, customer_id, activity_type, title, COALESCE(occurred_at, created_at) AS occurred_at
           FROM customer_activities WHERE organization_id = ? AND customer_id IN (${ph}) ORDER BY occurred_at DESC LIMIT 1000`
        )
        .all(ctx.organizationId, ...ids) as any[];
      followups = db
        .prepare(
          `SELECT id, customer_id, title, status, due_at, COALESCE(category, 'General Follow-up') AS category
           FROM customer_followups WHERE organization_id = ? AND customer_id IN (${ph})`
        )
        .all(ctx.organizationId, ...ids) as any[];
      outbox = db
        .prepare(
          `SELECT id, customer_id, channel, status, created_at
           FROM comm_outbox_messages WHERE organization_id = ? AND customer_id IN (${ph}) ORDER BY created_at DESC LIMIT 1000`
        )
        .all(ctx.organizationId, ...ids) as any[];
      try {
        replies = db
          .prepare(
            `SELECT id, customer_id, intent, channel, message_text, created_at
             FROM customer_reply_classifications WHERE organization_id = ? AND customer_id IN (${ph}) ORDER BY created_at DESC`
          )
          .all(ctx.organizationId, ...ids) as any[];
      } catch {
        replies = [];
      }
    }
  }

  const byCust = new Map<string, RawCustomerSignals>();
  for (const c of customers) {
    byCust.set(String(c.id), {
      id: String(c.id),
      customerName: String(c.customer_name),
      city: c.city ?? null,
      status: String(c.customer_status || 'ACTIVE'),
      createdAt: String(c.created_at),
      purchases: [],
      activities: [],
      followups: [],
      replies: [],
      outboundMessages: [],
    });
  }
  for (const p of purchases) {
    byCust.get(String(p.customer_id))?.purchases.push({
      id: String(p.id),
      amount: p.amount !== null && p.amount !== undefined ? Number(p.amount) : null,
      projectName: p.project_name_raw ?? null,
      occurredAt: String(p.occurred_at),
      status: String(p.transaction_status || 'RECORDED'),
    });
  }
  for (const a of activities) {
    byCust.get(String(a.customer_id))?.activities.push({
      id: String(a.id),
      activityType: String(a.activity_type || 'ACTIVITY'),
      title: String(a.title || ''),
      occurredAt: String(a.occurred_at),
    });
  }
  for (const f of followups) {
    byCust.get(String(f.customer_id))?.followups.push({
      id: String(f.id),
      title: String(f.title || 'Follow-up'),
      status: String(f.status || 'OPEN'),
      dueAt: String(f.due_at),
      priority: String(f.priority || 'MEDIUM'),
    });
  }
  for (const r of replies) {
    byCust.get(String(r.customer_id))?.replies.push({
      id: String(r.id),
      intent: String(r.intent || 'UNCERTAIN'),
      channel: String(r.channel || 'PORTAL'),
      createdAt: String(r.created_at),
      messageText: String(r.message_text || ''),
    });
  }
  for (const o of outbox) {
    byCust.get(String(o.customer_id))?.outboundMessages.push({
      id: String(o.id),
      channel: String(o.channel || 'EMAIL'),
      status: String(o.status || 'PENDING'),
      createdAt: String(o.created_at),
    });
  }
  return Array.from(byCust.values());
}

export const explainableRetentionEngine = {
  evaluateExplainableRetention,

  async assessCustomer(ctx: ScopeContext, customerId: string): Promise<CustomerRetentionAssessment> {
    assertStaffContext(ctx);
    const list = await loadWorkspaceCustomerSignals(ctx, { customerId, limit: 1 });
    if (list.length === 0) {
      throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in this organization.');
    }
    return evaluateExplainableRetention(list[0]);
  },

  async assessWorkspace(ctx: ScopeContext, opts: { limit?: number } = {}) {
    assertStaffContext(ctx);
    const signals = await loadWorkspaceCustomerSignals(ctx, { limit: opts.limit || 100 });
    const assessments = signals.map(s => evaluateExplainableRetention(s));

    const needsAttention = assessments
      .filter(a => a.openComplaintCount > 0 || a.overdueFollowupCount > 0 || a.churnRiskBand === 'HIGH')
      .sort((a, b) => (b.openComplaintCount * 100 + b.overdueFollowupCount * 50 + (b.churnRiskScore || 0)) - (a.openComplaintCount * 100 + a.overdueFollowupCount * 50 + (a.churnRiskScore || 0)));

    const repeatOpportunities = assessments
      .filter(a => a.repeatPurchaseOpportunity)
      .sort((a, b) => (b.estimatedLifetimeValue || 0) - (a.estimatedLifetimeValue || 0));

    const stoppedResponding = assessments.filter(
      a => a.unansweredOutboundCount >= 1 || (a.inactivityDays !== null && a.inactivityDays >= 30 && a.churnRiskBand !== 'INSUFFICIENT_DATA')
    );

    const unresolvedIssues = assessments.filter(a => a.openComplaintCount > 0 || a.overdueFollowupCount > 0);
    const insufficientDataCount = assessments.filter(a => a.churnRiskBand === 'INSUFFICIENT_DATA').length;

    return {
      totalEvaluated: assessments.length,
      modelType: 'DETERMINISTIC_RULES_V1' as const,
      summary: {
        highRiskCount: assessments.filter(a => a.churnRiskBand === 'HIGH').length,
        moderateRiskCount: assessments.filter(a => a.churnRiskBand === 'MODERATE').length,
        lowRiskCount: assessments.filter(a => a.churnRiskBand === 'LOW').length,
        insufficientDataCount,
        needsAttentionCount: needsAttention.length,
        repeatPurchaseOpportunityCount: repeatOpportunities.length,
        stoppedRespondingCount: stoppedResponding.length,
        unresolvedIssuesCount: unresolvedIssues.length,
      },
      needsAttention: needsAttention.slice(0, 20),
      repeatOpportunities: repeatOpportunities.slice(0, 20),
      stoppedResponding: stoppedResponding.slice(0, 20),
      unresolvedIssues: unresolvedIssues.slice(0, 20),
      assessments,
      methodologyDisclaimer:
        'Evaluated using transparent deterministic rules on verified workspace records (not an unverified black-box ML model). Correlation with inactivity or past purchases does not guarantee future behaviour.',
    };
  },
};

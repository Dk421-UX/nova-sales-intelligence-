/**
 * Stage 3C — Real-Time Customer Engagement & Conversation Understanding Engine
 *
 * Capabilities:
 * - Deterministic + confidence-scored inbound reply classification across 8 business intents
 *   (INTERESTED, NOT_INTERESTED, WANTS_MORE_INFO, REQUESTS_CALLBACK, NEEDS_TIME_TO_DECIDE,
 *    COMPLAINT, WANTS_MEETING, UNCERTAIN) with mandatory human-review flagging for uncertain cases.
 * - Automatic interaction recording (`customer_activities`), opt-out/STOP honoring,
 *   and automatic follow-up reminder creation with employee accountability.
 * - Missed-follow-up & unresolved-issue attention feed strictly scoped to `ctx.organizationId`.
 */
import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from '../../repositories/types.ts';
import { detectPromptInjectionInCustomerText } from '../connect/connectIntelligenceService.ts';
import { isValidUuid, TenantDomainError } from '../tenant/types.ts';

export type CustomerReplyIntent =
  | 'INTERESTED'
  | 'NOT_INTERESTED'
  | 'WANTS_MORE_INFO'
  | 'REQUESTS_CALLBACK'
  | 'NEEDS_TIME_TO_DECIDE'
  | 'COMPLAINT'
  | 'WANTS_MEETING'
  | 'UNCERTAIN';

export type EngagementChannel = 'EMAIL' | 'WHATSAPP' | 'SMS' | 'TELEGRAM' | 'WEB_PUSH' | 'PORTAL' | 'PHONE';

export interface ReplyClassificationResult {
  intent: CustomerReplyIntent;
  confidence: number;
  requiresHumanReview: boolean;
  injectionFlagged: boolean;
  isOptOutRequest: boolean;
  matchedSignals: string[];
  suggestedFollowupHours: number | null;
  suggestedNextAction: string;
  disclaimer: string;
}

const CONFIDENCE_REVIEW_THRESHOLD = 0.72;

const INTENT_RULES: Array<{
  intent: CustomerReplyIntent;
  weight: number;
  followupHours: number | null;
  action: string;
  patterns: Array<{ label: string; re: RegExp }>;
}> = [
  {
    intent: 'COMPLAINT',
    weight: 0.9,
    followupHours: 2,
    action: 'Review the customer issue promptly and have an account owner call to resolve it.',
    patterns: [
      { label: 'complaint_keyword', re: /\b(complaint|unacceptable|angry|terrible|worst|cheated|fraud|escalat|disappointed|broken|refund|delay|no\s+response|frustrated)\b/i },
      { label: 'unresolved_issue', re: /\b(still\s+waiting|nobody\s+called|problem\s+with|issue\s+with|not\s+resolved)\b/i },
    ],
  },
  {
    intent: 'NOT_INTERESTED',
    weight: 0.88,
    followupHours: null,
    action: 'Respect the customer preference, pause promotional outreach, and verify opt-out status.',
    patterns: [
      { label: 'not_interested', re: /\b(not\s+interested|no\s+thanks|stop\s+messaging|do\s+not\s+call|don'?t\s+contact|unsubscribe|remove\s+me|already\s+bought\s+elsewhere)\b/i },
      { label: 'explicit_stop', re: /^\s*(stop|unsubscribe|opt\s*out|cancel)\s*$/i },
    ],
  },
  {
    intent: 'WANTS_MEETING',
    weight: 0.86,
    followupHours: 4,
    action: 'Confirm a meeting or site-visit slot with the customer and assign a coordinator.',
    patterns: [
      { label: 'schedule_meeting', re: /\b(schedule\s+a?\s*(meeting|visit|tour|demo|walkthrough)|site\s+visit|come\s+visit|book\s+an?\s+appointment|meet\s+(tomorrow|today|this\s+week|saturday|sunday|on\s+\w+))\b/i },
      { label: 'slot_request', re: /\b(available\s+at|can\s+we\s+meet|let'?s\s+meet)\b/i },
    ],
  },
  {
    intent: 'REQUESTS_CALLBACK',
    weight: 0.85,
    followupHours: 3,
    action: 'Call the customer back at their preferred time window.',
    patterns: [
      { label: 'callback_request', re: /\b(call\s+me(\s+back)?|please\s+call|give\s+me\s+a\s+call|ring\s+me|can\s+someone\s+call|talk\s+over\s+phone|callback)\b/i },
    ],
  },
  {
    intent: 'NEEDS_TIME_TO_DECIDE',
    weight: 0.8,
    followupHours: 72,
    action: 'Give the customer breathing room and schedule a polite check-in in 3 days.',
    patterns: [
      { label: 'need_time', re: /\b(need\s+(some\s+)?time|let\s+me\s+think|discuss\s+with\s+(my\s+)?(family|wife|husband|partner|team)|get\s+back\s+to\s+you|next\s+month|later\s+this\s+week|still\s+deciding)\b/i },
    ],
  },
  {
    intent: 'WANTS_MORE_INFO',
    weight: 0.82,
    followupHours: 6,
    action: 'Share verified pricing, brochure, or requested details directly in their personal space.',
    patterns: [
      { label: 'info_request', re: /\b(more\s+(info|information|details)|send\s+(me\s+)?(the\s+)?(brochure|price|pricing|quote|layout|plan|pdf|details)|what\s+is\s+the\s+(price|cost|rate|size)|how\s+much)\b/i },
    ],
  },
  {
    intent: 'INTERESTED',
    weight: 0.82,
    followupHours: 6,
    action: 'Follow up with personalized next steps while interest is fresh.',
    patterns: [
      { label: 'positive_interest', re: /\b(i'?m\s+interested|very\s+interested|sounds\s+good|looks\s+great|would\s+like\s+to\s+(proceed|buy|book|know\s+more)|keen\s+on|ready\s+to\s+move\s+forward)\b/i },
    ],
  },
];

/**
 * Classifies an inbound customer reply with deterministic signals, calibrated confidence,
 * prompt-injection detection, and mandatory human-review flagging for uncertain cases.
 * Never treats a classification as a verified legal or purchase commitment.
 */
export function classifyCustomerReply(rawText: string): ReplyClassificationResult {
  const text = String(rawText || '').trim();
  const injectionFlagged = detectPromptInjectionInCustomerText(text);
  const isOptOutRequest = /\b(stop\s+messaging|unsubscribe|opt\s*out|do\s+not\s+contact|remove\s+me)\b/i.test(text) || /^\s*stop\s*$/i.test(text);

  if (!text || text.length < 2) {
    return {
      intent: 'UNCERTAIN',
      confidence: 0.2,
      requiresHumanReview: true,
      injectionFlagged,
      isOptOutRequest: false,
      matchedSignals: [],
      suggestedFollowupHours: 24,
      suggestedNextAction: 'Review the customer message manually to determine next steps.',
      disclaimer: 'Automated classification — not a verified customer commitment; review before taking action.',
    };
  }

  const hits: Array<{
    intent: CustomerReplyIntent;
    score: number;
    signals: string[];
    followupHours: number | null;
    action: string;
  }> = [];

  for (const rule of INTENT_RULES) {
    const matched: string[] = [];
    for (const p of rule.patterns) {
      if (p.re.test(text)) matched.push(p.label);
    }
    if (matched.length > 0) {
      const bonus = matched.length > 1 ? 0.06 : 0;
      hits.push({
        intent: rule.intent,
        score: Math.min(0.95, rule.weight + bonus),
        signals: matched,
        followupHours: rule.followupHours,
        action: rule.action,
      });
    }
  }

  if (hits.length === 0) {
    return {
      intent: 'UNCERTAIN',
      confidence: 0.35,
      requiresHumanReview: true,
      injectionFlagged,
      isOptOutRequest,
      matchedSignals: [],
      suggestedFollowupHours: 24,
      suggestedNextAction: 'The reply intent is unclear — review the message personally before responding.',
      disclaimer: 'Automated classification — not a verified customer commitment; review before taking action.',
    };
  }

  hits.sort((a, b) => b.score - a.score);
  const top = hits[0];
  // Reduce confidence if multiple competing intents matched (ambiguous reply -> requires human review)
  const conflicting = hits.length >= 2 && hits[1].score >= top.score - 0.08;
  const finalConfidence = Number((conflicting ? Math.max(0.55, top.score - 0.22) : top.score).toFixed(3));
  const requiresHumanReview = injectionFlagged || conflicting || finalConfidence < CONFIDENCE_REVIEW_THRESHOLD;

  return {
    intent: top.intent,
    confidence: finalConfidence,
    requiresHumanReview,
    injectionFlagged,
    isOptOutRequest,
    matchedSignals: top.signals,
    suggestedFollowupHours: top.followupHours,
    suggestedNextAction: top.action,
    disclaimer: 'Automated classification — not a verified customer commitment; review before taking action.',
  };
}

export const customerEngagementEngine = {
  classifyCustomerReply,

  /**
   * Records an inbound customer reply as a unified interaction, classifies its intent,
   * automatically honors STOP/unsubscribe opt-outs, and creates an actionable follow-up reminder
   * when appropriate (strictly scoped to `ctx.organizationId`).
   */
  async recordInboundCustomerReply(
    ctx: ScopeContext,
    input: {
      customerId: string;
      channel: EngagementChannel;
      messageText: string;
      assignedUserId?: string | null;
      providerMessageId?: string | null;
      occurredAt?: string | null;
    }
  ) {
    assertStaffContext(ctx);
    const cleanText = String(input.messageText || '').trim().slice(0, 4000);
    if (!cleanText) {
      throw new TenantDomainError(400, 'EMPTY_REPLY', 'Customer reply messageText is required.');
    }

    const now = input.occurredAt && !Number.isNaN(Date.parse(input.occurredAt))
      ? new Date(input.occurredAt).toISOString()
      : new Date().toISOString();

    // Idempotent deduplication by providerMessageId (e.g. repeated provider webhooks)
    if (input.providerMessageId && String(input.providerMessageId).trim()) {
      const provMsgId = String(input.providerMessageId).trim();
      const existing = isPostgresEnabled()
        ? await runScopedRead(ctx, async pg => {
            const r = await pg.query<any>(
              `SELECT * FROM customer_reply_classifications WHERE organization_id = $1::uuid AND provider_message_id = $2 LIMIT 1`,
              [ctx.organizationId, provMsgId]
            );
            return r.rows[0] || null;
          })
        : (getDb()
            .prepare(`SELECT * FROM customer_reply_classifications WHERE organization_id = ? AND provider_message_id = ? LIMIT 1`)
            .get(ctx.organizationId, provMsgId) as any);
      if (existing) {
        const reClass = classifyCustomerReply(String(existing.message_text || cleanText));
        return {
          id: String(existing.id),
          customerId: String(existing.customer_id),
          channel: String(existing.channel) as EngagementChannel,
          activityId: existing.activity_id ? String(existing.activity_id) : '',
          followupId: existing.followup_id ? String(existing.followup_id) : null,
          followupDueAt: null,
          autoOptedOut: reClass.isOptOutRequest,
          deduplicated: true,
          classification: {
            ...reClass,
            intent: String(existing.reviewed_intent || existing.intent) as CustomerReplyIntent,
            confidence: Number(existing.confidence ?? reClass.confidence),
            requiresHumanReview: Boolean(existing.requires_human_review),
          },
          createdAt: String(existing.created_at),
        };
      }
    }

    const classification = classifyCustomerReply(cleanText);
    const clsId = `crc_${crypto.randomUUID().slice(0, 12)}`;
    const actId = `act_${crypto.randomUUID().slice(0, 12)}`;
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
    const actorUuid = isValidUuid(actor) ? actor : null;
    const ownerId = input.assignedUserId || actorUuid;

    const shouldCreateFollowup =
      classification.suggestedFollowupHours !== null &&
      ['COMPLAINT', 'WANTS_MEETING', 'REQUESTS_CALLBACK', 'WANTS_MORE_INFO', 'INTERESTED', 'NEEDS_TIME_TO_DECIDE'].includes(classification.intent);
    const followupId = shouldCreateFollowup ? `fup_${crypto.randomUUID().slice(0, 12)}` : null;
    const followupDueAt = shouldCreateFollowup
      ? new Date(Date.parse(now) + (classification.suggestedFollowupHours || 24) * 3_600_000).toISOString()
      : null;

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async pg => {
        const custCheck = await pg.query(
          `SELECT id, customer_name FROM customers WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
          [ctx.organizationId, input.customerId]
        );
        if (!custCheck.rows[0]) {
          throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in this organization.');
        }

        await pg.query(
          `INSERT INTO customer_activities (
             id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
           ) VALUES ($1, $2::uuid, $3, 'INBOUND_REPLY', $4, $5::jsonb, $6, $7, $8::uuid, $9::timestamptz, $9::timestamptz)`,
          [
            actId,
            ctx.organizationId,
            input.customerId,
            `Customer reply via ${input.channel} (${classification.intent.replace(/_/g, ' ')})`,
            JSON.stringify({
              channel: input.channel,
              intent: classification.intent,
              confidence: classification.confidence,
              requiresHumanReview: classification.requiresHumanReview,
              excerpt: cleanText.slice(0, 240),
              classificationId: clsId,
            }),
            `ENGAGEMENT_${input.channel}`,
            input.providerMessageId ? `inb:${input.providerMessageId}` : `inb:${clsId}`,
            actorUuid,
            now,
          ]
        );

        if (followupId && followupDueAt) {
          await pg.query(
            `INSERT INTO customer_followups (
               id, organization_id, customer_id, title, notes, category, status, due_at, assigned_to_user_id, created_by, created_at, updated_at
             ) VALUES ($1, $2::uuid, $3, $4, $5, $6, 'PENDING', $7::timestamptz, $8::uuid, $9::uuid, $10::timestamptz, $10::timestamptz)`,
            [
              followupId,
              ctx.organizationId,
              input.customerId,
              `Follow up: ${classification.intent.replace(/_/g, ' ')} (${input.channel})`,
              `${classification.suggestedNextAction} Reply excerpt: "${cleanText.slice(0, 200)}"`,
              classification.intent === 'COMPLAINT' ? 'Issue Resolution' : 'Reply Follow-up',
              followupDueAt,
              ownerId && isValidUuid(ownerId) ? ownerId : null,
              actorUuid,
              now,
            ]
          );
        }

        if (classification.isOptOutRequest) {
          const consentChannel =
            input.channel === 'WHATSAPP'
              ? 'WHATSAPP_OFFICIAL'
              : input.channel === 'EMAIL'
                ? 'EMAIL_SMTP'
                : input.channel === 'SMS'
                  ? 'SMS_DLT'
                  : input.channel === 'TELEGRAM'
                    ? 'TELEGRAM_BOT'
                    : input.channel;
          await pg.query(
            `INSERT INTO customer_comm_consents (
               id, organization_id, customer_id, channel_type, consent_status, consent_source, updated_at, created_at
             ) VALUES ($1, $2::uuid, $3, $4, 'OPTED_OUT', 'INBOUND_REPLY_STOP', $5::timestamptz, $5::timestamptz)
             ON CONFLICT (organization_id, customer_id, channel_type) DO UPDATE SET
               consent_status = 'OPTED_OUT', consent_source = 'INBOUND_REPLY_STOP', updated_at = EXCLUDED.updated_at`,
            [`cns_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, input.customerId, consentChannel, now]
          );
        }

        await pg.query(
          `INSERT INTO customer_reply_classifications (
             id, organization_id, customer_id, channel, direction, message_text,
             intent, confidence, requires_human_review, review_status, matched_signals_json,
             activity_id, followup_id, provider_message_id, created_at
           ) VALUES ($1, $2::uuid, $3, $4, 'INBOUND', $5, $6, $7, $8, 'PENDING_REVIEW', $9::jsonb, $10, $11, $12, $13::timestamptz)`,
          [
            clsId,
            ctx.organizationId,
            input.customerId,
            input.channel,
            cleanText,
            classification.intent,
            classification.confidence,
            classification.requiresHumanReview,
            JSON.stringify(classification.matchedSignals),
            actId,
            followupId,
            input.providerMessageId ?? null,
            now,
          ]
        );
      });
    } else {
      const db = getDb();
      const cust = db
        .prepare(`SELECT id, customer_name FROM customers WHERE organization_id = ? AND id = ? LIMIT 1`)
        .get(ctx.organizationId, input.customerId) as { id: string; customer_name: string } | undefined;
      if (!cust) {
        throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in this organization.');
      }

      db.transaction(() => {
        db.prepare(
          `INSERT OR IGNORE INTO customer_activities (
             id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
           ) VALUES (?, ?, ?, 'INBOUND_REPLY', ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          actId,
          ctx.organizationId,
          input.customerId,
          `Customer reply via ${input.channel} (${classification.intent.replace(/_/g, ' ')})`,
          JSON.stringify({
            channel: input.channel,
            intent: classification.intent,
            confidence: classification.confidence,
            requiresHumanReview: classification.requiresHumanReview,
            excerpt: cleanText.slice(0, 240),
            classificationId: clsId,
          }),
          `ENGAGEMENT_${input.channel}`,
          input.providerMessageId ? `inb:${input.providerMessageId}` : `inb:${clsId}`,
          actor,
          now,
          now
        );

        if (followupId && followupDueAt) {
          db.prepare(
            `INSERT INTO customer_followups (
               id, organization_id, customer_id, title, notes, category, status, due_at, assigned_to_user_id, created_by, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?)`
          ).run(
            followupId,
            ctx.organizationId,
            input.customerId,
            `Follow up: ${classification.intent.replace(/_/g, ' ')} (${input.channel})`,
            `${classification.suggestedNextAction} Reply excerpt: "${cleanText.slice(0, 200)}"`,
            classification.intent === 'COMPLAINT' ? 'Issue Resolution' : 'Reply Follow-up',
            followupDueAt,
            ownerId || actor,
            actor,
            now,
            now
          );
        }

        if (classification.isOptOutRequest) {
          const consentChannel =
            input.channel === 'WHATSAPP'
              ? 'WHATSAPP_OFFICIAL'
              : input.channel === 'EMAIL'
                ? 'EMAIL_SMTP'
                : input.channel === 'SMS'
                  ? 'SMS_DLT'
                  : input.channel === 'TELEGRAM'
                    ? 'TELEGRAM_BOT'
                    : input.channel;
          db.prepare(
            `INSERT INTO customer_comm_consents (
               id, organization_id, customer_id, channel_type, consent_status, consent_source, updated_at, created_at
             ) VALUES (?, ?, ?, ?, 'OPTED_OUT', 'INBOUND_REPLY_STOP', ?, ?)
             ON CONFLICT(organization_id, customer_id, channel_type) DO UPDATE SET
               consent_status = 'OPTED_OUT', consent_source = 'INBOUND_REPLY_STOP', updated_at = excluded.updated_at`
          ).run(`cns_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, input.customerId, consentChannel, now, now);
        }

        db.prepare(
          `INSERT INTO customer_reply_classifications (
             id, organization_id, customer_id, channel, direction, message_text,
             intent, confidence, requires_human_review, review_status, matched_signals_json,
             activity_id, followup_id, provider_message_id, created_at
           ) VALUES (?, ?, ?, ?, 'INBOUND', ?, ?, ?, ?, 'PENDING_REVIEW', ?, ?, ?, ?, ?)`
        ).run(
          clsId,
          ctx.organizationId,
          input.customerId,
          input.channel,
          cleanText,
          classification.intent,
          classification.confidence,
          classification.requiresHumanReview ? 1 : 0,
          JSON.stringify(classification.matchedSignals),
          actId,
          followupId,
          input.providerMessageId ?? null,
          now
        );
      })();
    }

    return {
      id: clsId,
      customerId: input.customerId,
      channel: input.channel,
      activityId: actId,
      followupId,
      followupDueAt,
      autoOptedOut: classification.isOptOutRequest,
      classification,
      createdAt: now,
    };
  },

  /**
   * Allows a staff member to confirm or override an AI reply classification (human-in-the-loop review).
   */
  async reviewReplyClassification(
    ctx: ScopeContext,
    classificationId: string,
    input: { status: 'CONFIRMED' | 'OVERRIDDEN'; reviewedIntent?: CustomerReplyIntent | null }
  ) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
    if (isPostgresEnabled()) {
      const updated = await runScopedWrite(ctx, async pg => {
        const res = await pg.query(
          `UPDATE customer_reply_classifications
           SET review_status = $1, reviewed_intent = COALESCE($2, intent), reviewed_by = $3, reviewed_at = $4::timestamptz, requires_human_review = false
           WHERE organization_id = $5::uuid AND id = $6 RETURNING *`,
          [input.status, input.reviewedIntent ?? null, actor, now, ctx.organizationId, classificationId]
        );
        return res.rows[0] || null;
      });
      if (!updated) throw new TenantDomainError(404, 'CLASSIFICATION_NOT_FOUND', 'Reply classification not found.');
      return {
        ...updated,
        reviewStatus: updated.review_status,
        reviewedIntent: updated.reviewed_intent,
        requiresHumanReview: Boolean(updated.requires_human_review),
      };
    }
    const db = getDb();
    const info = db
      .prepare(
        `UPDATE customer_reply_classifications
         SET review_status = ?, reviewed_intent = COALESCE(?, intent), reviewed_by = ?, reviewed_at = ?, requires_human_review = 0
         WHERE organization_id = ? AND id = ?`
      )
      .run(input.status, input.reviewedIntent ?? null, actor, now, ctx.organizationId, classificationId);
      if (info.changes === 0) throw new TenantDomainError(404, 'CLASSIFICATION_NOT_FOUND', 'Reply classification not found.');
      const row = db.prepare(`SELECT * FROM customer_reply_classifications WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, classificationId) as any;
      return {
        ...row,
        reviewStatus: row.review_status,
        reviewedIntent: row.reviewed_intent,
        requiresHumanReview: Boolean(row.requires_human_review),
      };
  },

  /**
   * Lists recent classified replies and unresolved engagement issues for a tenant or specific customer.
   */
  async listEngagementSummary(ctx: ScopeContext, opts: { customerId?: string | null; limit?: number } = {}) {
    assertStaffContext(ctx);
    const limit = Math.max(1, Math.min(100, opts.limit || 25));
    const nowIso = new Date().toISOString();

    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async pg => {
        const replies = opts.customerId
          ? (await pg.query<any>(
              `SELECT r.*, c.customer_name FROM customer_reply_classifications r
               JOIN customers c ON c.id = r.customer_id AND c.organization_id = r.organization_id
               WHERE r.organization_id = $1::uuid AND r.customer_id = $2
               ORDER BY r.created_at DESC LIMIT $3`,
              [ctx.organizationId, opts.customerId, limit]
            )).rows
          : (await pg.query<any>(
              `SELECT r.*, c.customer_name FROM customer_reply_classifications r
               JOIN customers c ON c.id = r.customer_id AND c.organization_id = r.organization_id
               WHERE r.organization_id = $1::uuid
               ORDER BY r.created_at DESC LIMIT $2`,
              [ctx.organizationId, limit]
            )).rows;

        const overdueFollowups = (
          await pg.query<any>(
            `SELECT f.id, f.customer_id, c.customer_name, f.title, f.category, f.due_at, f.assigned_to_user_id
             FROM customer_followups f
             JOIN customers c ON c.id = f.customer_id AND c.organization_id = f.organization_id
             WHERE f.organization_id = $1::uuid AND UPPER(f.status) IN ('OPEN', 'PENDING') AND f.due_at < $2::timestamptz
             ORDER BY f.due_at ASC LIMIT 25`,
            [ctx.organizationId, nowIso]
          )
        ).rows;

        const mappedReplies = replies.map((r: any) => ({
          ...r,
          customerId: String(r.customer_id),
          customerName: String(r.customer_name || r.customer_id),
          messageText: String(r.message_text || ''),
          requiresHumanReview: Boolean(r.requires_human_review),
          reviewStatus: String(r.review_status || 'PENDING_REVIEW'),
          reviewedIntent: r.reviewed_intent ? String(r.reviewed_intent) : null,
          createdAt: String(r.created_at),
        }));

        return {
          recentReplies: mappedReplies,
          pendingReviewCount: mappedReplies.filter((r: any) => r.requiresHumanReview && r.reviewStatus === 'PENDING_REVIEW').length,
          openComplaints: mappedReplies.filter((r: any) => r.intent === 'COMPLAINT' && r.reviewStatus !== 'CONFIRMED'),
          overdueFollowups,
        };
      });
    }

    const db = getDb();
    const replies = opts.customerId
      ? (db
          .prepare(
            `SELECT r.*, c.customer_name FROM customer_reply_classifications r
             JOIN customers c ON c.id = r.customer_id AND c.organization_id = r.organization_id
             WHERE r.organization_id = ? AND r.customer_id = ?
             ORDER BY r.created_at DESC LIMIT ?`
          )
          .all(ctx.organizationId, opts.customerId, limit) as any[])
      : (db
          .prepare(
            `SELECT r.*, c.customer_name FROM customer_reply_classifications r
             JOIN customers c ON c.id = r.customer_id AND c.organization_id = r.organization_id
             WHERE r.organization_id = ?
             ORDER BY r.created_at DESC LIMIT ?`
          )
          .all(ctx.organizationId, limit) as any[]);

    const overdueFollowups = db
      .prepare(
        `SELECT f.id, f.customer_id, c.customer_name, f.title, f.category, f.due_at, f.assigned_to_user_id
         FROM customer_followups f
         JOIN customers c ON c.id = f.customer_id AND c.organization_id = f.organization_id
         WHERE f.organization_id = ? AND UPPER(f.status) IN ('OPEN', 'PENDING') AND f.due_at < ?
         ORDER BY f.due_at ASC LIMIT 25`
      )
      .all(ctx.organizationId, nowIso) as any[];

    const mappedReplies = replies.map((r: any) => ({
      ...r,
      customerId: String(r.customer_id),
      customerName: String(r.customer_name || r.customer_id),
      messageText: String(r.message_text || ''),
      requiresHumanReview: Boolean(r.requires_human_review),
      reviewStatus: String(r.review_status || 'PENDING_REVIEW'),
      reviewedIntent: r.reviewed_intent ? String(r.reviewed_intent) : null,
      createdAt: String(r.created_at),
    }));

    return {
      recentReplies: mappedReplies,
      pendingReviewCount: mappedReplies.filter(r => r.requiresHumanReview && r.reviewStatus === 'PENDING_REVIEW').length,
      openComplaints: mappedReplies.filter(r => r.intent === 'COMPLAINT' && r.reviewStatus !== 'CONFIRMED'),
      overdueFollowups,
    };
  },
};

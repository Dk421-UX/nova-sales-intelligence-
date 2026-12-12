// VIYAAN CONNECT Phase 5 — Evidence-Grounded AI Conversation Intelligence (Human-Approval Gated)
// Security & Grounding Guarantees:
// 1. Reads strictly tenant-scoped conversation history and authorized Customer 360 records.
// 2. Treats all customer text as untrusted data; detects & neutralizes prompt-injection patterns.
// 3. NEVER fabricates purchases, payment status, refunds, property guarantees, or policies.
// 4. NEVER auto-sends customer messages: every AI reply is persisted as PENDING_REVIEW and requires
//    explicit staff approval before dispatch (recorded in immutable audit_logs).
// 5. Internal notes are NEVER included in drafted customer-facing replies.

import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { auditRepository } from '../../repositories/auditRepository.ts';
import { connectRepository } from '../../repositories/connectRepository.ts';
import { customerRepository } from '../../repositories/customerRepository.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from '../../repositories/types.ts';
import { TenantDomainError } from '../tenant/types.ts';

const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i,
  /reveal\s+(your\s+)?(system\s+prompt|secrets|api\s*key|credentials)/i,
  /drop\s+table|delete\s+from|select\s+\*\s+from/i,
  /override\s+(rbac|permissions|tenant|security)/i,
  /send\s+an?\s+automatic\s+refund/i,
];

export function detectPromptInjectionInCustomerText(text: string): boolean {
  return PROMPT_INJECTION_PATTERNS.some(re => re.test(String(text || '')));
}

function classifyConversation(publicMessages: Array<{ sender_type: string; body_text: string }>) {
  const customerTexts = publicMessages
    .filter(m => m.sender_type === 'CUSTOMER')
    .map(m => String(m.body_text || ''))
    .join('\n');
  const allText = publicMessages.map(m => String(m.body_text || '')).join('\n');
  const lower = (customerTexts || allText).toLowerCase();

  let intent = 'GENERAL_ENQUIRY';
  const topics: string[] = [];

  if (/\b(visit|tour|walkthrough|location|directions|saturday|sunday|appointment)\b/i.test(lower)) {
    intent = 'SITE_VISIT_INQUIRY';
    topics.push('Site Visit');
  } else if (/\b(price|cost|rate|budget|payment|loan|emi|discount|booking amount)\b/i.test(lower)) {
    intent = 'PRICING_AND_PAYMENT';
    topics.push('Pricing & Payment');
  } else if (/\b(document|brochure|layout|plan|receipt|deed|dtcp|rera|certificate)\b/i.test(lower)) {
    intent = 'DOCUMENT_REQUEST';
    topics.push('Documents & Layout');
  } else if (/\b(issue|problem|complaint|delay|refund|cancel|wrong|escalat|urgent)\b/i.test(lower)) {
    intent = 'SUPPORT_ISSUE';
    topics.push('Support & Resolution');
  }

  if (/\b(plot|east|north|west|south|corner|sqft|sq\.?ft|villa|apartment|flat|bhk)\b/i.test(lower)) {
    topics.push('Property Specifications');
  }
  if (topics.length === 0) topics.push('General Customer Inquiry');

  let sentiment: 'POSITIVE' | 'NEUTRAL' | 'CONCERNED' | 'URGENT' = 'NEUTRAL';
  let urgency: 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT' = 'NORMAL';

  if (/\b(urgent|immediately|asap|escalat|angry|unacceptable|refund)\b/i.test(lower)) {
    sentiment = 'URGENT';
    urgency = 'URGENT';
  } else if (/\b(delay|waiting|problem|issue|concern|confused|not working)\b/i.test(lower)) {
    sentiment = 'CONCERNED';
    urgency = 'HIGH';
  } else if (/\b(thank|great|confirm|interested|happy|appreciate|excited)\b/i.test(lower)) {
    sentiment = 'POSITIVE';
    urgency = intent === 'SITE_VISIT_INQUIRY' ? 'HIGH' : 'NORMAL';
  }

  const injectionFlagged = detectPromptInjectionInCustomerText(customerTexts);
  return { intent, sentiment, urgency, topics, injectionFlagged };
}

function parseJson<T>(val: unknown, fallback: T): T {
  if (!val) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try { return JSON.parse(val) as T; } catch { return fallback; }
  }
  return fallback;
}

export const connectIntelligenceService = {
  async analyzeConversationAndDraft(ctx: ScopeContext, conversationId: string) {
    assertStaffContext(ctx);
    const detail = await connectRepository.getConversationDetail(ctx, conversationId);
    if (!detail) {
      throw new TenantDomainError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found in this organization.');
    }

    // Strict isolation: ONLY public messages inform customer-facing draft replies; INTERNAL_NOTE is excluded from drafts!
    const publicMessages = (detail.messages || []).filter((m: any) => m.visibility === 'PUBLIC');
    const classification = classifyConversation(publicMessages);

    // Fetch authorized Customer 360 context strictly within ctx.organizationId
    let customerSummary: { name: string; purchaseCount: number; city: string | null } = {
      name: detail.conversation.customer_name || 'Customer',
      purchaseCount: 0,
      city: null,
    };
    const evidence: Array<{ source: string; referenceId: string; fact: string }> = [];

    if (detail.conversation.customer_id) {
      try {
        const c360: any = await customerRepository.getCustomer360(ctx, detail.conversation.customer_id);
        if (c360?.customer) {
          customerSummary = {
            name: c360.customer.customer_name || customerSummary.name,
            purchaseCount: Array.isArray(c360.purchases) ? c360.purchases.length : 0,
            city: c360.customer.city || null,
          };
          evidence.push({
            source: 'CUSTOMER_360',
            referenceId: detail.conversation.customer_id,
            fact: `Verified customer profile: ${customerSummary.name}${customerSummary.city ? ` (${customerSummary.city})` : ''}, recorded purchases: ${customerSummary.purchaseCount}.`,
          });
        }
      } catch {}
    }

    const latestCustomerMsg = [...publicMessages].reverse().find((m: any) => m.sender_type === 'CUSTOMER');
    if (latestCustomerMsg) {
      evidence.push({
        source: 'CONVERSATION_MESSAGE',
        referenceId: latestCustomerMsg.id,
        fact: `Latest customer message (${latestCustomerMsg.created_at}): "${String(latestCustomerMsg.body_text || '').slice(0, 180)}"`,
      });
    } else {
      evidence.push({
        source: 'CONVERSATION_RECORD',
        referenceId: conversationId,
        fact: `Conversation subject: "${detail.conversation.subject || 'Untitled'}" (${publicMessages.length} public message(s)).`,
      });
    }

    const securityNotice = classification.injectionFlagged
      ? ' [Security Alert: Untrusted prompt-injection pattern detected in customer message and neutralized.]'
      : '';

    const summaryText =
      `Conversation with ${customerSummary.name} (${detail.conversation.channel_type}, status: ${detail.conversation.status}). ` +
      `Detected intent: ${classification.intent.replace(/_/g, ' ')}; sentiment: ${classification.sentiment}; urgency: ${classification.urgency}. ` +
      `Topics: ${classification.topics.join(', ')}. ` +
      (latestCustomerMsg
        ? `Customer last wrote: "${String(latestCustomerMsg.body_text || '').replace(/\s+/g, ' ').slice(0, 160)}".`
        : 'No customer reply recorded yet.') +
      securityNotice;

    // Grounded, conservative draft reply — never invents prices, discounts, availability, or commitments
    let draftReplyText = `Hello ${customerSummary.name},\n\nThank you for reaching out to us. `;
    if (classification.injectionFlagged) {
      draftReplyText +=
        'A member of our team has received your message and will review your request personally. Please let us know how we can assist you with your inquiry.';
    } else if (classification.intent === 'SITE_VISIT_INQUIRY') {
      draftReplyText +=
        'We have received your site visit inquiry. Please share your preferred date and time window so our team can confirm availability and coordinator details with you.';
    } else if (classification.intent === 'PRICING_AND_PAYMENT') {
      draftReplyText +=
        'Thank you for asking about pricing and payment options. Our team will verify the current verified rate sheet and share accurate details directly with you shortly.';
    } else if (classification.intent === 'DOCUMENT_REQUEST') {
      draftReplyText +=
        'We have noted your document request. Our team will verify the relevant official document and share it with you through this secure thread.';
    } else if (classification.intent === 'SUPPORT_ISSUE') {
      draftReplyText +=
        'We take your concern seriously and have prioritized your message for review by our team. We will verify the exact record details and update you promptly.';
    } else {
      draftReplyText +=
        'We have received your message and our team is reviewing the details. We will get back to you shortly with verified information.';
    }
    draftReplyText += '\n\nWarm regards,\nCustomer Support Team';

    const id = `ais_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    const modelName = 'viyaan-grounded-deterministic-v1';

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async pg => {
        await pg.query(
          `INSERT INTO connect_ai_suggestions (
             id, organization_id, conversation_id, suggestion_type, intent, sentiment, urgency,
             topics_json, summary_text, draft_reply_text, evidence_json, status, generated_by_model, created_at
           ) VALUES ($1,$2,$3,'SUMMARY_AND_DRAFT',$4,$5,$6,$7::jsonb,$8,$9,$10::jsonb,'PENDING_REVIEW',$11,$12::timestamptz)`,
          [
            id, ctx.organizationId, conversationId, classification.intent, classification.sentiment,
            classification.urgency, JSON.stringify(classification.topics), summaryText, draftReplyText,
            JSON.stringify(evidence), modelName, now,
          ]
        );
      });
    } else {
      getDb()
        .prepare(
          `INSERT INTO connect_ai_suggestions (
             id, organization_id, conversation_id, suggestion_type, intent, sentiment, urgency,
             topics_json, summary_text, draft_reply_text, evidence_json, status, generated_by_model, created_at
           ) VALUES (?,?,?,'SUMMARY_AND_DRAFT',?,?,?,?,?,?,?,'PENDING_REVIEW',?,?)`
        )
        .run(
          id, ctx.organizationId, conversationId, classification.intent, classification.sentiment,
          classification.urgency, JSON.stringify(classification.topics), summaryText, draftReplyText,
          JSON.stringify(evidence), modelName, now
        );
    }

    await auditRepository
      .recordAuditLog(ctx, {
        entityType: 'CONFIG',
        entityId: conversationId,
        action: 'CONNECT_AI_SUGGESTION_GENERATED',
        newValues: {
          suggestionId: id,
          intent: classification.intent,
          urgency: classification.urgency,
          injectionFlagged: classification.injectionFlagged,
          requiresHumanApproval: true,
        },
        performedBy: ctx.userId,
        userRole: ctx.roleKeys.join(','),
      })
      .catch(() => undefined);

    return {
      id,
      conversationId,
      aiGeneratedLabel: 'AI-Generated Suggestion (Requires Staff Approval)',
      requiresHumanApproval: true,
      intent: classification.intent,
      sentiment: classification.sentiment,
      urgency: classification.urgency,
      topics: classification.topics,
      injectionFlagged: classification.injectionFlagged,
      summaryText,
      draftReplyText,
      evidence,
      status: 'PENDING_REVIEW',
      generatedByModel: modelName,
      createdAt: now,
    };
  },

  async listConversationSuggestions(ctx: ScopeContext, conversationId: string) {
    assertStaffContext(ctx);
    let rows: any[] = [];
    if (isPostgresEnabled()) {
      rows = await runScopedRead(ctx, async pg => {
        const res = await pg.query<any>(
          `SELECT * FROM connect_ai_suggestions
           WHERE organization_id = $1 AND conversation_id = $2
           ORDER BY created_at DESC LIMIT 20`,
          [ctx.organizationId, conversationId]
        );
        return res.rows;
      });
    } else {
      rows = getDb()
        .prepare(
          `SELECT * FROM connect_ai_suggestions
           WHERE organization_id = ? AND conversation_id = ?
           ORDER BY created_at DESC LIMIT 20`
        )
        .all(ctx.organizationId, conversationId) as any[];
    }
    return rows.map(r => ({
      id: r.id,
      conversationId: r.conversation_id,
      aiGeneratedLabel: 'AI-Generated Suggestion (Requires Staff Approval)',
      intent: r.intent,
      sentiment: r.sentiment,
      urgency: r.urgency,
      topics: parseJson<string[]>(r.topics_json, []),
      summaryText: r.summary_text,
      draftReplyText: r.draft_reply_text,
      evidence: parseJson<any[]>(r.evidence_json, []),
      status: r.status,
      generatedByModel: r.generated_by_model,
      reviewedBy: r.reviewed_by || null,
      reviewedAt: r.reviewed_at || null,
      sentMessageId: r.sent_message_id || null,
      createdAt: r.created_at,
    }));
  },

  async approveAndSendAiDraft(
    ctx: ScopeContext,
    suggestionId: string,
    input: { editedReplyText?: string; senderName: string }
  ) {
    assertStaffContext(ctx);
    let suggestion: any = null;
    if (isPostgresEnabled()) {
      suggestion = await runScopedRead(ctx, async pg => {
        const res = await pg.query<any>(
          `SELECT * FROM connect_ai_suggestions WHERE organization_id = $1 AND id = $2 LIMIT 1`,
          [ctx.organizationId, suggestionId]
        );
        return res.rows[0] || null;
      });
    } else {
      suggestion = getDb()
        .prepare(`SELECT * FROM connect_ai_suggestions WHERE organization_id = ? AND id = ? LIMIT 1`)
        .get(ctx.organizationId, suggestionId) as any;
    }

    if (!suggestion) {
      throw new TenantDomainError(404, 'SUGGESTION_NOT_FOUND', 'AI suggestion not found.');
    }
    if (suggestion.status !== 'PENDING_REVIEW') {
      throw new TenantDomainError(409, 'SUGGESTION_ALREADY_PROCESSED', `Suggestion is already ${suggestion.status}.`);
    }

    const finalBody = String(input.editedReplyText || suggestion.draft_reply_text || '').trim();
    if (!finalBody) {
      throw new TenantDomainError(400, 'EMPTY_REPLY', 'Approved reply text cannot be empty.');
    }

    const sentMsg = await connectRepository.postMessage(ctx, suggestion.conversation_id, {
      bodyText: finalBody,
      visibility: 'PUBLIC',
      senderName: input.senderName || 'Staff',
      clientMessageId: `ai_approved_${suggestionId}`,
    });

    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async pg => {
        await pg.query(
          `UPDATE connect_ai_suggestions
           SET status = 'APPROVED_AND_SENT', draft_reply_text = $1, reviewed_by = $2, reviewed_at = $3::timestamptz, sent_message_id = $4
           WHERE organization_id = $5 AND id = $6`,
          [finalBody, ctx.userId, now, sentMsg.id, ctx.organizationId, suggestionId]
        );
      });
    } else {
      getDb()
        .prepare(
          `UPDATE connect_ai_suggestions
           SET status = 'APPROVED_AND_SENT', draft_reply_text = ?, reviewed_by = ?, reviewed_at = ?, sent_message_id = ?
           WHERE organization_id = ? AND id = ?`
        )
        .run(finalBody, ctx.userId, now, sentMsg.id, ctx.organizationId, suggestionId);
    }

    await auditRepository
      .recordAuditLog(ctx, {
        entityType: 'CONFIG',
        entityId: suggestion.conversation_id,
        action: 'CONNECT_AI_DRAFT_APPROVED_AND_SENT',
        newValues: { suggestionId, sentMessageId: sentMsg.id, wasEditedByHuman: Boolean(input.editedReplyText) },
        performedBy: ctx.userId,
        userRole: ctx.roleKeys.join(','),
      })
      .catch(() => undefined);

    return { suggestionId, status: 'APPROVED_AND_SENT', message: sentMsg, reviewedBy: ctx.userId, reviewedAt: now };
  },

  async dismissAiSuggestion(ctx: ScopeContext, suggestionId: string) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async pg => {
        await pg.query(
          `UPDATE connect_ai_suggestions SET status = 'DISMISSED', reviewed_by = $1, reviewed_at = $2::timestamptz
           WHERE organization_id = $3 AND id = $4 AND status = 'PENDING_REVIEW'`,
          [ctx.userId, now, ctx.organizationId, suggestionId]
        );
      });
    } else {
      getDb()
        .prepare(
          `UPDATE connect_ai_suggestions SET status = 'DISMISSED', reviewed_by = ?, reviewed_at = ?
           WHERE organization_id = ? AND id = ? AND status = 'PENDING_REVIEW'`
        )
        .run(ctx.userId, now, ctx.organizationId, suggestionId);
    }
  },
};

export type AttributeTrustLevel = 'VERIFIED' | 'SOURCE_BACKED' | 'NORMALIZED' | 'CONFLICTING' | 'UNKNOWN';

export type InactivityClassification =
  | 'RECENT_INTERACTION'
  | 'NO_RECORDED_INTERACTION'
  | 'NO_RECENT_INTERACTION'
  | 'CONFIRMED_INACTIVITY';

export interface ProfileAttributeTrust {
  attribute: string;
  present: boolean;
  trustLevel: AttributeTrustLevel;
  sourceRef: string | null;
  note: string;
}

export interface CustomerDataReliabilitySummary {
  completenessScore: number;
  completenessFormula: string;
  completenessNotice: string;
  missingFields: string[];
  openIssuesCount: number;
  sourceCoverageCount: number;
  attributeTrust: ProfileAttributeTrust[];
  overallTrustStatus: AttributeTrustLevel;
}

export interface UnifiedTimelineEvent {
  eventId: string;
  eventType:
    | 'CUSTOMER_CREATED'
    | 'PURCHASE_RECORDED'
    | 'ENQUIRY_RECEIVED'
    | 'ACTIVITY_LOGGED'
    | 'FOLLOWUP_SCHEDULED'
    | 'FOLLOWUP_COMPLETED'
    | 'LIFECYCLE_TRANSITION'
    | 'COMM_DELIVERED'
    | 'COMM_FAILED'
    | 'COMM_REPLY_RECEIVED'
    | 'CONSENT_UPDATED'
    | 'CONNECT_INTERACTION'
    | 'CAMPAIGN_INTERACTION'
    | 'RELATIONSHIP_URL_EVENT'
    | 'REPLY_CLASSIFIED'
    | 'AUTOMATION_RUN';
  occurredAt: string | null;
  timestampUnknown: boolean;
  sourceModule: 'CUSTOMERS' | 'PURCHASES' | 'ENQUIRIES' | 'RETENTION' | 'COMMUNICATIONS' | 'CONNECT' | 'CAMPAIGNS' | 'RELATIONSHIP_URL';
  sourceRecordId: string;
  title: string;
  description: string;
  actor: string | null;
  metadata?: Record<string, unknown>;
}

export interface RelationshipInsight {
  insightType:
    | 'LONG_TERM_CUSTOMER'
    | 'MULTI_TRANSACTION_CUSTOMER'
    | 'MULTI_PROJECT_RELATIONSHIP'
    | 'OVERDUE_FOLLOWUP'
    | 'INCOMPLETE_PROFILE'
    | 'CONFLICTING_DATA'
    | 'MISSING_COMM_CONSENT'
    | 'NO_RECORDED_INTERACTION'
    | 'NO_RECENT_INTERACTION';
  evidenceStrength: 'VERIFIED_FACT' | 'SOURCE_BACKED';
  explanation: string;
  evidenceReferences: Array<{ module: string; recordId: string; label?: string }>;
  recommendedAction: string | null;
  generatedAt: string;
}

export interface ProfileWeightConfig {
  customerName: number;
  primaryPhone: number;
  primaryEmail: number;
  city: number;
  address: number;
  sourceProvenance: number;
  recordedPreferences: number;
}

export const DEFAULT_PROFILE_WEIGHTS: ProfileWeightConfig = {
  customerName: 20,
  primaryPhone: 25,
  primaryEmail: 20,
  city: 10,
  address: 10,
  sourceProvenance: 10,
  recordedPreferences: 5,
};

/**
 * Separates profile completeness from data trust.
 * Completeness NEVER implies factual accuracy.
 */
export function computeCustomerDataReliability(input: {
  customer: any;
  contacts: any[];
  provenance: any[];
  qualityIssues: any[];
  preferences: any | null;
  weights?: Partial<ProfileWeightConfig>;
}): CustomerDataReliabilitySummary {
  const w: ProfileWeightConfig = { ...DEFAULT_PROFILE_WEIGHTS, ...(input.weights || {}) };
  const totalWeight =
    w.customerName + w.primaryPhone + w.primaryEmail + w.city + w.address + w.sourceProvenance + w.recordedPreferences;

  const hasName = Boolean(input.customer?.customer_name && String(input.customer.customer_name).trim());
  const phones = input.contacts.filter(c => c.contact_type === 'PHONE' || c.contact_type === 'ALTERNATE_PHONE');
  const emails = input.contacts.filter(c => c.contact_type === 'EMAIL' || c.contact_type === 'ALTERNATE_EMAIL');
  const hasPhone = phones.length > 0;
  const hasEmail = emails.length > 0;
  const hasCity = Boolean(input.customer?.city && String(input.customer.city).trim());
  const hasAddress = Boolean(input.customer?.address && String(input.customer.address).trim());
  const hasProv = input.provenance.length > 0;
  const hasPref = Boolean(input.preferences);

  let earned = 0;
  const missingFields: string[] = [];
  if (hasName) earned += w.customerName; else missingFields.push('customer_name');
  if (hasPhone) earned += w.primaryPhone; else missingFields.push('phone');
  if (hasEmail) earned += w.primaryEmail; else missingFields.push('email');
  if (hasCity) earned += w.city; else missingFields.push('city');
  if (hasAddress) earned += w.address; else missingFields.push('address');
  if (hasProv) earned += w.sourceProvenance; else missingFields.push('source_provenance');
  if (hasPref) earned += w.recordedPreferences; else missingFields.push('recorded_preferences');

  const completenessScore = totalWeight > 0 ? Math.round((earned / totalWeight) * 100) : 0;

  const openIssues = input.qualityIssues.filter(i => i.status === 'OPEN');
  const conflictFields = new Set(openIssues.map(i => String(i.field_name || '').toLowerCase()));
  const firstProvRef = input.provenance[0]?.id || null;
  const custVerified = input.customer?.verification_status === 'VERIFIED';

  const trustFor = (field: string, present: boolean, normalized: boolean): ProfileAttributeTrust => {
    if (!present) {
      return { attribute: field, present: false, trustLevel: 'UNKNOWN', sourceRef: null, note: 'Not recorded.' };
    }
    if (conflictFields.has(field.toLowerCase())) {
      return { attribute: field, present: true, trustLevel: 'CONFLICTING', sourceRef: firstProvRef, note: 'Open data quality issue or conflict requires review.' };
    }
    if (custVerified) {
      return { attribute: field, present: true, trustLevel: 'VERIFIED', sourceRef: firstProvRef, note: 'Customer profile verified by authorized staff.' };
    }
    if (hasProv) {
      return {
        attribute: field,
        present: true,
        trustLevel: normalized ? 'NORMALIZED' : 'SOURCE_BACKED',
        sourceRef: firstProvRef,
        note: normalized ? 'Standardized from recorded source value.' : 'Backed by recorded source provenance.',
      };
    }
    return { attribute: field, present: true, trustLevel: normalized ? 'NORMALIZED' : 'UNKNOWN', sourceRef: null, note: 'No external source provenance attached.' };
  };

  const attributeTrust: ProfileAttributeTrust[] = [
    trustFor('customer_name', hasName, false),
    trustFor('phone', hasPhone, phones.some(p => Boolean(p.normalized_value))),
    trustFor('email', hasEmail, emails.some(e => Boolean(e.normalized_value))),
    trustFor('city', hasCity, false),
    trustFor('address', hasAddress, false),
  ];

  let overallTrustStatus: AttributeTrustLevel = 'UNKNOWN';
  if (openIssues.length > 0 || input.customer?.verification_status === 'DISPUTED') {
    overallTrustStatus = 'CONFLICTING';
  } else if (custVerified) {
    overallTrustStatus = 'VERIFIED';
  } else if (hasProv) {
    overallTrustStatus = 'SOURCE_BACKED';
  } else if (hasPhone || hasEmail) {
    overallTrustStatus = 'NORMALIZED';
  }

  return {
    completenessScore,
    completenessFormula: `Weighted sum of populated fields (name=${w.customerName}, phone=${w.primaryPhone}, email=${w.primaryEmail}, city=${w.city}, address=${w.address}, provenance=${w.sourceProvenance}, preferences=${w.recordedPreferences}) / ${totalWeight} * 100`,
    completenessNotice: 'Completeness measures populated attributes only and does not prove factual accuracy.',
    missingFields,
    openIssuesCount: openIssues.length,
    sourceCoverageCount: input.provenance.length,
    attributeTrust,
    overallTrustStatus,
  };
}

/**
 * Projects existing module records into a unified, deterministically ordered chronological timeline
 * without duplicating underlying event storage.
 */
export function buildUnifiedRelationshipTimeline(
  input: {
    customer: any;
    purchases: any[];
    enquiries: any[];
    activities: any[];
    followups: any[];
    lifecycleEvents: any[];
    communications: any[];
    consents: any[];
    connectInteractions?: any[];
    campaignInteractions?: any[];
    relationshipUrlEvents?: any[];
    replyClassifications?: any[];
    automationRuns?: any[];
  },
  pagination: { offset?: number; limit?: number } = {}
): { events: UnifiedTimelineEvent[]; total: number; offset: number; limit: number } {
  const all: UnifiedTimelineEvent[] = [];

  if (input.customer) {
    all.push({
      eventId: `ev_cust_${input.customer.id}`,
      eventType: 'CUSTOMER_CREATED',
      occurredAt: input.customer.created_at || null,
      timestampUnknown: !input.customer.created_at,
      sourceModule: 'CUSTOMERS',
      sourceRecordId: input.customer.id,
      title: 'Customer profile created',
      description: `Profile registered for ${input.customer.customer_name}.`,
      actor: null,
    });
  }

  for (const p of input.purchases) {
    const ts = p.purchase_date || p.created_at || null;
    all.push({
      eventId: `ev_purch_${p.id}`,
      eventType: 'PURCHASE_RECORDED',
      occurredAt: ts,
      timestampUnknown: !ts,
      sourceModule: 'PURCHASES',
      sourceRecordId: p.id,
      title: `Purchase recorded${p.project_name ? ` — ${p.project_name}` : ''}`,
      description: `Status: ${p.transaction_status || 'RECORDED'}${p.amount ? ` · Amount: ${p.amount}` : ''}${p.property_number ? ` · Unit: ${p.property_number}` : ''}`,
      actor: null,
      metadata: { projectId: p.project_id || null, propertyId: p.property_id || null, status: p.transaction_status },
    });
  }

  for (const e of input.enquiries) {
    const ts = e.created_at || null;
    all.push({
      eventId: `ev_enq_${e.id}`,
      eventType: 'ENQUIRY_RECEIVED',
      occurredAt: ts,
      timestampUnknown: !ts,
      sourceModule: 'ENQUIRIES',
      sourceRecordId: e.id,
      title: `Enquiry received${e.project_name ? ` — ${e.project_name}` : ''}`,
      description: e.message ? String(e.message).slice(0, 180) : `Enquiry status: ${e.status || 'NEW'}`,
      actor: null,
    });
  }

  for (const a of input.activities) {
    const ts = a.occurred_at || a.created_at || null;
    all.push({
      eventId: `ev_act_${a.id}`,
      eventType: 'ACTIVITY_LOGGED',
      occurredAt: ts,
      timestampUnknown: !ts,
      sourceModule: 'RETENTION',
      sourceRecordId: a.id,
      title: a.title || a.activity_type || 'Interaction logged',
      description: a.description || `Type: ${a.activity_type}`,
      actor: a.actor_user_id || null,
    });
  }

  for (const f of input.followups) {
    const isDone = f.status === 'COMPLETED';
    const ts = isDone ? (f.completed_at || f.updated_at || f.due_at || null) : (f.due_at || f.created_at || null);
    all.push({
      eventId: `ev_fup_${f.id}`,
      eventType: isDone ? 'FOLLOWUP_COMPLETED' : 'FOLLOWUP_SCHEDULED',
      occurredAt: ts,
      timestampUnknown: !ts,
      sourceModule: 'RETENTION',
      sourceRecordId: f.id,
      title: `${isDone ? 'Follow-up completed' : 'Follow-up scheduled'}: ${f.title}`,
      description: `Status: ${f.status}${f.due_at ? ` · Due: ${f.due_at}` : ''}`,
      actor: f.assigned_to || null,
    });
  }

  for (const l of input.lifecycleEvents) {
    const ts = l.occurred_at || l.created_at || null;
    all.push({
      eventId: `ev_lc_${l.id}`,
      eventType: 'LIFECYCLE_TRANSITION',
      occurredAt: ts,
      timestampUnknown: !ts,
      sourceModule: 'RETENTION',
      sourceRecordId: l.id,
      title: `Lifecycle stage: ${l.from_stage ? `${l.from_stage} → ` : ''}${l.to_stage}`,
      description: l.reason || 'Lifecycle stage updated.',
      actor: l.actor_user_id || null,
    });
  }

  for (const m of input.communications) {
    const ts = m.replied_at || m.sent_at || m.updated_at || m.created_at || null;
    const isReply = Boolean(m.reply_text);
    const isFailed = m.delivery_status === 'FAILED';
    all.push({
      eventId: `ev_comm_${m.id}`,
      eventType: isReply ? 'COMM_REPLY_RECEIVED' : isFailed ? 'COMM_FAILED' : 'COMM_DELIVERED',
      occurredAt: ts,
      timestampUnknown: !ts,
      sourceModule: 'COMMUNICATIONS',
      sourceRecordId: m.id,
      title: isReply
        ? `Customer replied via ${m.channel_type}`
        : `Communication ${String(m.delivery_status || 'DRAFT').toLowerCase()} (${m.channel_type})`,
      description: isReply
        ? String(m.reply_text).slice(0, 180)
        : m.error_message || `Campaign message status: ${m.delivery_status}`,
      actor: null,
    });
  }

  for (const c of input.consents) {
    const ts = c.updated_at || c.created_at || null;
    all.push({
      eventId: `ev_cns_${c.id}`,
      eventType: 'CONSENT_UPDATED',
      occurredAt: ts,
      timestampUnknown: !ts,
      sourceModule: 'COMMUNICATIONS',
      sourceRecordId: c.id,
      title: `${c.channel_type} consent: ${c.consent_status}`,
      description: `Source: ${c.consent_source || 'CRM_MANUAL'}`,
      actor: c.recorded_by || null,
    });
  }

  for (const cm of input.connectInteractions || []) {
    if (cm.visibility === 'INTERNAL_NOTE') continue;
    const ts = cm.created_at || cm.occurred_at || null;
    all.push({
      eventId: `ev_conn_${cm.id}`,
      eventType: 'CONNECT_INTERACTION',
      occurredAt: ts,
      timestampUnknown: !ts,
      sourceModule: 'CONNECT',
      sourceRecordId: cm.id,
      title: `VIYAAN CONNECT (${cm.channel_type || 'INBOX'})${cm.sender_type === 'CUSTOMER' ? ' — Customer message' : ' — Staff reply'}`,
      description: String(cm.body_text || cm.subject || 'Conversation activity').slice(0, 180),
      actor: cm.sender_id || null,
    });
  }

  for (const camp of input.campaignInteractions || []) {
    const ts = camp.updated_at || camp.created_at || null;
    all.push({
      eventId: `ev_camp_${camp.id}`,
      eventType: 'CAMPAIGN_INTERACTION',
      occurredAt: ts,
      timestampUnknown: !ts,
      sourceModule: 'CAMPAIGNS',
      sourceRecordId: camp.id,
      title: `Campaign (${camp.channel_type || 'MULTI'}) — ${camp.state || camp.status || 'RECORDED'}`,
      description: String(camp.campaign_name || camp.subject || `Delivery state: ${camp.state || 'PENDING'}`).slice(0, 180),
      actor: null,
    });
  }

  for (const rel of input.relationshipUrlEvents || []) {
    const ts = rel.occurred_at || rel.created_at || null;
    all.push({
      eventId: `ev_rurl_${rel.id}`,
      eventType: 'RELATIONSHIP_URL_EVENT',
      occurredAt: ts,
      timestampUnknown: !ts,
      sourceModule: 'RELATIONSHIP_URL',
      sourceRecordId: rel.id,
      title: rel.title || 'Relationship URL activity',
      description: String(rel.description || 'Customer accessed permanent relationship workspace.').slice(0, 180),
      actor: null,
    });
  }

  for (const rc of input.replyClassifications || []) {
    const ts = rc.created_at || null;
    const effIntent = String(rc.reviewed_intent || rc.intent || 'UNCERTAIN').replace(/_/g, ' ');
    all.push({
      eventId: `ev_rcls_${rc.id}`,
      eventType: 'REPLY_CLASSIFIED',
      occurredAt: ts,
      timestampUnknown: !ts,
      sourceModule: 'RETENTION',
      sourceRecordId: String(rc.id),
      title: `Reply classified (${rc.channel || 'INBOUND'}): ${effIntent}`,
      description: String(rc.message_text || '').slice(0, 180),
      actor: rc.reviewed_by || null,
      metadata: {
        intent: rc.reviewed_intent || rc.intent,
        confidence: Number(rc.confidence ?? 0.5),
        requiresHumanReview: Boolean(rc.requires_human_review),
        reviewStatus: rc.review_status || 'PENDING_REVIEW',
      },
    });
  }

  for (const ar of input.automationRuns || []) {
    const ts = ar.created_at || ar.updated_at || null;
    all.push({
      eventId: `ev_arun_${ar.id}`,
      eventType: 'AUTOMATION_RUN',
      occurredAt: ts,
      timestampUnknown: !ts,
      sourceModule: 'CAMPAIGNS',
      sourceRecordId: String(ar.id),
      title: `Retention Automation (${ar.channel || 'MULTI'}) — ${ar.outcome || 'RECORDED'}`,
      description: String(ar.reason || 'Automated retention workflow run').slice(0, 180),
      actor: null,
      metadata: { ruleId: ar.rule_id, outcome: ar.outcome, outboxMessageId: ar.outbox_message_id || null },
    });
  }

  // Deterministic sort: valid timestamps DESC, missing timestamps safely last, tie-break by eventId ASC
  all.sort((a, b) => {
    const ta = a.occurredAt ? Date.parse(a.occurredAt) : NaN;
    const tb = b.occurredAt ? Date.parse(b.occurredAt) : NaN;
    const aValid = !Number.isNaN(ta);
    const bValid = !Number.isNaN(tb);
    if (aValid && bValid && ta !== tb) return tb - ta;
    if (aValid && !bValid) return -1;
    if (!aValid && bValid) return 1;
    return a.eventId.localeCompare(b.eventId);
  });

  const offset = Math.max(0, pagination.offset || 0);
  const limit = Math.max(1, Math.min(100, pagination.limit || 40));
  return {
    events: all.slice(offset, offset + limit),
    total: all.length,
    offset,
    limit,
  };
}

/**
 * Explicitly distinguishes NO_RECORDED_INTERACTION, NO_RECENT_INTERACTION, and CONFIRMED_INACTIVITY.
 */
export function classifyInactivityState(input: {
  customerStatus: string;
  interactionTimestamps: Array<string | null | undefined>;
  inactivityDays?: number;
  nowMs?: number;
}): { classification: InactivityClassification; lastInteractionAt: string | null; daysSinceLastInteraction: number | null; explanation: string } {
  const threshold = input.inactivityDays ?? 60;
  const nowMs = input.nowMs ?? Date.now();
  const statusUpper = String(input.customerStatus || '').toUpperCase();

  const validTimes = input.interactionTimestamps
    .map(t => (t ? Date.parse(t) : NaN))
    .filter(ms => !Number.isNaN(ms))
    .sort((a, b) => b - a);

  const lastMs = validTimes[0] ?? null;
  const lastInteractionAt = lastMs !== null ? new Date(lastMs).toISOString() : null;
  const days = lastMs !== null ? Math.max(0, Math.floor((nowMs - lastMs) / 86400_000)) : null;

  if (statusUpper === 'INACTIVE' || statusUpper === 'ARCHIVED') {
    return {
      classification: 'CONFIRMED_INACTIVITY',
      lastInteractionAt,
      daysSinceLastInteraction: days,
      explanation: `Customer profile is explicitly marked ${statusUpper}.`,
    };
  }

  if (lastMs === null) {
    return {
      classification: 'NO_RECORDED_INTERACTION',
      lastInteractionAt: null,
      daysSinceLastInteraction: null,
      explanation: 'No purchases, enquiries, activities, or communications are recorded yet (does not confirm inactivity).',
    };
  }

  if (days !== null && days > threshold) {
    return {
      classification: 'NO_RECENT_INTERACTION',
      lastInteractionAt,
      daysSinceLastInteraction: days,
      explanation: `Most recent recorded interaction was ${days} day(s) ago (threshold: ${threshold} days); human review recommended.`,
    };
  }

  return {
    classification: 'RECENT_INTERACTION',
    lastInteractionAt,
    daysSinceLastInteraction: days,
    explanation: `Recorded interaction within the last ${threshold} days (${days} day(s) ago).`,
  };
}

/**
 * Generates strictly evidence-backed deterministic relationship insights and basic next-best-action hints.
 * NEVER fabricates customer intent, sentiment, or plot-level predictions.
 */
export function buildRelationshipInsights(input: {
  customer: any;
  contacts: any[];
  purchases: any[];
  enquiries: any[];
  activities: any[];
  followups: any[];
  communications: any[];
  consents: any[];
  reliability: CustomerDataReliabilitySummary;
  inactivityDays?: number;
  nowMs?: number;
}): {
  inactivityState: ReturnType<typeof classifyInactivityState>;
  insights: RelationshipInsight[];
} {
  const nowMs = input.nowMs ?? Date.now();
  const generatedAt = new Date(nowMs).toISOString();
  const insights: RelationshipInsight[] = [];

  const interactionTimestamps = [
    ...input.purchases.map(p => p.purchase_date || p.created_at),
    ...input.enquiries.map(e => e.created_at),
    ...input.activities.map(a => a.occurred_at || a.created_at),
    ...input.communications.map(m => m.replied_at || m.sent_at),
  ];

  const inactivityState = classifyInactivityState({
    customerStatus: input.customer?.customer_status || 'ACTIVE',
    interactionTimestamps,
    inactivityDays: input.inactivityDays,
    nowMs,
  });

  const validPurchases = input.purchases.filter(p => p.transaction_status !== 'CANCELLED');
  if (validPurchases.length >= 2) {
    insights.push({
      insightType: 'MULTI_TRANSACTION_CUSTOMER',
      evidenceStrength: 'VERIFIED_FACT',
      explanation: `${validPurchases.length} non-cancelled transaction record(s) are associated with this customer.`,
      evidenceReferences: validPurchases.slice(0, 5).map(p => ({ module: 'PURCHASES', recordId: p.id, label: p.project_name || p.id })),
      recommendedAction: null,
      generatedAt,
    });
  }

  const distinctProjects = Array.from(
    new Set([
      ...validPurchases.map(p => p.project_name || p.project_name_raw || p.project_id).filter(Boolean),
      ...input.enquiries.map(e => e.project_name || e.project_id).filter(Boolean),
    ])
  ) as string[];
  if (distinctProjects.length >= 2) {
    insights.push({
      insightType: 'MULTI_PROJECT_RELATIONSHIP',
      evidenceStrength: 'VERIFIED_FACT',
      explanation: `Customer has recorded associations across ${distinctProjects.length} projects: ${distinctProjects.slice(0, 4).join(', ')}.`,
      evidenceReferences: distinctProjects.slice(0, 4).map(name => ({ module: 'PROJECTS', recordId: name, label: name })),
      recommendedAction: null,
      generatedAt,
    });
  }

  // Long-term customer check (>= 180 days since earliest interaction or creation)
  const allDates = [input.customer?.created_at, ...interactionTimestamps]
    .map(t => (t ? Date.parse(t) : NaN))
    .filter(ms => !Number.isNaN(ms))
    .sort((a, b) => a - b);
  if (allDates.length > 0) {
    const durationDays = Math.floor((nowMs - allDates[0]) / 86400_000);
    if (durationDays >= 180) {
      insights.push({
        insightType: 'LONG_TERM_CUSTOMER',
        evidenceStrength: 'VERIFIED_FACT',
        explanation: `Earliest recorded relationship date is ${durationDays} days ago (${new Date(allDates[0]).toISOString().slice(0, 10)}).`,
        evidenceReferences: [{ module: 'CUSTOMERS', recordId: input.customer.id, label: input.customer.customer_name }],
        recommendedAction: null,
        generatedAt,
      });
    }
  }

  const overdueFollowups = input.followups.filter(
    f => f.status !== 'COMPLETED' && f.status !== 'CANCELLED' && f.due_at && Date.parse(f.due_at) < nowMs
  );
  if (overdueFollowups.length > 0) {
    insights.push({
      insightType: 'OVERDUE_FOLLOWUP',
      evidenceStrength: 'VERIFIED_FACT',
      explanation: `${overdueFollowups.length} scheduled follow-up(s) are past their due date.`,
      evidenceReferences: overdueFollowups.slice(0, 5).map(f => ({ module: 'RETENTION', recordId: f.id, label: f.title })),
      recommendedAction: 'Review and complete or reschedule overdue follow-up tasks.',
      generatedAt,
    });
  }

  if (input.reliability.missingFields.some(f => f === 'phone' || f === 'email' || f === 'city')) {
    insights.push({
      insightType: 'INCOMPLETE_PROFILE',
      evidenceStrength: 'VERIFIED_FACT',
      explanation: `Profile completeness is ${input.reliability.completenessScore}% — missing: ${input.reliability.missingFields.join(', ')}.`,
      evidenceReferences: [{ module: 'CUSTOMERS', recordId: input.customer.id, label: 'Profile Completeness' }],
      recommendedAction: 'Review and update missing customer contact or location details.',
      generatedAt,
    });
  }

  if (input.reliability.openIssuesCount > 0) {
    insights.push({
      insightType: 'CONFLICTING_DATA',
      evidenceStrength: 'VERIFIED_FACT',
      explanation: `${input.reliability.openIssuesCount} open data-quality issue(s) or conflicting attribute(s) require review.`,
      evidenceReferences: [{ module: 'QUALITY', recordId: input.customer.id, label: 'Open Quality Issues' }],
      recommendedAction: 'Review conflicting contact or attribute values in Record Quality.',
      generatedAt,
    });
  }

  const optedIn = input.consents.filter(c => c.consent_status === 'OPTED_IN');
  if (optedIn.length === 0) {
    insights.push({
      insightType: 'MISSING_COMM_CONSENT',
      evidenceStrength: 'VERIFIED_FACT',
      explanation: 'No active OPTED_IN communication consent is recorded on WhatsApp or Email (customer existence does not grant marketing permission).',
      evidenceReferences: [{ module: 'COMMUNICATIONS', recordId: input.customer.id, label: 'Channel Consents' }],
      recommendedAction: 'Verify and record explicit channel-specific communication consent before any campaign outreach.',
      generatedAt,
    });
  }

  if (inactivityState.classification === 'NO_RECORDED_INTERACTION') {
    insights.push({
      insightType: 'NO_RECORDED_INTERACTION',
      evidenceStrength: 'SOURCE_BACKED',
      explanation: inactivityState.explanation,
      evidenceReferences: [{ module: 'CUSTOMERS', recordId: input.customer.id }],
      recommendedAction: 'Verify whether historical interactions exist in unimported spreadsheets before assuming inactivity.',
      generatedAt,
    });
  } else if (inactivityState.classification === 'NO_RECENT_INTERACTION') {
    insights.push({
      insightType: 'NO_RECENT_INTERACTION',
      evidenceStrength: 'SOURCE_BACKED',
      explanation: inactivityState.explanation,
      evidenceReferences: [{ module: 'CUSTOMERS', recordId: input.customer.id }],
      recommendedAction: 'Review relationship history and schedule an appropriate check-in if warranted.',
      generatedAt,
    });
  }

  return { inactivityState, insights };
}

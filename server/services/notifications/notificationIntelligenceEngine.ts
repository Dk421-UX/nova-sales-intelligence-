/**
 * VIYAAN AI — Deterministic Intelligent Notification Engine (Phase 3)
 *
 * Pure, transparent, zero-LLM business-rule engine covering:
 * 1. Smart Notification Priority Engine (4 tiers: CRITICAL, IMPORTANT, INFORMATIONAL, OPTIONAL)
 *    with strict mandatory-event protection and backward-compatible mapping from legacy `RELEVANT`.
 * 2. Context-Aware Notification Card Enrichment grounded exclusively in verified records & tenant branding.
 * 3. Smart Notification Destination Engine mapping every event type deterministically to a validated
 *    frontend route/section via `notificationDestinationPolicy.ts`.
 * 4. Deterministic Notification Digest & Visual Time Grouping (Today / Yesterday / Earlier)
 *    without duplicating DB rows or delaying CRITICAL/IMPORTANT notifications.
 * 5. Honest 7-State Notification Delivery Lifecycle Observability
 *    (CREATED, QUEUED, PROCESSING, PROVIDER_ACCEPTED, FAILED, RETRYING, EXPIRED)
 *    explicitly separating push-provider acceptance from OS display confirmation.
 */

import {
  extractSafeCustomerSection,
  NotificationDestinationAudience,
  validateNotificationDestination,
  ValidCustomerSpaceSection,
} from '../communications/notificationDestinationPolicy.ts';

export type SmartNotificationPriority = 'CRITICAL' | 'IMPORTANT' | 'INFORMATIONAL' | 'OPTIONAL';

export type NotificationCategoryKey =
  | 'SECURITY'
  | 'PAYMENT'
  | 'BOOKING'
  | 'DOCUMENT'
  | 'PROJECT'
  | 'UPDATE'
  | 'GENERAL';

export type NotificationPreferenceKey =
  | 'companyUpdates'
  | 'projectUpdates'
  | 'bookingUpdates'
  | 'documentUpdates'
  | 'appointmentReminders'
  | 'announcements';

export type NotificationTimeBucket = 'TODAY' | 'YESTERDAY' | 'EARLIER';

export type DeliveryLifecycleState =
  | 'CREATED'
  | 'QUEUED'
  | 'PROCESSING'
  | 'PROVIDER_ACCEPTED'
  | 'FAILED'
  | 'RETRYING'
  | 'EXPIRED';

export interface SmartPriorityDecision {
  smartPriority: SmartNotificationPriority;
  /** Storage-compatible value for existing DB CHECK constraint (`CRITICAL|IMPORTANT|RELEVANT|INFORMATIONAL`). */
  storagePriority: 'CRITICAL' | 'IMPORTANT' | 'RELEVANT' | 'INFORMATIONAL';
  /** Mandatory security / urgent transactional notifications cannot be silenced by optional category toggles. */
  mandatory: boolean;
  categoryKey: NotificationCategoryKey;
  preferenceKey: NotificationPreferenceKey | null;
  allowDigest: boolean;
  requireInteraction: boolean;
  defaultSection: ValidCustomerSpaceSection;
  actionLabel: string;
  whyItMatters: string;
}

export interface NotificationCardIntelligence {
  smartPriority: SmartNotificationPriority;
  mandatory: boolean;
  categoryKey: NotificationCategoryKey;
  preferenceKey: NotificationPreferenceKey | null;
  actionLabel: string;
  whyItMatters: string;
  validatedSection: ValidCustomerSpaceSection;
  validatedDestination: string;
  allowDigest: boolean;
  timeBucket: NotificationTimeBucket;
  companyName?: string | null;
  companyLogoUrl?: string | null;
}

export interface DigestableNotificationLike {
  id: string;
  eventType?: string;
  priority?: string;
  title: string;
  body: string;
  deepLink?: string | null;
  groupKey?: string | null;
  isRead?: boolean;
  createdAt?: string;
  metadata?: Record<string, unknown>;
  intelligence?: Partial<NotificationCardIntelligence>;
}

export interface NotificationDigestGroup<T extends DigestableNotificationLike> {
  kind: 'DIGEST';
  digestKey: string;
  categoryKey: NotificationCategoryKey;
  timeBucket: NotificationTimeBucket;
  smartPriority: SmartNotificationPriority;
  summaryTitle: string;
  summaryBody: string;
  actionLabel: string;
  defaultSection: ValidCustomerSpaceSection;
  count: number;
  unreadCount: number;
  latestCreatedAt: string;
  items: T[];
}

export interface NotificationSingleEntry<T extends DigestableNotificationLike> {
  kind: 'SINGLE';
  item: T;
  timeBucket: NotificationTimeBucket;
}

export type NotificationDisplayEntry<T extends DigestableNotificationLike> =
  | NotificationSingleEntry<T>
  | NotificationDigestGroup<T>;

export interface NormalizedDeliveryLifecycle {
  state: DeliveryLifecycleState;
  providerAccepted: boolean;
  /** Honest guarantee: push provider HTTP 201 / FCM messageId is NOT proof of OS notification display. */
  displayConfirmedByOs: false;
  retryable: boolean;
  diagnosticCode: string | null;
  explanation: string;
}

/**
 * Maps any raw/legacy priority string (including DB `RELEVANT`) cleanly into the 4-tier smart priority model.
 */
export function normalizeSmartPriority(
  rawPriority?: string | null,
  eventType?: string | null
): SmartNotificationPriority {
  const norm = String(rawPriority || '').trim().toUpperCase();
  if (norm === 'CRITICAL' || norm === 'URGENT') return 'CRITICAL';
  if (norm === 'IMPORTANT' || norm === 'HIGH') return 'IMPORTANT';
  if (norm === 'OPTIONAL' || norm === 'LOW' || norm === 'PROMOTIONAL') return 'OPTIONAL';
  if (norm === 'INFORMATIONAL' || norm === 'RELEVANT' || norm === 'NORMAL') {
    if (eventType) {
      const byEvent = classifySmartNotificationPriority(eventType).smartPriority;
      if (byEvent === 'OPTIONAL') return 'OPTIONAL';
    }
    return 'INFORMATIONAL';
  }
  return eventType ? classifySmartNotificationPriority(eventType).smartPriority : 'INFORMATIONAL';
}

/**
 * Deterministic 4-tier priority & context classification using explicit business rules (zero AI guesswork).
 */
export function classifySmartNotificationPriority(
  eventType: string,
  metadata?: Record<string, unknown> | null
): SmartPriorityDecision {
  const t = String(eventType || '').trim().toUpperCase();
  const explicitMandatory = Boolean(metadata?.mandatory === true || metadata?.securityAlert === true);

  // 1. CRITICAL (mandatory security, payment risk, urgent booking cancellation/change, communication failure, human handoff)
  if (
    explicitMandatory ||
    /(SECURITY_ALERT|ACCOUNT_SECURITY|SESSION_REVOKED|TOKEN_ROTATED_SECURITY|PAYMENT_FAILED|PAYMENT_OVERDUE|PAYMENT_ALERT|BOOKING_CANCELLED|BOOKING_URGENT|COMMUNICATION_FAILURE|HUMAN_HANDOFF_REQUEST)/.test(
      t
    )
  ) {
    const isPayment = /PAYMENT/.test(t);
    const isBooking = /BOOKING/.test(t);
    const isSecurity = /(SECURITY|SESSION|TOKEN)/.test(t) || explicitMandatory;
    const categoryKey: NotificationCategoryKey = isSecurity
      ? 'SECURITY'
      : isPayment
        ? 'PAYMENT'
        : isBooking
          ? 'BOOKING'
          : 'GENERAL';
    const defaultSection: ValidCustomerSpaceSection = isSecurity
      ? 'settings'
      : isPayment || isBooking
        ? 'bookings'
        : 'notifications';
    const actionLabel = isSecurity
      ? 'Review Security'
      : isPayment
        ? 'View Payment'
        : isBooking
          ? 'View Booking'
          : 'Open Space';
    const whyItMatters = isSecurity
      ? 'Important security alert regarding your private space access.'
      : isPayment
        ? 'Action required on a payment schedule or milestone.'
        : isBooking
          ? 'Urgent update affecting your booking status.'
          : 'Critical update requiring your immediate attention.';
    return {
      smartPriority: 'CRITICAL',
      storagePriority: 'CRITICAL',
      mandatory: true,
      categoryKey,
      preferenceKey: null,
      allowDigest: false,
      requireInteraction: true,
      defaultSection,
      actionLabel,
      whyItMatters,
    };
  }

  // 2. IMPORTANT (booking confirmed/updated, document approval/upload/replace, project milestone, appointment reminder, staff inquiry/followup)
  if (
    /(BOOKING_CONFIRMED|BOOKING_CREATED|BOOKING_UPDATE|BOOKING_STATUS|PURCHASE_RECORDED|DOCUMENT_APPROVAL|DOCUMENT_UPLOADED|DOCUMENT_REPLACED|DOCUMENT_PUBLISHED|DOCUMENT_SHARED|PROJECT_MILESTONE|APPOINTMENT_REMINDER|OVERDUE_FOLLOWUP|NEW_INQUIRY|CUSTOMER_NEEDS_ATTENTION)/.test(
      t
    )
  ) {
    const isDoc = /DOCUMENT/.test(t);
    const isBooking = /(BOOKING|PURCHASE)/.test(t);
    const isProject = /PROJECT/.test(t);
    const isAppt = /APPOINTMENT/.test(t);
    const categoryKey: NotificationCategoryKey = isDoc
      ? 'DOCUMENT'
      : isBooking
        ? 'BOOKING'
        : isProject
          ? 'PROJECT'
          : 'UPDATE';
    const preferenceKey: NotificationPreferenceKey = isDoc
      ? 'documentUpdates'
      : isBooking
        ? 'bookingUpdates'
        : isProject
          ? 'projectUpdates'
          : isAppt
            ? 'appointmentReminders'
            : 'companyUpdates';
    const defaultSection: ValidCustomerSpaceSection = isDoc
      ? 'documents'
      : isBooking
        ? 'bookings'
        : isProject
          ? 'projects'
          : isAppt
            ? 'activity'
            : 'updates';
    const actionLabel = isDoc
      ? 'View Document'
      : isBooking
        ? 'View Booking'
        : isProject
          ? 'View Project'
          : 'View Update';
    const whyItMatters = isDoc
      ? 'A new or updated document has been shared in your private Documents section.'
      : isBooking
        ? 'Your booking or unit record has been updated.'
        : isProject
          ? 'An important project milestone has been reached.'
          : isAppt
            ? 'Upcoming appointment or scheduled interaction reminder.'
            : 'Important update from your company team.';
    return {
      smartPriority: 'IMPORTANT',
      storagePriority: 'IMPORTANT',
      mandatory: false,
      categoryKey,
      preferenceKey,
      allowDigest: false,
      requireInteraction: isBooking || isAppt,
      defaultSection,
      actionLabel,
      whyItMatters,
    };
  }

  // 3. OPTIONAL (promotional announcements, non-essential recommendations, offers, general tips)
  if (/(PROMOTIONAL|OFFER|SPECIAL_OFFER|ENGAGEMENT_TIP|OPTIONAL_SUGGESTION|MARKETING|NEWSLETTER)/.test(t)) {
    return {
      smartPriority: 'OPTIONAL',
      storagePriority: 'INFORMATIONAL',
      mandatory: false,
      categoryKey: 'UPDATE',
      preferenceKey: 'announcements',
      allowDigest: true,
      requireInteraction: false,
      defaultSection: 'updates',
      actionLabel: 'View Update',
      whyItMatters: 'Optional announcement or offer based on your notification preferences.',
    };
  }

  // 4. INFORMATIONAL (routine project updates, company news, relationship updates, general announcements)
  const isProject = /(PROJECT|PROPERTY|LAYOUT|UNIT)/.test(t);
  const isDoc = /DOCUMENT/.test(t);
  const isBooking = /(BOOKING|PURCHASE)/.test(t);
  const isContact = /(CONVERSATION|MESSAGE|REPLY|SUPPORT|REQUEST)/.test(t);
  const categoryKey: NotificationCategoryKey = isProject
    ? 'PROJECT'
    : isDoc
      ? 'DOCUMENT'
      : isBooking
        ? 'BOOKING'
        : 'UPDATE';
  const preferenceKey: NotificationPreferenceKey = isProject
    ? 'projectUpdates'
    : isDoc
      ? 'documentUpdates'
      : isBooking
        ? 'bookingUpdates'
        : /(ANNOUNCEMENT|COMPANY_NEWS)/.test(t)
          ? 'announcements'
          : 'companyUpdates';
  const defaultSection: ValidCustomerSpaceSection = isProject
    ? 'projects'
    : isDoc
      ? 'documents'
      : isBooking
        ? 'bookings'
        : isContact
          ? 'contact'
          : 'updates';
  const actionLabel = isProject
    ? 'View Project'
    : isDoc
      ? 'View Document'
      : isBooking
        ? 'View Booking'
        : isContact
          ? 'Open Messages'
          : t === 'CUSTOMER_UPDATE'
            ? 'Open Space'
            : 'View Update';
  const whyItMatters = isProject
    ? 'New progress or status information on your linked project.'
    : isDoc
      ? 'Document information available in your personal space.'
      : isBooking
        ? 'Information regarding your booking or purchase record.'
        : 'Company update shared to your Relationship Space.';

  return {
    smartPriority: 'INFORMATIONAL',
    storagePriority: /(RELATIONSHIP_UPDATE|COMPANY_REPLY|HIGH_CONFIDENCE_MATCH|RECOMMENDATION_READY)/.test(t)
      ? 'RELEVANT'
      : 'INFORMATIONAL',
    mandatory: false,
    categoryKey,
    preferenceKey,
    allowDigest: true,
    requireInteraction: false,
    defaultSection,
    actionLabel,
    whyItMatters,
  };
}

/**
 * Classifies an ISO timestamp into TODAY / YESTERDAY / EARLIER relative to `nowDate` (UTC day boundaries).
 */
export function resolveNotificationTimeBucket(
  createdAt?: string | null,
  nowDate: Date = new Date()
): NotificationTimeBucket {
  const ts = createdAt ? Date.parse(createdAt) : NaN;
  if (!Number.isFinite(ts)) return 'EARLIER';
  const startOfTodayUtc = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate());
  const startOfYesterdayUtc = startOfTodayUtc - 86_400_000;
  if (ts >= startOfTodayUtc) return 'TODAY';
  if (ts >= startOfYesterdayUtc) return 'YESTERDAY';
  return 'EARLIER';
}

/**
 * Enriches any persisted notification record into a verified, context-aware notification card payload.
 */
export function enrichNotificationCard(input: {
  eventType: string;
  priority?: string | null;
  deepLink?: string | null;
  audienceType: NotificationDestinationAudience;
  organizationId?: string | null;
  createdAt?: string | null;
  metadata?: Record<string, unknown> | null;
  companyName?: string | null;
  companyLogoUrl?: string | null;
  nowDate?: Date;
}): NotificationCardIntelligence {
  const decision = classifySmartNotificationPriority(input.eventType, input.metadata);
  const smartPriority = input.priority
    ? normalizeSmartPriority(input.priority, input.eventType)
    : decision.smartPriority;
  const validatedSection = extractSafeCustomerSection(input.deepLink) || decision.defaultSection;
  const destCheck = validateNotificationDestination({
    rawUrl: input.deepLink,
    audience: input.audienceType,
    organizationId: input.organizationId,
    allowRawRelationshipToken: false,
  });

  // Override action label if deep link explicitly targets a specific customer section
  let actionLabel = decision.actionLabel;
  if (input.audienceType === 'CUSTOMER') {
    if (validatedSection === 'documents') actionLabel = 'View Document';
    else if (validatedSection === 'bookings') actionLabel = 'View Booking';
    else if (validatedSection === 'projects') actionLabel = 'View Project';
    else if (validatedSection === 'contact') actionLabel = 'Open Messages';
    else if (validatedSection === 'settings' && decision.categoryKey === 'SECURITY') actionLabel = 'Review Security';
  }

  return {
    smartPriority,
    mandatory: decision.mandatory || smartPriority === 'CRITICAL',
    categoryKey: decision.categoryKey,
    preferenceKey: decision.mandatory ? null : decision.preferenceKey,
    actionLabel,
    whyItMatters: decision.whyItMatters,
    validatedSection,
    validatedDestination: destCheck.safePath,
    allowDigest: decision.allowDigest && smartPriority !== 'CRITICAL' && smartPriority !== 'IMPORTANT',
    timeBucket: resolveNotificationTimeBucket(input.createdAt, input.nowDate),
    ...(input.companyName !== undefined ? { companyName: input.companyName } : {}),
    ...(input.companyLogoUrl !== undefined ? { companyLogoUrl: input.companyLogoUrl } : {}),
  };
}

/**
 * Checks whether a customer's optional category preference suppresses push delivery for an event.
 * Mandatory security / critical alerts are NEVER suppressed by optional category toggles.
 */
export function isEventSuppressedByCategoryPreferences(input: {
  eventType: string;
  metadata?: Record<string, unknown> | null;
  categoryPreferences?: Record<string, boolean> | null;
}): { suppressed: boolean; preferenceKey: NotificationPreferenceKey | null; mandatory: boolean } {
  const decision = classifySmartNotificationPriority(input.eventType, input.metadata);
  if (decision.mandatory || !decision.preferenceKey) {
    return { suppressed: false, preferenceKey: null, mandatory: decision.mandatory };
  }
  const prefs = input.categoryPreferences || {};
  const prefVal = prefs[decision.preferenceKey];
  if (prefVal === false) {
    return { suppressed: true, preferenceKey: decision.preferenceKey, mandatory: false };
  }
  return { suppressed: false, preferenceKey: decision.preferenceKey, mandatory: false };
}

function buildDigestSummaryCopy(categoryKey: NotificationCategoryKey, count: number): { title: string; body: string } {
  switch (categoryKey) {
    case 'PROJECT':
      return {
        title: `Your project has ${count} new updates`,
        body: `Grouped ${count} informational project updates. Expand to view every individual update.`,
      };
    case 'DOCUMENT':
      return {
        title: `${count} document updates available`,
        body: `Grouped ${count} document updates. Expand to inspect each document record.`,
      };
    case 'BOOKING':
      return {
        title: `${count} booking activity updates`,
        body: `Grouped ${count} informational booking updates. Expand for full details.`,
      };
    case 'UPDATE':
      return {
        title: `${count} new company updates`,
        body: `Grouped ${count} announcements and updates. Expand to read each message.`,
      };
    default:
      return {
        title: `${count} related notifications`,
        body: `Grouped ${count} informational notifications. Expand to view individual records.`,
      };
  }
}

/**
 * Deterministic view-layer notification digest engine (zero LLM, zero duplicate DB records).
 * - NEVER delays or groups CRITICAL or IMPORTANT notifications (they always remain standalone).
 * - Groups >= `minGroupSize` (default 2) compatible INFORMATIONAL / OPTIONAL items sharing
 *   `(categoryKey, timeBucket)` into a single expandable summary while preserving all `items[]`.
 * - Stable `digestKey` prevents duplicate digest cards on repeated renders/fetches.
 */
export function buildNotificationDigestEntries<T extends DigestableNotificationLike>(
  items: T[],
  options?: { minGroupSize?: number; nowDate?: Date; enableDigest?: boolean }
): NotificationDisplayEntry<T>[] {
  const enableDigest = options?.enableDigest !== false;
  const minGroupSize = Math.max(2, options?.minGroupSize ?? 2);
  const nowDate = options?.nowDate || new Date();

  const buckets = new Map<string, { firstIdx: number; categoryKey: NotificationCategoryKey; timeBucket: NotificationTimeBucket; items: T[] }>();
  const resolvedMeta = items.map(item => {
    const decision = classifySmartNotificationPriority(item.eventType || 'UPDATE', item.metadata);
    const smartPriority = item.intelligence?.smartPriority
      ? normalizeSmartPriority(item.intelligence.smartPriority, item.eventType)
      : normalizeSmartPriority(item.priority, item.eventType);
    const categoryKey = (item.intelligence?.categoryKey as NotificationCategoryKey) || decision.categoryKey;
    const timeBucket = resolveNotificationTimeBucket(item.createdAt, nowDate);
    const eligibleForDigest =
      enableDigest &&
      smartPriority !== 'CRITICAL' &&
      smartPriority !== 'IMPORTANT' &&
      decision.allowDigest;
    return { item, decision, smartPriority, categoryKey, timeBucket, eligibleForDigest };
  });

  resolvedMeta.forEach((entry, idx) => {
    if (!entry.eligibleForDigest) return;
    const key = entry.item.groupKey
      ? `grp:${entry.item.groupKey}:${entry.timeBucket}`
      : `cat:${entry.categoryKey}:${entry.timeBucket}`;
    const existing = buckets.get(key);
    if (existing) {
      existing.items.push(entry.item);
    } else {
      buckets.set(key, {
        firstIdx: idx,
        categoryKey: entry.categoryKey,
        timeBucket: entry.timeBucket,
        items: [entry.item],
      });
    }
  });

  const consumedIds = new Set<string>();
  const digestAtIndex = new Map<number, NotificationDigestGroup<T>>();
  for (const [bucketKey, group] of buckets.entries()) {
    if (group.items.length < minGroupSize) continue;
    for (const it of group.items) consumedIds.add(it.id);
    const copy = buildDigestSummaryCopy(group.categoryKey, group.items.length);
    const leadDecision = classifySmartNotificationPriority(group.items[0].eventType || 'UPDATE', group.items[0].metadata);
    const sortedLeadId = [...group.items.map(i => i.id)].sort()[0] || group.items[0].id;
    digestAtIndex.set(group.firstIdx, {
      kind: 'DIGEST',
      digestKey: `digest:${bucketKey}:${sortedLeadId}:${group.items.length}`,
      categoryKey: group.categoryKey,
      timeBucket: group.timeBucket,
      smartPriority: 'INFORMATIONAL',
      summaryTitle: copy.title,
      summaryBody: copy.body,
      actionLabel: leadDecision.actionLabel,
      defaultSection: leadDecision.defaultSection,
      count: group.items.length,
      unreadCount: group.items.filter(i => !i.isRead).length,
      latestCreatedAt: String(group.items[0].createdAt || ''),
      items: group.items,
    });
  }

  const output: NotificationDisplayEntry<T>[] = [];
  resolvedMeta.forEach((entry, idx) => {
    const digest = digestAtIndex.get(idx);
    if (digest) {
      output.push(digest);
      return;
    }
    if (consumedIds.has(entry.item.id)) return;
    output.push({
      kind: 'SINGLE',
      item: entry.item,
      timeBucket: entry.timeBucket,
    });
  });

  return output;
}

/**
 * Normalizes raw outbox / push provider / subscription status into the honest 7-state
 * Delivery Intelligence lifecycle (CREATED | QUEUED | PROCESSING | PROVIDER_ACCEPTED | FAILED | RETRYING | EXPIRED).
 * Never claims OS notification display was confirmed merely from provider acceptance.
 */
export function normalizeDeliveryLifecycleState(input: {
  outboxStatus?: string | null;
  pushDeliveryStatus?: string | null;
  errorCode?: string | null;
  attemptCount?: number;
  maxAttempts?: number;
}): NormalizedDeliveryLifecycle {
  const out = String(input.outboxStatus || '').trim().toUpperCase();
  const push = String(input.pushDeliveryStatus || '').trim().toUpperCase();
  const errCode = input.errorCode ? String(input.errorCode).trim().slice(0, 80) : null;

  if (
    push === 'EXPIRED' ||
    errCode === 'FCM_TOKEN_UNREGISTERED' ||
    errCode === 'SUBSCRIPTION_EXPIRED' ||
    errCode === 'PUSH_ENDPOINT_EXPIRED'
  ) {
    return {
      state: 'EXPIRED',
      providerAccepted: false,
      displayConfirmedByOs: false,
      retryable: false,
      diagnosticCode: errCode || 'DEVICE_REGISTRATION_EXPIRED',
      explanation: 'Device push registration expired or was unregistered by the browser/OS and has been deactivated.',
    };
  }

  if (out === 'SENT' || out === 'DELIVERED' || push === 'ACCEPTED_BY_PUSH_SERVICE') {
    return {
      state: 'PROVIDER_ACCEPTED',
      providerAccepted: true,
      displayConfirmedByOs: false,
      retryable: false,
      diagnosticCode: null,
      explanation: 'Push provider accepted the message for dispatch. OS display depends on device power, browser, and user notification settings.',
    };
  }

  if (out === 'PROCESSING') {
    return {
      state: 'PROCESSING',
      providerAccepted: false,
      displayConfirmedByOs: false,
      retryable: false,
      diagnosticCode: null,
      explanation: 'Background communication worker currently holds an active lease and is dispatching this notification.',
    };
  }

  if (out === 'RETRY_WAIT') {
    return {
      state: 'RETRYING',
      providerAccepted: false,
      displayConfirmedByOs: false,
      retryable: true,
      diagnosticCode: errCode || 'TRANSIENT_RETRY_SCHEDULED',
      explanation: `Scheduled for automatic retry with exponential backoff (attempt ${input.attemptCount || 1} of ${input.maxAttempts || 5}).`,
    };
  }

  if (out === 'FAILED' || out === 'DEAD_LETTER' || out === 'SUPPRESSED' || push === 'FAILED') {
    return {
      state: 'FAILED',
      providerAccepted: false,
      displayConfirmedByOs: false,
      retryable: false,
      diagnosticCode: errCode || (out === 'SUPPRESSED' ? 'SUPPRESSED_BY_POLICY' : 'PROVIDER_REJECTED'),
      explanation:
        out === 'SUPPRESSED'
          ? 'Delivery suppressed by customer opt-out, quiet hours, or safety policy; stored safely in-app.'
          : 'Push dispatch failed after retries or was rejected by the push provider; notification remains readable in-app.',
    };
  }

  if (out === 'PENDING') {
    return {
      state: 'QUEUED',
      providerAccepted: false,
      displayConfirmedByOs: false,
      retryable: true,
      diagnosticCode: null,
      explanation: 'Queued in durable communication outbox awaiting worker dispatch.',
    };
  }

  return {
    state: 'CREATED',
    providerAccepted: false,
    displayConfirmedByOs: false,
    retryable: false,
    diagnosticCode: null,
    explanation: 'Notification persisted durably in-app; browser push not queued for this record.',
  };
}

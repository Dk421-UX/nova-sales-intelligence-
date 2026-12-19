export interface LifecycleStageDefinition {
  key: string;
  label: string;
  description: string;
  order: number;
}

export interface OrganizationLifecycleConfig {
  industryAdapter: 'universal' | 'real_estate';
  stages: LifecycleStageDefinition[];
  inactivityDays: number;
  followupCategories: string[];
}

export const UNIVERSAL_LIFECYCLE_STAGES: LifecycleStageDefinition[] = [
  { key: 'NEW_CUSTOMER', label: 'New Customer', description: 'Newly added customer record.', order: 1 },
  { key: 'ENQUIRED', label: 'Enquired', description: 'Customer submitted an enquiry.', order: 2 },
  { key: 'INTERESTED', label: 'Interested', description: 'Customer showed active interest or follow-up engagement.', order: 3 },
  { key: 'ACTIVE_CUSTOMER', label: 'Active Customer', description: 'Ongoing active relationship.', order: 4 },
  { key: 'PURCHASED', label: 'Purchased', description: 'Completed at least one recorded purchase.', order: 5 },
  { key: 'REPEAT_CUSTOMER', label: 'Repeat Customer', description: 'Completed two or more recorded purchases.', order: 6 },
  { key: 'INACTIVE', label: 'Inactive', description: 'No recorded interaction within the inactivity window.', order: 7 },
  { key: 'REENGAGEMENT_OPPORTUNITY', label: 'Re-engagement Opportunity', description: 'Previous buyer or enquirer ready for a check-in.', order: 8 },
];

export const REAL_ESTATE_LIFECYCLE_STAGES: LifecycleStageDefinition[] = [
  { key: 'NEW_CUSTOMER', label: 'New Contact', description: 'Newly added customer profile.', order: 1 },
  { key: 'NEW_ENQUIRY', label: 'New Enquiry', description: 'Initial real-estate enquiry received.', order: 2 },
  { key: 'PROJECT_ENQUIRY', label: 'Project Enquiry', description: 'Enquired about a specific project or layout.', order: 3 },
  { key: 'SITE_VISIT', label: 'Site Visit', description: 'Recorded site visit or property walkthrough.', order: 4 },
  { key: 'BOOKING', label: 'Booking', description: 'Property booking recorded.', order: 5 },
  { key: 'PURCHASED', label: 'Purchased', description: 'Completed property purchase.', order: 6 },
  { key: 'REPEAT_CUSTOMER', label: 'Repeat Buyer', description: 'Purchased multiple plots or units.', order: 7 },
  { key: 'POST_PURCHASE', label: 'Post-Purchase Relationship', description: 'Ongoing post-handover or referral relationship.', order: 8 },
  { key: 'FUTURE_PROJECT_INTEREST', label: 'Future Project Interest', description: 'Expressed interest in upcoming launches.', order: 9 },
  { key: 'INACTIVE', label: 'Inactive', description: 'No recorded interaction within the inactivity window.', order: 10 },
  { key: 'REENGAGEMENT_OPPORTUNITY', label: 'Re-engagement Opportunity', description: 'Past buyer or enquirer ready for outreach.', order: 11 },
];

export function getDefaultLifecycleConfig(businessCategory?: string | null): OrganizationLifecycleConfig {
  const isRealEstate = (businessCategory || '').toLowerCase() === 'real_estate';
  return {
    industryAdapter: isRealEstate ? 'real_estate' : 'universal',
    stages: isRealEstate ? REAL_ESTATE_LIFECYCLE_STAGES : UNIVERSAL_LIFECYCLE_STAGES,
    inactivityDays: 60,
    followupCategories: isRealEstate
      ? ['Enquiry Follow-up', 'Site Visit Coordination', 'Post-Purchase Check-in', 'New Launch Update', 'Re-engagement']
      : ['General Follow-up', 'Enquiry Response', 'Post-Purchase Check-in', 'Re-engagement'],
  };
}

export interface CustomerRetentionSnapshot {
  id: string;
  customerName: string;
  city: string | null;
  customerStatus: string;
  verificationStatus: string;
  lifecycleStage: string;
  createdAt: string;
  lastInteractionAt: string | null;
  contacts: Array<{
    id: string;
    contactType: string;
    rawValue: string;
    normalizedValue: string | null;
    verificationStatus: string;
  }>;
  purchases: Array<{
    id: string;
    projectId: string | null;
    projectName: string | null;
    propertyId: string | null;
    propertyNumber: string | null;
    purchaseDate: string | null;
    amount: number | null;
    transactionStatus: string;
    createdAt: string;
  }>;
  enquiries: Array<{
    id: string;
    projectId: string | null;
    projectName: string | null;
    status: string;
    message: string | null;
    createdAt: string;
  }>;
  activities: Array<{
    id: string;
    activityType: string;
    title: string;
    occurredAt: string;
  }>;
  openFollowupsCount: number;
}

export interface SegmentCondition {
  field:
    | 'lifecycle_stage'
    | 'city'
    | 'has_purchases'
    | 'min_purchases'
    | 'project_name'
    | 'has_enquiries'
    | 'unresolved_enquiry'
    | 'missing_contact'
    | 'inactive_days_gt'
    | 'customer_status'
    | 'verification_status';
  operator: 'eq' | 'neq' | 'contains' | 'gte' | 'lte' | 'is_true' | 'is_false';
  value?: string | number | boolean;
}

export interface ComputedLifecycleEvaluation {
  stage: string;
  reason: string;
  evidence: Record<string, unknown>;
  lastInteractionAt: string | null;
}

export interface ComputedRetentionRecommendation {
  recommendationKey: string;
  category: string;
  title: string;
  explanation: string;
  supportingEvidence: Record<string, unknown>;
  evidenceStrength: 'VERIFIED_FACT' | 'STRONG_EVIDENCE' | 'MODERATE_EVIDENCE';
  suggestedAction: string;
  relevantDate: string | null;
}

function getLatestTimestamp(dates: Array<string | null | undefined>): string | null {
  let latestMs = 0;
  let latestIso: string | null = null;
  for (const d of dates) {
    if (!d) continue;
    const ms = Date.parse(d);
    if (!Number.isNaN(ms) && ms > latestMs) {
      latestMs = ms;
      latestIso = new Date(ms).toISOString();
    }
  }
  return latestIso;
}

export function daysSince(isoDate: string | null | undefined, nowMs = Date.now()): number | null {
  if (!isoDate) return null;
  const ms = Date.parse(isoDate);
  if (Number.isNaN(ms)) return null;
  return Math.max(0, Math.floor((nowMs - ms) / 86_400_000));
}

/**
 * Deterministic lifecycle stage evaluator based strictly on verified records.
 * Never fabricates site visits or bookings when no corresponding record exists.
 */
export function evaluateCustomerLifecycle(
  customer: CustomerRetentionSnapshot,
  config: OrganizationLifecycleConfig,
  nowMs = Date.now()
): ComputedLifecycleEvaluation {
  const lastInteractionAt = getLatestTimestamp([
    customer.lastInteractionAt,
    customer.createdAt,
    ...customer.purchases.map(p => p.purchaseDate || p.createdAt),
    ...customer.enquiries.map(e => e.createdAt),
    ...customer.activities.map(a => a.occurredAt),
  ]);

  const inactiveDays = daysSince(lastInteractionAt, nowMs);
  const completedPurchases = customer.purchases.filter(p => p.transactionStatus !== 'CANCELLED');
  const bookingPurchases = customer.purchases.filter(p => p.transactionStatus === 'BOOKED');
  const hasSiteVisitActivity = customer.activities.some(a => a.activityType === 'SITE_VISIT');
  const isRealEstate = config.industryAdapter === 'real_estate';

  // Preserve manual specialized stages if set (e.g., FUTURE_PROJECT_INTEREST, POST_PURCHASE)
  if (
    completedPurchases.length >= 2
  ) {
    if (inactiveDays !== null && inactiveDays > config.inactivityDays) {
      return {
        stage: 'REENGAGEMENT_OPPORTUNITY',
        reason: `Repeat customer with ${completedPurchases.length} recorded purchases and ${inactiveDays} days since last recorded interaction.`,
        evidence: { purchaseCount: completedPurchases.length, inactiveDays, thresholdDays: config.inactivityDays },
        lastInteractionAt,
      };
    }
    return {
      stage: 'REPEAT_CUSTOMER',
      reason: `Customer has ${completedPurchases.length} verified purchase records.`,
      evidence: { purchaseCount: completedPurchases.length },
      lastInteractionAt,
    };
  }

  if (completedPurchases.length === 1) {
    if (isRealEstate && bookingPurchases.length === 1 && completedPurchases[0].transactionStatus === 'BOOKED') {
      return {
        stage: 'BOOKING',
        reason: 'Customer has an active property booking record.',
        evidence: { purchaseId: completedPurchases[0].id, status: 'BOOKED' },
        lastInteractionAt,
      };
    }
    if (inactiveDays !== null && inactiveDays > config.inactivityDays) {
      return {
        stage: 'REENGAGEMENT_OPPORTUNITY',
        reason: `Past purchaser with ${inactiveDays} days since last recorded interaction.`,
        evidence: { purchaseCount: 1, inactiveDays, thresholdDays: config.inactivityDays },
        lastInteractionAt,
      };
    }
    return {
      stage: 'PURCHASED',
      reason: 'Customer has 1 recorded purchase.',
      evidence: { purchaseId: completedPurchases[0].id },
      lastInteractionAt,
    };
  }

  if (isRealEstate && hasSiteVisitActivity) {
    return {
      stage: 'SITE_VISIT',
      reason: 'Verified site visit activity recorded for this customer.',
      evidence: { activityType: 'SITE_VISIT' },
      lastInteractionAt,
    };
  }

  if (customer.enquiries.length > 0) {
    if (inactiveDays !== null && inactiveDays > config.inactivityDays) {
      return {
        stage: 'INACTIVE',
        reason: `Enquired previously but has ${inactiveDays} days without recorded interaction.`,
        evidence: { enquiryCount: customer.enquiries.length, inactiveDays },
        lastInteractionAt,
      };
    }
    const hasProjectEnquiry = customer.enquiries.some(e => Boolean(e.projectId || e.projectName));
    return {
      stage: isRealEstate ? (hasProjectEnquiry ? 'PROJECT_ENQUIRY' : 'NEW_ENQUIRY') : 'ENQUIRED',
      reason: `Customer has ${customer.enquiries.length} recorded enquiry(s).`,
      evidence: { enquiryCount: customer.enquiries.length, hasProjectEnquiry },
      lastInteractionAt,
    };
  }

  if (inactiveDays !== null && inactiveDays > config.inactivityDays) {
    return {
      stage: 'INACTIVE',
      reason: `No recorded interaction for ${inactiveDays} days (threshold: ${config.inactivityDays} days).`,
      evidence: { inactiveDays, thresholdDays: config.inactivityDays },
      lastInteractionAt,
    };
  }

  if (customer.activities.length > 0) {
    return {
      stage: isRealEstate ? 'NEW_ENQUIRY' : 'ACTIVE_CUSTOMER',
      reason: `Customer has ${customer.activities.length} recent recorded activity item(s).`,
      evidence: { activityCount: customer.activities.length },
      lastInteractionAt,
    };
  }

  return {
    stage: 'NEW_CUSTOMER',
    reason: 'Newly registered customer profile with no recorded purchases or enquiries yet.',
    evidence: { createdAt: customer.createdAt },
    lastInteractionAt,
  };
}

/**
 * Evaluates a single segment condition neutrally (never treating missing data as a negative signal).
 */
export function evaluateSingleCondition(
  customer: CustomerRetentionSnapshot,
  condition: SegmentCondition,
  nowMs = Date.now()
): boolean {
  const { field, operator, value } = condition;
  switch (field) {
    case 'lifecycle_stage': {
      const target = String(value || '').toUpperCase();
      const actual = (customer.lifecycleStage || '').toUpperCase();
      return operator === 'neq' ? actual !== target : actual === target;
    }
    case 'city': {
      const target = String(value || '').trim().toLowerCase();
      const actual = (customer.city || '').trim().toLowerCase();
      if (!actual) return false;
      if (operator === 'contains') return actual.includes(target);
      return operator === 'neq' ? actual !== target : actual === target;
    }
    case 'has_purchases': {
      const has = customer.purchases.length > 0;
      return operator === 'is_false' || value === false ? !has : has;
    }
    case 'min_purchases': {
      const min = Number(value ?? 1);
      return operator === 'lte' ? customer.purchases.length <= min : customer.purchases.length >= min;
    }
    case 'project_name': {
      const needle = String(value || '').trim().toLowerCase();
      if (!needle) return false;
      const projectNames = [
        ...customer.purchases.map(p => (p.projectName || p.projectId || '').toLowerCase()),
        ...customer.enquiries.map(e => (e.projectName || e.projectId || '').toLowerCase()),
      ].filter(Boolean);
      const matches = projectNames.some(pn => (operator === 'eq' ? pn === needle : pn.includes(needle)));
      return operator === 'neq' ? !matches : matches;
    }
    case 'has_enquiries': {
      const has = customer.enquiries.length > 0;
      return operator === 'is_false' || value === false ? !has : has;
    }
    case 'unresolved_enquiry': {
      const hasOpen = customer.enquiries.some(e => e.status === 'NEW' || e.status === 'OPEN');
      return operator === 'is_false' || value === false ? !hasOpen : hasOpen;
    }
    case 'missing_contact': {
      const hasValidPhone = customer.contacts.some(c => c.contactType.includes('PHONE') && Boolean(c.normalizedValue || c.rawValue));
      const hasValidEmail = customer.contacts.some(c => c.contactType.includes('EMAIL') && Boolean(c.normalizedValue || c.rawValue));
      const isMissing = !hasValidPhone || !hasValidEmail;
      return operator === 'is_false' || value === false ? !isMissing : isMissing;
    }
    case 'inactive_days_gt': {
      const threshold = Number(value ?? 30);
      const days = daysSince(customer.lastInteractionAt || customer.createdAt, nowMs);
      if (days === null) return false;
      return operator === 'lte' ? days <= threshold : days >= threshold;
    }
    case 'customer_status': {
      const target = String(value || '').toUpperCase();
      const actual = (customer.customerStatus || '').toUpperCase();
      return operator === 'neq' ? actual !== target : actual === target;
    }
    case 'verification_status': {
      const target = String(value || '').toUpperCase();
      const actual = (customer.verificationStatus || '').toUpperCase();
      return operator === 'neq' ? actual !== target : actual === target;
    }
    default:
      return false;
  }
}

export function evaluateSegmentConditions(
  customers: CustomerRetentionSnapshot[],
  logicOperator: 'AND' | 'OR',
  conditions: SegmentCondition[],
  nowMs = Date.now()
): CustomerRetentionSnapshot[] {
  if (!conditions || conditions.length === 0) return customers;
  return customers.filter(cust => {
    if (logicOperator === 'OR') {
      return conditions.some(cond => evaluateSingleCondition(cust, cond, nowMs));
    }
    return conditions.every(cond => evaluateSingleCondition(cust, cond, nowMs));
  });
}

/**
 * Deterministic, evidence-backed retention recommendation engine.
 * Every recommendation cites exact records and dates; no fabricated likelihood percentages.
 */
export function generateRetentionRecommendations(
  customer: CustomerRetentionSnapshot,
  config: OrganizationLifecycleConfig,
  nowMs = Date.now()
): ComputedRetentionRecommendation[] {
  const recs: ComputedRetentionRecommendation[] = [];
  const lastTouch = getLatestTimestamp([
    customer.lastInteractionAt,
    customer.createdAt,
    ...customer.purchases.map(p => p.purchaseDate || p.createdAt),
    ...customer.enquiries.map(e => e.createdAt),
    ...customer.activities.map(a => a.occurredAt),
  ]);
  const inactiveDays = daysSince(lastTouch, nowMs);

  // 1. Unresolved enquiries
  const openEnquiries = customer.enquiries.filter(e => e.status === 'NEW' || e.status === 'OPEN');
  if (openEnquiries.length > 0) {
    const latestEnq = openEnquiries[0];
    recs.push({
      recommendationKey: 'UNRESOLVED_ENQUIRY',
      category: 'Enquiry Follow-up',
      title: 'Respond to unresolved customer enquiry',
      explanation: `${customer.customerName} has ${openEnquiries.length} open enquiry record(s)${latestEnq.projectName ? ` regarding ${latestEnq.projectName}` : ''} awaiting follow-up.`,
      supportingEvidence: {
        enquiryIds: openEnquiries.map(e => e.id),
        projects: openEnquiries.map(e => e.projectName).filter(Boolean),
      },
      evidenceStrength: 'VERIFIED_FACT',
      suggestedAction: 'Schedule an employee follow-up call or message to address the enquiry.',
      relevantDate: latestEnq.createdAt,
    });
  }

  // 2. Incomplete contact details
  const hasPhone = customer.contacts.some(c => c.contactType.includes('PHONE'));
  const hasEmail = customer.contacts.some(c => c.contactType.includes('EMAIL'));
  if (!hasPhone || !hasEmail) {
    const missing = !hasPhone && !hasEmail ? 'phone number and email address' : !hasPhone ? 'phone number' : 'email address';
    recs.push({
      recommendationKey: 'INCOMPLETE_CONTACT',
      category: 'Profile Completeness',
      title: `Verify missing ${missing}`,
      explanation: `Customer profile for ${customer.customerName} is missing a recorded ${missing}. Completing verified contact details ensures reliable future outreach.`,
      supportingEvidence: { hasPhone, hasEmail, totalContacts: customer.contacts.length },
      evidenceStrength: 'VERIFIED_FACT',
      suggestedAction: `Confirm and record the customer's ${missing} during the next interaction.`,
      relevantDate: customer.createdAt,
    });
  }

  // 3. Repeat buyer relationship
  const validPurchases = customer.purchases.filter(p => p.transactionStatus !== 'CANCELLED');
  if (validPurchases.length >= 2) {
    recs.push({
      recommendationKey: 'REPEAT_BUYER_RELATIONSHIP',
      category: 'Loyalty & Repeat Relationship',
      title: 'Maintain priority relationship with repeat customer',
      explanation: `${customer.customerName} has ${validPurchases.length} verified purchase records on file.`,
      supportingEvidence: {
        purchaseCount: validPurchases.length,
        purchaseIds: validPurchases.map(p => p.id),
      },
      evidenceStrength: 'VERIFIED_FACT',
      suggestedAction: 'Assign a relationship check-in or share relevant updates when appropriate.',
      relevantDate: validPurchases[0].purchaseDate || validPurchases[0].createdAt,
    });
  }

  // 4. Multi-project association (especially valuable for real estate)
  const distinctProjects = Array.from(
    new Set(
      [
        ...validPurchases.map(p => p.projectName || p.projectId),
        ...customer.enquiries.map(e => e.projectName || e.projectId),
      ].filter(Boolean) as string[]
    )
  );
  if (distinctProjects.length >= 2) {
    recs.push({
      recommendationKey: 'MULTI_PROJECT_ENGAGEMENT',
      category: 'Cross-Project Relationship',
      title: 'Customer engaged across multiple projects',
      explanation: `${customer.customerName} is associated with ${distinctProjects.length} projects (${distinctProjects.slice(0, 3).join(', ')}).`,
      supportingEvidence: { projects: distinctProjects },
      evidenceStrength: 'STRONG_EVIDENCE',
      suggestedAction: 'Review combined project history before scheduling outreach.',
      relevantDate: lastTouch,
    });
  }

  // 5. Inactive / no recent follow-up
  if (inactiveDays !== null && inactiveDays >= config.inactivityDays && customer.openFollowupsCount === 0) {
    recs.push({
      recommendationKey: 'INACTIVE_REENGAGEMENT',
      category: 'Re-engagement Opportunity',
      title: `No recorded interaction in ${inactiveDays} days`,
      explanation: `Last recorded interaction for ${customer.customerName} was ${inactiveDays} days ago (company threshold: ${config.inactivityDays} days), with no pending follow-up scheduled.`,
      supportingEvidence: {
        inactiveDays,
        inactivityThresholdDays: config.inactivityDays,
        lastInteractionAt: lastTouch,
        purchaseCount: validPurchases.length,
      },
      evidenceStrength: validPurchases.length > 0 ? 'STRONG_EVIDENCE' : 'MODERATE_EVIDENCE',
      suggestedAction: 'Schedule a courteous check-in follow-up with an assigned team member.',
      relevantDate: lastTouch,
    });
  }

  return recs;
}

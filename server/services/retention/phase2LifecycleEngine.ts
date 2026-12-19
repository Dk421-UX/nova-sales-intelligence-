// Phase 2 — Deterministic Customer Lifecycle, Historical Relationship Segmentation & Explainable Retention Engine
// Reuses Stage 6.7 purchaseAndCohortEngine date precision (DAY/MONTH/YEAR/UNKNOWN — NEVER fabricates dates)
// and enforces strict evidence-backed explainability + communication permission checks.

import { DatePrecision, parsePurchaseDate } from '../customer/purchaseAndCohortEngine.ts';

export type Phase2LifecycleClass =
  | 'NEW'
  | 'RECENT'
  | 'ACTIVE'
  | 'RETURNING'
  | 'LONG_TERM'
  | 'AT_RISK'
  | 'INACTIVE';

export type HistoricalRelationshipCohort =
  | 'VERY_OLD'     // >= 5 years
  | 'OLD'          // 2 to < 5 years
  | 'RECENT'       // < 2 years
  | 'UNKNOWN_DATE';

export type CommunicationPermissionState =
  | 'PERMITTED'
  | 'SUPPRESSED'
  | 'OPTED_OUT'
  | 'NO_CONTACT'
  | 'CONSENT_UNKNOWN';

export type DataConfidenceLevel = 'HIGH' | 'MEDIUM' | 'LOW';

export interface Phase2CustomerRecordInput {
  id: string;
  customerName: string;
  city: string | null;
  customerStatus: string;
  verificationStatus: string;
  createdAt: string | null;
  lastInteractionAt: string | null;
  purchaseCount: number;
  earliestPurchaseDate: string | null;
  latestPurchaseDate: string | null;
  totalPurchaseValue: number;
  projectCount: number;
  openFollowupsCount: number;
  overdueFollowupsCount: number;
  assignedToUserId: string | null;
  hasPhone: boolean;
  hasEmail: boolean;
  openIssuesCount: number;
  sourceCoverageCount: number;
  consentStatus: string | null; // 'OPTED_IN' | 'OPTED_OUT' | 'SUPPRESSED' | null
  isSuppressed: boolean;
}

export interface Phase2AttentionItem {
  customerId: string;
  customerName: string;
  city: string | null;
  lifecycleClass: Phase2LifecycleClass;
  historicalCohort: HistoricalRelationshipCohort;
  earliestDatePrecision: DatePrecision;
  earliestDateNormalized: string | null;
  needsAttention: boolean;
  priority: 'HIGH' | 'MEDIUM' | 'LOW';
  reasonCategory:
    | 'OVERDUE_FOLLOWUP'
    | 'DECLINING_ENGAGEMENT'
    | 'REPEAT_PURCHASE_OPPORTUNITY'
    | 'NO_RECENT_INTERACTION'
    | 'DATA_QUALITY_REVIEW'
    | 'HEALTHY';
  whySelected: string;
  evidence: string[];
  dataConfidence: DataConfidenceLevel;
  confidenceNotes: string[];
  suggestedNextAction: string;
  assignedToUserId: string | null;
  communicationPermission: CommunicationPermissionState;
  canContact: boolean;
}

function daysSinceIso(iso: string | null | undefined, nowMs: number): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, Math.floor((nowMs - parsed) / 86_400_000));
}

function yearsFromParsedDate(
  rawDate: string | null,
  nowDate: Date
): { years: number | null; precision: DatePrecision; normalized: string | null; isAmbiguous: boolean } {
  if (!rawDate) return { years: null, precision: 'UNKNOWN', normalized: null, isAmbiguous: false };
  const parsed = parsePurchaseDate(rawDate);
  if (!parsed.isValid || parsed.year === null) {
    return { years: null, precision: 'UNKNOWN', normalized: null, isAmbiguous: parsed.isAmbiguous };
  }
  const nowYear = nowDate.getUTCFullYear();
  const nowMonth = nowDate.getUTCMonth() + 1;
  if (parsed.precision === 'YEAR') {
    return { years: Math.max(0, nowYear - parsed.year), precision: 'YEAR', normalized: parsed.normalized, isAmbiguous: parsed.isAmbiguous };
  }
  const monthsDiff = (nowYear - parsed.year) * 12 + (nowMonth - (parsed.month || 1));
  return {
    years: Math.max(0, Number((monthsDiff / 12).toFixed(2))),
    precision: parsed.precision,
    normalized: parsed.normalized,
    isAmbiguous: parsed.isAmbiguous,
  };
}

export function classifyHistoricalCohort(
  earliestPurchaseDate: string | null,
  nowDate = new Date()
): { cohort: HistoricalRelationshipCohort; years: number | null; precision: DatePrecision; normalized: string | null; isAmbiguous: boolean } {
  const res = yearsFromParsedDate(earliestPurchaseDate, nowDate);
  if (res.years === null) {
    return { cohort: 'UNKNOWN_DATE', ...res };
  }
  if (res.years >= 5) return { cohort: 'VERY_OLD', ...res };
  if (res.years >= 2) return { cohort: 'OLD', ...res };
  return { cohort: 'RECENT', ...res };
}

export function classifyPhase2Lifecycle(
  rec: Phase2CustomerRecordInput,
  inactivityDays = 60,
  nowDate = new Date()
): { lifecycleClass: Phase2LifecycleClass; evidence: string[] } {
  const nowMs = nowDate.getTime();
  const daysSinceCreated = daysSinceIso(rec.createdAt, nowMs);
  const daysSinceInteraction = daysSinceIso(rec.lastInteractionAt, nowMs);
  const earliest = yearsFromParsedDate(rec.earliestPurchaseDate, nowDate);
  const latest = yearsFromParsedDate(rec.latestPurchaseDate, nowDate);
  const evidence: string[] = [];

  if (rec.purchaseCount >= 2) {
    evidence.push(`${rec.purchaseCount} recorded purchases across ${Math.max(1, rec.projectCount)} project(s).`);
  } else if (rec.purchaseCount === 1) {
    evidence.push(`1 recorded purchase${earliest.normalized ? ` (${earliest.normalized}, ${earliest.precision} precision)` : ''}.`);
  }

  if (daysSinceInteraction !== null) {
    evidence.push(`Last recorded interaction ${daysSinceInteraction} day(s) ago.`);
  } else {
    evidence.push('No recorded recent interaction timestamp.');
  }

  // 1. Returning (repeat buyer with 2+ purchases)
  if (rec.purchaseCount >= 2 && (daysSinceInteraction === null || daysSinceInteraction <= inactivityDays * 2)) {
    return { lifecycleClass: 'RETURNING', evidence };
  }

  // 2. At-Risk (overdue follow-up OR past buyer with interaction exceeding inactivity window)
  if (rec.overdueFollowupsCount > 0) {
    evidence.push(`${rec.overdueFollowupsCount} overdue follow-up(s) pending.`);
    return { lifecycleClass: 'AT_RISK', evidence };
  }
  if (
    rec.purchaseCount >= 1 &&
    daysSinceInteraction !== null &&
    daysSinceInteraction > inactivityDays &&
    daysSinceInteraction <= inactivityDays * 3
  ) {
    evidence.push(`Engagement declining (${daysSinceInteraction}d > ${inactivityDays}d threshold).`);
    return { lifecycleClass: 'AT_RISK', evidence };
  }

  // 3. Long-Term relationship (>= 3 years verified purchase history)
  if (earliest.years !== null && earliest.years >= 3) {
    evidence.push(`Long-term relationship (~${earliest.years} yr since ${earliest.normalized}).`);
    return { lifecycleClass: 'LONG_TERM', evidence };
  }

  // 4. Inactive (exceeded inactivity threshold with no recent interaction)
  if (daysSinceInteraction !== null && daysSinceInteraction > inactivityDays) {
    return { lifecycleClass: 'INACTIVE', evidence };
  }
  if (daysSinceInteraction === null && daysSinceCreated !== null && daysSinceCreated > inactivityDays && rec.purchaseCount === 0) {
    evidence.push(`Created ${daysSinceCreated} days ago with zero recorded interactions.`);
    return { lifecycleClass: 'INACTIVE', evidence };
  }

  // 5. Active (recent interaction within inactivity window or open follow-up)
  if ((daysSinceInteraction !== null && daysSinceInteraction <= inactivityDays) || rec.openFollowupsCount > 0) {
    return { lifecycleClass: 'ACTIVE', evidence };
  }

  // 6. Recent (purchased within 1 year or created within 90 days)
  if ((latest.years !== null && latest.years <= 1) || (daysSinceCreated !== null && daysSinceCreated <= 90 && daysSinceCreated > 30)) {
    return { lifecycleClass: 'RECENT', evidence };
  }

  // 7. New (created within 30 days or newly added)
  return { lifecycleClass: 'NEW', evidence };
}

export function resolveCommunicationPermission(rec: Phase2CustomerRecordInput): {
  permission: CommunicationPermissionState;
  canContact: boolean;
} {
  if (!rec.hasPhone && !rec.hasEmail) {
    return { permission: 'NO_CONTACT', canContact: false };
  }
  if (rec.isSuppressed || rec.consentStatus === 'SUPPRESSED') {
    return { permission: 'SUPPRESSED', canContact: false };
  }
  if (rec.consentStatus === 'OPTED_OUT') {
    return { permission: 'OPTED_OUT', canContact: false };
  }
  if (rec.consentStatus === 'OPTED_IN' || rec.consentStatus === 'EXPLICIT_OPT_IN') {
    return { permission: 'PERMITTED', canContact: true };
  }
  return { permission: 'CONSENT_UNKNOWN', canContact: false };
}

export function evaluateCustomerAttentionItem(
  rec: Phase2CustomerRecordInput,
  inactivityDays = 60,
  nowDate = new Date()
): Phase2AttentionItem {
  const { lifecycleClass, evidence } = classifyPhase2Lifecycle(rec, inactivityDays, nowDate);
  const hist = classifyHistoricalCohort(rec.earliestPurchaseDate, nowDate);
  const comm = resolveCommunicationPermission(rec);

  // Data confidence (strictly separate from completeness)
  const confidenceNotes: string[] = [];
  let confScore = 0;
  if (rec.hasPhone || rec.hasEmail) confScore += 2;
  else confidenceNotes.push('Missing reachable phone/email contact.');
  if (rec.sourceCoverageCount > 0 || rec.verificationStatus === 'VERIFIED') confScore += 2;
  else confidenceNotes.push('No verified source provenance attached.');
  if (hist.precision === 'DAY' || hist.precision === 'MONTH') confScore += 1;
  else if (rec.purchaseCount > 0) confidenceNotes.push('Purchase date missing or ambiguous (not fabricated).');
  if (rec.openIssuesCount > 0) {
    confScore = Math.max(0, confScore - 2);
    confidenceNotes.push(`${rec.openIssuesCount} open data-quality/conflict issue(s).`);
  }
  const dataConfidence: DataConfidenceLevel = confScore >= 4 ? 'HIGH' : confScore >= 2 ? 'MEDIUM' : 'LOW';

  // Deterministic attention selection
  let needsAttention = false;
  let priority: 'HIGH' | 'MEDIUM' | 'LOW' = 'LOW';
  let reasonCategory: Phase2AttentionItem['reasonCategory'] = 'HEALTHY';
  let whySelected = 'Customer relationship is up to date with no immediate blockers.';
  let suggestedNextAction = 'Maintain normal relationship cadence.';

  if (rec.overdueFollowupsCount > 0) {
    needsAttention = true;
    priority = 'HIGH';
    reasonCategory = 'OVERDUE_FOLLOWUP';
    whySelected = `${rec.overdueFollowupsCount} scheduled follow-up(s) are overdue.`;
    suggestedNextAction = comm.canContact
      ? 'Complete overdue follow-up and log interaction outcome.'
      : 'Review overdue follow-up internally (verify consent/contact before outreach).';
  } else if (rec.openIssuesCount > 0 || (!rec.hasPhone && !rec.hasEmail)) {
    needsAttention = true;
    priority = 'MEDIUM';
    reasonCategory = 'DATA_QUALITY_REVIEW';
    whySelected = rec.openIssuesCount > 0
      ? `Profile has ${rec.openIssuesCount} unresolved data conflict/quality issue(s).`
      : 'Customer profile is missing both phone and email contact details.';
    suggestedNextAction = 'Verify and resolve profile fields in Data Quality before initiating outreach.';
  } else if (lifecycleClass === 'AT_RISK') {
    needsAttention = true;
    priority = 'HIGH';
    reasonCategory = 'DECLINING_ENGAGEMENT';
    whySelected = `Past buyer engagement has declined past the ${inactivityDays}-day inactivity window.`;
    suggestedNextAction = comm.canContact
      ? 'Send a personalized relationship check-in or relevant project update.'
      : 'Obtain/verify communication consent before re-engagement outreach.';
  } else if (hist.cohort === 'VERY_OLD' || hist.cohort === 'OLD' || lifecycleClass === 'LONG_TERM' || lifecycleClass === 'RETURNING') {
    needsAttention = true;
    priority = 'MEDIUM';
    reasonCategory = 'REPEAT_PURCHASE_OPPORTUNITY';
    whySelected = `${hist.cohort.replace(/_/g, ' ')} buyer relationship (${rec.purchaseCount} purchase(s)) eligible for new-launch or referral engagement.`;
    suggestedNextAction = comm.canContact
      ? 'Match with current available projects/inventory and schedule check-in.'
      : 'Confirm opt-in consent before sending new project recommendations.';
  } else if (lifecycleClass === 'INACTIVE') {
    needsAttention = true;
    priority = 'LOW';
    reasonCategory = 'NO_RECENT_INTERACTION';
    whySelected = `No recorded customer interaction within the past ${inactivityDays} days.`;
    suggestedNextAction = comm.canContact
      ? 'Schedule a polite re-engagement follow-up.'
      : 'Verify contact details and consent status first.';
  }

  return {
    customerId: rec.id,
    customerName: rec.customerName,
    city: rec.city,
    lifecycleClass,
    historicalCohort: hist.cohort,
    earliestDatePrecision: hist.precision,
    earliestDateNormalized: hist.normalized,
    needsAttention,
    priority,
    reasonCategory,
    whySelected,
    evidence,
    dataConfidence,
    confidenceNotes,
    suggestedNextAction,
    assignedToUserId: rec.assignedToUserId,
    communicationPermission: comm.permission,
    canContact: comm.canContact,
  };
}

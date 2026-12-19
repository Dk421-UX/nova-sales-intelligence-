// Stage 6.7 Phase B — Deterministic Purchase-Date Intelligence,
// Configurable Purchase-Recency Cohorts & Explainable Relationship Priority Engine
//
// Design guarantees:
// 1. Month/year-only dates NEVER invent day 01 (precision='MONTH', normalized='YYYY-MM').
// 2. Ambiguous numeric dates (both day & month <= 12) are explicitly flagged unless disambiguated.
// 3. Purchase recency (cohort) and relationship importance (priority) are strictly separate dimensions.
// 4. Missing data is surfaced honestly as missingEvidence — never fabricated or treated as negative wealth.

export type DatePrecision = 'DAY' | 'MONTH' | 'YEAR' | 'UNKNOWN';

export interface ParsedPurchaseDate {
  raw: string | null;
  normalized: string | null; // YYYY-MM-DD (DAY), YYYY-MM (MONTH), YYYY (YEAR), or null
  precision: DatePrecision;
  year: number | null;
  month: number | null;
  day: number | null;
  isValid: boolean;
  isAmbiguous: boolean;
  warning: string | null;
}

const MONTH_NAMES: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function isRealCalendarDate(y: number, m: number, d: number): boolean {
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * Parses Excel serial dates, ISO YYYY-MM-DD, Indian DD/MM/YYYY or DD-MMM-YYYY,
 * Month+Year ("Jun 2024", "2024-06", "06/2024"), and Year-only ("2024").
 * Never fabricates day 01 for month-only values.
 */
export function parsePurchaseDate(
  input: unknown,
  options: { preferDayFirst?: boolean } = {}
): ParsedPurchaseDate {
  const preferDayFirst = options.preferDayFirst !== false; // Indian default DD/MM/YYYY
  if (input === null || input === undefined) {
    return { raw: null, normalized: null, precision: 'UNKNOWN', year: null, month: null, day: null, isValid: false, isAmbiguous: false, warning: 'Purchase date missing.' };
  }

  // Handle numeric Excel serial date (e.g., 45458 -> 2024-06-15)
  if (typeof input === 'number' && Number.isFinite(input)) {
    if (input >= 1900 && input <= 2100 && Number.isInteger(input)) {
      return {
        raw: String(input),
        normalized: String(input),
        precision: 'YEAR',
        year: input,
        month: null,
        day: null,
        isValid: true,
        isAmbiguous: false,
        warning: 'Only purchase year recorded; month and day are unknown.',
      };
    }
    if (input > 20000 && input < 80000) {
      // Excel 1900 date system (accounting for Excel's 1900 leap-year bug at serial 60)
      const epochMs = Date.UTC(1899, 11, 30);
      const dt = new Date(epochMs + Math.round(input) * 86400_000);
      const y = dt.getUTCFullYear();
      const m = dt.getUTCMonth() + 1;
      const d = dt.getUTCDate();
      if (isRealCalendarDate(y, m, d)) {
        return {
          raw: String(input),
          normalized: `${y}-${pad2(m)}-${pad2(d)}`,
          precision: 'DAY',
          year: y,
          month: m,
          day: d,
          isValid: true,
          isAmbiguous: false,
          warning: null,
        };
      }
    }
    return { raw: String(input), normalized: null, precision: 'UNKNOWN', year: null, month: null, day: null, isValid: false, isAmbiguous: false, warning: `Unrecognized numeric date value: ${input}` };
  }

  const raw = String(input).trim();
  if (!raw || /^(n\/?a|na|null|none|-+|unknown|tbd)$/i.test(raw)) {
    return { raw: raw || null, normalized: null, precision: 'UNKNOWN', year: null, month: null, day: null, isValid: false, isAmbiguous: false, warning: 'Purchase date missing.' };
  }

  // Pure numeric string representing Excel serial
  if (/^\d{5}(\.\d+)?$/.test(raw)) {
    const num = Number(raw);
    if (num > 20000 && num < 80000) {
      return parsePurchaseDate(num, options);
    }
  }

  // Year only: "2023"
  if (/^(19|20)\d{2}$/.test(raw)) {
    const y = Number(raw);
    return {
      raw,
      normalized: String(y),
      precision: 'YEAR',
      year: y,
      month: null,
      day: null,
      isValid: true,
      isAmbiguous: false,
      warning: 'Only purchase year recorded; exact month and day were not invented.',
    };
  }

  // ISO full date or timestamp: YYYY-MM-DD...
  const isoDay = raw.match(/^((?:19|20)\d{2})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s].*)?$/);
  if (isoDay) {
    const y = Number(isoDay[1]);
    const m = Number(isoDay[2]);
    const d = Number(isoDay[3]);
    if (isRealCalendarDate(y, m, d)) {
      return { raw, normalized: `${y}-${pad2(m)}-${pad2(d)}`, precision: 'DAY', year: y, month: m, day: d, isValid: true, isAmbiguous: false, warning: null };
    }
    return { raw, normalized: null, precision: 'UNKNOWN', year: null, month: null, day: null, isValid: false, isAmbiguous: false, warning: `Invalid calendar date: ${raw}` };
  }

  // Month/Year ISO: YYYY-MM or YYYY/MM
  const isoMonth = raw.match(/^((?:19|20)\d{2})[-/.](\d{1,2})$/);
  if (isoMonth) {
    const y = Number(isoMonth[1]);
    const m = Number(isoMonth[2]);
    if (m >= 1 && m <= 12) {
      return {
        raw,
        normalized: `${y}-${pad2(m)}`,
        precision: 'MONTH',
        year: y,
        month: m,
        day: null,
        isValid: true,
        isAmbiguous: false,
        warning: 'Month-level precision preserved (exact day was not invented).',
      };
    }
    return { raw, normalized: null, precision: 'UNKNOWN', year: null, month: null, day: null, isValid: false, isAmbiguous: false, warning: `Invalid month in date: ${raw}` };
  }

  // Numeric Month/Year: MM/YYYY or MM-YYYY
  const mY = raw.match(/^(\d{1,2})[-/.]((?:19|20)\d{2})$/);
  if (mY) {
    const m = Number(mY[1]);
    const y = Number(mY[2]);
    if (m >= 1 && m <= 12) {
      return {
        raw,
        normalized: `${y}-${pad2(m)}`,
        precision: 'MONTH',
        year: y,
        month: m,
        day: null,
        isValid: true,
        isAmbiguous: false,
        warning: 'Month-level precision preserved (exact day was not invented).',
      };
    }
    return { raw, normalized: null, precision: 'UNKNOWN', year: null, month: null, day: null, isValid: false, isAmbiguous: false, warning: `Invalid month in date: ${raw}` };
  }

  // Named month + day + year: "15-Jun-2024", "15 June 2024", "Jun 15, 2024"
  const dMonY = raw.match(/^(\d{1,2})[\s\-./,]+([A-Za-z]{3,9})[\s\-./,]+((?:19|20)\d{2}|\d{2})$/);
  if (dMonY) {
    const d = Number(dMonY[1]);
    const m = MONTH_NAMES[dMonY[2].toLowerCase()];
    const rawY = Number(dMonY[3]);
    const y = rawY < 100 ? (rawY >= 70 ? 1900 + rawY : 2000 + rawY) : rawY;
    if (m && isRealCalendarDate(y, m, d)) {
      return { raw, normalized: `${y}-${pad2(m)}-${pad2(d)}`, precision: 'DAY', year: y, month: m, day: d, isValid: true, isAmbiguous: false, warning: null };
    }
  }

  const monDY = raw.match(/^([A-Za-z]{3,9})[\s\-./]+(\d{1,2})[\s,]+((?:19|20)\d{2})$/);
  if (monDY) {
    const m = MONTH_NAMES[monDY[1].toLowerCase()];
    const d = Number(monDY[2]);
    const y = Number(monDY[3]);
    if (m && isRealCalendarDate(y, m, d)) {
      return { raw, normalized: `${y}-${pad2(m)}-${pad2(d)}`, precision: 'DAY', year: y, month: m, day: d, isValid: true, isAmbiguous: false, warning: null };
    }
  }

  // Named Month + Year only: "Jun 2024", "June-2024", "Jun'24"
  const monY = raw.match(/^([A-Za-z]{3,9})[\s\-./',]+((?:19|20)\d{2}|\d{2})$/);
  if (monY) {
    const m = MONTH_NAMES[monY[1].toLowerCase()];
    const rawY = Number(monY[2]);
    const y = rawY < 100 ? (rawY >= 70 ? 1900 + rawY : 2000 + rawY) : rawY;
    if (m && y >= 1900 && y <= 2100) {
      return {
        raw,
        normalized: `${y}-${pad2(m)}`,
        precision: 'MONTH',
        year: y,
        month: m,
        day: null,
        isValid: true,
        isAmbiguous: false,
        warning: 'Month-level precision preserved (exact day was not invented).',
      };
    }
  }

  // Indian / Slash numeric date: DD/MM/YYYY or MM/DD/YYYY (also 2-digit year)
  const slashDate = raw.match(/^(\d{1,2})[-/.](\d{1,2})[-/.]((?:19|20)\d{2}|\d{2})$/);
  if (slashDate) {
    const a = Number(slashDate[1]);
    const b = Number(slashDate[2]);
    const rawY = Number(slashDate[3]);
    const y = rawY < 100 ? (rawY >= 70 ? 1900 + rawY : 2000 + rawY) : rawY;

    const bothCouldBeMonth = a >= 1 && a <= 12 && b >= 1 && b <= 12 && a !== b;
    let d: number;
    let m: number;
    if (a > 12 && b <= 12) {
      d = a;
      m = b;
    } else if (b > 12 && a <= 12) {
      m = a;
      d = b;
    } else if (preferDayFirst) {
      d = a;
      m = b;
    } else {
      m = a;
      d = b;
    }

    if (isRealCalendarDate(y, m, d)) {
      return {
        raw,
        normalized: `${y}-${pad2(m)}-${pad2(d)}`,
        precision: 'DAY',
        year: y,
        month: m,
        day: d,
        isValid: true,
        isAmbiguous: bothCouldBeMonth,
        warning: bothCouldBeMonth
          ? `Ambiguous numeric date '${raw}' (could be DD/MM or MM/DD); interpreted as ${preferDayFirst ? 'DD/MM/YYYY' : 'MM/DD/YYYY'} pending human review.`
          : null,
      };
    }
    return { raw, normalized: null, precision: 'UNKNOWN', year: null, month: null, day: null, isValid: false, isAmbiguous: false, warning: `Invalid numeric date: ${raw}` };
  }

  return { raw, normalized: null, precision: 'UNKNOWN', year: null, month: null, day: null, isValid: false, isAmbiguous: false, warning: `Unparseable purchase date: '${raw}'` };
}

// ============================================================================
// CONFIGURABLE PURCHASE-RECENCY COHORTS (SEPARATE FROM RELATIONSHIP VALUE)
// ============================================================================

export interface CohortRule {
  key: string;
  label: string;
  minDays: number | null; // inclusive if minInclusive=true
  maxDays: number | null; // inclusive if maxInclusive=true
  minInclusive?: boolean;
  maxInclusive?: boolean;
}

export interface CustomerIntelligenceConfig {
  cohorts: CohortRule[];
  dateBasis: 'LATEST_PURCHASE' | 'FIRST_PURCHASE';
  timezone: string;
  priorityWeights: RelationshipPriorityWeights;
}

export interface RelationshipPriorityWeights {
  purchaseCountPoints: number; // per recorded purchase (capped at 3x)
  repeatBuyerBonus: number; // bonus when >= 2 purchases
  recordedValuePoints: number; // when reliable positive purchase amount recorded
  interactionHistoryPoints: number; // when recorded interactions exist
  followupHistoryPoints: number; // when follow-ups exist
  campaignEngagementPoints: number; // when replies or engagement recorded
  preferencesRecordedPoints: number; // when explicit preferences recorded
  verifiedImportanceBonus: number; // when customer has verified status / explicit VIP tag
}

export const DEFAULT_COHORT_RULES: CohortRule[] = [
  { key: 'RECENT_BUYER', label: 'Recent Buyers', minDays: 0, maxDays: 30, minInclusive: true, maxInclusive: true },
  { key: 'EXISTING_BUYER', label: 'Existing Buyers', minDays: 31, maxDays: 365, minInclusive: true, maxInclusive: true },
  { key: 'LONG_TERM_BUYER', label: 'Long-Term Buyers', minDays: 366, maxDays: null, minInclusive: true, maxInclusive: true },
];

export const DEFAULT_RELATIONSHIP_WEIGHTS: RelationshipPriorityWeights = {
  purchaseCountPoints: 15,
  repeatBuyerBonus: 20,
  recordedValuePoints: 10,
  interactionHistoryPoints: 15,
  followupHistoryPoints: 10,
  campaignEngagementPoints: 15,
  preferencesRecordedPoints: 10,
  verifiedImportanceBonus: 15,
};

export const DEFAULT_CUSTOMER_INTELLIGENCE_CONFIG: CustomerIntelligenceConfig = {
  cohorts: DEFAULT_COHORT_RULES,
  dateBasis: 'LATEST_PURCHASE',
  timezone: 'Asia/Kolkata',
  priorityWeights: DEFAULT_RELATIONSHIP_WEIGHTS,
};

export interface PurchaseRecordForCohort {
  id: string;
  purchaseDate?: string | null;
  purchaseDateRaw?: string | null;
  purchaseDatePrecision?: string | null;
  purchaseYear?: number | null;
  purchaseMonth?: number | null;
  amount?: number | null;
  projectName?: string | null;
  propertyNumber?: string | null;
  transactionStatus?: string | null;
}

export interface CohortClassificationResult {
  cohortKey: string;
  cohortLabel: string;
  dateBasisUsed: 'LATEST_PURCHASE' | 'FIRST_PURCHASE';
  anchorPurchaseId: string | null;
  anchorDate: string | null;
  anchorDatePrecision: DatePrecision;
  daysSincePurchase: number | null;
  totalPurchases: number;
  datedPurchasesCount: number;
  explanation: string;
}

function approximatePurchaseTimestampMs(p: PurchaseRecordForCohort): { ts: number | null; precision: DatePrecision; normalized: string | null } {
  if (p.purchaseDate) {
    const parsed = parsePurchaseDate(p.purchaseDate);
    if (parsed.isValid && parsed.year) {
      if (parsed.precision === 'DAY' && parsed.month && parsed.day) {
        return { ts: Date.UTC(parsed.year, parsed.month - 1, parsed.day), precision: 'DAY', normalized: parsed.normalized };
      }
      if (parsed.precision === 'MONTH' && parsed.month) {
        // Use mid-month (15th) ONLY internally for approximate cohort age comparison while keeping stored precision='MONTH'
        return { ts: Date.UTC(parsed.year, parsed.month - 1, 15), precision: 'MONTH', normalized: parsed.normalized };
      }
      if (parsed.precision === 'YEAR') {
        return { ts: Date.UTC(parsed.year, 5, 15), precision: 'YEAR', normalized: parsed.normalized };
      }
    }
  }
  if (p.purchaseYear && p.purchaseMonth) {
    return {
      ts: Date.UTC(p.purchaseYear, p.purchaseMonth - 1, 15),
      precision: 'MONTH',
      normalized: `${p.purchaseYear}-${pad2(p.purchaseMonth)}`,
    };
  }
  if (p.purchaseYear) {
    return { ts: Date.UTC(p.purchaseYear, 5, 15), precision: 'YEAR', normalized: String(p.purchaseYear) };
  }
  return { ts: null, precision: 'UNKNOWN', normalized: null };
}

export function classifyPurchaseCohort(
  purchases: PurchaseRecordForCohort[],
  config: Partial<CustomerIntelligenceConfig> = {},
  referenceDate: Date = new Date()
): CohortClassificationResult {
  const dateBasis = config.dateBasis || DEFAULT_CUSTOMER_INTELLIGENCE_CONFIG.dateBasis;
  const cohorts = config.cohorts && config.cohorts.length > 0 ? config.cohorts : DEFAULT_COHORT_RULES;

  if (!purchases || purchases.length === 0) {
    return {
      cohortKey: 'NO_PURCHASE_RECORDED',
      cohortLabel: 'No Recorded Purchase',
      dateBasisUsed: dateBasis,
      anchorPurchaseId: null,
      anchorDate: null,
      anchorDatePrecision: 'UNKNOWN',
      daysSincePurchase: null,
      totalPurchases: 0,
      datedPurchasesCount: 0,
      explanation: 'No purchase records exist for this customer yet.',
    };
  }

  const dated = purchases
    .map(p => ({ p, ...approximatePurchaseTimestampMs(p) }))
    .filter((x): x is { p: PurchaseRecordForCohort; ts: number; precision: DatePrecision; normalized: string | null } => x.ts !== null);

  if (dated.length === 0) {
    return {
      cohortKey: 'UNCLASSIFIED_DATE_UNKNOWN',
      cohortLabel: 'Unclassified (Date Unknown)',
      dateBasisUsed: dateBasis,
      anchorPurchaseId: purchases[0].id,
      anchorDate: null,
      anchorDatePrecision: 'UNKNOWN',
      daysSincePurchase: null,
      totalPurchases: purchases.length,
      datedPurchasesCount: 0,
      explanation: `${purchases.length} purchase record(s) found, but purchase dates are missing or unverified.`,
    };
  }

  dated.sort((a, b) => a.ts - b.ts);
  const chosen = dateBasis === 'FIRST_PURCHASE' ? dated[0] : dated[dated.length - 1];
  const refUtcMs = Date.UTC(referenceDate.getUTCFullYear(), referenceDate.getUTCMonth(), referenceDate.getUTCDate());
  const daysSince = Math.max(0, Math.floor((refUtcMs - chosen.ts) / 86400_000));

  const matched = cohorts.find(rule => {
    const minOk =
      rule.minDays === null || rule.minDays === undefined
        ? true
        : rule.minInclusive === false
          ? daysSince > rule.minDays
          : daysSince >= rule.minDays;
    const maxOk =
      rule.maxDays === null || rule.maxDays === undefined
        ? true
        : rule.maxInclusive === false
          ? daysSince < rule.maxDays
          : daysSince <= rule.maxDays;
    return minOk && maxOk;
  });

  const precisionNote =
    chosen.precision === 'MONTH'
      ? ' (month-level precision)'
      : chosen.precision === 'YEAR'
        ? ' (year-level precision)'
        : '';

  return {
    cohortKey: matched ? matched.key : 'UNCLASSIFIED_OUT_OF_RANGE',
    cohortLabel: matched ? matched.label : 'Unclassified',
    dateBasisUsed: dateBasis,
    anchorPurchaseId: chosen.p.id,
    anchorDate: chosen.normalized,
    anchorDatePrecision: chosen.precision,
    daysSincePurchase: daysSince,
    totalPurchases: purchases.length,
    datedPurchasesCount: dated.length,
    explanation: `Classified using ${dateBasis === 'FIRST_PURCHASE' ? 'first' : 'latest'} dated purchase (${chosen.normalized}${precisionNote}, ~${daysSince} days ago across ${purchases.length} total purchase record${purchases.length === 1 ? '' : 's'}).`,
  };
}

// ============================================================================
// EXPLAINABLE RELATIONSHIP PRIORITY (STRICTLY SEPARATE FROM PURCHASE RECENCY)
// ============================================================================

export interface RelationshipEvidenceInput {
  purchaseCount: number;
  totalRecordedPurchaseValue: number | null;
  hasReliablePurchaseValue: boolean;
  interactionCount: number;
  lastInteractionAt: string | null;
  followupCount: number;
  openFollowupCount: number;
  campaignReplyCount: number;
  campaignParticipationCount: number;
  hasRecordedPreferences: boolean;
  verificationStatus: string | null;
  explicitImportantFlag?: boolean;
  hasProjectAssociation: boolean;
}

export interface RelationshipPriorityResult {
  priorityLevel: 'HIGH' | 'MEDIUM' | 'STANDARD' | 'INSUFFICIENT_DATA';
  score: number;
  maxPossibleScore: number;
  breakdown: Array<{ dimension: string; points: number; maxPoints: number; basis: string }>;
  supportingEvidence: string[];
  missingEvidence: string[];
  lastRelevantActivity: string | null;
  recommendedNextAction: string;
  disclaimer: string;
}

export function computeRelationshipPriority(
  input: RelationshipEvidenceInput,
  weights: Partial<RelationshipPriorityWeights> = {}
): RelationshipPriorityResult {
  const w: RelationshipPriorityWeights = { ...DEFAULT_RELATIONSHIP_WEIGHTS, ...weights };
  const breakdown: Array<{ dimension: string; points: number; maxPoints: number; basis: string }> = [];
  const supportingEvidence: string[] = [];
  const missingEvidence: string[] = [];

  // 1. Purchase Count (capped at 3x weight)
  const pCap = w.purchaseCountPoints * 3;
  const pPts = Math.min(pCap, Math.max(0, input.purchaseCount) * w.purchaseCountPoints);
  if (input.purchaseCount > 0) {
    breakdown.push({ dimension: 'Recorded Purchases', points: pPts, maxPoints: pCap, basis: `${input.purchaseCount} recorded purchase(s)` });
    supportingEvidence.push(`${input.purchaseCount} verified/recorded purchase${input.purchaseCount === 1 ? '' : 's'}`);
  } else {
    missingEvidence.push('No recorded purchases yet');
  }

  // 2. Repeat Buyer Bonus
  if (input.purchaseCount >= 2) {
    breakdown.push({ dimension: 'Repeat Buyer History', points: w.repeatBuyerBonus, maxPoints: w.repeatBuyerBonus, basis: `Repeat buyer (${input.purchaseCount} purchases)` });
    supportingEvidence.push(`Repeat buyer across ${input.purchaseCount} transactions`);
  }

  // 3. Recorded Purchase Value (only when explicitly recorded & positive; NEVER infers personal wealth)
  if (input.hasReliablePurchaseValue && input.totalRecordedPurchaseValue && input.totalRecordedPurchaseValue > 0) {
    breakdown.push({ dimension: 'Recorded Transaction Value', points: w.recordedValuePoints, maxPoints: w.recordedValuePoints, basis: `Recorded value present` });
    supportingEvidence.push('Reliable purchase amount recorded in ledger');
  } else if (input.purchaseCount > 0) {
    missingEvidence.push('Purchase value not recorded for transactions');
  }

  // 4. Recorded Interactions
  if (input.interactionCount > 0) {
    breakdown.push({ dimension: 'Interaction History', points: w.interactionHistoryPoints, maxPoints: w.interactionHistoryPoints, basis: `${input.interactionCount} recorded interaction(s)` });
    supportingEvidence.push(`${input.interactionCount} recorded relationship interaction${input.interactionCount === 1 ? '' : 's'}`);
  } else {
    missingEvidence.push('No recorded calls, meetings, or interactions');
  }

  // 5. Follow-up History
  if (input.followupCount > 0) {
    breakdown.push({ dimension: 'Follow-Up Continuity', points: w.followupHistoryPoints, maxPoints: w.followupHistoryPoints, basis: `${input.followupCount} follow-up(s) (${input.openFollowupCount} open)` });
    supportingEvidence.push(`${input.followupCount} follow-up record(s)`);
  } else {
    missingEvidence.push('No follow-up history recorded');
  }

  // 6. Campaign Engagement & Replies
  if (input.campaignReplyCount > 0) {
    breakdown.push({ dimension: 'Campaign Engagement', points: w.campaignEngagementPoints, maxPoints: w.campaignEngagementPoints, basis: `${input.campaignReplyCount} recorded reply/replies` });
    supportingEvidence.push(`Replied to ${input.campaignReplyCount} communication(s)`);
  } else if (input.campaignParticipationCount > 0) {
    const partial = Math.round(w.campaignEngagementPoints * 0.4);
    breakdown.push({ dimension: 'Campaign Engagement', points: partial, maxPoints: w.campaignEngagementPoints, basis: `Included in ${input.campaignParticipationCount} campaign(s), no replies yet` });
  } else {
    missingEvidence.push('No campaign engagement history');
  }

  // 7. Recorded Preferences
  if (input.hasRecordedPreferences) {
    breakdown.push({ dimension: 'Explicit Preferences', points: w.preferencesRecordedPoints, maxPoints: w.preferencesRecordedPoints, basis: 'Customer preferences explicitly recorded' });
    supportingEvidence.push('Explicit customer preferences recorded');
  } else {
    missingEvidence.push('Customer preferences not yet recorded');
  }

  // 8. Verified Status / Explicit Importance Flag
  if (input.explicitImportantFlag || input.verificationStatus === 'VERIFIED') {
    breakdown.push({ dimension: 'Verified Relationship Flag', points: w.verifiedImportanceBonus, maxPoints: w.verifiedImportanceBonus, basis: input.explicitImportantFlag ? 'Explicitly marked important' : 'Verified customer record' });
    supportingEvidence.push(input.explicitImportantFlag ? 'Explicitly flagged as important relationship' : 'Identity verified');
  }

  const score = breakdown.reduce((sum, item) => sum + item.points, 0);
  const maxPossibleScore =
    pCap +
    w.repeatBuyerBonus +
    w.recordedValuePoints +
    w.interactionHistoryPoints +
    w.followupHistoryPoints +
    w.campaignEngagementPoints +
    w.preferencesRecordedPoints +
    w.verifiedImportanceBonus;

  let priorityLevel: RelationshipPriorityResult['priorityLevel'] = 'STANDARD';
  if (supportingEvidence.length === 0) {
    priorityLevel = 'INSUFFICIENT_DATA';
  } else if (score >= Math.round(maxPossibleScore * 0.55) || input.purchaseCount >= 2 || input.explicitImportantFlag) {
    priorityLevel = 'HIGH';
  } else if (score >= Math.round(maxPossibleScore * 0.25)) {
    priorityLevel = 'MEDIUM';
  }

  let recommendedNextAction = 'Verify customer contact details and log an initial relationship check-in.';
  if (input.openFollowupCount > 0) {
    recommendedNextAction = `Complete ${input.openFollowupCount} open follow-up task(s) before initiating new outreach.`;
  } else if (input.purchaseCount >= 2 && input.interactionCount === 0) {
    recommendedNextAction = 'Schedule a personal relationship check-in with this repeat buyer and capture current preferences.';
  } else if (priorityLevel === 'HIGH' && !input.hasRecordedPreferences) {
    recommendedNextAction = 'Capture explicit property/project preferences during the next approved contact.';
  } else if (priorityLevel === 'HIGH') {
    recommendedNextAction = 'Review Customer 360 and consider an individualized relationship update or matched inventory preview.';
  } else if (input.purchaseCount > 0 && input.interactionCount === 0) {
    recommendedNextAction = 'Record a post-purchase relationship touchpoint to keep historical ownership active.';
  }

  return {
    priorityLevel,
    score,
    maxPossibleScore,
    breakdown,
    supportingEvidence,
    missingEvidence,
    lastRelevantActivity: input.lastInteractionAt,
    recommendedNextAction,
    disclaimer: 'Calculated strictly from recorded business evidence. Missing fields remain unknown and never imply personal wealth or negative standing.',
  };
}

/**
 * Universal Product / Project Matching Intelligence — Core Types & Adapter Contract.
 * Industry-agnostic foundation: supports real estate, retail, education, healthcare,
 * financial services, and any future catalog domain through CatalogMatchingAdapter.
 */

export const UNIVERSAL_MATCHING_ENGINE_VERSION = 'phase3-universal-v1.0';

export type UniversalAvailabilityStatus =
  | 'AVAILABLE'
  | 'RESERVED'
  | 'BOOKED'
  | 'UNAVAILABLE'
  | 'BLOCKED'
  | 'UNKNOWN';

export type UniversalFreshnessTier = 'FRESH' | 'AGING' | 'STALE' | 'UNKNOWN';
export type ConfidenceTier = 'HIGH' | 'MEDIUM' | 'LOW';

export type EvidenceKind =
  | 'HARD_REQUIREMENT'
  | 'SOFT_PREFERENCE'
  | 'BUSINESS_CONSTRAINT'
  | 'CONTEXT_SIGNAL';

export type EvidenceStatus =
  | 'MATCHED'
  | 'PARTIAL'
  | 'MISMATCH'
  | 'MISSING_ITEM_DATA'
  | 'MISSING_CUSTOMER_PREFERENCE'
  | 'INFO';

export type RecommendationFeedbackStatus =
  | 'PENDING'
  | 'INTERESTED'
  | 'SHORTLISTED'
  | 'SITE_VISIT_SCHEDULED'
  | 'NOT_INTERESTED'
  | 'REJECTED_PRICE'
  | 'REJECTED_LOCATION'
  | 'REJECTED_SIZE'
  | 'CONVERTED';

export type RecommendationOutcomeStatus =
  | 'OPEN'
  | 'FOLLOW_UP_NEEDED'
  | 'WON'
  | 'LOST'
  | 'DEFERRED';

export interface UniversalCatalogItem {
  id: string;
  organizationId: string;
  industry: string;
  itemType: string;
  category: string;
  title: string;
  subtitle?: string | null;
  parentGroupId?: string | null;
  parentGroupName?: string | null;
  location?: string | null;
  city?: string | null;
  price: number | null;
  unitSize: number | null;
  unitSizeLabel?: string | null;
  pricePerUnit?: number | null;
  configuration?: string | null;
  attributes: Record<string, unknown>;
  availabilityStatus: UniversalAvailabilityStatus;
  confirmedAvailable: boolean;
  freshness: {
    tier: UniversalFreshnessTier;
    ageHours: number | null;
    lastVerifiedAt: string | null;
    sourceImportAt: string | null;
    recordUpdatedAt: string | null;
    note: string;
  };
  reliability: {
    trustState: string;
    missingAttributes: string[];
    conflicting: boolean;
  };
}

export interface UniversalCustomerLifecycleContext {
  lifecycleClass: string;
  historicalCohort: string;
  needsAttention: boolean;
  attentionReasons: string[];
  engagementScore: number;
  overdueFollowupCount: number;
  daysSinceLastInteraction: number | null;
  totalPurchases: number;
  totalPurchaseValue: number;
  followUpWorthwhile: boolean;
  followUpRationale: string;
}

export interface UniversalCustomerPreferenceProfile {
  customerId: string;
  customerName: string;
  hasExplicitPreferences: boolean;
  preferenceVerificationStatus?: string | null;
  preferenceSource?: string | null;
  budgetMin: number | null;
  budgetMax: number | null;
  preferredLocations: string[];
  preferredCategories: string[];
  preferredParentGroupIds: string[];
  preferredMinSize: number | null;
  preferredMaxSize: number | null;
  preferredAttributes: Record<string, unknown>;
  historicalPurchases: Array<{
    id: string;
    parentGroupId?: string | null;
    parentGroupName?: string | null;
    category?: string | null;
    amount?: number | null;
    purchaseDate?: string | null;
  }>;
  interactionSignals: Array<{
    id: string;
    type: string;
    summary: string;
    occurredAt: string | null;
  }>;
  lifecycleContext: UniversalCustomerLifecycleContext | null;
}

export interface UniversalHardRequirements {
  maxBudget?: number | null;
  minUnitSize?: number | null;
  requiredParentGroupId?: string | null;
  requiredCategory?: string | null;
  requiredAttributes?: Record<string, string>;
}

export interface UniversalBusinessConstraints {
  excludeUnavailable: boolean;
  excludeUnknownAvailability: boolean;
  excludeConflicting: boolean;
  excludeStaleInventory: boolean;
  freshHours: number;
  agingHours: number;
  maxResults: number;
  minScore?: number | null;
}

export interface UniversalMatchingCriteria {
  configVersion: number;
  hardRequirements: UniversalHardRequirements;
  softWeights: Record<string, number>;
  businessConstraints: UniversalBusinessConstraints;
}

export interface UniversalEvidenceItem {
  criterion: string;
  kind: EvidenceKind;
  status: EvidenceStatus;
  weightConfigured: number;
  weightApplied: number;
  score: number | null;
  detail: string;
  sourceType: 'CATALOG_ITEM' | 'PARENT_GROUP' | 'CUSTOMER_PREFERENCES' | 'PURCHASE_HISTORY' | 'INTERACTION' | 'LIFECYCLE';
  sourceId: string;
}

export interface RecommendationFeedbackRecord {
  id: string;
  organizationId: string;
  customerId: string;
  catalogItemId: string;
  industry: string;
  runId: string | null;
  feedbackStatus: RecommendationFeedbackStatus;
  outcomeStatus: RecommendationOutcomeStatus;
  notes: string | null;
  mismatchReason: string | null;
  matchScoreSnapshot: number | null;
  confidenceSnapshot: number | null;
  recordedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface UniversalRecommendation {
  rank: number;
  customerId: string;
  catalogItemId: string;
  catalogItem: UniversalCatalogItem;
  matchScore: number;
  scoreNotice: string;
  confidence: {
    score: number;
    tier: ConfidenceTier;
    factors: string[];
  };
  matchingReasons: string[];
  missingInformation: string[];
  mismatches: string[];
  evidence: UniversalEvidenceItem[];
  inventoryStatus: UniversalAvailabilityStatus;
  dataFreshness: UniversalCatalogItem['freshness'];
  explanation: string;
  suggestedNextAction: string;
  latestFeedback: RecommendationFeedbackRecord | null;
}

export interface UniversalExcludedCandidate {
  catalogItemId: string;
  title: string;
  parentGroupId: string | null;
  parentGroupName: string | null;
  availabilityStatus: UniversalAvailabilityStatus;
  exclusionCategory:
    | 'UNAVAILABLE'
    | 'UNKNOWN_AVAILABILITY'
    | 'CONFLICTING_INVENTORY'
    | 'STALE_INVENTORY'
    | 'HARD_REQUIREMENT_VIOLATION';
  reasons: string[];
}

export interface UniversalMatchingResult {
  engineVersion: string;
  adapterId: string;
  adapterVersion: string;
  industry: string;
  configVersion: number;
  customerId: string;
  customerName: string;
  preferenceStatus: 'EXPLICIT_RECORDED' | 'NO_EXPLICIT_PREFERENCES';
  lifecycleContext: UniversalCustomerLifecycleContext | null;
  inventoryFreshnessSummary: {
    freshCount: number;
    agingCount: number;
    staleCount: number;
    unknownCount: number;
  };
  candidateCount: number;
  matchedCount: number;
  excludedCount: number;
  recommendations: UniversalRecommendation[];
  excluded: UniversalExcludedCandidate[];
  rankingDisclaimer: string;
}

export interface UniversalMatchingOverrides {
  maxBudgetHard?: number | null;
  minUnitSizeHard?: number | null;
  requiredParentGroupId?: string | null;
  requiredCategory?: string | null;
  preferredLocations?: string[];
  preferredAttributes?: Record<string, unknown>;
  excludeStaleInventory?: boolean;
  limit?: number;
}

export interface SoftCriterionEvaluation {
  criterion: string;
  weightConfigured: number;
  score: number | null; // 0-100 when evaluable; null when data missing
  status: EvidenceStatus;
  detail: string;
  sourceType: UniversalEvidenceItem['sourceType'];
  sourceId: string;
  missingInfoNote?: string | null;
  mismatchNote?: string | null;
  matchReasonNote?: string | null;
}

/**
 * Reusable industry adapter contract.
 * Any industry (real estate, retail, education, healthcare, finance, etc.)
 * implements this interface to plug into UniversalMatchingEngine.
 */
export interface CatalogMatchingAdapter<TCtx = unknown> {
  readonly industry: string;
  readonly adapterId: string;
  readonly adapterVersion: string;
  readonly displayName: string;

  loadCatalogItems(
    ctx: TCtx,
    scope?: { parentGroupId?: string | null }
  ): Promise<UniversalCatalogItem[]>;

  extractCustomerProfile(
    ctx: TCtx,
    customerId: string
  ): Promise<UniversalCustomerPreferenceProfile | null>;

  buildCriteria(
    ctx: TCtx,
    profile: UniversalCustomerPreferenceProfile,
    overrides?: UniversalMatchingOverrides
  ): Promise<UniversalMatchingCriteria>;

  scoreSoftCriteria(
    item: UniversalCatalogItem,
    profile: UniversalCustomerPreferenceProfile,
    criteria: UniversalMatchingCriteria,
    overrides?: UniversalMatchingOverrides
  ): SoftCriterionEvaluation[];

  suggestNextAction(
    item: UniversalCatalogItem,
    profile: UniversalCustomerPreferenceProfile,
    evaluation: {
      matchScore: number;
      confidenceTier: ConfidenceTier;
      missingInformation: string[];
      mismatches: string[];
    }
  ): string;
}

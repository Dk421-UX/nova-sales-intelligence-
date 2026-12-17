import {
  CatalogMatchingAdapter,
  ConfidenceTier,
  RecommendationFeedbackRecord,
  SoftCriterionEvaluation,
  UNIVERSAL_MATCHING_ENGINE_VERSION,
  UniversalCatalogItem,
  UniversalCustomerPreferenceProfile,
  UniversalEvidenceItem,
  UniversalExcludedCandidate,
  UniversalMatchingCriteria,
  UniversalMatchingOverrides,
  UniversalMatchingResult,
  UniversalRecommendation,
} from './types.ts';

const RANKING_DISCLAIMER =
  'Match scores are deterministic compatibility ranking aids based on recorded data — never purchase probabilities. Confidence is computed separately from data completeness and inventory freshness.';

/**
 * Pure deterministic eligibility gate.
 * Strictly separates hard eligibility & business constraints from soft preference scoring.
 * Never recommends unavailable, unknown-availability, or conflicting inventory as available.
 */
export function evaluateItemEligibility(
  item: UniversalCatalogItem,
  criteria: UniversalMatchingCriteria
): UniversalExcludedCandidate | null {
  const { businessConstraints, hardRequirements } = criteria;

  // 1. Business constraint: availability & conflict gates
  if (businessConstraints.excludeConflicting && item.reliability.conflicting) {
    return {
      catalogItemId: item.id,
      title: item.title,
      parentGroupId: item.parentGroupId ?? null,
      parentGroupName: item.parentGroupName ?? null,
      availabilityStatus: item.availabilityStatus,
      exclusionCategory: 'CONFLICTING_INVENTORY',
      reasons: ['Conflicting inventory state detected (active purchase/allocation conflict). Verify before offering.'],
    };
  }

  if (businessConstraints.excludeUnknownAvailability && item.availabilityStatus === 'UNKNOWN') {
    return {
      catalogItemId: item.id,
      title: item.title,
      parentGroupId: item.parentGroupId ?? null,
      parentGroupName: item.parentGroupName ?? null,
      availabilityStatus: item.availabilityStatus,
      exclusionCategory: 'UNKNOWN_AVAILABILITY',
      reasons: ['Inventory availability status is UNKNOWN; cannot recommend as available.'],
    };
  }

  if (businessConstraints.excludeUnavailable && !item.confirmedAvailable) {
    return {
      catalogItemId: item.id,
      title: item.title,
      parentGroupId: item.parentGroupId ?? null,
      parentGroupName: item.parentGroupName ?? null,
      availabilityStatus: item.availabilityStatus,
      exclusionCategory: 'UNAVAILABLE',
      reasons: [`Item status is ${item.availabilityStatus}; unavailable items are excluded from recommendations.`],
    };
  }

  if (businessConstraints.excludeStaleInventory && item.freshness.tier === 'STALE') {
    return {
      catalogItemId: item.id,
      title: item.title,
      parentGroupId: item.parentGroupId ?? null,
      parentGroupName: item.parentGroupName ?? null,
      availabilityStatus: item.availabilityStatus,
      exclusionCategory: 'STALE_INVENTORY',
      reasons: [`Inventory freshness is STALE (${item.freshness.note}). Excluded by organization freshness policy.`],
    };
  }

  // 2. Hard requirement violations (never hidden by high soft scores)
  const hardViolations: string[] = [];

  if (
    hardRequirements.requiredParentGroupId &&
    item.parentGroupId !== hardRequirements.requiredParentGroupId
  ) {
    hardViolations.push(`Outside required group scope (${hardRequirements.requiredParentGroupId}).`);
  }

  if (
    hardRequirements.requiredCategory &&
    item.category.trim().toUpperCase() !== hardRequirements.requiredCategory.trim().toUpperCase()
  ) {
    hardViolations.push(
      `Category '${item.category}' does not satisfy required category '${hardRequirements.requiredCategory}'.`
    );
  }

  if (
    hardRequirements.maxBudget !== null &&
    hardRequirements.maxBudget !== undefined &&
    hardRequirements.maxBudget > 0 &&
    item.price !== null &&
    item.price > hardRequirements.maxBudget
  ) {
    hardViolations.push(
      `Price (${item.price.toLocaleString()}) exceeds maximum budget (${hardRequirements.maxBudget.toLocaleString()}).`
    );
  }

  if (
    hardRequirements.minUnitSize !== null &&
    hardRequirements.minUnitSize !== undefined &&
    hardRequirements.minUnitSize > 0 &&
    item.unitSize !== null &&
    item.unitSize < hardRequirements.minUnitSize
  ) {
    hardViolations.push(
      `Size (${item.unitSize}${item.unitSizeLabel ? ` ${item.unitSizeLabel}` : ''}) is below minimum requirement (${hardRequirements.minUnitSize}).`
    );
  }

  if (hardRequirements.requiredAttributes) {
    for (const [key, expectedVal] of Object.entries(hardRequirements.requiredAttributes)) {
      const actual = item.attributes?.[key];
      if (
        actual !== undefined &&
        actual !== null &&
        String(actual).trim().toLowerCase() !== String(expectedVal).trim().toLowerCase()
      ) {
        hardViolations.push(`Attribute '${key}' (${String(actual)}) does not match required '${expectedVal}'.`);
      }
    }
  }

  if (hardViolations.length > 0) {
    return {
      catalogItemId: item.id,
      title: item.title,
      parentGroupId: item.parentGroupId ?? null,
      parentGroupName: item.parentGroupName ?? null,
      availabilityStatus: item.availabilityStatus,
      exclusionCategory: 'HARD_REQUIREMENT_VIOLATION',
      reasons: hardViolations,
    };
  }

  return null;
}

/**
 * Deterministic confidence score (0-100) + tier, strictly separated from matchScore.
 * Measures how trustworthy and complete the evidence behind the recommendation is.
 */
export function computeRecommendationConfidence(input: {
  item: UniversalCatalogItem;
  profile: UniversalCustomerPreferenceProfile;
  evaluations: SoftCriterionEvaluation[];
}): { score: number; tier: ConfidenceTier; factors: string[] } {
  const { item, profile, evaluations } = input;
  const factors: string[] = [];

  const totalWeight = evaluations.reduce((sum, e) => sum + Math.max(0, e.weightConfigured), 0);
  const evaluableWeight = evaluations
    .filter(e => e.score !== null)
    .reduce((sum, e) => sum + Math.max(0, e.weightConfigured), 0);

  const coverageRatio = totalWeight > 0 ? evaluableWeight / totalWeight : 0;
  let confidence = Math.round(coverageRatio * 65);

  if (!profile.hasExplicitPreferences) {
    factors.push('No explicit customer preferences recorded yet.');
  } else {
    confidence += 15;
    factors.push('Explicit customer preferences are recorded.');
  }

  // Freshness factor (up to +20)
  if (item.freshness.tier === 'FRESH') {
    confidence += 20;
    factors.push('Inventory freshness is FRESH.');
  } else if (item.freshness.tier === 'AGING') {
    confidence += 12;
    factors.push('Inventory freshness is AGING; confirm availability before quoting.');
  } else if (item.freshness.tier === 'STALE') {
    confidence += 2;
    factors.push('Inventory freshness is STALE; re-verification required.');
  } else {
    confidence += 5;
    factors.push('Inventory freshness timestamp is unknown.');
  }

  // Missing item attribute penalty
  if (item.reliability.missingAttributes.length > 0) {
    const penalty = Math.min(20, item.reliability.missingAttributes.length * 6);
    confidence -= penalty;
    factors.push(`Catalog item is missing attributes: ${item.reliability.missingAttributes.join(', ')}.`);
  }

  if (item.reliability.conflicting) {
    confidence -= 25;
    factors.push('Conflicting inventory signal reduces confidence.');
  }

  const clamped = Math.max(5, Math.min(100, Math.round(confidence)));
  const tier: ConfidenceTier = clamped >= 75 ? 'HIGH' : clamped >= 45 ? 'MEDIUM' : 'LOW';
  return { score: clamped, tier, factors };
}

/**
 * Pure deterministic matching pipeline:
 * Customer → Eligibility Filtering → Soft Scoring → Confidence → Ranking → Evidence → Explanation
 */
export function runDeterministicUniversalMatching(input: {
  adapterId: string;
  adapterVersion: string;
  industry: string;
  profile: UniversalCustomerPreferenceProfile;
  items: UniversalCatalogItem[];
  criteria: UniversalMatchingCriteria;
  overrides?: UniversalMatchingOverrides;
  feedbackByItemId?: Map<string, RecommendationFeedbackRecord>;
  scoreSoftCriteria: CatalogMatchingAdapter['scoreSoftCriteria'];
  suggestNextAction: CatalogMatchingAdapter['suggestNextAction'];
}): UniversalMatchingResult {
  const { profile, items, criteria, overrides, feedbackByItemId } = input;

  const freshnessSummary = { freshCount: 0, agingCount: 0, staleCount: 0, unknownCount: 0 };
  for (const item of items) {
    if (item.freshness.tier === 'FRESH') freshnessSummary.freshCount++;
    else if (item.freshness.tier === 'AGING') freshnessSummary.agingCount++;
    else if (item.freshness.tier === 'STALE') freshnessSummary.staleCount++;
    else freshnessSummary.unknownCount++;
  }

  const excluded: UniversalExcludedCandidate[] = [];
  const recommendations: UniversalRecommendation[] = [];

  for (const item of items) {
    const exclusion = evaluateItemEligibility(item, criteria);
    if (exclusion) {
      excluded.push(exclusion);
      continue;
    }

    const softEvaluations = input.scoreSoftCriteria(item, profile, criteria, overrides);

    // Re-normalize weights strictly over evaluable criteria (missing data NEVER earns free points)
    const evaluable = softEvaluations.filter(e => e.score !== null && e.weightConfigured > 0);
    const evaluableWeightSum = evaluable.reduce((s, e) => s + e.weightConfigured, 0);

    let matchScore = 0;
    const evidence: UniversalEvidenceItem[] = [];
    const matchingReasons: string[] = [];
    const mismatches: string[] = [];
    const missingInformation: string[] = [];

    for (const ev of softEvaluations) {
      const weightApplied =
        ev.score !== null && evaluableWeightSum > 0
          ? Number(((ev.weightConfigured / evaluableWeightSum) * 100).toFixed(2))
          : 0;
      if (ev.score !== null && weightApplied > 0) {
        matchScore += (ev.score * weightApplied) / 100;
      }

      evidence.push({
        criterion: ev.criterion,
        kind: 'SOFT_PREFERENCE',
        status: ev.status,
        weightConfigured: ev.weightConfigured,
        weightApplied,
        score: ev.score,
        detail: ev.detail,
        sourceType: ev.sourceType,
        sourceId: ev.sourceId,
      });

      if (ev.matchReasonNote) matchingReasons.push(ev.matchReasonNote);
      if (ev.mismatchNote) mismatches.push(ev.mismatchNote);
      if (ev.missingInfoNote) missingInformation.push(ev.missingInfoNote);
    }

    // Add item reliability missing attributes without duplicating notes
    for (const attr of item.reliability.missingAttributes) {
      const note = `Catalog item is missing '${attr}'.`;
      if (!missingInformation.some(m => m.toLowerCase().includes(attr.toLowerCase()))) {
        missingInformation.push(note);
      }
    }

    // Add purchase history context as informational evidence (NEVER a hard requirement)
    if (profile.historicalPurchases.length > 0) {
      const sameGroupPurchase = item.parentGroupId
        ? profile.historicalPurchases.find(p => p.parentGroupId && p.parentGroupId === item.parentGroupId)
        : null;
      if (sameGroupPurchase) {
        evidence.push({
          criterion: 'purchase_history_context',
          kind: 'CONTEXT_SIGNAL',
          status: 'INFO',
          weightConfigured: 0,
          weightApplied: 0,
          score: null,
          detail: `Customer has prior purchase history in ${sameGroupPurchase.parentGroupName || 'this group'} (contextual signal, not a hard requirement).`,
          sourceType: 'PURCHASE_HISTORY',
          sourceId: sameGroupPurchase.id,
        });
        matchingReasons.push(`Prior purchase familiarity with ${sameGroupPurchase.parentGroupName || item.parentGroupName || 'this group'}.`);
      }
    }

    const finalScore = Number(Math.max(0, Math.min(100, matchScore)).toFixed(1));
    if (
      criteria.businessConstraints.minScore !== null &&
      criteria.businessConstraints.minScore !== undefined &&
      finalScore < criteria.businessConstraints.minScore
    ) {
      continue;
    }

    const confidence = computeRecommendationConfidence({ item, profile, evaluations: softEvaluations });

    const explanationParts: string[] = [];
    if (matchingReasons.length > 0) {
      explanationParts.push(`Matches: ${matchingReasons.slice(0, 3).join('; ')}.`);
    } else if (!profile.hasExplicitPreferences) {
      explanationParts.push('Confirmed available item; record explicit customer preferences to unlock personalized scoring.');
    } else {
      explanationParts.push('Confirmed available item passing hard eligibility gates.');
    }
    if (mismatches.length > 0) {
      explanationParts.push(`Mismatches: ${mismatches.slice(0, 2).join('; ')}.`);
    }
    if (missingInformation.length > 0) {
      explanationParts.push(`Missing data: ${missingInformation.slice(0, 2).join('; ')}.`);
    }

    const suggestedNextAction = input.suggestNextAction(item, profile, {
      matchScore: finalScore,
      confidenceTier: confidence.tier,
      missingInformation,
      mismatches,
    });

    recommendations.push({
      rank: 0,
      customerId: profile.customerId,
      catalogItemId: item.id,
      catalogItem: item,
      matchScore: finalScore,
      scoreNotice: RANKING_DISCLAIMER,
      confidence,
      matchingReasons,
      missingInformation,
      mismatches,
      evidence,
      inventoryStatus: item.availabilityStatus,
      dataFreshness: item.freshness,
      explanation: explanationParts.join(' '),
      suggestedNextAction,
      latestFeedback: feedbackByItemId?.get(item.id) || null,
    });
  }

  // Deterministic ranking: matchScore desc → confidence.score desc → freshness tier → price asc → id asc
  const freshnessRank: Record<string, number> = { FRESH: 0, AGING: 1, UNKNOWN: 2, STALE: 3 };
  recommendations.sort((a, b) => {
    if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
    if (b.confidence.score !== a.confidence.score) return b.confidence.score - a.confidence.score;
    const fa = freshnessRank[a.dataFreshness.tier] ?? 9;
    const fb = freshnessRank[b.dataFreshness.tier] ?? 9;
    if (fa !== fb) return fa - fb;
    const pa = a.catalogItem.price ?? Number.MAX_SAFE_INTEGER;
    const pb = b.catalogItem.price ?? Number.MAX_SAFE_INTEGER;
    if (pa !== pb) return pa - pb;
    return a.catalogItemId.localeCompare(b.catalogItemId);
  });

  const maxResults = Math.max(1, Math.min(200, criteria.businessConstraints.maxResults || 50));
  const capped = recommendations.slice(0, maxResults).map((rec, idx) => ({
    ...rec,
    rank: idx + 1,
  }));

  return {
    engineVersion: UNIVERSAL_MATCHING_ENGINE_VERSION,
    adapterId: input.adapterId,
    adapterVersion: input.adapterVersion,
    industry: input.industry,
    configVersion: criteria.configVersion,
    customerId: profile.customerId,
    customerName: profile.customerName,
    preferenceStatus: profile.hasExplicitPreferences ? 'EXPLICIT_RECORDED' : 'NO_EXPLICIT_PREFERENCES',
    lifecycleContext: profile.lifecycleContext,
    inventoryFreshnessSummary: freshnessSummary,
    candidateCount: items.length,
    matchedCount: capped.length,
    excludedCount: excluded.length,
    recommendations: capped,
    excluded,
    rankingDisclaimer: RANKING_DISCLAIMER,
  };
}

/**
 * Industry adapter registry so any vertical (real_estate, retail, education, healthcare, finance)
 * can register its own CatalogMatchingAdapter cleanly without touching the universal core.
 */
export class CatalogMatchingRegistry<TCtx = unknown> {
  private readonly adapters = new Map<string, CatalogMatchingAdapter<TCtx>>();

  register(adapter: CatalogMatchingAdapter<TCtx>): void {
    this.adapters.set(adapter.industry.trim().toLowerCase(), adapter);
  }

  get(industry: string): CatalogMatchingAdapter<TCtx> | undefined {
    return this.adapters.get(industry.trim().toLowerCase());
  }

  list(): Array<{ industry: string; adapterId: string; adapterVersion: string; displayName: string }> {
    return Array.from(this.adapters.values()).map(a => ({
      industry: a.industry,
      adapterId: a.adapterId,
      adapterVersion: a.adapterVersion,
      displayName: a.displayName,
    }));
  }
}

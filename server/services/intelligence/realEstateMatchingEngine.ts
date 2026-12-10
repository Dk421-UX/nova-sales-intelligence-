export const MATCHING_ALGORITHM_VERSION = 'stage54-v1.0';

export type AvailabilityCategory = 'AVAILABLE' | 'RESERVED' | 'BOOKED' | 'SOLD' | 'BLOCKED' | 'UNKNOWN';
export type InventoryFreshnessTier = 'FRESH' | 'AGING' | 'STALE' | 'UNKNOWN';
export type PropertyTrustState = 'VERIFIED' | 'SOURCE_BACKED' | 'NORMALIZED' | 'CONFLICTING' | 'UNKNOWN';

export interface MatchingWeights {
  budget: number;
  area: number;
  location: number;
  facing: number;
  propertyType: number;
  otherPreferences: number;
}

export interface OrganizationMatchingConfig {
  configVersion: number;
  weights: MatchingWeights;
  freshHours: number;
  agingHours: number;
  excludeStaleInventory: boolean;
}

export const DEFAULT_MATCHING_WEIGHTS: MatchingWeights = {
  budget: 30,
  area: 25,
  location: 20,
  facing: 10,
  propertyType: 10,
  otherPreferences: 5,
};

export const DEFAULT_MATCHING_CONFIG: OrganizationMatchingConfig = {
  configVersion: 1,
  weights: { ...DEFAULT_MATCHING_WEIGHTS },
  freshHours: 24,
  agingHours: 168,
  excludeStaleInventory: false,
};

export interface PropertyIntelligenceInput {
  id: string;
  projectId: string;
  projectName: string;
  projectLocation: string;
  projectCity: string;
  propertyNumber: string;
  propertyType: string;
  status: string | null | undefined;
  areaSqft: number | null;
  facing: string | null;
  price: number | null;
  sectionOrPhase?: string | null;
  unitType?: string | null;
  isArchived?: boolean;
  recordUpdatedAt?: string | null;
  sourceImportTimestamp?: string | null;
  lastVerifiedInventoryAt?: string | null;
  hasActivePurchaseConflict?: boolean;
  customAttributes?: Record<string, unknown>;
}

export interface AssessedPropertyIntelligence {
  propertyId: string;
  projectId: string;
  projectName: string;
  projectLocation: string;
  projectCity: string;
  propertyNumber: string;
  propertyType: string;
  availabilityStatus: AvailabilityCategory;
  confirmedAvailable: boolean;
  areaSqft: number | null;
  facing: string | null;
  price: number | null;
  pricePerSqft: number | null;
  sectionOrPhase: string | null;
  unitType: string | null;
  freshness: {
    tier: InventoryFreshnessTier;
    recordUpdatedAt: string | null;
    sourceImportTimestamp: string | null;
    lastVerifiedInventoryAt: string | null;
    ageHours: number | null;
    note: string;
  };
  reliability: {
    trustState: PropertyTrustState;
    missingAttributes: string[];
    conflicting: boolean;
  };
}

export interface CustomerMatchingInput {
  customerId: string;
  customerName?: string;
  explicitPreferences: {
    preferredCities: string[];
    preferredCategories: string[];
    budgetMin: number | null;
    budgetMax: number | null;
    preferredAreaMinSqft: number | null;
    preferredAreaMaxSqft: number | null;
    preferredFacing: string | null;
    customPreferences?: Record<string, unknown>;
    verificationStatus?: string;
    preferenceSource?: string;
  } | null;
  historicalPurchases: Array<{
    id: string;
    projectId?: string | null;
    projectName?: string | null;
    amount?: number | null;
  }>;
}

export interface MatchingConstraintOverrides {
  maxBudgetHard?: number | null;
  minAreaSqftHard?: number | null;
  requiredProjectId?: string | null;
  mandatoryPropertyType?: string | null;
  preferredFacing?: string | null;
  preferredCities?: string[];
  excludeStaleInventory?: boolean;
}

export interface DimensionScoreBreakdown {
  dimension: 'budget' | 'area' | 'location' | 'facing' | 'propertyType' | 'otherPreferences';
  weightConfigured: number;
  weightApplied: number;
  score: number | null; // 0-100 when evaluable; null when data missing
  status: 'MATCHED' | 'PARTIAL' | 'UNMATCHED' | 'MISSING_PROPERTY_DATA' | 'MISSING_CUSTOMER_PREFERENCE';
  explanation: string;
}

export interface RankedPropertyMatch {
  rank: number;
  property: AssessedPropertyIntelligence;
  compatibilityScore: number; // 0-100 ranking aid (NEVER a purchase probability!)
  scoreNotice: string;
  dimensions: DimensionScoreBreakdown[];
  matchedPreferences: string[];
  unmatchedPreferences: string[];
  missingInformation: string[];
  conflictingInformation: string[];
  explanation: string;
  sourceReferences: Array<{ type: 'PROPERTY' | 'PROJECT' | 'PREFERENCES' | 'PURCHASE_CONTEXT'; id: string; label: string }>;
}

export interface ExcludedPropertyRecord {
  propertyId: string;
  projectId: string;
  projectName: string;
  propertyNumber: string;
  availabilityStatus: AvailabilityCategory;
  exclusionCategory: 'UNAVAILABLE' | 'UNKNOWN_AVAILABILITY' | 'CONFLICTING_INVENTORY' | 'STALE_INVENTORY' | 'HARD_CONSTRAINT_VIOLATION';
  reasons: string[];
}

export interface PropertyMatchingExecutionResult {
  algorithmVersion: string;
  configVersion: number;
  weightsNormalized: MatchingWeights;
  customerId: string;
  preferenceStatus: 'EXPLICIT_RECORDED' | 'NO_EXPLICIT_PREFERENCES';
  historicalPurchaseContextCount: number;
  inventoryFreshnessSummary: {
    freshCount: number;
    agingCount: number;
    staleCount: number;
    unknownCount: number;
  };
  candidateCount: number;
  matchedCount: number;
  excludedCount: number;
  matches: RankedPropertyMatch[];
  excluded: ExcludedPropertyRecord[];
  rankingDisclaimer: string;
}

function normalizeAvailability(raw?: string | null): AvailabilityCategory {
  const s = String(raw || '').trim().toUpperCase();
  if (s === 'AVAILABLE') return 'AVAILABLE';
  if (s === 'RESERVED') return 'RESERVED';
  if (s === 'BOOKED') return 'BOOKED';
  if (s === 'SOLD' || s === 'REGISTERED') return 'SOLD';
  if (s === 'BLOCKED') return 'BLOCKED';
  return 'UNKNOWN';
}

export function normalizeWeights(raw?: Partial<MatchingWeights>): MatchingWeights {
  const merged: MatchingWeights = {
    budget: Math.max(0, Number(raw?.budget ?? DEFAULT_MATCHING_WEIGHTS.budget)),
    area: Math.max(0, Number(raw?.area ?? DEFAULT_MATCHING_WEIGHTS.area)),
    location: Math.max(0, Number(raw?.location ?? DEFAULT_MATCHING_WEIGHTS.location)),
    facing: Math.max(0, Number(raw?.facing ?? DEFAULT_MATCHING_WEIGHTS.facing)),
    propertyType: Math.max(0, Number(raw?.propertyType ?? DEFAULT_MATCHING_WEIGHTS.propertyType)),
    otherPreferences: Math.max(0, Number(raw?.otherPreferences ?? DEFAULT_MATCHING_WEIGHTS.otherPreferences)),
  };
  const sum = merged.budget + merged.area + merged.location + merged.facing + merged.propertyType + merged.otherPreferences;
  if (sum <= 0) return { ...DEFAULT_MATCHING_WEIGHTS };
  return {
    budget: Number(((merged.budget / sum) * 100).toFixed(2)),
    area: Number(((merged.area / sum) * 100).toFixed(2)),
    location: Number(((merged.location / sum) * 100).toFixed(2)),
    facing: Number(((merged.facing / sum) * 100).toFixed(2)),
    propertyType: Number(((merged.propertyType / sum) * 100).toFixed(2)),
    otherPreferences: Number(((merged.otherPreferences / sum) * 100).toFixed(2)),
  };
}

/**
 * Assesses property availability, freshness (distinguishing DB update vs verified/source import timestamp),
 * price per sq.ft., and missing/conflicting attributes without inventing missing values.
 */
export function assessPropertyIntelligence(
  prop: PropertyIntelligenceInput,
  cfg: Pick<OrganizationMatchingConfig, 'freshHours' | 'agingHours'> = DEFAULT_MATCHING_CONFIG,
  nowMs = Date.now()
): AssessedPropertyIntelligence {
  const availabilityStatus = normalizeAvailability(prop.status);
  const pricePerSqft =
    prop.price !== null && prop.price > 0 && prop.areaSqft !== null && prop.areaSqft > 0
      ? Number((prop.price / prop.areaSqft).toFixed(2))
      : null;

  // Distinguish lastVerifiedInventoryAt / sourceImportTimestamp from mere DB recordUpdatedAt
  const authoritativeTs = prop.lastVerifiedInventoryAt || prop.sourceImportTimestamp || null;
  let tier: InventoryFreshnessTier = 'UNKNOWN';
  let ageHours: number | null = null;
  let note = 'No verified inventory or source import timestamp recorded; verify current availability before quoting.';

  if (authoritativeTs) {
    const ms = Date.parse(authoritativeTs);
    if (!Number.isNaN(ms)) {
      ageHours = Math.max(0, Number(((nowMs - ms) / 3600_000).toFixed(1)));
      if (ageHours <= cfg.freshHours) {
        tier = 'FRESH';
        note = `Verified inventory snapshot is ${ageHours}h old (within ${cfg.freshHours}h fresh window).`;
      } else if (ageHours <= cfg.agingHours) {
        tier = 'AGING';
        note = `Verified inventory snapshot is ${ageHours}h old (aging window: ${cfg.freshHours}h–${cfg.agingHours}h).`;
      } else {
        tier = 'STALE';
        note = `Inventory snapshot is ${ageHours}h old (exceeds ${cfg.agingHours}h threshold); re-verify before confirming.`;
      }
    }
  } else if (prop.recordUpdatedAt) {
    const ms = Date.parse(prop.recordUpdatedAt);
    if (!Number.isNaN(ms)) {
      ageHours = Math.max(0, Number(((nowMs - ms) / 3600_000).toFixed(1)));
      // Never interpret a mere DB recordUpdatedAt as FRESH or AGING verified inventory!
      tier = 'UNKNOWN';
      note = `Only record update timestamp (${ageHours}h ago) is available; no verified inventory or source import timestamp exists.`;
    }
  }

  const missingAttributes: string[] = [];
  if (prop.areaSqft === null || prop.areaSqft <= 0) missingAttributes.push('area_sqft');
  if (prop.price === null || prop.price <= 0) missingAttributes.push('price');
  if (!prop.facing || !prop.facing.trim()) missingAttributes.push('facing');
  if (!prop.projectCity && !prop.projectLocation) missingAttributes.push('location');

  const conflicting = Boolean(prop.hasActivePurchaseConflict && availabilityStatus === 'AVAILABLE');
  let trustState: PropertyTrustState = 'UNKNOWN';
  if (conflicting) trustState = 'CONFLICTING';
  else if (authoritativeTs && missingAttributes.length === 0) trustState = 'VERIFIED';
  else if (authoritativeTs) trustState = 'SOURCE_BACKED';
  else if (prop.recordUpdatedAt) trustState = 'NORMALIZED';

  const confirmedAvailable = availabilityStatus === 'AVAILABLE' && !conflicting && !prop.isArchived;

  return {
    propertyId: prop.id,
    projectId: prop.projectId,
    projectName: prop.projectName,
    projectLocation: prop.projectLocation,
    projectCity: prop.projectCity,
    propertyNumber: prop.propertyNumber,
    propertyType: prop.propertyType,
    availabilityStatus,
    confirmedAvailable,
    areaSqft: prop.areaSqft,
    facing: prop.facing,
    price: prop.price,
    pricePerSqft,
    sectionOrPhase: prop.sectionOrPhase || null,
    unitType: prop.unitType || null,
    freshness: {
      tier,
      recordUpdatedAt: prop.recordUpdatedAt || null,
      sourceImportTimestamp: prop.sourceImportTimestamp || null,
      lastVerifiedInventoryAt: prop.lastVerifiedInventoryAt || null,
      ageHours,
      note,
    },
    reliability: {
      trustState,
      missingAttributes,
      conflicting,
    },
  };
}

/**
 * 10-Step Deterministic, Explainable Customer-to-Property Matching Engine (Stage 5.4).
 * - Excludes unavailable, unknown, conflicting, and (when configured) stale inventory.
 * - Enforces hard constraints strictly (never hidden by high soft scores).
 * - Never treats missing property or customer attributes as positive matches.
 * - Never treats historical purchases as current hard requirements.
 * - Scores are ranking aids, NEVER purchase probabilities.
 */
export function matchCustomerToProperties(input: {
  customer: CustomerMatchingInput;
  properties: PropertyIntelligenceInput[];
  config?: OrganizationMatchingConfig;
  overrides?: MatchingConstraintOverrides;
  nowMs?: number;
}): PropertyMatchingExecutionResult {
  const cfg = input.config || DEFAULT_MATCHING_CONFIG;
  const weights = normalizeWeights(cfg.weights);
  const nowMs = input.nowMs ?? Date.now();
  const overrides = input.overrides || {};
  const pref = input.customer.explicitPreferences;

  const excludeStale = overrides.excludeStaleInventory ?? cfg.excludeStaleInventory;
  const maxBudgetHard = overrides.maxBudgetHard !== undefined ? overrides.maxBudgetHard : (pref?.budgetMax ?? null);
  const minAreaSqftHard = overrides.minAreaSqftHard !== undefined ? overrides.minAreaSqftHard : (pref?.preferredAreaMinSqft ?? null);
  const requiredProjectId = overrides.requiredProjectId || null;
  const mandatoryPropertyType = overrides.mandatoryPropertyType ? overrides.mandatoryPropertyType.trim().toUpperCase() : null;

  const targetCities = (overrides.preferredCities && overrides.preferredCities.length > 0
    ? overrides.preferredCities
    : (pref?.preferredCities || [])
  ).map(c => c.trim().toLowerCase()).filter(Boolean);
  const targetFacing = (overrides.preferredFacing !== undefined ? overrides.preferredFacing : pref?.preferredFacing)?.trim().toLowerCase() || null;
  const targetCategories = (pref?.preferredCategories || []).map(c => c.trim().toUpperCase()).filter(Boolean);

  const assessedList = input.properties
    .filter(p => !p.isArchived)
    .map(p => assessPropertyIntelligence(p, cfg, nowMs));

  const freshnessSummary = { freshCount: 0, agingCount: 0, staleCount: 0, unknownCount: 0 };
  for (const a of assessedList) {
    if (a.freshness.tier === 'FRESH') freshnessSummary.freshCount++;
    else if (a.freshness.tier === 'AGING') freshnessSummary.agingCount++;
    else if (a.freshness.tier === 'STALE') freshnessSummary.staleCount++;
    else freshnessSummary.unknownCount++;
  }

  const excluded: ExcludedPropertyRecord[] = [];
  const matches: RankedPropertyMatch[] = [];

  for (const prop of assessedList) {
    // Steps 4 & 5: Exclude unavailable, unknown, conflicting, or optionally stale inventory
    if (prop.reliability.conflicting) {
      excluded.push({
        propertyId: prop.propertyId,
        projectId: prop.projectId,
        projectName: prop.projectName,
        propertyNumber: prop.propertyNumber,
        availabilityStatus: prop.availabilityStatus,
        exclusionCategory: 'CONFLICTING_INVENTORY',
        reasons: ['Marked AVAILABLE but linked to an active purchase record; excluded until status conflict is resolved.'],
      });
      continue;
    }

    if (prop.availabilityStatus === 'UNKNOWN') {
      excluded.push({
        propertyId: prop.propertyId,
        projectId: prop.projectId,
        projectName: prop.projectName,
        propertyNumber: prop.propertyNumber,
        availabilityStatus: prop.availabilityStatus,
        exclusionCategory: 'UNKNOWN_AVAILABILITY',
        reasons: ['Availability status is UNKNOWN; never recommended as available.'],
      });
      continue;
    }

    if (prop.availabilityStatus !== 'AVAILABLE') {
      excluded.push({
        propertyId: prop.propertyId,
        projectId: prop.projectId,
        projectName: prop.projectName,
        propertyNumber: prop.propertyNumber,
        availabilityStatus: prop.availabilityStatus,
        exclusionCategory: 'UNAVAILABLE',
        reasons: [`Property status is ${prop.availabilityStatus} (only AVAILABLE inventory is eligible).`],
      });
      continue;
    }

    if (excludeStale && (prop.freshness.tier === 'STALE' || prop.freshness.tier === 'UNKNOWN')) {
      excluded.push({
        propertyId: prop.propertyId,
        projectId: prop.projectId,
        projectName: prop.projectName,
        propertyNumber: prop.propertyNumber,
        availabilityStatus: prop.availabilityStatus,
        exclusionCategory: 'STALE_INVENTORY',
        reasons: [`Excluded by freshness policy: ${prop.freshness.note}`],
      });
      continue;
    }

    // Step 6: Hard constraints (never hidden by soft score!)
    const hardViolations: string[] = [];
    if (requiredProjectId && prop.projectId !== requiredProjectId) {
      hardViolations.push(`Outside required project scope (${requiredProjectId}).`);
    }
    if (mandatoryPropertyType && prop.propertyType.toUpperCase() !== mandatoryPropertyType) {
      hardViolations.push(`Property type '${prop.propertyType}' does not match mandatory type '${mandatoryPropertyType}'.`);
    }
    if (maxBudgetHard !== null && prop.price !== null && prop.price > maxBudgetHard) {
      hardViolations.push(`Price (${prop.price.toLocaleString()}) exceeds maximum budget (${maxBudgetHard.toLocaleString()}).`);
    }
    if (minAreaSqftHard !== null && prop.areaSqft !== null && prop.areaSqft < minAreaSqftHard) {
      hardViolations.push(`Area (${prop.areaSqft} sq.ft.) is below minimum required area (${minAreaSqftHard} sq.ft.).`);
    }

    if (hardViolations.length > 0) {
      excluded.push({
        propertyId: prop.propertyId,
        projectId: prop.projectId,
        projectName: prop.projectName,
        propertyNumber: prop.propertyNumber,
        availabilityStatus: prop.availabilityStatus,
        exclusionCategory: 'HARD_CONSTRAINT_VIOLATION',
        reasons: hardViolations,
      });
      continue;
    }

    // Step 7: Soft preference compatibility across 6 configurable dimensions
    // CRITICAL: Missing property data OR missing customer preferences NEVER count as a positive match!
    const dimensions: DimensionScoreBreakdown[] = [];
    const matchedPreferences: string[] = [];
    const unmatchedPreferences: string[] = [];
    const missingInformation: string[] = [];
    const conflictingInformation: string[] = [];

    // 1) Budget
    if (maxBudgetHard === null && (pref?.budgetMin ?? null) === null) {
      dimensions.push({
        dimension: 'budget',
        weightConfigured: weights.budget,
        weightApplied: 0,
        score: null,
        status: 'MISSING_CUSTOMER_PREFERENCE',
        explanation: 'No explicit customer budget recorded.',
      });
      missingInformation.push('Customer budget preference not recorded');
    } else if (prop.price === null) {
      dimensions.push({
        dimension: 'budget',
        weightConfigured: weights.budget,
        weightApplied: weights.budget,
        score: 0,
        status: 'MISSING_PROPERTY_DATA',
        explanation: 'Property price is missing; cannot verify budget compatibility (not treated as positive match).',
      });
      missingInformation.push('Property price missing');
    } else {
      const minB = pref?.budgetMin ?? 0;
      const withinMin = prop.price >= minB;
      const withinMax = maxBudgetHard === null || prop.price <= maxBudgetHard;
      const s = withinMin && withinMax ? 100 : withinMax ? 70 : 0;
      dimensions.push({
        dimension: 'budget',
        weightConfigured: weights.budget,
        weightApplied: weights.budget,
        score: s,
        status: s === 100 ? 'MATCHED' : s > 0 ? 'PARTIAL' : 'UNMATCHED',
        explanation: s === 100
          ? `Verified price (${prop.price.toLocaleString()}) fits within customer budget.`
          : `Verified price (${prop.price.toLocaleString()}) is below preferred minimum (${minB.toLocaleString()}).`,
      });
      if (s === 100) matchedPreferences.push(`Budget (${prop.price.toLocaleString()})`);
      else unmatchedPreferences.push('Budget minimum preference');
    }

    // 2) Area
    const maxArea = pref?.preferredAreaMaxSqft ?? null;
    if (minAreaSqftHard === null && maxArea === null) {
      dimensions.push({
        dimension: 'area',
        weightConfigured: weights.area,
        weightApplied: 0,
        score: null,
        status: 'MISSING_CUSTOMER_PREFERENCE',
        explanation: 'No explicit customer area preference recorded.',
      });
      missingInformation.push('Customer area preference not recorded');
    } else if (prop.areaSqft === null) {
      dimensions.push({
        dimension: 'area',
        weightConfigured: weights.area,
        weightApplied: weights.area,
        score: 0,
        status: 'MISSING_PROPERTY_DATA',
        explanation: 'Property area (sq.ft.) is missing; cannot confirm area compatibility.',
      });
      missingInformation.push('Property area_sqft missing');
    } else {
      const meetsMin = minAreaSqftHard === null || prop.areaSqft >= minAreaSqftHard;
      const meetsMax = maxArea === null || prop.areaSqft <= maxArea;
      const s = meetsMin && meetsMax ? 100 : meetsMin ? 75 : 0;
      dimensions.push({
        dimension: 'area',
        weightConfigured: weights.area,
        weightApplied: weights.area,
        score: s,
        status: s === 100 ? 'MATCHED' : s > 0 ? 'PARTIAL' : 'UNMATCHED',
        explanation: s === 100
          ? `Area (${prop.areaSqft} sq.ft.) matches customer size range.`
          : `Area (${prop.areaSqft} sq.ft.) exceeds preferred maximum (${maxArea} sq.ft.).`,
      });
      if (s === 100) matchedPreferences.push(`Area (${prop.areaSqft} sq.ft.)`);
      else unmatchedPreferences.push('Preferred maximum area');
    }

    // 3) Location
    if (targetCities.length === 0) {
      dimensions.push({
        dimension: 'location',
        weightConfigured: weights.location,
        weightApplied: 0,
        score: null,
        status: 'MISSING_CUSTOMER_PREFERENCE',
        explanation: 'No explicit preferred city/location recorded.',
      });
      missingInformation.push('Customer location preference not recorded');
    } else if (!prop.projectCity && !prop.projectLocation) {
      dimensions.push({
        dimension: 'location',
        weightConfigured: weights.location,
        weightApplied: weights.location,
        score: 0,
        status: 'MISSING_PROPERTY_DATA',
        explanation: 'Project location/city is missing.',
      });
      missingInformation.push('Project city/location missing');
    } else {
      const hay = `${prop.projectCity} ${prop.projectLocation}`.toLowerCase();
      const hit = targetCities.some(c => hay.includes(c));
      dimensions.push({
        dimension: 'location',
        weightConfigured: weights.location,
        weightApplied: weights.location,
        score: hit ? 100 : 0,
        status: hit ? 'MATCHED' : 'UNMATCHED',
        explanation: hit
          ? `Project location (${prop.projectCity || prop.projectLocation}) matches customer preferred city.`
          : `Project location (${prop.projectCity || prop.projectLocation}) does not match preferred cities [${targetCities.join(', ')}].`,
      });
      if (hit) matchedPreferences.push(`Location (${prop.projectCity || prop.projectLocation})`);
      else unmatchedPreferences.push(`Preferred location (${targetCities.join(', ')})`);
    }

    // 4) Facing
    if (!targetFacing) {
      dimensions.push({
        dimension: 'facing',
        weightConfigured: weights.facing,
        weightApplied: 0,
        score: null,
        status: 'MISSING_CUSTOMER_PREFERENCE',
        explanation: 'No explicit facing preference recorded.',
      });
    } else if (!prop.facing) {
      dimensions.push({
        dimension: 'facing',
        weightConfigured: weights.facing,
        weightApplied: weights.facing,
        score: 0,
        status: 'MISSING_PROPERTY_DATA',
        explanation: 'Property facing attribute is missing.',
      });
      missingInformation.push('Property facing missing');
    } else {
      const hit = prop.facing.toLowerCase().includes(targetFacing);
      dimensions.push({
        dimension: 'facing',
        weightConfigured: weights.facing,
        weightApplied: weights.facing,
        score: hit ? 100 : 0,
        status: hit ? 'MATCHED' : 'UNMATCHED',
        explanation: hit
          ? `Property facing (${prop.facing}) matches customer preference (${targetFacing}).`
          : `Property facing (${prop.facing}) differs from customer preference (${targetFacing}).`,
      });
      if (hit) matchedPreferences.push(`Facing (${prop.facing})`);
      else unmatchedPreferences.push(`Facing (wanted ${targetFacing}, unit is ${prop.facing})`);
    }

    // 5) Property Type
    const typeTargets = mandatoryPropertyType ? [mandatoryPropertyType] : targetCategories;
    if (typeTargets.length === 0) {
      dimensions.push({
        dimension: 'propertyType',
        weightConfigured: weights.propertyType,
        weightApplied: 0,
        score: null,
        status: 'MISSING_CUSTOMER_PREFERENCE',
        explanation: 'No explicit property type preference recorded.',
      });
    } else {
      const hit = typeTargets.some(t => prop.propertyType.toUpperCase().includes(t) || t.includes(prop.propertyType.toUpperCase()));
      dimensions.push({
        dimension: 'propertyType',
        weightConfigured: weights.propertyType,
        weightApplied: weights.propertyType,
        score: hit ? 100 : 0,
        status: hit ? 'MATCHED' : 'UNMATCHED',
        explanation: hit
          ? `Property type (${prop.propertyType}) matches customer category preference.`
          : `Property type (${prop.propertyType}) differs from preferred categories [${typeTargets.join(', ')}].`,
      });
      if (hit) matchedPreferences.push(`Property Type (${prop.propertyType})`);
      else unmatchedPreferences.push(`Property Type (wanted ${typeTargets.join('/')})`);
    }

    // 6) Other Verified Preferences (e.g., freshness / verified completeness bonus ONLY when verified data exists)
    const hasVerifiedBasics = prop.reliability.missingAttributes.length === 0;
    dimensions.push({
      dimension: 'otherPreferences',
      weightConfigured: weights.otherPreferences,
      weightApplied: weights.otherPreferences,
      score: hasVerifiedBasics ? 100 : 50,
      status: hasVerifiedBasics ? 'MATCHED' : 'PARTIAL',
      explanation: hasVerifiedBasics
        ? 'All core property attributes (area, price, facing, location) are populated.'
        : `Missing property attributes: ${prop.reliability.missingAttributes.join(', ')}.`,
    });

    // Compute normalized compatibility score strictly over dimensions with weightApplied > 0
    const activeDims = dimensions.filter(d => d.weightApplied > 0 && d.score !== null);
    const totalAppliedWeight = activeDims.reduce((s, d) => s + d.weightApplied, 0);
    const compatibilityScore =
      totalAppliedWeight > 0
        ? Math.round(activeDims.reduce((s, d) => s + (d.score || 0) * d.weightApplied, 0) / totalAppliedWeight)
        : 0;

    if (prop.freshness.tier === 'STALE' || prop.freshness.tier === 'UNKNOWN') {
      missingInformation.push(prop.freshness.note);
    }

    const sourceReferences: RankedPropertyMatch['sourceReferences'] = [
      { type: 'PROPERTY', id: prop.propertyId, label: `${prop.projectName} — Unit ${prop.propertyNumber}` },
      { type: 'PROJECT', id: prop.projectId, label: prop.projectName },
    ];
    if (pref) {
      sourceReferences.push({ type: 'PREFERENCES', id: input.customer.customerId, label: `Recorded preferences (${pref.preferenceSource || 'STAFF_RECORDED'})` });
    }
    if (input.customer.historicalPurchases.length > 0) {
      sourceReferences.push({
        type: 'PURCHASE_CONTEXT',
        id: input.customer.historicalPurchases[0].id,
        label: `Historical purchase context (${input.customer.historicalPurchases.length} record(s); not treated as hard constraint)`,
      });
    }

    const explanation =
      matchedPreferences.length > 0
        ? `Available unit ${prop.propertyNumber} in ${prop.projectName} matched ${matchedPreferences.join(', ')}${unmatchedPreferences.length ? `; did not match ${unmatchedPreferences.join(', ')}` : ''}.`
        : `Available unit ${prop.propertyNumber} in ${prop.projectName} passed eligibility checks with limited recorded customer preference criteria.`;

    matches.push({
      rank: 0,
      property: prop,
      compatibilityScore,
      scoreNotice: 'Compatibility score is a deterministic ranking aid based on recorded criteria, not a purchase probability.',
      dimensions,
      matchedPreferences,
      unmatchedPreferences,
      missingInformation,
      conflictingInformation,
      explanation,
      sourceReferences,
    });
  }

  // Deterministic ranking: compatibilityScore DESC, matchedPreferences DESC, propertyId ASC
  matches.sort((a, b) => {
    if (b.compatibilityScore !== a.compatibilityScore) return b.compatibilityScore - a.compatibilityScore;
    if (b.matchedPreferences.length !== a.matchedPreferences.length) return b.matchedPreferences.length - a.matchedPreferences.length;
    return a.property.propertyId.localeCompare(b.property.propertyId);
  });
  matches.forEach((m, idx) => {
    m.rank = idx + 1;
  });

  return {
    algorithmVersion: MATCHING_ALGORITHM_VERSION,
    configVersion: cfg.configVersion,
    weightsNormalized: weights,
    customerId: input.customer.customerId,
    preferenceStatus: pref ? 'EXPLICIT_RECORDED' : 'NO_EXPLICIT_PREFERENCES',
    historicalPurchaseContextCount: input.customer.historicalPurchases.length,
    inventoryFreshnessSummary: freshnessSummary,
    candidateCount: assessedList.length,
    matchedCount: matches.length,
    excludedCount: excluded.length,
    matches,
    excluded,
    rankingDisclaimer: 'Compatibility scores rank available properties against explicitly recorded criteria only; they do not predict purchase probability.',
  };
}

export function comparePropertiesDeterministically(input: {
  properties: PropertyIntelligenceInput[];
  customer?: CustomerMatchingInput | null;
  config?: OrganizationMatchingConfig;
  nowMs?: number;
}) {
  const cfg = input.config || DEFAULT_MATCHING_CONFIG;
  const nowMs = input.nowMs ?? Date.now();
  const assessed = input.properties.map(p => assessPropertyIntelligence(p, cfg, nowMs));

  let matchMap = new Map<string, RankedPropertyMatch>();
  if (input.customer) {
    const matchRes = matchCustomerToProperties({
      customer: input.customer,
      properties: input.properties,
      config: cfg,
      nowMs,
    });
    for (const m of matchRes.matches) matchMap.set(m.property.propertyId, m);
  }

  return {
    comparedCount: assessed.length,
    items: assessed.map(a => {
      const m = matchMap.get(a.propertyId) || null;
      return {
        propertyId: a.propertyId,
        projectName: a.projectName,
        projectCity: a.projectCity,
        propertyNumber: a.propertyNumber,
        propertyType: a.propertyType,
        availabilityStatus: a.availabilityStatus,
        confirmedAvailable: a.confirmedAvailable,
        price: a.price,
        areaSqft: a.areaSqft,
        pricePerSqft: a.pricePerSqft,
        facing: a.facing,
        freshness: a.freshness,
        missingAttributes: a.reliability.missingAttributes,
        trustState: a.reliability.trustState,
        customerMatchScore: m ? m.compatibilityScore : null,
        matchedPreferences: m ? m.matchedPreferences : [],
        unmatchedPreferences: m ? m.unmatchedPreferences : [],
      };
    }),
  };
}

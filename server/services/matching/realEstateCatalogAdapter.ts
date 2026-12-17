import { customerRepository } from '../../repositories/customerRepository.ts';
import { intelligenceRepository } from '../../repositories/intelligenceRepository.ts';
import { ScopeContext } from '../../repositories/types.ts';
import {
  DEFAULT_MATCHING_CONFIG,
  assessPropertyIntelligence,
  normalizeWeights,
} from '../intelligence/realEstateMatchingEngine.ts';
import {
  Phase2CustomerRecordInput,
  evaluateCustomerAttentionItem,
} from '../retention/phase2LifecycleEngine.ts';
import {
  CatalogMatchingAdapter,
  ConfidenceTier,
  SoftCriterionEvaluation,
  UniversalAvailabilityStatus,
  UniversalCatalogItem,
  UniversalCustomerLifecycleContext,
  UniversalCustomerPreferenceProfile,
  UniversalMatchingCriteria,
  UniversalMatchingOverrides,
} from './types.ts';

function parseJsonSafe<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function mapAvailability(status: string): UniversalAvailabilityStatus {
  const s = status.trim().toUpperCase();
  if (s === 'AVAILABLE') return 'AVAILABLE';
  if (s === 'RESERVED') return 'RESERVED';
  if (s === 'BOOKED') return 'BOOKED';
  if (s === 'SOLD' || s === 'REGISTERED') return 'UNAVAILABLE';
  if (s === 'BLOCKED') return 'BLOCKED';
  return 'UNKNOWN';
}

function buildLifecycleContextFromC360(c360: any): UniversalCustomerLifecycleContext {
  const customer = c360.customer || {};
  const purchases: any[] = Array.isArray(c360.purchases) ? c360.purchases : [];
  const followups: any[] = Array.isArray(c360.followups) ? c360.followups : [];
  const activities: any[] = Array.isArray(c360.activities) ? c360.activities : [];
  const contacts: any[] = Array.isArray(c360.contacts) ? c360.contacts : [];
  const consents: any[] = Array.isArray(c360.consents) ? c360.consents : [];
  const qualityIssues: any[] = Array.isArray(c360.qualityIssues) ? c360.qualityIssues : [];

  const nowMs = Date.now();
  const purchaseDates = purchases
    .map(p => p.purchase_date || p.created_at || null)
    .filter((d): d is string => Boolean(d))
    .sort();
  const totalPurchaseValue = purchases.reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const projectIds = new Set(purchases.map(p => p.project_id).filter(Boolean));

  const openFollowups = followups.filter(f => String(f.status || '').toUpperCase() === 'OPEN');
  const overdueFollowups = openFollowups.filter(f => {
    const due = f.due_date ? Date.parse(f.due_date) : NaN;
    return Number.isFinite(due) && due < nowMs;
  });

  const lastActivityAt = activities[0]?.occurred_at || activities[0]?.created_at || null;
  const lastInteractionAt = customer.last_interaction_at || lastActivityAt || null;
  const daysSinceLastInteraction =
    lastInteractionAt && Number.isFinite(Date.parse(lastInteractionAt))
      ? Math.max(0, Math.floor((nowMs - Date.parse(lastInteractionAt)) / 86_400_000))
      : null;

  const hasPhone = contacts.some(c => String(c.contact_type || '').toUpperCase() === 'PHONE' && c.contact_value);
  const hasEmail = contacts.some(c => String(c.contact_type || '').toUpperCase() === 'EMAIL' && c.contact_value);
  const openIssuesCount = qualityIssues.filter(i => String(i.status || 'OPEN').toUpperCase() === 'OPEN').length;

  const isSuppressed = consents.some(c => Boolean(c.is_suppressed) || String(c.status || '').toUpperCase() === 'SUPPRESSED');
  const optedOut = consents.some(c => String(c.status || '').toUpperCase() === 'OPTED_OUT');
  const optedIn = consents.some(c => String(c.status || '').toUpperCase() === 'OPTED_IN');
  const consentStatus = isSuppressed ? 'SUPPRESSED' : optedOut ? 'OPTED_OUT' : optedIn ? 'OPTED_IN' : null;

  const p2Input: Phase2CustomerRecordInput = {
    id: String(customer.id),
    customerName: String(customer.customer_name || 'Unknown Customer'),
    city: customer.city || null,
    customerStatus: String(customer.customer_status || customer.status || 'ACTIVE'),
    verificationStatus: String(customer.verification_status || 'UNVERIFIED'),
    createdAt: customer.created_at || null,
    lastInteractionAt,
    purchaseCount: purchases.length,
    earliestPurchaseDate: purchaseDates[0] || null,
    latestPurchaseDate: purchaseDates[purchaseDates.length - 1] || null,
    totalPurchaseValue,
    projectCount: projectIds.size,
    openFollowupsCount: openFollowups.length,
    overdueFollowupsCount: overdueFollowups.length,
    assignedToUserId: customer.assigned_to_user_id || null,
    hasPhone,
    hasEmail,
    openIssuesCount,
    sourceCoverageCount: Array.isArray(c360.provenance) ? c360.provenance.length : 0,
    consentStatus,
    isSuppressed,
  };

  const attention = evaluateCustomerAttentionItem(p2Input, 60, new Date(nowMs));
  const engagementScore =
    attention.lifecycleClass === 'ACTIVE' || attention.lifecycleClass === 'RETURNING'
      ? 85
      : attention.lifecycleClass === 'RECENT' || attention.lifecycleClass === 'NEW'
      ? 70
      : attention.lifecycleClass === 'LONG_TERM'
      ? 60
      : attention.lifecycleClass === 'AT_RISK'
      ? 35
      : 20;

  const followUpWorthwhile = attention.canContact && (attention.needsAttention || purchases.length > 0 || openFollowups.length > 0);
  const followUpRationale = !attention.canContact
    ? `Follow-up blocked: communication permission is ${attention.communicationPermission}.`
    : attention.needsAttention
    ? attention.whySelected
    : 'Customer is healthy; share relevant options during scheduled touchpoints.';

  return {
    lifecycleClass: attention.lifecycleClass,
    historicalCohort: attention.historicalCohort,
    needsAttention: attention.needsAttention,
    attentionReasons: attention.evidence,
    engagementScore,
    overdueFollowupCount: overdueFollowups.length,
    daysSinceLastInteraction,
    totalPurchases: purchases.length,
    totalPurchaseValue,
    followUpWorthwhile,
    followUpRationale,
  };
}

/**
 * Real-Estate implementation of CatalogMatchingAdapter.
 * Reuses existing projects, properties, inventory freshness assessment, Customer 360,
 * customer preferences, purchase history, interactions, and Phase 2 lifecycle engine.
 * Never fabricates missing customer preferences or property attributes.
 */
export const realEstateCatalogAdapter: CatalogMatchingAdapter<ScopeContext> = {
  industry: 'real_estate',
  adapterId: 'real-estate-catalog-adapter',
  adapterVersion: 'phase3-re-v1.0',
  displayName: 'Real Estate Inventory & Project Matching',

  async loadCatalogItems(ctx, scope): Promise<UniversalCatalogItem[]> {
    const [cfg, propInputs] = await Promise.all([
      intelligenceRepository.getMatchingConfig(ctx),
      intelligenceRepository.loadPropertyIntelligenceInputs(ctx, scope?.parentGroupId || null),
    ]);

    const nowMs = Date.now();
    return propInputs
      .filter(p => !p.isArchived)
      .map(p => {
        const assessed = assessPropertyIntelligence(p, cfg || DEFAULT_MATCHING_CONFIG, nowMs);
        const availabilityStatus = mapAvailability(assessed.availabilityStatus);
        return {
          id: assessed.propertyId,
          organizationId: ctx.organizationId,
          industry: 'real_estate',
          itemType: assessed.propertyType || 'PLOT',
          category: assessed.propertyType || 'PLOT',
          title: `${assessed.projectName} — ${assessed.propertyNumber}`,
          subtitle: [assessed.sectionOrPhase, assessed.unitType, assessed.projectLocation || assessed.projectCity]
            .filter(Boolean)
            .join(' • ') || null,
          parentGroupId: assessed.projectId,
          parentGroupName: assessed.projectName,
          location: assessed.projectLocation || null,
          city: assessed.projectCity || null,
          price: assessed.price,
          unitSize: assessed.areaSqft,
          unitSizeLabel: 'sq.ft',
          pricePerUnit: assessed.pricePerSqft,
          configuration: assessed.unitType || assessed.sectionOrPhase || null,
          attributes: {
            propertyNumber: assessed.propertyNumber,
            propertyType: assessed.propertyType,
            facing: assessed.facing,
            sectionOrPhase: assessed.sectionOrPhase,
            unitType: assessed.unitType,
            ...(p.customAttributes || {}),
          },
          availabilityStatus,
          confirmedAvailable: assessed.confirmedAvailable && availabilityStatus === 'AVAILABLE',
          freshness: {
            tier: assessed.freshness.tier,
            ageHours: assessed.freshness.ageHours,
            lastVerifiedAt: assessed.freshness.lastVerifiedInventoryAt,
            sourceImportAt: assessed.freshness.sourceImportTimestamp,
            recordUpdatedAt: assessed.freshness.recordUpdatedAt,
            note: assessed.freshness.note,
          },
          reliability: {
            trustState: assessed.reliability.trustState,
            missingAttributes: assessed.reliability.missingAttributes,
            conflicting: assessed.reliability.conflicting,
          },
        };
      });
  },

  async extractCustomerProfile(ctx, customerId): Promise<UniversalCustomerPreferenceProfile | null> {
    const c360 = await customerRepository.getCustomer360(ctx, customerId);
    if (!c360) return null;

    const prefRow = c360.preferences;
    const customPrefs = prefRow ? parseJsonSafe<Record<string, unknown>>(prefRow.custom_preferences, {}) : {};
    const preferredProjectIds = Array.isArray(customPrefs.preferredProjectIds)
      ? customPrefs.preferredProjectIds.map(String).filter(Boolean)
      : [];

    const preferredCities = prefRow ? parseJsonSafe<string[]>(prefRow.preferred_cities, []) : [];
    const preferredCategories = prefRow ? parseJsonSafe<string[]>(prefRow.preferred_categories, []) : [];

    const budgetMin =
      prefRow && prefRow.budget_min !== null && prefRow.budget_min !== undefined ? Number(prefRow.budget_min) : null;
    const budgetMax =
      prefRow && prefRow.budget_max !== null && prefRow.budget_max !== undefined ? Number(prefRow.budget_max) : null;
    const preferredMinSize =
      prefRow && prefRow.preferred_area_min_sqft !== null && prefRow.preferred_area_min_sqft !== undefined
        ? Number(prefRow.preferred_area_min_sqft)
        : null;
    const preferredMaxSize =
      prefRow && prefRow.preferred_area_max_sqft !== null && prefRow.preferred_area_max_sqft !== undefined
        ? Number(prefRow.preferred_area_max_sqft)
        : null;
    const preferredFacing = prefRow?.preferred_facing ? String(prefRow.preferred_facing).trim() : null;
    const preferredConfiguration =
      typeof customPrefs.configuration === 'string' && customPrefs.configuration.trim()
        ? customPrefs.configuration.trim()
        : null;

    const hasExplicitPreferences = Boolean(
      budgetMin !== null ||
        budgetMax !== null ||
        preferredCities.length > 0 ||
        preferredCategories.length > 0 ||
        preferredMinSize !== null ||
        preferredMaxSize !== null ||
        preferredFacing ||
        preferredProjectIds.length > 0 ||
        preferredConfiguration
    );

    const interactionSignals = (Array.isArray(c360.activities) ? c360.activities : [])
      .slice(0, 10)
      .map((a: any) => ({
        id: String(a.id),
        type: String(a.activity_type || 'INTERACTION'),
        summary: String(a.summary || a.notes || '').slice(0, 160),
        occurredAt: a.occurred_at || a.created_at || null,
      }));

    return {
      customerId: String(c360.customer.id),
      customerName: String(c360.customer.customer_name || 'Customer'),
      hasExplicitPreferences,
      preferenceVerificationStatus: prefRow?.verification_status || null,
      preferenceSource: prefRow?.preference_source || null,
      budgetMin,
      budgetMax,
      preferredLocations: preferredCities,
      preferredCategories,
      preferredParentGroupIds: preferredProjectIds,
      preferredMinSize,
      preferredMaxSize,
      preferredAttributes: {
        ...(preferredFacing ? { facing: preferredFacing } : {}),
        ...(preferredConfiguration ? { configuration: preferredConfiguration } : {}),
        ...customPrefs,
      },
      historicalPurchases: (Array.isArray(c360.purchases) ? c360.purchases : []).map((p: any) => ({
        id: String(p.id),
        parentGroupId: p.project_id || null,
        parentGroupName: p.project_name || p.project_name_raw || null,
        category: p.property_type || null,
        amount: p.amount !== null && p.amount !== undefined ? Number(p.amount) : null,
        purchaseDate: p.purchase_date || null,
      })),
      interactionSignals,
      lifecycleContext: buildLifecycleContextFromC360(c360),
    };
  },

  async buildCriteria(ctx, profile, overrides): Promise<UniversalMatchingCriteria> {
    const cfg = (await intelligenceRepository.getMatchingConfig(ctx)) || DEFAULT_MATCHING_CONFIG;
    const weights = normalizeWeights(cfg.weights);
    const maxBudget = overrides?.maxBudgetHard !== undefined ? overrides.maxBudgetHard : profile.budgetMax;
    const minUnitSize = overrides?.minUnitSizeHard !== undefined ? overrides.minUnitSizeHard : profile.preferredMinSize;

    return {
      configVersion: cfg.configVersion,
      hardRequirements: {
        maxBudget: maxBudget ?? null,
        minUnitSize: minUnitSize ?? null,
        requiredParentGroupId: overrides?.requiredParentGroupId || null,
        requiredCategory: overrides?.requiredCategory || null,
      },
      softWeights: {
        budget: weights.budget,
        area: weights.area,
        location: weights.location,
        facing: weights.facing,
        propertyType: weights.propertyType,
        projectAndConfig: weights.otherPreferences,
      },
      businessConstraints: {
        excludeUnavailable: true,
        excludeUnknownAvailability: true,
        excludeConflicting: true,
        excludeStaleInventory: overrides?.excludeStaleInventory ?? cfg.excludeStaleInventory,
        freshHours: cfg.freshHours,
        agingHours: cfg.agingHours,
        maxResults: overrides?.limit ?? 50,
      },
    };
  },

  scoreSoftCriteria(item, profile, criteria, overrides): SoftCriterionEvaluation[] {
    const w = criteria.softWeights;
    const evals: SoftCriterionEvaluation[] = [];

    const budgetMin = profile.budgetMin;
    const budgetMax = overrides?.maxBudgetHard !== undefined ? overrides.maxBudgetHard : profile.budgetMax;
    const minArea = overrides?.minUnitSizeHard !== undefined ? overrides.minUnitSizeHard : profile.preferredMinSize;
    const maxArea = profile.preferredMaxSize;
    const targetLocations = (
      overrides?.preferredLocations && overrides.preferredLocations.length > 0
        ? overrides.preferredLocations
        : profile.preferredLocations
    )
      .map(c => c.trim().toLowerCase())
      .filter(Boolean);
    const overrideFacing =
      overrides?.preferredAttributes && typeof overrides.preferredAttributes.facing === 'string'
        ? overrides.preferredAttributes.facing.trim()
        : null;
    const targetFacing = (
      overrideFacing !== null
        ? overrideFacing
        : typeof profile.preferredAttributes?.facing === 'string'
        ? profile.preferredAttributes.facing
        : ''
    )
      .trim()
      .toLowerCase();
    const targetCategories = profile.preferredCategories.map(c => c.trim().toUpperCase()).filter(Boolean);
    const targetProjectIds = profile.preferredParentGroupIds;
    const targetConfig =
      typeof profile.preferredAttributes?.configuration === 'string'
        ? profile.preferredAttributes.configuration.trim().toLowerCase()
        : '';

    // 1. Budget fit
    if (budgetMin === null && budgetMax === null) {
      evals.push({
        criterion: 'budget',
        weightConfigured: w.budget ?? 30,
        score: null,
        status: 'MISSING_CUSTOMER_PREFERENCE',
        detail: 'No customer budget preference recorded.',
        sourceType: 'CUSTOMER_PREFERENCES',
        sourceId: profile.customerId,
        missingInfoNote: 'Customer budget range is not recorded.',
      });
    } else if (item.price === null || item.price <= 0) {
      evals.push({
        criterion: 'budget',
        weightConfigured: w.budget ?? 30,
        score: null,
        status: 'MISSING_ITEM_DATA',
        detail: 'Property price is missing; cannot score budget compatibility.',
        sourceType: 'CATALOG_ITEM',
        sourceId: item.id,
        missingInfoNote: 'Property price is missing.',
      });
    } else {
      const withinMin = budgetMin === null || item.price >= budgetMin;
      const withinMax = budgetMax === null || item.price <= budgetMax;
      if (withinMin && withinMax) {
        evals.push({
          criterion: 'budget',
          weightConfigured: w.budget ?? 30,
          score: 100,
          status: 'MATCHED',
          detail: `Price (${item.price.toLocaleString()}) is within customer budget range.`,
          sourceType: 'CATALOG_ITEM',
          sourceId: item.id,
          matchReasonNote: `Within budget (${item.price.toLocaleString()})`,
        });
      } else if (!withinMin && budgetMin !== null) {
        const ratio = item.price / budgetMin;
        const score = ratio >= 0.8 ? 75 : 50;
        evals.push({
          criterion: 'budget',
          weightConfigured: w.budget ?? 30,
          score,
          status: 'PARTIAL',
          detail: `Price (${item.price.toLocaleString()}) is below preferred minimum (${budgetMin.toLocaleString()}).`,
          sourceType: 'CATALOG_ITEM',
          sourceId: item.id,
          mismatchNote: `Price below preferred minimum (${budgetMin.toLocaleString()})`,
        });
      } else {
        evals.push({
          criterion: 'budget',
          weightConfigured: w.budget ?? 30,
          score: 0,
          status: 'MISMATCH',
          detail: `Price (${item.price.toLocaleString()}) exceeds target budget.`,
          sourceType: 'CATALOG_ITEM',
          sourceId: item.id,
          mismatchNote: 'Exceeds target budget',
        });
      }
    }

    // 2. Plot dimensions / area fit
    if (minArea === null && maxArea === null) {
      evals.push({
        criterion: 'area',
        weightConfigured: w.area ?? 25,
        score: null,
        status: 'MISSING_CUSTOMER_PREFERENCE',
        detail: 'No preferred area / plot dimension recorded.',
        sourceType: 'CUSTOMER_PREFERENCES',
        sourceId: profile.customerId,
        missingInfoNote: 'Preferred plot/unit area is not recorded.',
      });
    } else if (item.unitSize === null || item.unitSize <= 0) {
      evals.push({
        criterion: 'area',
        weightConfigured: w.area ?? 25,
        score: null,
        status: 'MISSING_ITEM_DATA',
        detail: 'Property area (sq.ft) is missing.',
        sourceType: 'CATALOG_ITEM',
        sourceId: item.id,
        missingInfoNote: 'Property area (sq.ft) is missing.',
      });
    } else {
      const aboveMin = minArea === null || item.unitSize >= minArea;
      const belowMax = maxArea === null || item.unitSize <= maxArea;
      if (aboveMin && belowMax) {
        evals.push({
          criterion: 'area',
          weightConfigured: w.area ?? 25,
          score: 100,
          status: 'MATCHED',
          detail: `Area (${item.unitSize} sq.ft) fits preferred dimension range.`,
          sourceType: 'CATALOG_ITEM',
          sourceId: item.id,
          matchReasonNote: `Matches area (${item.unitSize} sq.ft)`,
        });
      } else if (aboveMin && maxArea !== null) {
        const excessRatio = (item.unitSize - maxArea) / Math.max(1, maxArea);
        const score = excessRatio <= 0.15 ? 70 : excessRatio <= 0.35 ? 45 : 20;
        evals.push({
          criterion: 'area',
          weightConfigured: w.area ?? 25,
          score,
          status: 'PARTIAL',
          detail: `Area (${item.unitSize} sq.ft) is larger than preferred maximum (${maxArea} sq.ft).`,
          sourceType: 'CATALOG_ITEM',
          sourceId: item.id,
          mismatchNote: `Area (${item.unitSize} sq.ft) above preferred max (${maxArea} sq.ft)`,
        });
      } else {
        evals.push({
          criterion: 'area',
          weightConfigured: w.area ?? 25,
          score: 0,
          status: 'MISMATCH',
          detail: `Area (${item.unitSize} sq.ft) is below preferred minimum.`,
          sourceType: 'CATALOG_ITEM',
          sourceId: item.id,
          mismatchNote: `Area below preferred minimum`,
        });
      }
    }

    // 3. Location / City fit
    if (targetLocations.length === 0) {
      evals.push({
        criterion: 'location',
        weightConfigured: w.location ?? 20,
        score: null,
        status: 'MISSING_CUSTOMER_PREFERENCE',
        detail: 'No preferred city or location recorded.',
        sourceType: 'CUSTOMER_PREFERENCES',
        sourceId: profile.customerId,
        missingInfoNote: 'Preferred location/city is not recorded.',
      });
    } else if (!item.city && !item.location) {
      evals.push({
        criterion: 'location',
        weightConfigured: w.location ?? 20,
        score: null,
        status: 'MISSING_ITEM_DATA',
        detail: 'Project location/city is missing.',
        sourceType: 'PARENT_GROUP',
        sourceId: item.parentGroupId || item.id,
        missingInfoNote: 'Project location is missing.',
      });
    } else {
      const cityLower = (item.city || '').toLowerCase();
      const locLower = (item.location || '').toLowerCase();
      const exactMatch = targetLocations.some(t => cityLower === t || locLower === t);
      const partialMatch = !exactMatch && targetLocations.some(t => cityLower.includes(t) || locLower.includes(t));
      if (exactMatch) {
        evals.push({
          criterion: 'location',
          weightConfigured: w.location ?? 20,
          score: 100,
          status: 'MATCHED',
          detail: `Location (${item.city || item.location}) matches customer preference.`,
          sourceType: 'PARENT_GROUP',
          sourceId: item.parentGroupId || item.id,
          matchReasonNote: `Matches location (${item.city || item.location})`,
        });
      } else if (partialMatch) {
        evals.push({
          criterion: 'location',
          weightConfigured: w.location ?? 20,
          score: 75,
          status: 'PARTIAL',
          detail: `Location (${item.location || item.city}) partially matches preferred area.`,
          sourceType: 'PARENT_GROUP',
          sourceId: item.parentGroupId || item.id,
          matchReasonNote: `Near preferred location (${item.location || item.city})`,
        });
      } else {
        evals.push({
          criterion: 'location',
          weightConfigured: w.location ?? 20,
          score: 0,
          status: 'MISMATCH',
          detail: `Location (${item.city || item.location}) differs from preferred (${targetLocations.join(', ')}).`,
          sourceType: 'PARENT_GROUP',
          sourceId: item.parentGroupId || item.id,
          mismatchNote: `Location (${item.city || item.location}) differs from preferred`,
        });
      }
    }

    // 4. Facing preference
    const itemFacing = typeof item.attributes?.facing === 'string' ? item.attributes.facing.trim() : '';
    if (!targetFacing) {
      evals.push({
        criterion: 'facing',
        weightConfigured: w.facing ?? 10,
        score: null,
        status: 'MISSING_CUSTOMER_PREFERENCE',
        detail: 'No facing preference recorded.',
        sourceType: 'CUSTOMER_PREFERENCES',
        sourceId: profile.customerId,
      });
    } else if (!itemFacing) {
      evals.push({
        criterion: 'facing',
        weightConfigured: w.facing ?? 10,
        score: null,
        status: 'MISSING_ITEM_DATA',
        detail: 'Property facing attribute is missing.',
        sourceType: 'CATALOG_ITEM',
        sourceId: item.id,
        missingInfoNote: 'Property facing is missing.',
      });
    } else if (itemFacing.toLowerCase() === targetFacing || itemFacing.toLowerCase().includes(targetFacing)) {
      evals.push({
        criterion: 'facing',
        weightConfigured: w.facing ?? 10,
        score: 100,
        status: 'MATCHED',
        detail: `Facing (${itemFacing}) matches preferred '${targetFacing}'.`,
        sourceType: 'CATALOG_ITEM',
        sourceId: item.id,
        matchReasonNote: `Matches ${itemFacing} facing`,
      });
    } else {
      evals.push({
        criterion: 'facing',
        weightConfigured: w.facing ?? 10,
        score: 0,
        status: 'MISMATCH',
        detail: `Facing (${itemFacing}) differs from preferred '${targetFacing}'.`,
        sourceType: 'CATALOG_ITEM',
        sourceId: item.id,
        mismatchNote: `Facing is ${itemFacing} (preferred ${targetFacing})`,
      });
    }

    // 5. Property type fit
    if (targetCategories.length === 0) {
      evals.push({
        criterion: 'propertyType',
        weightConfigured: w.propertyType ?? 10,
        score: null,
        status: 'MISSING_CUSTOMER_PREFERENCE',
        detail: 'No preferred property type recorded.',
        sourceType: 'CUSTOMER_PREFERENCES',
        sourceId: profile.customerId,
      });
    } else if (targetCategories.includes(item.category.toUpperCase())) {
      evals.push({
        criterion: 'propertyType',
        weightConfigured: w.propertyType ?? 10,
        score: 100,
        status: 'MATCHED',
        detail: `Property type (${item.category}) matches customer preference.`,
        sourceType: 'CATALOG_ITEM',
        sourceId: item.id,
        matchReasonNote: `Matches type (${item.category})`,
      });
    } else {
      evals.push({
        criterion: 'propertyType',
        weightConfigured: w.propertyType ?? 10,
        score: 0,
        status: 'MISMATCH',
        detail: `Property type (${item.category}) differs from preferred (${targetCategories.join(', ')}).`,
        sourceType: 'CATALOG_ITEM',
        sourceId: item.id,
        mismatchNote: `Type ${item.category} differs from preferred`,
      });
    }

    // 6. Project & configuration preferences
    if (targetProjectIds.length > 0 || targetConfig) {
      const projMatched = targetProjectIds.length > 0 && item.parentGroupId ? targetProjectIds.includes(item.parentGroupId) : false;
      const cfgMatched =
        Boolean(targetConfig) && Boolean(item.configuration) && item.configuration!.toLowerCase().includes(targetConfig);
      const signals = (targetProjectIds.length > 0 ? 1 : 0) + (targetConfig ? 1 : 0);
      const hits = (projMatched ? 1 : 0) + (cfgMatched ? 1 : 0);
      const score = Math.round((hits / signals) * 100);
      evals.push({
        criterion: 'projectAndConfig',
        weightConfigured: w.projectAndConfig ?? 5,
        score,
        status: score === 100 ? 'MATCHED' : score > 0 ? 'PARTIAL' : 'MISMATCH',
        detail:
          score === 100
            ? 'Matches preferred project/configuration.'
            : score > 0
            ? 'Partially matches preferred project or configuration.'
            : 'Does not match preferred project/configuration.',
        sourceType: 'PARENT_GROUP',
        sourceId: item.parentGroupId || item.id,
        matchReasonNote: hits > 0 ? `Matches preferred project/configuration` : null,
        mismatchNote: hits === 0 ? `Different project or configuration than preferred` : null,
      });
    }

    return evals;
  },

  suggestNextAction(item, profile, evaluation): string {
    if (item.freshness.tier === 'STALE' || item.freshness.tier === 'UNKNOWN') {
      return `Verify live availability and current pricing for ${item.title} before presenting to ${profile.customerName}.`;
    }
    if (!profile.hasExplicitPreferences) {
      return `Capture explicit budget, area, and location preferences with ${profile.customerName} before shortlisting ${item.title}.`;
    }
    if (profile.lifecycleContext && !profile.lifecycleContext.followUpWorthwhile) {
      return `Do not initiate outbound outreach (${profile.lifecycleContext.followUpRationale}); keep ${item.title} as internal reference.`;
    }
    if (evaluation.matchScore >= 80 && evaluation.confidenceTier === 'HIGH') {
      return `Present ${item.title} and propose a site visit or detailed quote for ${profile.customerName}.`;
    }
    if (evaluation.missingInformation.length > 0) {
      return `Confirm missing details (${evaluation.missingInformation[0]}) and share ${item.title} as a candidate option.`;
    }
    if (evaluation.mismatches.length > 0) {
      return `Discuss trade-offs (${evaluation.mismatches[0]}) with ${profile.customerName} before scheduling a visit.`;
    }
    return `Share ${item.title} summary with ${profile.customerName} and record their feedback.`;
  },
};

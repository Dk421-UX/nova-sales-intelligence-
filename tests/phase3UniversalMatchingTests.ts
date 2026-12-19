import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDb } from '../server/db/database.ts';
import {
  CatalogMatchingAdapter,
  UniversalCatalogItem,
  UniversalCustomerPreferenceProfile,
  UniversalMatchingCriteria,
} from '../server/services/matching/types.ts';
import {
  CatalogMatchingRegistry,
  evaluateItemEligibility,
  runDeterministicUniversalMatching,
} from '../server/services/matching/universalMatchingEngine.ts';
import { universalMatchingService } from '../server/services/matching/universalMatchingService.ts';
import { TenantContext } from '../server/services/tenant/types.ts';

type AssertFn = (condition: boolean, message: string) => void;

function makeStaffCtx(orgId: string, permissions: string[]): TenantContext {
  return {
    source: 'staff',
    organizationId: orgId,
    userId: crypto.randomUUID(),
    membershipId: crypto.randomUUID(),
    membershipVersion: 1,
    roleKeys: ['OWNER'],
    permissions: permissions as any,
    requestId: crypto.randomUUID(),
  };
}

export async function runPhase3UniversalMatchingTests(assert: AssertFn) {
  console.log('\n--- Test Group 40: Phase 3 Universal Product / Project Matching Intelligence ---');

  // 1. Universal core isolation check (no tenant-specific hardcoding)
  const coreTypesSrc = fs.readFileSync(path.resolve('server/services/matching/types.ts'), 'utf8');
  const coreEngineSrc = fs.readFileSync(path.resolve('server/services/matching/universalMatchingEngine.ts'), 'utf8');
  assert(!/\bnova\b/i.test(coreTypesSrc), 'Universal matching types.ts contains zero tenant-specific brand terms');
  assert(!/\bnova\b/i.test(coreEngineSrc), 'Universal matching engine contains zero tenant-specific brand terms');

  // 2. Multi-industry CatalogMatchingRegistry extensibility (synthetic non-real-estate adapter)
  const testRegistry = new CatalogMatchingRegistry<unknown>();
  const mockEducationAdapter: CatalogMatchingAdapter<unknown> = {
    industry: 'education',
    adapterId: 'test-education-adapter',
    adapterVersion: '1.0',
    displayName: 'Course & Program Matching',
    async loadCatalogItems() { return []; },
    async extractCustomerProfile() { return null; },
    async buildCriteria() {
      return {
        configVersion: 1,
        hardRequirements: { maxBudget: 50000 },
        softWeights: { budget: 50, category: 50 },
        businessConstraints: {
          excludeUnavailable: true,
          excludeUnknownAvailability: true,
          excludeConflicting: true,
          excludeStaleInventory: false,
          freshHours: 24,
          agingHours: 168,
          maxResults: 10,
        },
      };
    },
    scoreSoftCriteria(item, profile, criteria) {
      return [
        {
          criterion: 'budget',
          weightConfigured: criteria.softWeights.budget,
          score: item.price !== null && profile.budgetMax !== null && item.price <= profile.budgetMax ? 100 : 0,
          status: item.price !== null && profile.budgetMax !== null && item.price <= profile.budgetMax ? 'MATCHED' : 'MISMATCH',
          detail: 'Course fee evaluated',
          sourceType: 'CATALOG_ITEM',
          sourceId: item.id,
          matchReasonNote: item.price !== null && profile.budgetMax !== null && item.price <= profile.budgetMax ? 'Within tuition budget' : null,
        },
        {
          criterion: 'category',
          weightConfigured: criteria.softWeights.category,
          score: profile.preferredCategories.includes(item.category) ? 100 : 0,
          status: profile.preferredCategories.includes(item.category) ? 'MATCHED' : 'MISMATCH',
          detail: 'Program track evaluated',
          sourceType: 'CATALOG_ITEM',
          sourceId: item.id,
        },
      ];
    },
    suggestNextAction(item) {
      return `Invite learner to counseling session for ${item.title}.`;
    },
  };
  testRegistry.register(mockEducationAdapter);
  assert(Boolean(testRegistry.get('education')), 'CatalogMatchingRegistry supports registering non-real-estate industry adapters');

  const eduProfile: UniversalCustomerPreferenceProfile = {
    customerId: 'learner_1',
    customerName: 'Asha',
    hasExplicitPreferences: true,
    budgetMin: 10000,
    budgetMax: 50000,
    preferredLocations: ['Bengaluru'],
    preferredCategories: ['DATA_SCIENCE'],
    preferredParentGroupIds: [],
    preferredMinSize: null,
    preferredMaxSize: null,
    preferredAttributes: {},
    historicalPurchases: [],
    interactionSignals: [],
    lifecycleContext: null,
  };
  const eduItems: UniversalCatalogItem[] = [
    {
      id: 'course_ds',
      organizationId: 'org_edu',
      industry: 'education',
      itemType: 'COURSE',
      category: 'DATA_SCIENCE',
      title: 'Applied Data Science Cohort',
      price: 40000,
      unitSize: 12,
      unitSizeLabel: 'weeks',
      attributes: {},
      availabilityStatus: 'AVAILABLE',
      confirmedAvailable: true,
      freshness: { tier: 'FRESH', ageHours: 2, lastVerifiedAt: new Date().toISOString(), sourceImportAt: null, recordUpdatedAt: null, note: 'Fresh' },
      reliability: { trustState: 'VERIFIED', missingAttributes: [], conflicting: false },
    },
    {
      id: 'course_full',
      organizationId: 'org_edu',
      industry: 'education',
      itemType: 'COURSE',
      category: 'DATA_SCIENCE',
      title: 'Full Batch Course',
      price: 35000,
      unitSize: 12,
      unitSizeLabel: 'weeks',
      attributes: {},
      availabilityStatus: 'UNAVAILABLE',
      confirmedAvailable: false,
      freshness: { tier: 'FRESH', ageHours: 2, lastVerifiedAt: new Date().toISOString(), sourceImportAt: null, recordUpdatedAt: null, note: 'Fresh' },
      reliability: { trustState: 'VERIFIED', missingAttributes: [], conflicting: false },
    },
  ];
  const eduCriteria = await mockEducationAdapter.buildCriteria({}, eduProfile);
  const eduResult = runDeterministicUniversalMatching({
    adapterId: mockEducationAdapter.adapterId,
    adapterVersion: mockEducationAdapter.adapterVersion,
    industry: mockEducationAdapter.industry,
    profile: eduProfile,
    items: eduItems,
    criteria: eduCriteria,
    scoreSoftCriteria: mockEducationAdapter.scoreSoftCriteria,
    suggestNextAction: mockEducationAdapter.suggestNextAction,
  });
  assert(eduResult.matchedCount === 1 && eduResult.excludedCount === 1, 'Universal engine matches available non-real-estate item and excludes unavailable item');
  assert(eduResult.recommendations[0].matchScore === 100 && eduResult.recommendations[0].confidence.tier === 'HIGH', 'Universal engine computes deterministic 100 score and HIGH confidence for complete fresh item');

  // 3. Eligibility gate strictly excludes UNAVAILABLE, UNKNOWN, CONFLICTING, STALE (when configured), and hard budget violations
  const baseCriteria: UniversalMatchingCriteria = {
    configVersion: 1,
    hardRequirements: { maxBudget: 2500000, minUnitSize: 1000 },
    softWeights: { budget: 50, area: 50 },
    businessConstraints: {
      excludeUnavailable: true,
      excludeUnknownAvailability: true,
      excludeConflicting: true,
      excludeStaleInventory: true,
      freshHours: 24,
      agingHours: 168,
      maxResults: 20,
    },
  };
  const mkItem = (overrides: Partial<UniversalCatalogItem>): UniversalCatalogItem => ({
    id: 'p_1',
    organizationId: 'org_1',
    industry: 'real_estate',
    itemType: 'PLOT',
    category: 'PLOT',
    title: 'Project A — Plot 1',
    price: 2000000,
    unitSize: 1200,
    unitSizeLabel: 'sq.ft',
    attributes: {},
    availabilityStatus: 'AVAILABLE',
    confirmedAvailable: true,
    freshness: { tier: 'FRESH', ageHours: 1, lastVerifiedAt: new Date().toISOString(), sourceImportAt: null, recordUpdatedAt: null, note: 'Fresh' },
    reliability: { trustState: 'VERIFIED', missingAttributes: [], conflicting: false },
    ...overrides,
  });

  assert(evaluateItemEligibility(mkItem({ availabilityStatus: 'BOOKED', confirmedAvailable: false }), baseCriteria)?.exclusionCategory === 'UNAVAILABLE', 'Eligibility excludes BOOKED items');
  assert(evaluateItemEligibility(mkItem({ availabilityStatus: 'UNKNOWN', confirmedAvailable: false }), baseCriteria)?.exclusionCategory === 'UNKNOWN_AVAILABILITY', 'Eligibility excludes UNKNOWN availability items');
  assert(evaluateItemEligibility(mkItem({ reliability: { trustState: 'CONFLICTING', missingAttributes: [], conflicting: true } }), baseCriteria)?.exclusionCategory === 'CONFLICTING_INVENTORY', 'Eligibility excludes conflicting inventory');
  assert(evaluateItemEligibility(mkItem({ freshness: { tier: 'STALE', ageHours: 400, lastVerifiedAt: null, sourceImportAt: null, recordUpdatedAt: null, note: 'Stale' } }), baseCriteria)?.exclusionCategory === 'STALE_INVENTORY', 'Eligibility excludes STALE inventory when policy enabled');
  assert(evaluateItemEligibility(mkItem({ price: 3000000 }), baseCriteria)?.exclusionCategory === 'HARD_REQUIREMENT_VIOLATION', 'Eligibility excludes items exceeding hard maxBudget');
  assert(evaluateItemEligibility(mkItem({ unitSize: 800 }), baseCriteria)?.exclusionCategory === 'HARD_REQUIREMENT_VIOLATION', 'Eligibility excludes items below hard minUnitSize');
  assert(evaluateItemEligibility(mkItem({}), baseCriteria) === null, 'Eligibility passes valid available item');

  // 4. Live Real-Estate Adapter + Customer 360 + Phase 2 Lifecycle + Feedback Persistence + Tenant Isolation + RBAC
  const db = getDb();
  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const now = new Date().toISOString();

  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`).run(orgA, `p3-a-${orgA.slice(0, 6)}`, 'Phase3 Org A', now, now);
  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`).run(orgB, `p3-b-${orgB.slice(0, 6)}`, 'Phase3 Org B', now, now);

  const projA = `prj_${crypto.randomUUID().slice(0, 10)}`;
  db.prepare(
    `INSERT INTO projects (id, organization_id, slug, name, project_type, location, city, status, is_published, last_verified_at, created_at, updated_at)
     VALUES (?, ?, ?, 'Emerald Greens', 'PLOT', 'OMR', 'Chennai', 'ACTIVE', 1, ?, ?, ?)`
  ).run(projA, orgA, `emerald-${projA.slice(4, 10)}`, now, now, now);

  const propAvail = `prop_${crypto.randomUUID().slice(0, 10)}`;
  const propSold = `prop_${crypto.randomUUID().slice(0, 10)}`;
  const propOverBudget = `prop_${crypto.randomUUID().slice(0, 10)}`;
  const propMissingPrice = `prop_${crypto.randomUUID().slice(0, 10)}`;

  const insProp = db.prepare(
    `INSERT INTO properties (id, organization_id, project_id, property_number, property_type, status, area_sqft, facing, price, is_archived, last_verified_at, published_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'PLOT', ?, ?, ?, ?, 0, ?, ?, ?, ?)`
  );
  insProp.run(propAvail, orgA, projA, 'P-101', 'AVAILABLE', 1200, 'EAST', 2200000, now, now, now, now);
  insProp.run(propSold, orgA, projA, 'P-102', 'SOLD', 1200, 'EAST', 2100000, now, now, now, now);
  insProp.run(propOverBudget, orgA, projA, 'P-103', 'AVAILABLE', 1500, 'NORTH', 5500000, now, now, now, now);
  insProp.run(propMissingPrice, orgA, projA, 'P-104', 'AVAILABLE', 1200, 'EAST', null, now, now, now, now);

  // Customer with NO explicit preferences (zero-preference honesty test)
  const custNoPref = `cust_${crypto.randomUUID().slice(0, 10)}`;
  db.prepare(
    `INSERT INTO customers (id, organization_id, customer_name, normalized_name, city, customer_status, verification_status, created_at, updated_at)
     VALUES (?, ?, 'Karthik NoPref', 'karthik nopref', 'Chennai', 'ACTIVE', 'VERIFIED', ?, ?)`
  ).run(custNoPref, orgA, now, now);

  // Customer WITH explicit preferences
  const custWithPref = `cust_${crypto.randomUUID().slice(0, 10)}`;
  db.prepare(
    `INSERT INTO customers (id, organization_id, customer_name, normalized_name, city, customer_status, verification_status, created_at, updated_at)
     VALUES (?, ?, 'Meena Explicit', 'meena explicit', 'Chennai', 'ACTIVE', 'VERIFIED', ?, ?)`
  ).run(custWithPref, orgA, now, now);
  db.prepare(
    `INSERT INTO customer_preferences (id, organization_id, customer_id, preferred_cities, preferred_categories, budget_min, budget_max, preferred_area_min_sqft, preferred_area_max_sqft, preferred_facing, preference_source, created_at, updated_at)
     VALUES (?, ?, ?, '["Chennai"]', '["PLOT"]', 1800000, 2600000, 1000, 1400, 'EAST', 'DIRECT_CALL', ?, ?)`
  ).run(`pref_${crypto.randomUUID().slice(0, 10)}`, orgA, custWithPref, now, now);

  const ctxA = makeStaffCtx(orgA, ['org:read', 'projects:read', 'properties:read']);
  const ctxB = makeStaffCtx(orgB, ['org:read', 'projects:read', 'properties:read']);
  const ctxNoPropPerm = makeStaffCtx(orgA, ['org:read', 'projects:read']);

  // Registered adapters include real_estate
  const adapters = universalMatchingService.listAdapters();
  assert(adapters.some(a => a.industry === 'real_estate'), 'Default registry exposes real_estate CatalogMatchingAdapter');

  // Zero-preference customer does not invent preferences
  const noPrefRes = await universalMatchingService.runUniversalMatching(ctxA, { customerId: custNoPref });
  assert(noPrefRes.preferenceStatus === 'NO_EXPLICIT_PREFERENCES', 'Customer without recorded preferences reports NO_EXPLICIT_PREFERENCES');
  assert(noPrefRes.recommendations.every(r => r.inventoryStatus === 'AVAILABLE'), 'Zero-preference matching still excludes SOLD properties');
  assert(noPrefRes.recommendations.every(r => r.missingInformation.length > 0), 'Zero-preference recommendations explicitly surface missing preference information');

  // Explicit-preference matching
  const prefRes = await universalMatchingService.runUniversalMatching(ctxA, { customerId: custWithPref });
  assert(prefRes.preferenceStatus === 'EXPLICIT_RECORDED', 'Explicit-preference customer reports EXPLICIT_RECORDED');
  assert(prefRes.lifecycleContext !== null && typeof prefRes.lifecycleContext.followUpWorthwhile === 'boolean', 'Universal matching integrates Phase 2 lifecycle & follow-up context');
  assert(!prefRes.recommendations.some(r => r.catalogItemId === propSold), 'SOLD property is never recommended');
  assert(!prefRes.recommendations.some(r => r.catalogItemId === propOverBudget), 'Property exceeding hard budget ceiling is excluded');
  assert(prefRes.recommendations[0]?.catalogItemId === propAvail, 'Best matching complete available property (P-101) ranks #1');
  assert(prefRes.recommendations[0]?.matchScore === 100, 'P-101 scores 100 across budget, area, location, facing, and property type');
  assert(
    prefRes.recommendations[0]?.matchingReasons.length > 0 &&
      Boolean(prefRes.recommendations[0]?.suggestedNextAction) &&
      Boolean(prefRes.recommendations[0]?.dataFreshness),
    'Recommendation includes matchingReasons, suggestedNextAction, and dataFreshness'
  );

  // Missing-price item has lower confidence than complete item
  const recAvail = prefRes.recommendations.find(r => r.catalogItemId === propAvail)!;
  const recMissing = prefRes.recommendations.find(r => r.catalogItemId === propMissingPrice)!;
  assert(recMissing && recMissing.confidence.score < recAvail.confidence.score, 'Missing item attribute reduces confidence score relative to complete item');
  assert(recMissing.missingInformation.some(m => /price/i.test(m)), 'Missing property price is explicitly reported in missingInformation');

  // Feedback recording & outcome mapping + re-attachment to recommendations
  const fb1 = await universalMatchingService.recordRecommendationFeedback(ctxA, {
    customerId: custWithPref,
    catalogItemId: propAvail,
    feedbackStatus: 'SITE_VISIT_SCHEDULED',
    notes: 'Scheduled Saturday 10 AM visit',
    matchScoreSnapshot: recAvail.matchScore,
    confidenceSnapshot: recAvail.confidence.score,
  });
  assert(fb1.feedbackStatus === 'SITE_VISIT_SCHEDULED' && fb1.outcomeStatus === 'FOLLOW_UP_NEEDED', 'Feedback auto-maps SITE_VISIT_SCHEDULED to FOLLOW_UP_NEEDED outcome');

  const fb2 = await universalMatchingService.recordRecommendationFeedback(ctxA, {
    customerId: custWithPref,
    catalogItemId: propMissingPrice,
    feedbackStatus: 'REJECTED_PRICE',
    mismatchReason: 'Price not confirmed',
  });
  assert(fb2.outcomeStatus === 'LOST', 'Feedback auto-maps REJECTED_PRICE to LOST outcome');

  const afterFbRes = await universalMatchingService.runUniversalMatching(ctxA, { customerId: custWithPref });
  assert(afterFbRes.recommendations[0]?.latestFeedback?.id === fb1.id, 'Latest customer feedback attaches automatically to subsequent matching recommendations');

  // Tenant isolation check: Org B cannot read Org A's customer or feedback
  let crossTenantBlocked = false;
  try {
    await universalMatchingService.runUniversalMatching(ctxB, { customerId: custWithPref });
  } catch (err: any) {
    crossTenantBlocked = err?.statusCode === 404;
  }
  assert(crossTenantBlocked, 'Cross-tenant universal matching is strictly blocked (Org B cannot access Org A customer)');

  const orgBFeedback = await universalMatchingService.listRecommendationFeedback(ctxB, { customerId: custWithPref });
  assert(orgBFeedback.length === 0, 'Cross-tenant feedback listing returns 0 rows for another organization');

  // RBAC check: missing properties:read is rejected with 403
  let rbacBlocked = false;
  try {
    await universalMatchingService.runUniversalMatching(ctxNoPropPerm, { customerId: custWithPref });
  } catch (err: any) {
    rbacBlocked = err?.statusCode === 403 && err?.code === 'PERMISSION_DENIED';
  }
  assert(rbacBlocked, 'Independent RBAC blocks universal matching when properties:read permission is missing');
}

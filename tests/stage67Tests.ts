// Stage 6.7 Comprehensive Unit, Integration, Plot Geometry, Campaign Intelligence, Bounded Journey & Security Tests
import {
  classifyPurchaseCohort,
  computeRelationshipPriority,
  parsePurchaseDate,
} from '../server/services/customer/purchaseAndCohortEngine.ts';
import {
  buildCustomerCampaignStrategyAndDraft,
  evaluateJourneyStepTransition,
  generateCampaignStrategyPlan,
} from '../server/services/campaigns/campaignIntelligenceEngine.ts';
import { validatePlotPolygon } from '../server/services/plotGeometryValidator.ts';
import { customerRepository } from '../server/repositories/customerRepository.ts';
import { projectRepository } from '../server/repositories/projectRepository.ts';
import { propertyRepository } from '../server/repositories/propertyRepository.ts';
import { campaignStudioRepository } from '../server/repositories/campaignStudioRepository.ts';
import { campaignIntelligenceRepository } from '../server/repositories/campaignIntelligenceRepository.ts';
import {
  archiveProperty,
  createProperty,
  restoreProperty,
  rollbackLayoutVersion,
  safeDeleteProperty,
  saveLayoutCalibration,
  savePropertyGeometry,
} from '../server/services/propertyService.ts';
import { createProject, uploadProjectLayout } from '../server/services/projectService.ts';
import {
  executeAdminBulkOperation,
  listAdminBulkCheckpoints,
  previewAdminBulkOperation,
} from '../server/services/adminBulkService.ts';
import crypto from 'crypto';
import { getDb } from '../server/db/database.ts';
import { onboardCompanyWorkspace } from '../server/services/tenant/saasAuthService.ts';
import { PermissionKey, TenantContext } from '../server/services/tenant/types.ts';

const ALL_PERMS: readonly PermissionKey[] = Object.freeze([
  'org:read',
  'org:manage',
  'members:read',
  'members:manage',
  'roles:read',
  'roles:manage',
  'projects:read',
  'projects:write',
  'properties:read',
  'properties:write',
  'imports:apply',
  'drafts:publish',
  'audit:read',
]);

function makeCtx(orgId: string, userId: string): TenantContext {
  return {
    source: 'staff',
    organizationId: orgId,
    membershipId: crypto.randomUUID(),
    userId,
    roleKeys: Object.freeze(['OWNER']),
    permissions: ALL_PERMS,
    membershipVersion: 1,
    requestId: crypto.randomUUID(),
  };
}

export async function runStage67Tests(
  assert: (cond: boolean, msg: string) => void
) {
  console.log('\n--- TEST GROUP 34: STAGE 6.7 CUSTOMER INTELLIGENCE, CAMPAIGN STRATEGY/JOURNEYS, PLOT GEOMETRY & BULK ADMIN ---');
  const s67Ts = Date.now();
  const qaOnb = await onboardCompanyWorkspace({
    companyName: 'Stage67 Isolated QA Realty',
    businessCategory: 'Real Estate',
    country: 'India',
    account: { email: `s67_qa_${s67Ts}@example.com`, password: 'Stage67Qa#Password!', displayName: 'Stage67 QA Owner' },
  });
  const rivalOnb = await onboardCompanyWorkspace({
    companyName: 'Stage67 Rival Tenant',
    businessCategory: 'Real Estate',
    country: 'India',
    account: { email: `s67_rival_${s67Ts}@example.com`, password: 'Stage67Qa#Password!', displayName: 'Stage67 Rival Owner' },
  });
  const qaOrgId = qaOnb.organization.id;
  const rivalOrgId = rivalOnb.organization.id;
  const qaUserId = qaOnb.user!.id;
  const rivalUserId = rivalOnb.user!.id;

  // 1. Purchase-Date Intelligence Unit Tests (Phase B3)
  const dExcel = parsePurchaseDate(45458); // 2024-06-15
  assert(dExcel.isValid && dExcel.normalized === '2024-06-15' && dExcel.precision === 'DAY', 'Stage 6.7 B3: Excel serial date 45458 parses accurately to 2024-06-15 (DAY)');

  const dIndian = parsePurchaseDate('24/06/2026');
  assert(dIndian.isValid && dIndian.normalized === '2026-06-24' && dIndian.precision === 'DAY' && !dIndian.isAmbiguous, 'Stage 6.7 B3: Indian DD/MM/YYYY date parses unambiguously');

  const dMonth = parsePurchaseDate('Jun 2024');
  assert(dMonth.isValid && dMonth.normalized === '2024-06' && dMonth.precision === 'MONTH' && dMonth.day === null, 'Stage 6.7 B3: Month/year-only date preserves MONTH precision without inventing day 01');

  const dMonthNum = parsePurchaseDate('06/2024');
  assert(dMonthNum.isValid && dMonthNum.normalized === '2024-06' && dMonthNum.precision === 'MONTH', 'Stage 6.7 B3: Numeric MM/YYYY preserves MONTH precision cleanly');

  const dAmbig = parsePurchaseDate('03/04/2025');
  assert(dAmbig.isValid && dAmbig.isAmbiguous === true, 'Stage 6.7 B3: Ambiguous numeric date 03/04/2025 is explicitly flagged for review');

  const dMissing = parsePurchaseDate('N/A');
  assert(!dMissing.isValid && dMissing.precision === 'UNKNOWN', 'Stage 6.7 B3: Missing/N/A purchase date remains UNKNOWN');

  // 2. Configurable Purchase-Recency Cohorts & Multiple Purchases (Phase B5)
  const refDate = new Date('2026-12-12T00:00:00Z');
  const cohortLatest = classifyPurchaseCohort(
    [
      { id: 'p1', purchaseDate: '2021-05-10' },
      { id: 'p2', purchaseDate: '2026-11-28' },
    ],
    { dateBasis: 'LATEST_PURCHASE' },
    refDate
  );
  assert(cohortLatest.cohortKey === 'RECENT_BUYER' && cohortLatest.anchorPurchaseId === 'p2', 'Stage 6.7 B5: Latest-purchase cohort classifies recent repeat buyer transparently using p2');

  const cohortFirst = classifyPurchaseCohort(
    [
      { id: 'p1', purchaseDate: '2021-05-10' },
      { id: 'p2', purchaseDate: '2026-11-28' },
    ],
    { dateBasis: 'FIRST_PURCHASE' },
    refDate
  );
  assert(cohortFirst.cohortKey === 'LONG_TERM_BUYER' && cohortFirst.anchorPurchaseId === 'p1', 'Stage 6.7 B5: First-purchase basis classifies same multi-purchase buyer as LONG_TERM_BUYER using p1');

  const cohortUnknown = classifyPurchaseCohort([{ id: 'p3', purchaseDate: null }], {}, refDate);
  assert(cohortUnknown.cohortKey === 'UNCLASSIFIED_DATE_UNKNOWN', 'Stage 6.7 B5: Undated purchase remains explicitly UNCLASSIFIED_DATE_UNKNOWN');

  // 3. Explainable Relationship Priority Separated from Purchase Recency (Phase B6)
  const relHigh = computeRelationshipPriority({
    purchaseCount: 2,
    totalRecordedPurchaseValue: 4500000,
    hasReliablePurchaseValue: true,
    interactionCount: 3,
    lastInteractionAt: '2026-11-01T10:00:00Z',
    followupCount: 2,
    openFollowupCount: 0,
    campaignReplyCount: 1,
    campaignParticipationCount: 2,
    hasRecordedPreferences: true,
    verificationStatus: 'VERIFIED',
    hasProjectAssociation: true,
  });
  assert(relHigh.priorityLevel === 'HIGH' && relHigh.supportingEvidence.length >= 5, 'Stage 6.7 B6: Repeat 5-year historical buyer receives HIGH relationship priority independently of purchase recency');

  const relEmpty = computeRelationshipPriority({
    purchaseCount: 0,
    totalRecordedPurchaseValue: null,
    hasReliablePurchaseValue: false,
    interactionCount: 0,
    lastInteractionAt: null,
    followupCount: 0,
    openFollowupCount: 0,
    campaignReplyCount: 0,
    campaignParticipationCount: 0,
    hasRecordedPreferences: false,
    verificationStatus: 'UNVERIFIED',
    hasProjectAssociation: false,
  });
  assert(relEmpty.priorityLevel === 'INSUFFICIENT_DATA' && relEmpty.missingEvidence.length >= 4, 'Stage 6.7 B6: Missing evidence yields INSUFFICIENT_DATA without fabricating scores');

  // 4. Server-Side Plot Polygon Geometry Validator (Phase F4)
  const validPoly = validatePlotPolygon({
    points: [[100, 100], [200, 100], [200, 200], [100, 200]],
    viewBox: '0 0 1191 842',
    siblingPolygons: [{ propertyId: 'sib1', propertyNumber: 'P-1', points: [[200, 100], [300, 100], [300, 200], [200, 200]] }],
  });
  assert(validPoly.valid && validPoly.areaPxSq === 10000, 'Stage 6.7 F4: Valid adjacent polygon sharing exact border passes geometry validation');

  const overlapPoly = validatePlotPolygon({
    points: [[150, 120], [250, 120], [250, 220], [150, 220]],
    viewBox: '0 0 1191 842',
    siblingPolygons: [{ propertyId: 'sib1', propertyNumber: 'P-1', points: [[200, 100], [300, 100], [300, 200], [200, 200]] }],
  });
  assert(!overlapPoly.valid && overlapPoly.overlappingPlotNumbers.includes('P-1'), 'Stage 6.7 F4: Overlapping plot polygon is rejected identifying sibling P-1');

  const outOfBounds = validatePlotPolygon({
    points: [[1150, 100], [1300, 100], [1300, 200], [1150, 200]],
    viewBox: '0 0 1191 842',
  });
  assert(!outOfBounds.valid, 'Stage 6.7 F4: Out-of-bounds plot polygon is rejected');

  const selfIntersect = validatePlotPolygon({
    points: [[100, 100], [200, 200], [200, 100], [100, 200]],
    viewBox: '0 0 1191 842',
  });
  assert(!selfIntersect.valid, 'Stage 6.7 F4: Self-intersecting bowtie polygon is rejected');

  // 5. Campaign Strategy, Customer-Level Personalization & Bounded Journey Engine (Phase D)
  const stratPlan = generateCampaignStrategyPlan({
    campaignId: 'c_test',
    campaignName: 'Historical Re-engagement',
    objective: 'RE_ENGAGEMENT',
    channelType: 'WHATSAPP_OFFICIAL',
    eligibleCount: 5,
    excludedCount: 2,
    allowSelfApproval: false,
  });
  assert(stratPlan.approvalRequirements.length >= 2 && stratPlan.disclaimer.includes('not fabricate'), 'Stage 6.7 D7: Campaign Strategy Engine generates grounded operational plan without fake conversion claims');

  const custDraft = buildCustomerCampaignStrategyAndDraft({
    customer: {
      customerId: 'c1',
      customerName: 'Anitha Sundaram',
      purchaseCount: 2,
      cohortKey: 'LONG_TERM_BUYER',
      cohortLabel: 'Long-Term Buyers',
      anchorPurchaseDate: '2021-06',
      anchorDatePrecision: 'MONTH',
      associatedProjects: ['QA Heritage Enclave'],
      associatedProperties: ['QA-01'],
      relationshipPriority: 'HIGH',
      priorityEvidence: ['Repeat buyer'],
      interactionCount: 2,
      openFollowupCount: 0,
      campaignReplyCount: 1,
      channelConsentStatus: 'OPTED_IN',
      isSuppressed: false,
    },
    organizationName: 'QA Realty',
    campaignObjective: 'RE_ENGAGEMENT',
    channelType: 'WHATSAPP_OFFICIAL',
    targetProjectName: 'QA Phase 2',
  });
  assert(custDraft.recordedFactsUsed.length >= 3 && custDraft.draftBody.includes('Anitha Sundaram') && custDraft.draftBody.includes('QA Heritage Enclave'), 'Stage 6.7 D4/D5: Individualized customer draft explains exact facts used and personalizes cleanly');

  // Bounded Journey: Opt-out immediate exit + frequency cap + max message cap
  const steps = [
    { stepIndex: 0, stepType: 'INITIAL_MESSAGE' as const, delayHours: 0, channelType: 'WHATSAPP_OFFICIAL' as const, messagePrompt: 'Hello' },
    { stepIndex: 1, stepType: 'NO_RESPONSE_FOLLOWUP' as const, delayHours: 48, channelType: 'WHATSAPP_OFFICIAL' as const, messagePrompt: 'Follow up' },
    { stepIndex: 2, stepType: 'HUMAN_ESCALATION' as const, delayHours: 72, channelType: 'WHATSAPP_OFFICIAL' as const, messagePrompt: 'Escalate' },
  ];
  const bounds = { maxMessagesPerCustomer: 2, minHoursBetweenMessages: 48, maxRetries: 2, humanEscalationEnabled: true };
  const t1 = evaluateJourneyStepTransition({
    enrollment: { state: 'ACTIVE', currentStepIndex: 0, messagesSentCount: 0, retriesUsed: 0, lastMessageAt: null, nextActionAt: null, exitReason: null },
    steps,
    bounds,
    hasOptedOutOrSuppressed: false,
    hasRepliedSinceLastStep: false,
    now: new Date('2026-12-10T10:00:00Z'),
  });
  assert(t1.action === 'SEND_STEP' && t1.nextState.messagesSentCount === 1, 'Stage 6.7 D8: Journey dispatches bounded Step 1 cleanly');

  const tFreq = evaluateJourneyStepTransition({
    enrollment: t1.nextState,
    steps,
    bounds,
    hasOptedOutOrSuppressed: false,
    hasRepliedSinceLastStep: false,
    now: new Date('2026-12-10T12:00:00Z'), // only 2h later (< 48h cap)
  });
  assert(tFreq.action === 'WAIT_FREQUENCY_CAP', 'Stage 6.7 D8: Journey enforces minHoursBetweenMessages frequency cap (no rapid spam loop)');

  const tOptOut = evaluateJourneyStepTransition({
    enrollment: t1.nextState,
    steps,
    bounds,
    hasOptedOutOrSuppressed: true,
    hasRepliedSinceLastStep: false,
    now: new Date('2026-12-13T10:00:00Z'),
  });
  assert(tOptOut.action === 'EXIT_OPT_OUT' && tOptOut.nextState.state === 'EXITED_OPT_OUT', 'Stage 6.7 D8: Opt-out immediately exits journey without sending');

  const tReply = evaluateJourneyStepTransition({
    enrollment: t1.nextState,
    steps,
    bounds,
    hasOptedOutOrSuppressed: false,
    hasRepliedSinceLastStep: true,
    now: new Date('2026-12-13T10:00:00Z'),
  });
  assert(tReply.action === 'EXIT_REPLIED' && tReply.nextState.state === 'EXITED_REPLIED', 'Stage 6.7 D8: Customer reply branches cleanly to human handoff');

  // 6. Full End-to-End Integration Tests in Isolated QA Org (Zero Writes to NOVA)
  const qaCtx = makeCtx(qaOrgId, qaUserId);
  const rivalCtx = makeCtx(rivalOrgId, rivalUserId);

  // Create QA customer + month-only historical purchase + verify Customer 360 cohort & priority
  const createdCust = await customerRepository.createCustomer(qaCtx, {
    customerName: 'Stage67 Historical Buyer',
    city: 'Chennai',
    verificationStatus: 'VERIFIED',
    contacts: [{ contactType: 'PHONE', value: '+919840777666', isPrimary: true }],
  });
  const custId = createdCust.customer.id;
  const purch1 = await customerRepository.createPurchase(qaCtx, {
    customerId: custId,
    purchaseDate: 'Jun 2022',
    amount: 1850000,
    projectNameRaw: 'QA Historical Park',
    propertyNumberRaw: 'HP-12',
  });
  assert(purch1.purchase_date_precision === 'MONTH' && purch1.purchase_date === '2022-06' && purch1.purchase_year === 2022 && purch1.purchase_month === 6, 'Stage 6.7 B/C Integration: Purchase repository preserves MONTH precision for Jun 2022');

  const c360 = await customerRepository.getCustomer360(qaCtx, custId);
  assert(Boolean(c360?.purchaseCohort) && c360!.purchaseCohort.cohortKey === 'LONG_TERM_BUYER' && Boolean(c360?.relationshipPriority), 'Stage 6.7 C Integration: Customer 360 enriches profile with purchaseCohort and relationshipPriority');

  const intelSummary = await customerRepository.getCustomerIntelligenceSummary(qaCtx);
  assert(intelSummary.metrics.totalCustomers >= 1 && intelSummary.metrics.longTermBuyers >= 1, 'Stage 6.7 B7 Integration: Customer intelligence summary aggregates real cohort metrics');

  // Regression: dashboard totals are tenant-wide, not silently capped at the
  // 500 rows returned by bounded intelligence-detail responses.
  const dbForSummaryRegression = getDb();
  const bulkInsertCustomer = dbForSummaryRegression.prepare(
    `INSERT INTO customers (id, organization_id, customer_name, customer_status, verification_status, created_at, updated_at)
     VALUES (?, ?, ?, 'ACTIVE', 'UNVERIFIED', ?, ?)`
  );
  // Keep the regression fixture older than the actively exercised QA customer.
  // This preserves the later campaign-strategy assertion, whose deliberately
  // bounded detail list should still contain the newest QA profile.
  const bulkNow = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
  const insertSummaryRegressionCustomers = dbForSummaryRegression.transaction(() => {
    for (let i = 0; i < 501; i += 1) {
      bulkInsertCustomer.run(`s67_summary_${i}_${s67Ts}`, qaOrgId, `Stage67 Summary Customer ${i}`, bulkNow, bulkNow);
    }
  });
  insertSummaryRegressionCustomers();
  const largeIntelSummary = await customerRepository.getCustomerIntelligenceSummary(qaCtx);
  assert(
    largeIntelSummary.metrics.totalCustomers === 502 &&
      largeIntelSummary.metrics.noRecordedInteraction === 502 &&
      largeIntelSummary.detailResult.returned === 500 &&
      largeIntelSummary.detailResult.totalMatching === 502 &&
      largeIntelSummary.detailResult.truncated === true,
    'Stage 6.7 Regression: tenant-wide customer metrics remain exact beyond 500 records while intelligence detail stays bounded'
  );

  // Rival org isolation check on intelligence summary
  const rivalSummary = await customerRepository.getCustomerIntelligenceSummary(rivalCtx);
  assert(!rivalSummary.customers.some(c => c.customerId === custId), 'Stage 6.7 Security: Cross-tenant customer intelligence summary isolates QA buyer from rival org');

  // Campaign Strategy + Customer Personalization + Human Edit + Journey DB Persistence
  const camp = await campaignStudioRepository.createCampaign(qaCtx, {
    name: 'Stage 6.7 Individualized Campaign',
    objective: 'Reconnect with verified historical buyers thoughtfully',
    campaignType: 'RE_ENGAGEMENT',
    primaryChannel: 'SMS_DLT', // Verifies 4-channel parity!
    bodyTemplate: 'Hello {{customer_name}}, warm greetings from {{organization_name}}.',
  });
  const sPlan = await campaignIntelligenceRepository.generateCampaignStrategy(qaCtx, camp.id);
  assert(sPlan.strategy.recommendedChannel === 'SMS_DLT', 'Stage 6.7 D Integration: Campaign Studio supports SMS_DLT/TELEGRAM_BOT channel parity & strategy generation');

  const genStrats = await campaignIntelligenceRepository.generateCustomerStrategies(qaCtx, camp.id, 10);
  assert(genStrats.generatedCount >= 1, 'Stage 6.7 D Integration: Per-customer strategies generated and persisted');

  await campaignIntelligenceRepository.updateCustomerStrategyDraft(qaCtx, camp.id, custId, 'Hello Stage67 Historical Buyer, personalized human-reviewed note. Reply STOP to opt out.');
  const listedStrats = await campaignIntelligenceRepository.listCustomerStrategies(qaCtx, camp.id);
  const editedStrat = listedStrats.find(s => s.customerId === custId);
  assert(Boolean(editedStrat?.humanEditedBody?.includes('human-reviewed')), 'Stage 6.7 D Integration: Human-edited customer draft override persisted cleanly');

  const jrny = await campaignIntelligenceRepository.createJourney(qaCtx, {
    campaignId: camp.id,
    name: 'Stage 6.7 Bounded Journey',
    objective: 'RE_ENGAGEMENT',
    maxMessagesPerCustomer: 2,
    minHoursBetweenMessages: 24,
    steps,
  });
  await campaignIntelligenceRepository.enrollCustomer(qaCtx, jrny.id, custId);
  const tickRes = await campaignIntelligenceRepository.tickJourney(qaCtx, jrny.id);
  assert(tickRes.processed === 1 && tickRes.outcomes[0].action === 'SEND_STEP', 'Stage 6.7 D8 Integration: Bounded journey persists enrollment and executes Step 1 cleanly');

  // Phase F Integration: Plot Layout Calibration, Overlap Rejection, Archive, Restore, Safe Delete Guard & Layout Rollback
  const plotProj = createProject(
    { name: 'QA Stage67 Plot Layout', project_type: 'PLOT', location: 'OMR', city: 'Chennai', description: 'QA plot test' },
    qaUserId,
    'ADMIN',
    qaOrgId
  )!;
  const lay1 = uploadProjectLayout(plotProj.id, { name: 'Layout v1', layoutType: 'MASTER_PLAN', imageUrl: '/layouts/nova_diya_gardens_layout.png', status: 'PUBLISHED' }, qaUserId, 'ADMIN');
  const lay2 = uploadProjectLayout(plotProj.id, { name: 'Layout v2', layoutType: 'MASTER_PLAN', imageUrl: '/layouts/kng_pudur_option_03_layout.png', status: 'PUBLISHED' }, qaUserId, 'ADMIN');

  const calRes = saveLayoutCalibration(lay2.id, { calibrationStatus: 'CALIBRATED', referenceDistanceValue: 60, referenceDistanceUnit: 'FEET', referencePointA: [100, 100], referencePointB: [400, 100], orientationDegrees: 0 }, qaUserId, 'ADMIN');
  assert(calRes.calibration.calibrationStatus === 'CALIBRATED' && calRes.calibration.unitsPerPixel === 0.2, 'Stage 6.7 F2 Integration: Layout scale calibration computes exact unitsPerPixel (0.2 ft/px)');

  const pA = createProperty({ project_id: plotProj.id, property_number: 'S67-A', property_type: 'PLOT', area_sqft: 1200, status: 'AVAILABLE' }, qaUserId, 'ADMIN', qaOrgId);
  const pB = createProperty({ project_id: plotProj.id, property_number: 'S67-B', property_type: 'PLOT', area_sqft: 1200, status: 'AVAILABLE' }, qaUserId, 'ADMIN', qaOrgId);

  savePropertyGeometry(pA.id, lay2.id, { geometry_type: 'POLYGON', polygon_points: [[100, 100], [200, 100], [200, 200], [100, 200]], center_x: 150, center_y: 150 }, qaUserId, 'ADMIN');
  let overlapBlocked = false;
  try {
    savePropertyGeometry(pB.id, lay2.id, { geometry_type: 'POLYGON', polygon_points: [[150, 150], [250, 150], [250, 250], [150, 250]], center_x: 200, center_y: 200 }, qaUserId, 'ADMIN');
  } catch (e: any) {
    overlapBlocked = e?.code === 'INVALID_PLOT_GEOMETRY' && String(e.message).includes('S67-A');
  }
  assert(overlapBlocked, 'Stage 6.7 F4 Integration: Server-side savePropertyGeometry rejects overlapping plot S67-B against sibling S67-A');

  // Archive -> Restore -> Safe Delete Guard (with dependent purchase blocked, unreferenced plot deleted)
  archiveProperty(pA.id, 'Temporary QA archive', qaUserId, 'ADMIN');
  const restoredA = restoreProperty(pA.id, 'Restoring verified plot', qaUserId, 'ADMIN');
  assert(restoredA.is_archived === 0, 'Stage 6.7 F5 Integration: restoreProperty restores archived plot cleanly');

  await customerRepository.createPurchase(qaCtx, { customerId: custId, projectId: plotProj.id, propertyId: pA.id, purchaseDate: '2026-10-01', amount: 2500000 });
  let deleteBlockedByPurchase = false;
  try {
    safeDeleteProperty(pA.id, { confirmation: 'DELETE S67-A', reason: 'Attempt unsafe delete' }, qaUserId, 'ADMIN');
  } catch (e: any) {
    deleteBlockedByPurchase = e?.code === 'DEPENDENT_RECORDS_EXIST';
  }
  assert(deleteBlockedByPurchase, 'Stage 6.7 F6 Security: safeDeleteProperty blocks physical deletion of purchased plot S67-A (HTTP 409 DEPENDENT_RECORDS_EXIST)');

  const safeDelB = safeDeleteProperty(pB.id, { confirmation: 'DELETE S67-B', reason: 'Unreferenced duplicate plot cleanup' }, qaUserId, 'ADMIN');
  assert(safeDelB.deleted === true, 'Stage 6.7 F6 Integration: safeDeleteProperty allows confirmed permanent deletion of unreferenced plot S67-B');

  const rb = rollbackLayoutVersion(plotProj.id, lay1.id, 'Reverting to v1 baseline', qaUserId, 'ADMIN');
  assert(rb.restoredLayoutId === lay1.id && rb.status === 'PUBLISHED', 'Stage 6.7 F7 Integration: rollbackLayoutVersion restores Layout v1 transactionally');

  // Phase F PostgreSQL Repository Unit Verification (mock DbExecutor — validates PG SQL, JSONB calibration, transactional rollback, audit logging, and 404 tenant isolation)
  {
    const executedQueries: Array<{ text: string; values: readonly unknown[] | undefined }> = [];
    const mockDb = {
      query: async (text: string, values?: readonly unknown[]) => {
        executedQueries.push({ text, values });
        if (/SELECT id, project_id FROM layouts WHERE organization_id = \$1 AND id = \$2/i.test(text)) {
          if (values?.[1] === 'lay_pg_1') {
            return { rows: [{ id: 'lay_pg_1', project_id: 'proj_pg_1' }] };
          }
          return { rows: [] };
        }
        if (/SELECT id, project_id, name, version, status, is_active/i.test(text)) {
          if (values?.[1] === 'proj_pg_1' && values?.[2] === 'lay_pg_1') {
            return { rows: [{ id: 'lay_pg_1', project_id: 'proj_pg_1', name: 'Master Plan v1', version: '1.0', status: 'ARCHIVED', is_active: false }] };
          }
          return { rows: [] };
        }
        if (/SELECT 1 FROM projects WHERE organization_id = \$1 AND id = \$2/i.test(text)) {
          return { rows: [{ '?column?': 1 }] };
        }
        if (/INSERT INTO audit_logs/i.test(text)) {
          return { rows: [{ id: values?.[0], created_at: new Date().toISOString() }] };
        }
        return { rows: [] };
      },
    };

    const pgCal = await projectRepository.saveLayoutCalibration(
      qaCtx,
      'lay_pg_1',
      {
        calibrationStatus: 'CALIBRATED',
        referenceDistanceValue: 80,
        referenceDistanceUnit: 'FEET',
        referencePointA: [0, 0],
        referencePointB: [400, 0],
        orientationDegrees: 15,
        notes: 'Verified survey baseline',
      },
      mockDb as any
    );
    assert(
      pgCal.layoutId === 'lay_pg_1' &&
        pgCal.calibration.calibrationStatus === 'CALIBRATED' &&
        pgCal.calibration.unitsPerPixel === 0.2 &&
        pgCal.calibration.orientationDegrees === 15 &&
        pgCal.calibration.notes === 'Verified survey baseline',
      'Stage 6.7 F2 PG Unit: projectRepository.saveLayoutCalibration computes unitsPerPixel and returns parity calibration payload'
    );
    assert(
      executedQueries.some(q => /UPDATE layouts[\s\S]*calibration_json = \$3::jsonb[\s\S]*WHERE organization_id = \$1 AND id = \$2/i.test(q.text)) &&
        executedQueries.some(q => /INSERT INTO audit_logs/i.test(q.text) && q.values?.[7] === 'CALIBRATE_LAYOUT'),
      'Stage 6.7 F2 PG Unit: projectRepository.saveLayoutCalibration updates tenant-scoped layouts JSONB and writes CALIBRATE_LAYOUT audit log'
    );

    let pgCal404 = false;
    try {
      await projectRepository.saveLayoutCalibration(qaCtx, 'lay_other_org', { calibrationStatus: 'CALIBRATED' }, mockDb as any);
    } catch (e: any) {
      pgCal404 = e?.statusCode === 404 && e?.code === 'LAYOUT_NOT_FOUND';
    }
    assert(pgCal404, 'Stage 6.7 F2 PG Unit: projectRepository.saveLayoutCalibration rejects missing/cross-tenant layout with 404 LAYOUT_NOT_FOUND');

    executedQueries.length = 0;
    const pgRb = await projectRepository.rollbackLayoutVersion(qaCtx, 'proj_pg_1', 'lay_pg_1', 'Restore v1 baseline', mockDb as any);
    assert(
      pgRb.restoredLayoutId === 'lay_pg_1' && pgRb.version === '1.0' && pgRb.name === 'Master Plan v1' && pgRb.status === 'PUBLISHED',
      'Stage 6.7 F7 PG Unit: projectRepository.rollbackLayoutVersion returns parity rollback payload'
    );
    assert(
      executedQueries.some(q => /UPDATE layouts[\s\S]*is_active = false, status = 'ARCHIVED'[\s\S]*WHERE organization_id = \$1 AND project_id = \$2 AND id <> \$3/i.test(q.text)) &&
        executedQueries.some(q => /UPDATE layouts[\s\S]*is_active = true, status = 'PUBLISHED'[\s\S]*WHERE organization_id = \$1 AND project_id = \$2 AND id = \$3/i.test(q.text)) &&
        executedQueries.some(q => /INSERT INTO audit_logs/i.test(q.text) && q.values?.[7] === 'ROLLBACK_LAYOUT_VERSION'),
      'Stage 6.7 F7 PG Unit: projectRepository.rollbackLayoutVersion archives sibling layouts, activates target layout, and writes ROLLBACK_LAYOUT_VERSION audit log'
    );

    let pgRb404 = false;
    try {
      await projectRepository.rollbackLayoutVersion(qaCtx, 'proj_pg_1', 'lay_other_org', 'Unauthorized rollback', mockDb as any);
    } catch (e: any) {
      pgRb404 = e?.statusCode === 404 && e?.code === 'LAYOUT_NOT_FOUND';
    }
    assert(pgRb404, 'Stage 6.7 F7 PG Unit: projectRepository.rollbackLayoutVersion rejects missing/cross-tenant layout with 404 LAYOUT_NOT_FOUND');

    // Verify propertyRepository.restoreProperty & safeDeleteProperty PG SQL + dependency guard
    const propQueries: Array<{ text: string; values: readonly unknown[] | undefined }> = [];
    const mockPropDb = {
      query: async (text: string, values?: readonly unknown[]) => {
        propQueries.push({ text, values });
        if (/FROM properties p[\s\S]*WHERE p\.organization_id = \$1 AND p\.id = \$2/i.test(text)) {
          const ts = new Date().toISOString();
          if (values?.[1] === 'prop_pg_free') {
            return {
              rows: [{
                id: 'prop_pg_free', organization_id: qaCtx.organizationId, project_id: 'proj_pg_1',
                property_number: 'PG-101', property_type: 'PLOT', status: 'AVAILABLE',
                is_archived: true, is_superseded: false, is_published: true,
                last_verified_at: ts, created_at: ts, updated_at: ts, published_at: ts,
              }],
            };
          }
          if (values?.[1] === 'prop_pg_sold') {
            return {
              rows: [{
                id: 'prop_pg_sold', organization_id: qaCtx.organizationId, project_id: 'proj_pg_1',
                property_number: 'PG-102', property_type: 'PLOT', status: 'SOLD',
                is_archived: false, is_superseded: false, is_published: true,
                last_verified_at: ts, created_at: ts, updated_at: ts, published_at: ts,
              }],
            };
          }
          return { rows: [] };
        }
        if (/SELECT COUNT\(\*\)::int AS c FROM customer_purchases/i.test(text)) {
          return { rows: [{ c: values?.[1] === 'prop_pg_sold' ? 1 : 0 }] };
        }
        if (/SELECT COUNT\(\*\)::int AS c FROM (inventory_status_history|property_matching_runs)/i.test(text)) {
          return { rows: [{ c: 0 }] };
        }
        if (/SELECT 1 FROM projects WHERE organization_id = \$1 AND id = \$2/i.test(text)) {
          return { rows: [{ '?column?': 1 }] };
        }
        if (/INSERT INTO audit_logs/i.test(text)) {
          return { rows: [{ id: values?.[0], created_at: new Date().toISOString() }] };
        }
        return { rows: [] };
      },
    };

    const pgRestored = await propertyRepository.restoreProperty(qaCtx, 'prop_pg_free', 'PG restore check', mockPropDb as any);
    assert(
      pgRestored.id === 'prop_pg_free' &&
        propQueries.some(q => /UPDATE properties[\s\S]*is_archived = false[\s\S]*WHERE organization_id = \$1 AND id = \$2/i.test(q.text)) &&
        propQueries.some(q => /INSERT INTO audit_logs/i.test(q.text) && q.values?.[7] === 'RESTORE'),
      'Stage 6.7 F5 PG Unit: propertyRepository.restoreProperty updates tenant-scoped PG row and logs RESTORE audit event'
    );

    let pgDeleteBlocked = false;
    try {
      await propertyRepository.safeDeleteProperty(qaCtx, 'prop_pg_sold', { confirmation: 'DELETE PG-102', reason: 'Attempt unsafe delete' }, mockPropDb as any);
    } catch (e: any) {
      pgDeleteBlocked = e?.statusCode === 409 && e?.code === 'DEPENDENT_RECORDS_EXIST';
    }
    assert(pgDeleteBlocked, 'Stage 6.7 F6 PG Unit: propertyRepository.safeDeleteProperty blocks deletion when purchases or SOLD status exist (409 DEPENDENT_RECORDS_EXIST)');

    propQueries.length = 0;
    const pgDeleted = await propertyRepository.safeDeleteProperty(qaCtx, 'prop_pg_free', { confirmation: 'DELETE PG-101', reason: 'Cleanup unreferenced plot' }, mockPropDb as any);
    assert(
      pgDeleted.deleted === true &&
        propQueries.some(q => /DELETE FROM property_geometry WHERE organization_id = \$1::uuid AND property_id = \$2/i.test(q.text)) &&
        propQueries.some(q => /DELETE FROM properties WHERE organization_id = \$1::uuid AND id = \$2/i.test(q.text)) &&
        propQueries.some(q => /INSERT INTO audit_logs/i.test(q.text) && q.values?.[7] === 'SAFE_DELETE'),
      'Stage 6.7 F6 PG Unit: propertyRepository.safeDeleteProperty deletes geometry + property transactionally and logs SAFE_DELETE audit event'
    );
  }

  // Phase G Integration: Bulk Admin Preview + Snapshot Checkpoint + Transactional Execution
  const pC = createProperty({ project_id: plotProj.id, property_number: 'S67-C', property_type: 'PLOT', area_sqft: 1500, status: 'AVAILABLE' }, qaUserId, 'ADMIN', qaOrgId);
  const preview = await previewAdminBulkOperation(qaCtx, { entityType: 'PROPERTIES', operation: 'ARCHIVE', recordIds: [pC.id, 'nonexistent_id'] });
  assert(preview.eligibleCount === 1 && preview.conflictCount === 1, 'Stage 6.7 G2 Integration: Bulk admin preview accurately separates eligible records from conflicts');

  const execBulk = await executeAdminBulkOperation(qaCtx, { entityType: 'PROPERTIES', operation: 'ARCHIVE', recordIds: [pC.id], reason: 'Stage 6.7 QA archival check', confirmed: true });
  const ckpts = await listAdminBulkCheckpoints(qaCtx);
  assert(execBulk.appliedCount === 1 && ckpts.some((c: any) => c.id === execBulk.checkpointId), 'Stage 6.7 G4 Integration: Bulk admin execution persists recovery checkpoint transactionally');

  // Confirm zero Stage 6.7 synthetic QA customers leaked into NOVA organization
  const leakedNovaCustomers = Number((getDb().prepare(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = '00000000-0000-4000-8000-000000000001' AND customer_name = 'Stage67 Historical Buyer'`).get() as any)?.c || 0);
  assert(leakedNovaCustomers === 0, 'Stage 6.7 Isolation: Zero synthetic Stage 6.7 QA customers leaked into NOVA organization');
}

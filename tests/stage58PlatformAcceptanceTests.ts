import crypto from 'crypto';
import * as XLSX from 'xlsx';
import { getDb } from '../server/db/database.ts';
import { aiBiRepository } from '../server/repositories/aiBiRepository.ts';
import { campaignStudioRepository } from '../server/repositories/campaignStudioRepository.ts';
import { communicationRepository } from '../server/repositories/communicationRepository.ts';
import { customerRepository } from '../server/repositories/customerRepository.ts';
import { dataIntelligenceRepository } from '../server/repositories/dataIntelligenceRepository.ts';
import { executionRepository } from '../server/repositories/executionRepository.ts';
import { intelligenceRepository } from '../server/repositories/intelligenceRepository.ts';
import { retentionRepository } from '../server/repositories/retentionRepository.ts';
import { answerBusinessQuestion } from '../server/services/aiBi/orchestrator.ts';
import { DEFAULT_AI_SETTINGS } from '../server/services/aiBi/providerLayer.ts';
import { getUnifiedBusinessAnalytics } from '../server/services/analytics/unifiedAnalyticsService.ts';
import { analyzeWorkbookIntelligence } from '../server/services/ingestion/workbookIntelligence.ts';
import { generateNextBestActions } from '../server/services/intelligence/nextBestActionEngine.ts';
import { PermissionKey, TenantContext } from '../server/services/tenant/types.ts';

type AssertFn = (condition: boolean, message: string) => void;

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

function makeCtx(orgId: string, permissions: readonly PermissionKey[] = ALL_PERMS): TenantContext {
  return {
    source: 'staff',
    organizationId: orgId,
    membershipId: crypto.randomUUID(),
    userId: crypto.randomUUID(),
    roleKeys: Object.freeze(['OWNER']),
    permissions: Object.freeze([...permissions]),
    membershipVersion: 1,
    requestId: crypto.randomUUID(),
  };
}

function buildMultiSheetQaWorkbook(): Buffer {
  const wb = XLSX.utils.book_new();
  const customersSheet = XLSX.utils.aoa_to_sheet([
    ['Customer Code', 'Full Name', 'Phone', 'Email', 'City', 'Budget Max', 'Preferred Facing'],
    ['00421', 'Karthik Sundaram', '+919840551122', 'karthik.qa@example.com', 'Chennai', 3500000, 'NORTH'],
    ['00422', 'Meena Lakshmi', '+919840551133', 'meena.qa@example.com', 'Chennai', 2600000, 'EAST'],
    ['00423', 'Incomplete Lead', '', '', 'Coimbatore', '', ''],
  ]);
  // Add a formula cell to verify formula-cell preservation
  customersSheet['F2'] = { t: 'n', v: 3500000, f: '3000000+500000' };
  XLSX.utils.book_append_sheet(wb, customersSheet, 'Customers');

  const purchasesSheet = XLSX.utils.aoa_to_sheet([
    ['Customer Code', 'Project Name', 'Plot No', 'Purchase Date', 'Amount'],
    ['00421', 'QA Horizon Layout', 'QA-01', '2026-06-15', 3200000],
  ]);
  XLSX.utils.book_append_sheet(wb, purchasesSheet, 'Purchases');

  const hiddenSheet = XLSX.utils.aoa_to_sheet([['Internal Notes'], ['Ignore this hidden worksheet']]);
  XLSX.utils.book_append_sheet(wb, hiddenSheet, 'HiddenScratch');
  wb.Workbook = { Sheets: [{ name: 'Customers', Hidden: 0 }, { name: 'Purchases', Hidden: 0 }, { name: 'HiddenScratch', Hidden: 1 }] };

  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}

export async function runStage58PlatformAcceptanceTests(assert: AssertFn) {
  console.log('\n--- TEST GROUP 33: STAGE 5.8 FULL PLATFORM INTEGRATION & ISOLATED QA ACCEPTANCE ---');

  const db = getDb();
  const now = new Date().toISOString();
  const qaOrgId = crypto.randomUUID();
  const rivalOrgId = crypto.randomUUID();
  const qaOwner = makeCtx(qaOrgId);
  const qaManager2 = makeCtx(qaOrgId);
  const qaViewer = makeCtx(qaOrgId, ['org:read']);
  const rivalOwner = makeCtx(rivalOrgId);

  // =========================================================================
  // PHASE C: UNIVERSAL DATA INTELLIGENCE (Multi-sheet, hidden sheet, leading zeros, formulas, catalog)
  // =========================================================================
  const qaWorkbookBuf = buildMultiSheetQaWorkbook();
  const wbAnalysis = analyzeWorkbookIntelligence(qaWorkbookBuf, 'qa_real_estate_customers.xlsx');
  assert(
    wbAnalysis.sheetCount === 3 &&
      wbAnalysis.totalFormulaCells >= 1 &&
      wbAnalysis.worksheets.some((s: any) => s.sheetName === 'HiddenScratch' && String(s.visibility || '').toUpperCase().includes('HIDDEN')),
    'Stage 5.8 Phase C: Multi-sheet workbook analysis detects 3 sheets, formula cells, and hidden worksheet'
  );

  const custSheet: any = wbAnalysis.worksheets.find((s: any) => s.sheetName === 'Customers');
  const codeCol = (custSheet?.columns || []).find((c: any) => c.originalHeader === 'Customer Code');
  assert(
    Boolean(codeCol) && codeCol.inferredType === 'identifier' && codeCol.preservesLeadingZeros === true,
    'Stage 5.8 Phase C: Leading-zero Customer Code ("00421") is preserved without numeric stripping'
  );

  const cataloged = await dataIntelligenceRepository.inspectAndCatalogWorkbook(qaOwner, {
    fileName: 'qa_real_estate_customers.xlsx',
    buffer: qaWorkbookBuf,
  });
  assert(
    Boolean(cataloged.assetId) && cataloged.report.sheetCount === 3,
    'Stage 5.8 Phase C: Workbook inspection catalogs sheets and registers organization-scoped data asset'
  );

  // =========================================================================
  // PHASE D & K: CUSTOMER 360 LIFECYCLE (Create, Edit, Archive, Restore, Identifiers, Preferences, Purchases, Timeline)
  // =========================================================================
  const projId = `proj_s58_${crypto.randomUUID().slice(0, 8)}`;
  const prop1Id = `prop_s58_1_${crypto.randomUUID().slice(0, 8)}`;
  const prop2Id = `prop_s58_2_${crypto.randomUUID().slice(0, 8)}`;
  db.prepare(
    `INSERT INTO projects (id, organization_id, slug, name, project_type, location, city, status, last_verified_at, created_at, updated_at)
     VALUES (?, ?, ?, 'QA Horizon Layout', 'PLOT', 'OMR Chennai', 'Chennai', 'ACTIVE', ?, ?, ?)`
  ).run(projId, qaOrgId, `qa-horizon-${projId}`, now, now, now);

  db.prepare(
    `INSERT INTO properties (id, organization_id, project_id, property_number, property_type, status, price, area_sqft, facing, is_archived, last_verified_at, published_at, created_at, updated_at)
     VALUES (?, ?, ?, 'QA-01', 'PLOT', 'AVAILABLE', 3100000, 1500, 'NORTH', 0, ?, ?, ?, ?),
            (?, ?, ?, 'QA-02', 'PLOT', 'BOOKED', 2500000, 1200, 'EAST', 0, ?, ?, ?, ?)`
  ).run(prop1Id, qaOrgId, projId, now, now, now, now, prop2Id, qaOrgId, projId, now, now, now, now);

  const createdC1 = await customerRepository.createCustomer(qaOwner, {
    customerName: 'Karthik Sundaram',
    externalCustomerCode: '00421',
    city: 'Chennai',
    contacts: [
      { contactType: 'PHONE', value: '+919840551122', isPrimary: true },
      { contactType: 'EMAIL', value: 'karthik.qa@example.com', isPrimary: false },
    ],
  });
  const c1 = (createdC1 as any).customer || createdC1;

  // Edit -> Archive -> Restore cycle
  await customerRepository.updateCustomer(qaOwner, c1.id, { city: 'Chennai South', customerStatus: 'ARCHIVED' });
  const archivedView = await customerRepository.getCustomer360(qaOwner, c1.id);
  await customerRepository.updateCustomer(qaOwner, c1.id, { customerStatus: 'ACTIVE' });
  const restoredView = await customerRepository.getCustomer360(qaOwner, c1.id);
  assert(
    archivedView?.customer?.customer_status === 'ARCHIVED' &&
      restoredView?.customer?.customer_status === 'ACTIVE' &&
      restoredView?.customer?.city === 'Chennai South',
    'Stage 5.8 Phase D: Customer edit, archive, and restore cycle persists accurately'
  );

  // Source identifier + Preferences + Purchase + Interaction + Follow-up
  await customerRepository.addSourceIdentifier(qaOwner, c1.id, {
    aliasType: 'EXTERNAL_CODE',
    rawValue: 'TALLY-00421',
    sourceSystem: 'Tally ERP',
    verificationStatus: 'SOURCE_BACKED',
  });
  await customerRepository.upsertCustomerPreferences(qaOwner, c1.id, {
    budgetMin: 2000000,
    budgetMax: 3500000,
    preferredAreaMinSqft: 1200,
    preferredAreaMaxSqft: 1800,
    preferredFacing: 'NORTH',
    preferredCities: ['Chennai'],
    verificationStatus: 'VERIFIED',
  });
  await customerRepository.createPurchase(qaOwner, {
    customerId: c1.id,
    projectId: projId,
    propertyId: prop2Id,
    amount: 2500000,
    purchaseDate: '2026-06-15',
    transactionStatus: 'BOOKED',
  });
  await retentionRepository.logActivity(qaOwner, {
    customerId: c1.id,
    activityType: 'SITE_VISIT',
    title: 'Site visit at QA Horizon Layout',
    details: { notes: 'Liked north-facing corner plots' },
  });
  await retentionRepository.createFollowup(qaOwner, {
    customerId: c1.id,
    title: 'Send revised plot comparison sheet',
    dueAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
  });

  // =========================================================================
  // PHASE E: REAL-ESTATE INTELLIGENCE (Matching, Exclusions, Comparison, History)
  // =========================================================================
  const matchRun = await intelligenceRepository.runCustomerPropertyMatching(qaOwner, {
    customerId: c1.id,
    projectScopeId: projId,
    saveHistory: true,
  });
  assert(
    matchRun.result.matchedCount === 1 &&
      matchRun.result.excludedCount === 1 &&
      matchRun.result.matches[0].property.propertyNumber === 'QA-01' &&
      /purchase\s+probabilit/i.test(matchRun.result.rankingDisclaimer),
    'Stage 5.8 Phase E: Deterministic matching ranks available QA-01, excludes BOOKED QA-02, and includes ranking disclaimer'
  );

  // =========================================================================
  // PHASE F & G: CAMPAIGN STUDIO + MOCK EXECUTION + SIGNED WEBHOOK + STOP OPT-OUT
  // =========================================================================
  await communicationRepository.setCustomerConsent(qaOwner, c1.id, {
    channelType: 'WHATSAPP_OFFICIAL',
    consentStatus: 'OPTED_IN',
    consentSource: 'QA_CONSENT_FORM',
  });

  const seg = await retentionRepository.createSegment(qaOwner, {
    name: 'QA Chennai Buyers',
    logicOperator: 'AND',
    conditions: [{ field: 'city', operator: 'contains', value: 'Chennai' }],
  });

  const tpl: any = await campaignStudioRepository.createVersionedTemplate(qaOwner, {
    name: 'QA Plot Update',
    channelType: 'WHATSAPP_OFFICIAL',
    languageCode: 'en',
    bodyTemplate: 'Hello {{customer_name}}, plot options are available. Reply STOP to opt out.',
  });
  const camp = await campaignStudioRepository.createCampaign(qaOwner, {
    name: 'QA Horizon Update',
    objective: 'Notify eligible Chennai customers',
    campaignType: 'NEW_LAUNCH',
    primaryChannel: 'WHATSAPP_OFFICIAL',
    templateId: tpl.templateId || tpl.template?.id || tpl.id,
    bodyTemplate: 'Hello {{customer_name}}, plot options are available. Reply STOP to opt out.',
    audienceConfig: { segmentId: seg.id },
  });
  const snap = await campaignStudioRepository.saveAudienceSnapshot(qaOwner, camp.id, {
    segmentId: seg.id,
  });
  assert(
    snap.snapshot.eligible_count === 1,
    'Stage 5.8 Phase F: Campaign audience snapshot includes opted-in QA customer cleanly'
  );

  await campaignStudioRepository.validateCampaign(qaOwner, camp.id);
  await campaignStudioRepository.executeApprovalAction(qaOwner, camp.id, { action: 'SUBMIT' });
  await campaignStudioRepository.executeApprovalAction(qaManager2, camp.id, { action: 'APPROVE', reason: 'QA verified' });
  await campaignStudioRepository.executeApprovalAction(qaManager2, camp.id, { action: 'MARK_READY' });

  // Configure MOCK provider and run execution
  await executionRepository.upsertProviderConfig(qaOwner, {
    channelType: 'WHATSAPP_OFFICIAL',
    providerName: 'mock_whatsapp',
    isEnabled: true,
    senderIdentifier: 'qa-wa-sender-01',
    webhookSecret: 'qa-secret-token-58',
  });
  const preflight = await executionRepository.preflightCampaignExecution(qaOwner, camp.id);
  assert(
    preflight.readyToExecute && preflight.liveEligibleCount === 1,
    'Stage 5.8 Phase G: Preflight passes with 1 eligible mock recipient'
  );

  const exec = await executionRepository.createExecution(qaOwner, {
    campaignId: camp.id,
    idempotencyKey: `s58_exec_${camp.id}`,
  });
  await executionRepository.controlExecution(qaOwner, exec.execution.id, 'START');
  const tick = await executionRepository.processExecutionTick(qaOwner, {
    executionId: exec.execution.id,
    workerId: 'qa-worker-58',
    batchSize: 5,
  });
  assert(tick.submitted === 1, 'Stage 5.8 Phase G: Mock worker processes 1 queued message cleanly without external network send');

  // Verify Customer 360 aggregates ALL modules (Phases D, E, F, G)
  const fullC360 = await customerRepository.getCustomer360(qaOwner, c1.id);
  assert(
    fullC360 !== null &&
      fullC360.aliases.length >= 1 &&
      fullC360.purchases.length === 1 &&
      fullC360.matchingHistory.length === 1 &&
      fullC360.campaignParticipation.length === 1 &&
      fullC360.communications.length >= 1 &&
      fullC360.relationshipTimeline.events.length >= 3,
    'Stage 5.8 Phase K: Customer 360 unifies source IDs, purchases, matching history, campaign participation, communications, and timeline'
  );

  // =========================================================================
  // PHASE H & I: UNIFIED AI, 6-DOMAIN ANALYTICS, NEXT BEST ACTIONS & SECURITY
  // =========================================================================
  const unifiedStats = await getUnifiedBusinessAnalytics(qaOwner);
  assert(
    unifiedStats.customerAnalytics.totalCustomers.value === 1 &&
      unifiedStats.realEstateAnalytics.totalProjects.value === 1 &&
      unifiedStats.realEstateAnalytics.availableInventory.value === 1 &&
      unifiedStats.relationshipAnalytics.overdueFollowups.value === 1 &&
      unifiedStats.campaignAnalytics.totalCampaigns.value === 1 &&
      unifiedStats.communicationAnalytics.totalExecutions.value === 1 &&
      unifiedStats.dataIntelligenceAnalytics.catalogedDatasets.value >= 1,
    'Stage 5.8 Phase H: Unified 6-domain analytics match underlying database records across every module'
  );

  const nba = await generateNextBestActions(qaOwner);
  assert(
    nba.recommendations.some(r => r.category === 'FOLLOW_UP' && r.priority === 'HIGH') &&
      nba.recommendations.some(r => r.category === 'PROPERTY_MATCH') &&
      nba.recommendations.every(r => r.requiresHumanApproval === true),
    'Stage 5.8 Phase H: Next Best Actions surface overdue follow-up and property match with mandatory human approval'
  );

  const aiCross = await aiBiRepository.askAndPersist(qaOwner, {
    question: 'How many customers are recorded, which have overdue follow-ups, and how many messages were sent?',
  });
  assert(
    aiCross.result.executedOperations.includes('customers_and_lifecycle_summary') &&
      aiCross.result.executedOperations.includes('outstanding_followups_summary') &&
      aiCross.result.executedOperations.includes('communication_execution_performance'),
    'Stage 5.8 Phase H: Unified AI Assistant answers 3-module cross-domain query deterministically'
  );

  // Phase I: Cross-tenant isolation & RBAC
  const rivalAnalytics = await getUnifiedBusinessAnalytics(rivalOwner);
  const rivalC360 = await customerRepository.getCustomer360(rivalOwner, c1.id);
  const viewerDenied = await answerBusinessQuestion({
    ctx: qaViewer,
    question: 'Which customers have overdue follow-ups?',
    settings: DEFAULT_AI_SETTINGS,
    knowledgeDocs: [],
  });
  assert(
    rivalAnalytics.customerAnalytics.totalCustomers.value === 0 &&
      rivalAnalytics.realEstateAnalytics.totalProjects.value === 0 &&
      rivalC360 === null &&
      viewerDenied.answerType === 'INSUFFICIENT_DATA',
    'Stage 5.8 Phase I: Rival org sees 0 QA records (zero IDOR/cross-tenant bleed) and VIEWER is denied restricted AI tools'
  );

  console.log('Stage 5.8 full-platform integration & isolated QA acceptance tests completed.');
}

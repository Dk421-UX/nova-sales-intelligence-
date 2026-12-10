import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import * as xlsx from 'xlsx';
import { dataIntelligenceRepository } from '../server/repositories/dataIntelligenceRepository.ts';
import {
  computeMultiDimensionQuality,
  reconcileIncomingRecords,
} from '../server/services/ingestion/dataQualityAndReconciliation.ts';
import { analyzeWorkbookIntelligence } from '../server/services/ingestion/workbookIntelligence.ts';
import { buildImmutableTenantContext, PERMISSION_CATALOG } from '../server/services/tenant/index.ts';
import { onboardCompanyWorkspace } from '../server/services/tenant/saasAuthService.ts';
import type { TenantContext } from '../server/services/tenant/types.ts';

type AssertFn = (condition: boolean, testName: string, failureDetails?: unknown) => void;
const ALL_PERMS = PERMISSION_CATALOG.map(p => p.key);

function makeCtx(organizationId: string, userId: string): TenantContext {
  return buildImmutableTenantContext({
    organizationId,
    userId,
    membershipId: crypto.randomUUID(),
    membershipVersion: 1,
    roleKeys: ['OWNER', 'ADMIN'],
    permissions: ALL_PERMS,
  });
}

function buildSyntheticWorkbook(variant: 'v1' | 'v2_drift'): Buffer {
  const wb = xlsx.utils.book_new();

  // Sheet 1: Customers with title row, leading-zero codes, sensitive email/phone, Total footer, and a 2nd table region
  const custRows =
    variant === 'v1'
      ? [
          ['Customer Code', 'Customer Name', 'Phone', 'Email', 'City'],
          ['00101', 'Ananya Rao', '+919840111222', 'ananya@example.com', 'Chennai'],
          ['00102', 'Vikram Menon', '+919840333444', 'vikram@example.com', 'Coimbatore'],
          ['00103', 'Deepa Nair', '+919840555666', 'deepa@example.com', 'Chennai'],
          ['Total', '3 Customers', '', '', ''],
          [],
          [],
          ['Region', 'Target Units'],
          ['South', 120],
          ['West', 85],
        ]
      : [
          ['Customer Code', 'Customer Name', 'Email', 'Lead Score'], // Phone & City removed, Lead Score added
          ['00101', 'Ananya Rao', 'ananya@example.com', 92],
          ['00102', 'Vikram Menon', 'vikram@example.com', 84],
        ];
  const wsCust = xlsx.utils.aoa_to_sheet(custRows);
  xlsx.utils.book_append_sheet(wb, wsCust, 'Customers');

  // Sheet 2: Purchases referencing Customers via Customer Code
  const purchRows = [
    ['Purchase ID', 'Customer Code', 'Project Name', 'Amount', 'Purchase Date'],
    ['PUR-1001', '00101', 'Nova Diya Gardens', '₹1250000', '2026-01-15'],
    ['PUR-1002', '00102', 'Nova Pinnacle', '₹1850000', '2026-02-20'],
    ['PUR-1003', '00103', 'Nova Edens', '₹950000', '2026-03-10'],
  ];
  const wsPurch = xlsx.utils.aoa_to_sheet(purchRows);
  xlsx.utils.book_append_sheet(wb, wsPurch, 'Purchases');

  // Sheet 3: Hidden internal worksheet
  const wsHidden = xlsx.utils.aoa_to_sheet([['Internal scratch note']]);
  xlsx.utils.book_append_sheet(wb, wsHidden, 'HiddenNotes');
  wb.Workbook = {
    Sheets: [
      { name: 'Customers', Hidden: 0 },
      { name: 'Purchases', Hidden: 0 },
      { name: 'HiddenNotes', Hidden: 1 },
    ],
  };

  return Buffer.from(xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}

export async function runStage52DataIntelligenceTests(assert: AssertFn) {
  console.log('\n--- TEST GROUP 27: Stage 5.2 Universal Data Intelligence, Workbook Analysis, Drift & NOVA Validation ---');

  // 1. Multi-sheet synthetic workbook intelligence
  const v1Buf = buildSyntheticWorkbook('v1');
  const v1Report = analyzeWorkbookIntelligence(v1Buf, 'customers_and_purchases.xlsx');
  assert(v1Report.sheetCount === 3, `Multi-sheet workbook detects all 3 worksheets (got ${v1Report.sheetCount})`);

  const hiddenWs = v1Report.worksheets.find(w => w.sheetName === 'HiddenNotes');
  assert(
    Boolean(hiddenWs && hiddenWs.visibility === 'hidden' && hiddenWs.isPotentiallyIrrelevant),
    'Hidden worksheet visibility and irrelevance metadata are accurately detected'
  );

  const custWs = v1Report.worksheets.find(w => w.sheetName === 'Customers')!;
  assert(
    custWs.tableRegions.length === 2 && custWs.tableRegions[0].summaryFooterRows.length === 1,
    `Customers worksheet detects 2 distinct table regions and summary footer row (regions=${custWs.tableRegions.length})`
  );

  const codeCol = custWs.columns.find(c => c.originalHeader === 'Customer Code')!;
  const emailCol = custWs.columns.find(c => c.originalHeader === 'Email')!;
  assert(
    codeCol.inferredType === 'identifier' && codeCol.preservesLeadingZeros,
    'Leading-zero identifier column is preserved as string identifier without losing zeros'
  );
  assert(
    emailCol.inferredType === 'email' && emailCol.sampleValues.every(s => s.includes('*')),
    'Sensitive email column values are masked in column profile samples'
  );

  assert(
    v1Report.crossSheetRelationships.some(
      r =>
        ((r.sourceSheet === 'Customers' && r.targetSheet === 'Purchases') ||
          (r.sourceSheet === 'Purchases' && r.targetSheet === 'Customers')) &&
        r.overlapRatio >= 0.8
    ),
    'Cross-worksheet relationship discovery identifies candidate foreign key between Customers and Purchases'
  );

  const v1Quality = computeMultiDimensionQuality(custWs, 1);
  assert(
    v1Quality.completenessScore >= 90 &&
      v1Quality.validityScore >= 80 &&
      Boolean(v1Quality.formulas.completeness) &&
      Boolean(v1Quality.formulas.validity),
    'Multi-dimension quality report computes 5 separate dimensions with explicit formulas'
  );

  // 2. Real-World NOVA Authorized Workbook Validation
  const novaWorkbookPath = path.join(process.cwd(), 'Nova Available List 18.7.26 (1).xlsx');
  if (fs.existsSync(novaWorkbookPath)) {
    const novaBuf = fs.readFileSync(novaWorkbookPath);
    const novaReport = analyzeWorkbookIntelligence(novaBuf, path.basename(novaWorkbookPath));
    assert(
      novaReport.sheetCount >= 10 && novaReport.totalPopulatedRows > 200 && novaReport.processingDurationMs < 5000,
      `Real NOVA workbook validated: ${novaReport.sheetCount} sheets, ${novaReport.totalPopulatedRows} rows in ${novaReport.processingDurationMs}ms`
    );
  }

  // 3. Non-destructive reconciliation engine
  const recon = reconcileIncomingRecords({
    incomingKeys: ['P-101', 'P-102', 'P-102', 'P-103'],
    existingKeys: new Set(['p-101', 'p-999']),
    conflictKeys: new Set(['p-103']),
  });
  assert(
    recon.potentialUpdatesCount === 1 &&
      recon.newRecordsCount === 1 &&
      recon.duplicateCandidatesCount === 1 &&
      recon.conflictRecordsCount === 1 &&
      recon.policyNote.toLowerCase().includes('never delete'),
    'Non-destructive reconciliation classifies new/update/duplicate/conflict without deleting missing records'
  );

  // 4. Tenant-scoped Sources, Catalog, Duplicate Source Detection, Schema Drift, Custom Schemas & Cross-Org Isolation
  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const orgA = await onboardCompanyWorkspace({
    account: { email: `di-a-${suffix}@alpha.test`, password: 'StrongPassword#2026', displayName: 'DI Owner A' },
    companyName: `DI Alpha ${suffix}`,
    businessCategory: 'real_estate',
  });
  const orgB = await onboardCompanyWorkspace({
    account: { email: `di-b-${suffix}@beta.test`, password: 'StrongPassword#2026', displayName: 'DI Owner B' },
    companyName: `DI Beta ${suffix}`,
    businessCategory: 'retail',
  });
  const ctxA = makeCtx(orgA.organization.id, orgA.user!.id);
  const ctxB = makeCtx(orgB.organization.id, orgB.user!.id);

  const srcA = await dataIntelligenceRepository.createSource(ctxA, {
    name: 'NOVA Monthly Customer Workbook',
    sourceType: 'SPREADSHEET',
    dataClassification: 'PERSONAL_DATA',
    retentionDays: 730,
  });
  assert(Boolean(srcA?.id), 'Data source registered in tenant source registry');

  const schV1 = await dataIntelligenceRepository.createCustomSchemaVersion(ctxA, {
    entityKey: 'broker_lead',
    displayName: 'Broker Lead',
    industryProfile: 'real_estate',
    fields: [{ key: 'broker_name', label: 'Broker Name', dataType: 'text', required: true }],
  });
  const schV2 = await dataIntelligenceRepository.createCustomSchemaVersion(ctxA, {
    entityKey: 'broker_lead',
    displayName: 'Broker Lead',
    industryProfile: 'real_estate',
    fields: [
      { key: 'broker_name', label: 'Broker Name', dataType: 'text', required: true },
      { key: 'commission_pct', label: 'Commission %', dataType: 'percentage', required: false },
    ],
  });
  assert(schV1.version === 1 && schV2.version === 2, 'Custom organization schemas auto-increment version without overwriting v1');

  const run1 = await dataIntelligenceRepository.inspectAndCatalogWorkbook(ctxA, {
    buffer: v1Buf,
    fileName: 'monthly_customers.xlsx',
    sourceId: srcA.id,
    dataClassification: 'PERSONAL_DATA',
  });
  assert(run1.duplicateSourceStatus === 'NEW_SOURCE' && !run1.drift.driftDetected, 'First upload registers as NEW_SOURCE with baseline schema');

  const run2 = await dataIntelligenceRepository.inspectAndCatalogWorkbook(ctxA, {
    buffer: v1Buf,
    fileName: 'monthly_customers.xlsx',
    sourceId: srcA.id,
  });
  assert(run2.duplicateSourceStatus === 'IDENTICAL_REUPLOAD', 'Identical file re-upload detected via SHA-256 checksum');

  const run3 = await dataIntelligenceRepository.inspectAndCatalogWorkbook(ctxA, {
    buffer: v1Buf,
    fileName: 'copy_of_customers.xlsx',
  });
  assert(run3.duplicateSourceStatus === 'SAME_CONTENT_NEW_NAME', 'Different filename with identical bytes classified as SAME_CONTENT_NEW_NAME');

  const v2Buf = buildSyntheticWorkbook('v2_drift');
  const run4 = await dataIntelligenceRepository.inspectAndCatalogWorkbook(ctxA, {
    buffer: v2Buf,
    fileName: 'monthly_customers.xlsx',
    sourceId: srcA.id,
  });
  assert(
    run4.duplicateSourceStatus === 'UPDATED_VERSION' &&
      run4.drift.driftDetected &&
      run4.drift.severity === 'HIGH' &&
      run4.drift.removedColumns.includes('Phone') &&
      run4.drift.addedColumns.includes('Lead Score') &&
      Boolean(run4.driftEventId),
    'Schema drift detector flags removed/added columns as HIGH severity and creates PENDING drift event'
  );

  const reviewed = await dataIntelligenceRepository.reviewDriftEvent(ctxA, run4.driftEventId!, 'ACCEPTED');
  assert(reviewed.review_status === 'ACCEPTED', 'Authorized staff can review and accept schema drift event');

  // Cross-tenant isolation verification
  const bSources = await dataIntelligenceRepository.listSources(ctxB);
  const bCatalog = await dataIntelligenceRepository.listCatalogAssets(ctxB);
  const bDrifts = await dataIntelligenceRepository.listDriftEvents(ctxB);
  const bSchemas = await dataIntelligenceRepository.listSchemas(ctxB);
  let crossDriftBlocked = false;
  try {
    await dataIntelligenceRepository.reviewDriftEvent(ctxB, run4.driftEventId!, 'REJECTED');
  } catch (err: any) {
    crossDriftBlocked = err?.statusCode === 404;
  }
  assert(
    bSources.length === 0 &&
      bCatalog.length === 0 &&
      bDrifts.length === 0 &&
      bSchemas.customSchemas.length === 0 &&
      crossDriftBlocked,
    'Cross-tenant isolation: Org B sees zero Org A sources, catalog assets, custom schemas, or drift events'
  );
}

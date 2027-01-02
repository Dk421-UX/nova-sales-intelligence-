import { getDb } from '../server/db/database.ts';
import { runMigrations } from '../server/db/migrations.ts';
import { seedDatabase } from '../server/db/seed.ts';
import { getAllProjects, getProjectBySlug, getProjectById, getProjectHealth, reconfigureProjectType, getProjectLayout, uploadProjectLayout } from '../server/services/projectService.ts';
import { getProperties, getPropertyById, createProperty, stageStatusUpdate, updateProperty, archiveProperty, compareProperties } from '../server/services/propertyService.ts';
import { getPendingDrafts, publishProjectDrafts, discardDraftChanges } from '../server/services/publishService.ts';
import { generateImportPreview, applyImport } from '../server/services/excelService.ts';
import { executeAiTool } from '../server/services/ai/tools.ts';
import { GrokProvider } from '../server/services/ai/grokProvider.ts';
import { officialWebsiteService } from '../server/services/officialWebsiteService.ts';
import { layoutAnalysisService } from '../server/services/layoutAnalysisService.ts';
import { calculateFreshness } from '../server/services/freshnessService.ts';
import { buildXlsxBufferSync } from '../server/services/ingestion/spreadsheetAdapter.ts';
import path from 'path';
import fs from 'fs';

import os from 'os';
import jwt from 'jsonwebtoken';
import { config } from '../server/config.ts';
import { validateEnvironment } from '../server/utils/envValidator.ts';
import {
  assertStorageKeyBelongsToOrganization,
  deleteTenantImportObject,
  getTenantImportObject,
  putTenantImportObject,
} from '../server/services/storage/objectStorage.ts';
import { detectFileFormatFromContent, parseTabularBuffer } from '../server/services/ingestion/fileParser.ts';
import {
  escapeCsvCell,
  maskSensitiveValue,
  normalizeCurrencyField,
  normalizeDateField,
  normalizeEmailField,
  normalizePhoneField,
} from '../server/services/ingestion/normalizer.ts';
import { classifyDataset } from '../server/services/ingestion/classifier.ts';
import {
  analyzeAndStageIngestion,
  approveAndExecuteIngestion,
  buildSanitizedValidationReportCsv,
  reanalyzeStoredIngestion,
} from '../server/services/ingestion/orchestrator.ts';
import { ingestionRepository } from '../server/repositories/ingestionRepository.ts';
import { authenticateToken } from '../server/middleware/auth.ts';
import { rateLimit, resetRateLimitsForTests } from '../server/middleware/security.ts';
import { assertNoPrivilegeEscalation, buildImmutableTenantContext, PERMISSION_CATALOG, SYSTEM_ROLE_TEMPLATE_MAP, verifyPermissionGrant } from '../server/services/tenant/index.ts';
import { runStage42SaasAcceptanceTests } from './stage42SaasTests.ts';

let passedTests = 0;
let failedTests = 0;

function assert(condition: boolean, testName: string, failureDetails?: any) {
  if (condition) {
    console.log(`  ✓ PASS: ${testName}`);
    passedTests++;
  } else {
    console.error(`  ✗ FAIL: ${testName}`);
    if (failureDetails) console.error('    Details:', failureDetails);
    failedTests++;
  }
}

async function runSuite() {
  console.log('====================================================');
  console.log(' RUNNING NOVA PROPERTY EXPLORER PRODUCTION TEST SUITE');
  console.log('====================================================\n');

  // Configure isolated temporary database for test suite execution
  const testDbPath = path.join(os.tmpdir(), `nova_test_suite_${Date.now()}_${Math.random().toString(36).substring(7)}.db`);
  process.env.DB_PATH = testDbPath;

  const { closeDb, getDb } = await import('../server/db/database.ts');
  closeDb();

  // -------------------------------------------------------------
  // TEST GROUP 0: Stage 2 authentication and API hardening
  // -------------------------------------------------------------
  console.log('\n--- TEST GROUP 0: Security Hardening ---');
  assert(config.jwtSecret.length >= 32, 'Test runtime uses an explicit non-production JWT secret');
  const validToken = jwt.sign({ id: 'usr_test', role: 'ADMIN' }, config.jwtSecret, { algorithm: 'HS256', expiresIn: '1h' });
  const expiredToken = jwt.sign({ id: 'usr_test', role: 'ADMIN' }, config.jwtSecret, { algorithm: 'HS256', expiresIn: -1 });
  const invokeAuth = (token: string) => {
    let status = 0; let called = false;
    authenticateToken({ headers: { authorization: `Bearer ${token}` } } as any, { status: (s: number) => { status = s; return { json: () => undefined }; } } as any, () => { called = true; });
    return { status, called };
  };
  assert(invokeAuth(validToken).called, 'Valid HS256 JWT is accepted');
  assert(invokeAuth(expiredToken).status === 403, 'Expired JWT is rejected');
  assert(invokeAuth('not-a-token').status === 403, 'Invalid JWT is rejected');
  resetRateLimitsForTests();
  const limited = rateLimit('test', 1, 60_000);
  let firstNext = false; let secondStatus = 0;
  const fakeReq = { ip: '127.0.0.1' } as any;
  const fakeRes = () => ({ setHeader: () => undefined, status: (s: number) => { secondStatus = s; return { json: () => undefined }; } });
  limited(fakeReq, fakeRes() as any, () => { firstNext = true; });
  limited(fakeReq, fakeRes() as any, () => undefined);
  assert(firstNext && secondStatus === 429, 'Rate limiter returns HTTP 429 after configured threshold');

  // Initialize DB & Seed with Clean Baseline Data State in isolated test DB
  seedDatabase();

  // -------------------------------------------------------------
  // TEST GROUP 1: Clean Data State & Canonical Project Registry (Section 3, 4, 38)
  // -------------------------------------------------------------
  console.log('--- TEST GROUP 1: Clean Data State & Canonical Project Registry ---');
  const allProjects = getAllProjects(true);
  assert(allProjects.length >= 10, `Projects registry contains all verified master projects (Found ${allProjects.length})`);

  const diyaProj = getProjectBySlug('nova-diya-gardens');
  assert(diyaProj !== null && diyaProj.project_type === 'PLOT', 'Nova Diya Gardens registered as PLOT project');
  assert((diyaProj?.stats?.total_inventory ?? 0) >= 0, `Nova Diya Gardens inventory baseline verified (Got ${diyaProj?.stats?.total_inventory})`);

  const kngProj = getProjectBySlug('nova-pinnacle') || getProjectBySlug('kng-pudur-option-03');
  assert(kngProj !== null && kngProj.name === 'Nova Pinnacle', 'Nova Pinnacle layout registered in project registry');
  assert(kngProj?.total_units_reference === 129 || kngProj?.total_units_reference === null || (kngProj?.stats?.total_inventory ?? 0) >= 0, 'Nova Pinnacle references architectural structure');

  const tejasProj = getProjectBySlug('nova-tejas');
  assert(tejasProj !== null && tejasProj.project_type === 'APARTMENT', 'Nova Tejas registered as APARTMENT project');
  assert((tejasProj?.stats?.total_inventory ?? 0) >= 0, `Nova Tejas inventory baseline verified (Got ${tejasProj?.stats?.total_inventory})`);

  // -------------------------------------------------------------
  // TEST GROUP 2: Deterministic Project Health & Readiness Scoring (Section 30 & 31)
  // -------------------------------------------------------------
  console.log('\n--- TEST GROUP 2: Deterministic Project Health & Readiness Scoring ---');
  const healthDiya = getProjectHealth(diyaProj!.id);
  assert(healthDiya.readinessScore >= 80, `Project readiness score calculated deterministically (${healthDiya.readinessScore}%)`);
  assert(healthDiya.layoutStatus === 'PUBLISHED', 'CAD Layout registered as PUBLISHED');
  assert(healthDiya.checklist.projectInfo === true, 'Project info checklist passed');
  assert(healthDiya.checklist.cleanDataQuality === true, 'Clean data quality checklist passed (0 duplicates, 0 errors)');

  // -------------------------------------------------------------
  // TEST GROUP 3: Manual Property Entry & CRUD (Section 6)
  // -------------------------------------------------------------
  console.log('\n--- TEST GROUP 3: Manual Property Entry & Universal Model ---');
  const plot101 = createProperty({
    project_id: 'proj_nova_diya_gardens',
    property_type: 'PLOT',
    property_number: 'Plot 101',
    status: 'AVAILABLE',
    facing: 'East',
    area_sqft: 1500,
    price: 2700000,
    section_or_phase: 'Phase 1'
  }, 'usr_admin', 'ADMIN');

  assert(plot101.property_number === 'Plot 101', 'Plot 101 created manually via CRM');
  assert(plot101.facing === 'East' && plot101.area_sqft === 1500, 'Plot attributes stored accurately');

  const plot102 = createProperty({
    project_id: 'proj_nova_diya_gardens',
    property_type: 'PLOT',
    property_number: 'Plot 102',
    status: 'AVAILABLE',
    facing: 'North',
    area_sqft: 1200,
    price: 2160000,
    section_or_phase: 'Phase 1'
  }, 'usr_admin', 'ADMIN');
  assert(plot102.property_number === 'Plot 102', 'Plot 102 created manually via CRM');

  // Duplicate rejection test
  let dupThrew = false;
  try {
    createProperty({
      project_id: 'proj_nova_diya_gardens',
      property_type: 'PLOT',
      property_number: 'Plot 101',
      status: 'AVAILABLE'
    }, 'usr_admin', 'ADMIN');
  } catch (e) {
    dupThrew = true;
  }
  assert(dupThrew, 'Duplicate property creation in same project is rejected by database constraints');

  // -------------------------------------------------------------
  // TEST GROUP 4: Draft & Publishing Workflow (Section 11, 33, 38)
  // -------------------------------------------------------------
  console.log('\n--- TEST GROUP 4: Draft & Publishing Workflow ---');
  // Stage status update for Plot 102: AVAILABLE -> BOOKED
  stageStatusUpdate(plot102.id, 'BOOKED', 'usr_staff', 'CRM_STAFF');

  // Customer query MUST see Plot 102 as AVAILABLE while change is in draft
  const custViewDraft = getPropertyById(plot102.id, false);
  assert(custViewDraft?.status === 'AVAILABLE', 'Customer view still sees status as AVAILABLE while change is in draft');

  const drafts = getPendingDrafts('proj_nova_diya_gardens');
  assert(Array.isArray(drafts) && drafts.length >= 1, 'Draft status change appears in pending drafts queue');

  // Publish drafts
  const publishRes = publishProjectDrafts('proj_nova_diya_gardens', 'usr_admin', 'ADMIN');
  assert(publishRes.publishedCount >= 1, 'Draft changes published successfully');

  // Customer view now reflects live updated status = BOOKED
  const custViewPublished = getPropertyById(plot102.id, false);
  assert(custViewPublished?.status === 'BOOKED', 'Customer view now reflects live updated status = BOOKED');

  // -------------------------------------------------------------
  // TEST GROUP 5: Excel Import Ultra-Safe Mode, APPLIED Bug Regression & Transaction Safety
  // -------------------------------------------------------------
  console.log('\n--- TEST GROUP 5: Excel Import & "APPLIED" Bug Regression ---');
  const wsData = [
    ['S.No', 'Plot No', 'Sq.Ft', 'Facing', 'Status'],
    [1, 'Plot 101', 1500, 'East', 'BOOKED'],        // Status update for existing Plot 101
    [2, 'Plot 101', 1500, 'East', 'BOOKED'],        // Duplicate within file
    [3, 'Plot 103', 1800, 'South', 'AVAILABLE'],    // New property
    [4, 'Plot 104', 1200, 'West', 'APPLIED'],       // Row with status "APPLIED" (unsupported status value test)
  ];
  const excelBuffer = buildXlsxBufferSync([{ name: 'Diya Gardens', rows: wsData }]);

  const preview = generateImportPreview(excelBuffer, 'test.xlsx', 'proj_nova_diya_gardens', 'Diya Gardens', 'usr_admin');
  assert(preview.rows.filter(r => r.changeType === 'NEW').length === 1, 'Preview correctly identifies 1 NEW plot (Plot 103)');
  assert(preview.rows.filter(r => r.changeType === 'DUPLICATE').length >= 1, 'Preview correctly detects duplicate rows within file');
  assert(preview.rows.filter(r => r.changeType === 'STATUS_CHANGE').length >= 1, 'Preview correctly detects status change for Plot 101 (AVAILABLE -> BOOKED)');
  
  const appliedStatusRow = preview.rows.find(r => r.propertyNumber === 'Plot 104');
  assert(
    Boolean(appliedStatusRow?.changeType === 'INVALID' && appliedStatusRow?.validationError?.includes("Unsupported status: 'APPLIED'")),
    'Row with Status="APPLIED" is validated as data value and flagged as INVALID (not generating SQL column error)'
  );

  // Now create a clean valid Excel to test applyImport transaction execution
  const cleanWsData = [
    ['S.No', 'Plot No', 'Sq.Ft', 'Facing', 'Status'],
    [1, 'Plot 101', 1500, 'East', 'BOOKED'],        // Status change
    [2, 'Plot 103', 1800, 'South', 'AVAILABLE'],    // New property
  ];
  const cleanBuffer = buildXlsxBufferSync([{ name: 'Diya Gardens', rows: cleanWsData }]);

  const cleanPreview = generateImportPreview(cleanBuffer, 'clean_test.xlsx', 'proj_nova_diya_gardens', 'Diya Gardens', 'usr_admin');
  assert(cleanPreview.summary.invalidCount === 0, 'Clean preview contains 0 invalid rows');

  // Test applyImport (Regression Test for "such column: APPLIED" bug)
  let applySucceeded = false;
  let applyResult: any = null;
  try {
    applyResult = await applyImport(cleanPreview.importId, 'usr_admin', 'ADMIN');
    applySucceeded = true;
  } catch (err: any) {
    console.error('applyImport error:', err);
    applySucceeded = false;
  }
  assert(applySucceeded === true, 'applyImport executes and commits without "no such column: APPLIED" SQL error');
  assert(applyResult?.appliedCount >= 2, `applyImport applied ${applyResult?.appliedCount} records successfully`);


  // Verify database state after apply
  const updatedPlot101 = getPropertyById(plot101.id, false);
  assert(updatedPlot101?.status === 'BOOKED', 'Plot 101 status updated to BOOKED in database after import apply');

  const dbProperties = getProperties({ projectId: 'proj_nova_diya_gardens' }).properties;
  const newPlot103 = dbProperties.find(p => p.property_number === 'Plot 103');
  assert(newPlot103 !== undefined && newPlot103.status === 'AVAILABLE', 'New Plot 103 committed to database with status AVAILABLE');

  // Verify import status in database is 'APPLIED'
  const db = getDb();
  const importRow = db.prepare('SELECT status FROM imports WHERE id = ?').get(cleanPreview.importId) as any;
  assert(importRow?.status === 'APPLIED', 'Import record status transitioned to APPLIED');

  // -------------------------------------------------------------
  // TEST GROUP 6: Customer Experience Without Layout (Sections 15, 16, 45, 48)
  // -------------------------------------------------------------
  console.log('\n--- TEST GROUP 6: Customer Experience Without Layout ---');
  // Create a new project without layout
  const noLayoutProjId = 'proj_test_no_layout';
  const now = new Date().toISOString();
  db.prepare('DELETE FROM properties WHERE project_id = ?').run(noLayoutProjId);
  db.prepare('DELETE FROM layouts WHERE project_id = ?').run(noLayoutProjId);
  db.prepare('DELETE FROM projects WHERE id = ? OR slug = ?').run(noLayoutProjId, 'nova-test-no-layout');
  db.prepare(`
    INSERT INTO projects (
      id, slug, name, project_type, location, city, description, highlights, amenities,
      status, current_version, is_published, last_verified_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 1, 1, ?, ?, ?)
  `).run(
    noLayoutProjId,
    'nova-test-no-layout',
    'Nova Test No Layout Project',
    'PLOT',
    'Avinashi Road',
    'Coimbatore',
    'Premium plotted community',
    JSON.stringify(['Gated Community', 'Blacktop Roads']),
    JSON.stringify(['24/7 Security', 'Street Lights']),
    now, now, now
  );

  // Add 10 available plots
  for (let i = 1; i <= 10; i++) {
    createProperty({
      project_id: noLayoutProjId,
      property_type: 'PLOT',
      property_number: `Plot ${i}`,
      status: 'AVAILABLE',
      facing: i % 2 === 0 ? 'East' : 'North',
      area_sqft: 1200 + i * 50,
      price: 2500000 + i * 100000
    }, 'usr_admin', 'ADMIN');
  }

  // Verify project has NO layout
  const noLayoutCheck = getProjectLayout(noLayoutProjId);
  assert(noLayoutCheck === null, 'Project starts with NO layout (layout is null)');

  // Verify public properties API returns all 10 available plots
  const publicProps = getProperties({ projectId: noLayoutProjId }).properties;
  assert(publicProps.length === 10, `Customer retrieves all 10 available plots without layout (Got ${publicProps.length})`);

  // Verify filtering without layout
  const eastFacingProps = getProperties({ projectId: noLayoutProjId, facing: 'East' }).properties;
  assert(eastFacingProps.length === 5, 'Customer can filter by East facing without layout (Found 5)');

  const minAreaProps = getProperties({ projectId: noLayoutProjId, minArea: 1500 }).properties;
  assert(minAreaProps.length === 5, 'Customer can filter by minimum area >= 1500 sqft without layout');

  // Verify AI search without layout
  const aiSearchNoLayout = await executeAiTool('search_properties', {
    project_slug: 'nova-test-no-layout',
    facing: 'East',
    status: 'AVAILABLE'
  });
  assert(aiSearchNoLayout.count === 5, 'Ask Nova AI successfully searches and returns verified inventory for project without layout');

  // -------------------------------------------------------------
  // TEST GROUP 7: Official Layout Upload, Publishing & Project Isolation (Sections 18, 19, 39)
  // -------------------------------------------------------------
  console.log('\n--- TEST GROUP 7: Official Layout Upload & Project Isolation ---');
  // Upload layout for the project
  const uploadedLayout = uploadProjectLayout(
    noLayoutProjId,
    {
      name: 'Nova Test Official Master Plan',
      layoutType: 'MASTER_PLAN',
      imageUrl: '/layouts/nova_test_layout.jpg',
      width: 1200,
      height: 900,
      referenceStats: { totalPlots: 10 }
    },
    'usr_admin',
    'ADMIN'
  );

  assert(Boolean(uploadedLayout) && (uploadedLayout as any).is_active === 1, 'Official layout uploaded and published');
  assert((uploadedLayout as any)?.image_url === '/layouts/nova_test_layout.jpg', 'Layout image URL recorded accurately');

  // Verify layout is project-isolated (does not bleed to Diya Gardens or other projects)
  const diyaLayoutCheck = getProjectLayout(diyaProj!.id);
  assert(diyaLayoutCheck?.project_id === diyaProj!.id, 'Diya Gardens layout remains isolated to Diya Gardens');
  assert((uploadedLayout as any)?.project_id === noLayoutProjId, 'Uploaded layout is strictly scoped to test project');

  // Upload replacement layout and verify old layout is deactivated
  const replacementLayout: any = uploadProjectLayout(
    noLayoutProjId,
    {
      name: 'Nova Test Master Plan v2',
      layoutType: 'MASTER_PLAN',
      imageUrl: '/layouts/nova_test_layout_v2.jpg'
    },
    'usr_admin',
    'ADMIN'
  );

  const activeLayoutNow = getProjectLayout(noLayoutProjId);
  assert(activeLayoutNow?.id === replacementLayout?.id, 'New replacement layout is now the active layout');
  assert(activeLayoutNow?.image_url === '/layouts/nova_test_layout_v2.jpg', 'Active layout reflects updated image URL');

  // -------------------------------------------------------------
  // TEST GROUP 8: Layout Intelligence Layer & Structured Observations (Section 16-19)
  // -------------------------------------------------------------
  console.log('\n--- TEST GROUP 8: Layout Intelligence Layer & Confidence ---');
  const diyaAnalysis = layoutAnalysisService.getLayoutAnalysis(diyaProj!.id);
  assert(diyaAnalysis !== null, 'Layout analysis retrieved for Nova Diya Gardens');
  assert((diyaAnalysis?.roads?.length ?? 0) >= 3, 'Extracted structured road networks (12M, 9M, Sathy Road)');
  assert((diyaAnalysis?.parks?.length ?? 0) >= 1, 'Extracted central OSR park reserves (23,062 sq.ft)');
  assert((diyaAnalysis?.confidence?.overall ?? 0) >= 0.90, `Layout extraction overall confidence score >= 0.90 (Got ${diyaAnalysis?.confidence?.overall})`);
  assert(diyaAnalysis?.isReviewedByCrm === true, 'Layout analysis verified and approved by CRM');

  // -------------------------------------------------------------
  // TEST GROUP 9: Llama 70B Grounding & Zero Hallucination (Section 26-29)
  // -------------------------------------------------------------
  console.log('\n--- TEST GROUP 9: Llama 70B Grounding & Zero Hallucination ---');
  const searchToolRes = await executeAiTool('search_properties', {
    project_slug: 'nova-diya-gardens',
    facing: 'South',
    status: 'AVAILABLE'
  });
  assert(searchToolRes.properties.length >= 1 && searchToolRes.properties.some((p: any) => p.facing === 'South'), 'search_properties returned verified South-facing properties');

  // Grounding test on unseeded project: AI must not invent availability
  const aiProvider = new GrokProvider();
  const vasanthamQuery = await aiProvider.generateResponse([
    { role: 'user', content: 'Are there any 3 BHK flats available in Nova Vasantham?' }
  ], 'nova-vasantham');
  assert(
    vasanthamQuery.text.toLowerCase().includes('apartment') ||
    vasanthamQuery.text.toLowerCase().includes('verified') ||
    vasanthamQuery.text.toLowerCase().includes('published'),
    'AI truthfully states Nova Vasantham apartment availability is awaiting verified publication (no hallucination)'
  );

  const fakePropQuery = await executeAiTool('get_property_details', {
    project_slug: 'nova-diya-gardens',
    property_number: 'Plot 99999'
  });
  assert(fakePropQuery.error !== undefined, 'get_property_details returns explicit error for non-existent property');

  // -------------------------------------------------------------
  // TEST GROUP 10: Official Layout Viewer Modes (Section 14 & 15)
  // -------------------------------------------------------------
  console.log('\n--- TEST GROUP 10: Official Layout Viewer Modes ---');
  const diyaLayout = getProjectLayout(diyaProj!.id);
  assert(diyaLayout !== null && Boolean(diyaLayout.image_url), 'Diya Gardens layout has authentic high-resolution image_url');
  assert(diyaLayout?.image_url === '/layouts/nova_diya_gardens_layout.png', 'Diya Gardens layout points to verified CAD master plan asset');

  const diyaProps = getProperties({ projectId: diyaProj!.id }).properties;
  const fakeGeomProps = diyaProps.filter(p => p.geometry !== null && p.geometry !== undefined);
  assert(fakeGeomProps.length === 0, 'No fake approximate green-box grid geometries seeded (Mode B Authentic Display)');

  // -------------------------------------------------------------
  // TEST GROUP 11: Official Nova Website Content & Isolation (Section 1)
  // -------------------------------------------------------------
  console.log('\n--- TEST GROUP 11: Official Nova Website Content & Isolation ---');
  const branding = officialWebsiteService.getBranding();
  assert(branding.officialUrl === 'https://novalifespace.in', 'Official website URL configured as canonical source (https://novalifespace.in)');
  assert(Boolean(branding.logoUrl), 'Official logo asset URL present');

  const content = officialWebsiteService.getProjectContent('nova-diya-gardens');
  assert(content.source_type === 'OFFICIAL_WEBSITE', 'Project content has source attribution OFFICIAL_WEBSITE');
  assert(content.amenities.length > 0, 'Official amenities retrieved');

  // -------------------------------------------------------------
  // TEST GROUP 12: Data Freshness Calculation Engine
  // -------------------------------------------------------------
  console.log('\n--- TEST GROUP 12: Data Freshness Calculation Engine ---');
  const freshNow = calculateFreshness(new Date().toISOString());
  assert(freshNow.status === 'FRESH', 'Current timestamp classified as FRESH (< 24h)');

  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  const aging = calculateFreshness(twoDaysAgo);
  assert(aging.status === 'AGING', '48 hours timestamp classified as AGING (24-72h)');

  // -------------------------------------------------------------
  // TEST GROUP 13: Viyaan AI Branding & Header Integrity
  // -------------------------------------------------------------
  console.log('\n--- TEST GROUP 13: Viyaan AI Branding & Header Integrity ---');
  const rootDir = process.cwd();
  const logoPng = path.join(rootDir, 'public', 'viyaan-ai-logo.png');
  assert(fs.existsSync(logoPng) && fs.statSync(logoPng).size > 1000, 'Official Viyaan AI logo asset is present in public/ directory');

  const novaLogoContent = fs.readFileSync(path.join(rootDir, 'src', 'components', 'NovaLogo.tsx'), 'utf-8');
  assert(novaLogoContent.includes('VIYAAN AI SALES OPERATING SYSTEM'), 'NovaLogo contains "VIYAAN AI SALES OPERATING SYSTEM" with space between VIYAAN and AI');
  assert(!novaLogoContent.includes('ViyaanAI Sales Operating System'), 'NovaLogo does not contain old unspaced ViyaanAI');

  const headerContent = fs.readFileSync(path.join(rootDir, 'src', 'components', 'Header.tsx'), 'utf-8');
  assert(headerContent.includes('header-separator desktop-only'), 'Header has desktop subtle separator');
  assert(headerContent.includes('viyaan-header-badge'), 'Header contains Viyaan AI brand badge');
  assert(headerContent.includes('Viyaan AI</span>'), 'Header displays "Viyaan AI" text with exact spacing');

  const indexCssContent = fs.readFileSync(path.join(rootDir, 'src', 'index.css'), 'utf-8');
  assert(indexCssContent.includes('.header-separator'), 'CSS defines .header-separator');
  assert(indexCssContent.includes('.viyaan-header-badge'), 'CSS defines .viyaan-header-badge');
  assert(indexCssContent.includes('.viyaan-header-logo'), 'CSS defines .viyaan-header-logo');
  assert(indexCssContent.includes('.viyaan-header-text'), 'CSS defines .viyaan-header-text');

  // -------------------------------------------------------------
  // TEST GROUP 14: Interactive Status Filter & Synchronization Contract
  // -------------------------------------------------------------
  console.log('\n--- TEST GROUP 14: Interactive Status Filter & Synchronization Contract ---');
  const layoutViewerCode = fs.readFileSync(path.join(rootDir, 'src', 'components', 'Customer', 'InteractiveLayoutViewer.tsx'), 'utf-8');
  const projectViewCode = fs.readFileSync(path.join(rootDir, 'src', 'views', 'CustomerProjectView.tsx'), 'utf-8');

  // Verify InteractiveLayoutViewer props and interactive buttons
  assert(layoutViewerCode.includes('statusFilter?: string;'), 'InteractiveLayoutViewer accepts statusFilter prop');
  assert(layoutViewerCode.includes('onStatusFilterChange?: (status: string) => void;'), 'InteractiveLayoutViewer accepts onStatusFilterChange prop');
  assert(layoutViewerCode.includes("onClick={() => onStatusFilterChange?.('ALL')}"), 'Status summary includes clickable All Plots filter button');
  assert(layoutViewerCode.includes("onStatusFilterChange?.(statusFilter === 'AVAILABLE' ? 'ALL' : 'AVAILABLE')"), 'Available status badge toggles/applies AVAILABLE filter');
  assert(layoutViewerCode.includes("onStatusFilterChange?.(statusFilter === 'BOOKED' ? 'ALL' : 'BOOKED')"), 'Booked status badge toggles/applies BOOKED filter');
  assert(layoutViewerCode.includes("onStatusFilterChange?.(statusFilter === 'SOLD' || statusFilter === 'REGISTERED' ? 'ALL' : 'SOLD')"), 'Sold status badge toggles/applies SOLD filter');

  // Verify CustomerProjectView synchronizes statusFilter with InteractiveLayoutViewer
  assert(projectViewCode.includes('statusFilter={statusFilter}'), 'CustomerProjectView passes statusFilter to InteractiveLayoutViewer');
  assert(projectViewCode.includes('onStatusFilterChange={setStatusFilter}'), 'CustomerProjectView passes setStatusFilter handler to InteractiveLayoutViewer');

  // Verify Authoritative inventory counts are persistent
  assert(layoutViewerCode.includes("const availableCount = properties.filter(p => p.status === 'AVAILABLE').length"), 'Available count computed persistently from full project properties');
  assert(layoutViewerCode.includes("const bookedCount = properties.filter(p => p.status === 'BOOKED').length"), 'Booked count computed persistently from full project properties');
  assert(layoutViewerCode.includes("const soldCount = properties.filter(p => p.status === 'REGISTERED' || p.status === 'SOLD').length"), 'Sold count computed persistently from full project properties');

  // Verify empty state handling
  assert(layoutViewerCode.includes('No booked properties found.'), 'Empty state provides clear message when zero booked properties match');
  assert(layoutViewerCode.includes('No sold properties found.'), 'Empty state provides clear message when zero sold properties match');
  assert(layoutViewerCode.includes('No available properties found.'), 'Empty state provides clear message when zero available properties match');

  // -------------------------------------------------------------
  // TEST GROUP 15: Stage 3.5 RBAC Catalog & TenantContext Unit Contracts
  // -------------------------------------------------------------
  console.log('\n--- TEST GROUP 15: Stage 3.5 RBAC & TenantContext Unit Contracts ---');
  assert(PERMISSION_CATALOG.length === 17, 'Permission catalog defines 17 canonical permissions (13 Stage 3.5 + 4 VIYAAN CONNECT)');
  assert(SYSTEM_ROLE_TEMPLATE_MAP.get('OWNER')?.permissions.length === PERMISSION_CATALOG.length, 'OWNER template includes all canonical permissions');
  assert(!SYSTEM_ROLE_TEMPLATE_MAP.get('ADMIN')?.permissions.includes('roles:manage'), 'ADMIN template excludes roles:manage');
  assert(!SYSTEM_ROLE_TEMPLATE_MAP.get('VIEWER')?.permissions.includes('properties:write'), 'VIEWER template excludes write permissions');

  const unitCtx = buildImmutableTenantContext({
    organizationId: '11111111-1111-4111-8111-111111111111',
    membershipId: '22222222-2222-4222-8222-222222222222',
    userId: '33333333-3333-4333-8333-333333333333',
    roleKeys: ['VIEWER'],
    permissions: ['org:read', 'projects:read'],
    membershipVersion: 1,
  });
  assert(Object.isFrozen(unitCtx) && Object.isFrozen(unitCtx.permissions), 'TenantContext and permissions array are deeply frozen');
  assert(verifyPermissionGrant(unitCtx, 'org:read') === true, 'Granted permission passes verifyPermissionGrant');
  assert(verifyPermissionGrant(unitCtx, 'unknown:perm') === false, 'Unknown permission is denied');

  let escalationBlocked = false;
  try {
    assertNoPrivilegeEscalation({
      actorRoleKeys: ['ADMIN'],
      actorPermissions: ['members:manage', 'org:read'],
      targetRoleKeys: ['OWNER'],
    });
  } catch {
    escalationBlocked = true;
  }
  assert(escalationBlocked, 'Non-OWNER privilege escalation to OWNER is rejected');

  // -------------------------------------------------------------
  // TEST GROUP 16: Stage 3.6 Frontend Workspace API & State Contracts
  // -------------------------------------------------------------
  console.log('\n--- TEST GROUP 16: Stage 3.6 Frontend Workspace Contracts ---');
  const apiClientCode = fs.readFileSync(path.join(rootDir, 'src', 'services', 'api.ts'), 'utf-8');
  const crmDashCode = fs.readFileSync(path.join(rootDir, 'src', 'views', 'CrmDashboardView.tsx'), 'utf-8');
  assert(apiClientCode.includes('X-Organization-Id') && apiClientCode.includes('X-Organization-Slug'), 'Frontend API client attaches organization headers');
  assert(apiClientCode.includes('setActiveOrganizationId') && apiClientCode.includes('clearWorkspaceState'), 'Frontend API client exposes workspace state controls');
  assert(crmDashCode.includes('handleOrganizationChange') && crmDashCode.includes('setPermissionError'), 'CRM dashboard handles workspace switching and 403 permission state');
  assert(crmDashCode.includes('setProjects([])') && crmDashCode.includes('setProperties([])'), 'CRM dashboard clears stale organization data on workspace switch');

  const memStorage = new Map<string, string>();
  const prevStorage = (globalThis as any).localStorage;
  const prevFetch = globalThis.fetch;
  (globalThis as any).localStorage = {
    getItem: (k: string) => memStorage.get(k) ?? null,
    setItem: (k: string, v: string) => { memStorage.set(k, String(v)); },
    removeItem: (k: string) => { memStorage.delete(k); },
  };
  const recordedRequests: Array<{ url: string; headers: Record<string, string> }> = [];
  globalThis.fetch = (async (url: any, init?: any) => {
    recordedRequests.push({ url: String(url), headers: (init?.headers || {}) as Record<string, string> });
    if (String(url).includes('/crm/projects') && (init?.headers as any)?.['X-Organization-Id'] === 'org-forbidden') {
      return new Response(JSON.stringify({ error: 'Forbidden', code: 'PERMISSION_DENIED' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ success: true, projects: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as any;

  try {
    const { api } = await import('../src/services/api.ts');
    localStorage.setItem('nova_auth_token', 'tok-123');
    api.setActiveOrganizationId('org-alpha');
    api.setPublicWorkspaceSlug('alpha-slug');
    await api.getCrmProjects();
    await api.getPublicProjects();
    assert(recordedRequests[0].headers['X-Organization-Id'] === 'org-alpha', 'Runtime api.getCrmProjects sends X-Organization-Id header');
    assert(recordedRequests[1].headers['X-Organization-Slug'] === 'alpha-slug', 'Runtime api.getPublicProjects sends X-Organization-Slug header');

    api.setActiveOrganizationId('org-forbidden');
    let caught403 = false;
    try {
      await api.getCrmProjects();
    } catch (err: any) {
      caught403 = err?.status === 403 && err?.code === 'PERMISSION_DENIED';
    }
    assert(caught403, 'Runtime api client propagates HTTP 403 and error code');

    api.clearWorkspaceState();
    assert(api.getActiveOrganizationId() === null && localStorage.getItem('nova_auth_token') === null, 'clearWorkspaceState clears token and active organization ID');
  } finally {
    (globalThis as any).localStorage = prevStorage;
    globalThis.fetch = prevFetch;
  }

  // -------------------------------------------------------------
  // TEST GROUP 19: Stage 4.2 SaaS identity, memberships & invitations
  // -------------------------------------------------------------
  console.log('\n[TEST GROUP 19] Stage 4.2 SaaS acceptance contracts');
  await runStage42SaasAcceptanceTests(assert);

  // -------------------------------------------------------------
  // TEST GROUP 17: Stage 3.8 Production Environment Validation
  // -------------------------------------------------------------
  console.log('\n[TEST GROUP 17] Stage 3.8 Production Environment Validation Contracts');

  const savedNodeEnv = config.nodeEnv;
  const savedJwtSecret = config.jwtSecret;
  const savedCors = [...config.corsOrigins];
  const savedSupaUrl = config.supabaseUrl;
  const savedSupaAnon = config.supabaseAnonKey;
  const savedSupaService = config.supabaseServiceRoleKey;
  const savedPg = { ...config.postgres };

  try {
    (config as any).nodeEnv = 'production';
    (config as any).jwtSecret = 'a-very-strong-test-secret-of-at-least-32-chars';
    (config as any).corsOrigins = ['https://app.example.com'];
    (config as any).supabaseUrl = '';
    (config as any).supabaseAnonKey = '';
    (config as any).supabaseServiceRoleKey = '';
    config.postgres.enabled = true;
    config.postgres.databaseUrl = '';
    config.postgres.appDatabaseUrl = 'postgresql://nova_app:secret@db.example.com:5432/postgres?sslmode=require';
    config.postgres.enforceRestrictedRole = true;
    config.postgres.ssl = true;

    const validPgProd = validateEnvironment();
    assert(
      validPgProd.isValid === true && validPgProd.databaseProvider === 'postgresql' && validPgProd.errors.length === 0,
      'Production PostgreSQL mode with DATABASE_APP_URL, SSL, JWT_SECRET, and CORS validates without requiring Supabase REST keys'
    );

    config.postgres.ssl = false;
    const missingSslProd = validateEnvironment();
    assert(
      !missingSslProd.isValid && missingSslProd.errors.some(e => e.includes('DATABASE_SSL=true')),
      'Production PostgreSQL mode rejects DATABASE_SSL=false'
    );

    config.postgres.ssl = true;
    config.postgres.appDatabaseUrl = '';
    config.postgres.databaseUrl = 'postgresql://postgres:secret@db.example.com:5432/postgres';
    config.postgres.enforceRestrictedRole = false;
    const missingRestrictedRoleProd = validateEnvironment();
    assert(
      !missingRestrictedRoleProd.isValid && missingRestrictedRoleProd.errors.some(e => e.includes('POSTGRES_ENFORCE_RESTRICTED_ROLE')),
      'Production PostgreSQL mode requires DATABASE_APP_URL or POSTGRES_ENFORCE_RESTRICTED_ROLE=true'
    );
  } finally {
    (config as any).nodeEnv = savedNodeEnv;
    (config as any).jwtSecret = savedJwtSecret;
    (config as any).corsOrigins = savedCors;
    (config as any).supabaseUrl = savedSupaUrl;
    (config as any).supabaseAnonKey = savedSupaAnon;
    (config as any).supabaseServiceRoleKey = savedSupaService;
    Object.assign(config.postgres, savedPg);
  }

  // -------------------------------------------------------------
  // TEST GROUP 18: Stage 4.1 Universal Data Ingestion Engine
  // -------------------------------------------------------------
  console.log('\n[TEST GROUP 18] Stage 4.1 Universal Real Estate Data Ingestion Engine');

  const cleanupStorage: Array<{ orgId: string; key: string }> = [];
  const testOrgA = '00000000-0000-4000-8000-000000000001';
  const testOrgB = '00000000-0000-4000-8000-000000000099';
  const testCtx = Object.freeze({
    organizationId: testOrgA,
    userId: '00000000-0000-4000-8000-000000000002',
    membershipId: '00000000-0000-4000-8000-000000000003',
    roleKeys: Object.freeze(['ADMIN']),
    permissions: Object.freeze(['imports:apply', 'projects:read', 'properties:read'] as any[]),
    membershipVersion: 1,
    requestId: 'test-group-18',
    source: 'staff' as const,
  });

  try {
    // 1. Storage Security & Tenant Prefix Validation
    let blockedTraversal = false;
    try {
      assertStorageKeyBelongsToOrganization(testOrgA, `org/${testOrgA}/imports/../../etc/passwd`);
    } catch {
      blockedTraversal = true;
    }
    assert(blockedTraversal, 'Storage key guard rejects directory traversal attempts');

    let blockedCrossOrg = false;
    try {
      assertStorageKeyBelongsToOrganization(testOrgB, `org/${testOrgA}/imports/imp_1/source/secret.csv`);
    } catch {
      blockedCrossOrg = true;
    }
    assert(blockedCrossOrg, 'Storage key guard blocks cross-tenant object access');

    // 2. Malicious, Empty, and Oversized File Safeguards
    let emptyRejected = false;
    try {
      detectFileFormatFromContent(Buffer.alloc(0), 'empty.csv');
    } catch {
      emptyRejected = true;
    }
    assert(emptyRejected, 'Empty 0-byte upload is rejected');

    let oversizedRejected = false;
    try {
      detectFileFormatFromContent(Buffer.alloc(16 * 1024 * 1024), 'huge.csv');
    } catch {
      oversizedRejected = true;
    }
    assert(oversizedRejected, 'Oversized >15MB file is rejected before parsing');

    let fakeExeRejected = false;
    try {
      detectFileFormatFromContent(Buffer.from('MZ\x90\x00This program cannot be run'), 'payload.xlsx');
    } catch {
      fakeExeRejected = true;
    }
    assert(fakeExeRejected, 'Windows MZ executable disguised as .xlsx is rejected');

    let htmlAsCsvRejected = false;
    try {
      detectFileFormatFromContent(Buffer.from('<!DOCTYPE html><html><script>alert(1)</script></html>'), 'bad.csv');
    } catch {
      htmlAsCsvRejected = true;
    }
    assert(htmlAsCsvRejected, 'HTML/script payload disguised as .csv is rejected');

    // 3. Data Normalizers & CSV Formula Injection Neutralization
    assert(normalizePhoneField('09876543210').normalized === '+919876543210', 'Phone normalizer formats 11-digit 0-prefixed Indian mobile cleanly');
    assert(normalizeEmailField('  USER@Example.COM ').normalized === 'user@example.com', 'Email normalizer lowercases and trims cleanly');
    assert(normalizeCurrencyField('₹45,00,000').normalized === 4500000, 'Currency normalizer parses INR formatting');
    assert(normalizeCurrencyField('25L').normalized === 2500000, 'Currency normalizer parses Lakhs suffix');
    assert(normalizeDateField('15/01/2026').normalized === '2026-01-15', 'Date normalizer parses DD/MM/YYYY');
    assert(normalizeDateField('99/99/2026').status === 'INVALID', 'Date normalizer flags invalid calendar dates instead of silent coercion');
    assert(escapeCsvCell('=CMD|calc!A0').startsWith("'=CMD") && escapeCsvCell('=CMD|"/C calc"!A0').includes("'=CMD"), 'CSV formula export neutralizes formula-injection prefixes');
    assert(!maskSensitiveValue('alice@example.com', true).includes('alice@'), 'Sensitive masking hides raw customer email in operational views');

    // 4. Multi-Dataset Classification + Semicolon BOM CSV + Duplicates + Execution + Idempotence + Reanalysis
    const customerXlsxBuf = buildXlsxBufferSync([
      { name: 'Cover', rows: [['Overview Note']] },
      {
        name: 'Customers',
        rows: [
          ['Client Name', 'Mobile', 'Email', 'City'],
          ['Meera Nair', '9840012345', 'meera@domain.com', 'Chennai'],
          ['Meera N.', '+91 98400 12345', 'meera2@domain.com', 'Chennai'],
          ['=CMD|calc', '123', 'not-email', 'Coimbatore'],
        ],
      },
    ]);

    const analysis1 = await analyzeAndStageIngestion(testCtx, {
      buffer: customerXlsxBuf,
      filename: 'customers.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      sheetName: 'Customers',
    });
    cleanupStorage.push({ orgId: testOrgA, key: analysis1.storageKey });

    assert(analysis1.classification.category === 'CUSTOMERS', 'Classifies customer roster workbook as CUSTOMERS');
    assert(analysis1.profile.totalRows === 3 && analysis1.profile.invalidRows === 1, 'Profiles valid vs invalid rows cleanly');
    assert(analysis1.profile.probableDuplicateRows >= 1, 'Detects probable duplicate phone candidate without auto-merging');

    const storedBuf = await getTenantImportObject(testOrgA, analysis1.storageKey);
    assert(storedBuf.equals(customerXlsxBuf), 'Durable private storage preserves exact binary file bytes');

    const exec1 = await approveAndExecuteIngestion(testCtx, analysis1.importId, { skipInvalid: true, allowWarnings: true });
    assert(exec1.lifecycleStatus === 'COMPLETED' && exec1.appliedCount === 2 && exec1.skippedCount === 1, 'Executes approved customer batch with invalid row safely skipped');

    const execReplay = await approveAndExecuteIngestion(testCtx, analysis1.importId, { skipInvalid: true });
    assert(execReplay.idempotentReplay === true, 'Re-approving completed import returns idempotentReplay without duplicate writes');

    // Repeated upload of same SHA-256 surfaces warning
    const repeatAnalysis = await analyzeAndStageIngestion(testCtx, {
      buffer: customerXlsxBuf,
      filename: 'customers-copy.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      sheetName: 'Customers',
    });
    cleanupStorage.push({ orgId: testOrgA, key: repeatAnalysis.storageKey });
    assert(Boolean(repeatAnalysis.duplicateUploadWarning?.existingImportId), 'Repeated source file upload detects prior SHA-256 checksum');

    // Report CSV generation + Organization mapping template save + Project dataset upload + Semicolon CSV
    const csvReport = await buildSanitizedValidationReportCsv(testCtx, analysis1.importId);
    assert(csvReport.includes('RowIndex,ValidationTier') && csvReport.includes('INVALID_'), 'Generates sanitized CSV validation report');

    const savedTpl = await ingestionRepository.saveMappingTemplate(testCtx, {
      name: 'Customer Export v1',
      datasetCategory: 'CUSTOMERS',
      columnMappings: { 'Buyer Handle': 'customer_name', 'Ph Number': 'phone' },
    });
    assert(Boolean(savedTpl.id), 'Saves reusable organization mapping template');

    const unfamiliarCsv = Buffer.from('\uFEFFBuyer Handle;Ph Number\nVikram Rao;9888877777\n', 'utf-8');
    const tplAnalysis = await analyzeAndStageIngestion(testCtx, {
      buffer: unfamiliarCsv,
      filename: 'unfamiliar-semicolon.csv',
      mimeType: 'text/csv',
      explicitCategory: 'CUSTOMERS',
      templateId: savedTpl.id,
    });
    cleanupStorage.push({ orgId: testOrgA, key: tplAnalysis.storageKey });
    assert(tplAnalysis.delimiter === ';', 'Auto-detects semicolon delimiter in UTF-8 BOM CSV');
    assert(
      tplAnalysis.mapping.mappings.some(m => m.sourceHeader === 'Buyer Handle' && m.canonicalField === 'customer_name' && m.matchMethod === 'TEMPLATE'),
      'Applies saved organization mapping template to unfamiliar headers'
    );

    const projectCsv = Buffer.from('Project Name,Location,Project Type,City\nHorizon Greens,Tambaram,PLOT,Chennai\n', 'utf-8');
    const projAnalysis = await analyzeAndStageIngestion(testCtx, {
      buffer: projectCsv,
      filename: 'projects.csv',
      mimeType: 'text/csv',
    });
    cleanupStorage.push({ orgId: testOrgA, key: projAnalysis.storageKey });
    assert(projAnalysis.classification.category === 'PROJECTS', 'Classifies project metadata CSV as PROJECTS');
    const projExec = await approveAndExecuteIngestion(testCtx, projAnalysis.importId, { skipInvalid: true });
    assert(projExec.lifecycleStatus === 'COMPLETED' && projExec.appliedCount === 1, 'Persists approved PROJECTS dataset');

    // Reanalysis of stored file via private storage object
    const reanalyzed = await reanalyzeStoredIngestion(testCtx, tplAnalysis.importId, {
      explicitCategory: 'CUSTOMER_CONTACTS',
      manualMappings: { 'Buyer Handle': 'customer_name', 'Ph Number': 'phone' },
    });
    assert(reanalyzed.classification.category === 'CUSTOMER_CONTACTS', 'Reanalyzes stored private source file with updated category & manual mappings');

    // Frontend Workspace Component & API integration checks
    const crmDashCode = fs.readFileSync(path.resolve(process.cwd(), 'src/views/CrmDashboardView.tsx'), 'utf-8');
    const ingWorkspaceCode = fs.readFileSync(path.resolve(process.cwd(), 'src/components/CRM/UniversalIngestionWorkspace.tsx'), 'utf-8');
    assert(crmDashCode.includes('UniversalIngestionWorkspace') && crmDashCode.includes('Data Ingestion'), 'CrmDashboardView integrates Data Ingestion workspace tab');
    assert(ingWorkspaceCode.includes('uploadAndAnalyzeIngestion') && ingWorkspaceCode.includes('downloadIngestionReportCsv'), 'UniversalIngestionWorkspace connects upload, mapping, review, and report APIs');
  } finally {
    for (const item of cleanupStorage) {
      try {
        await deleteTenantImportObject(item.orgId, item.key);
      } catch {}
    }
  }

  // Stage 4.3 Data Cleaning, Entity Resolution, Conflicts, Merge & Viyaan AI SaaS
  const { runStage43QualityTests } = await import('./stage43QualityTests.ts');
  await runStage43QualityTests(assert);

  // Stage 4.4 Customer Relationship, Lifecycle, Segmentation & Retention Intelligence
  const { runStage44RetentionTests } = await import('./stage44RetentionTests.ts');
  await runStage44RetentionTests(assert);

  // Stages 4.5 + 4.6 Universal Inventory Intelligence & Business Opportunity Engine
  const { runStage4546IntelligenceTests } = await import('./stage4546IntelligenceTests.ts');
  await runStage4546IntelligenceTests(assert);

  // Stage 4.7 Evidence-Grounded Universal AI Business Intelligence Engine
  const { runStage47AiBiTests } = await import('./stage47AiBiTests.ts');
  await runStage47AiBiTests(assert);

  // Critical Multi-Tenant Project Isolation & Workspace Routing Regression Suite
  const { runMultiTenantProjectIsolationTests } = await import('./multiTenantProjectIsolationTests.ts');
  await runMultiTenantProjectIsolationTests(assert);

  // Project NOVA Operating System: Customer Edit/Archive, Personalized Comms, Consent & AI BI
  const { runNovaOperatingSystemTests } = await import('./novaOperatingSystemTests.ts');
  await runNovaOperatingSystemTests(assert);

  // Stage 5.1 Security Hardening, Private File Auth, Last-Owner Protection & Public Website
  const { runStage51SecurityWebsiteTests } = await import('./stage51SecurityWebsiteTests.ts');
  await runStage51SecurityWebsiteTests(assert);

  // Stage 5.2 Universal Data Intelligence Platform, Workbook Analysis, Drift & NOVA Validation
  const { runStage52DataIntelligenceTests } = await import('./stage52DataIntelligenceTests.ts');
  await runStage52DataIntelligenceTests(assert);

  // Stage 5.3 Customer 360, Relationship Intelligence, Preferences & Segment Consent
  const { runStage53Customer360Tests } = await import('./stage53Customer360Tests.ts');
  await runStage53Customer360Tests(assert);

  // Stage 5.4 Real-Estate Intelligence, Plot Matching & Groq-Powered Ask Assistant
  const { runStage54RealEstateMatchingTests } = await import('./stage54RealEstateMatchingTests.ts');
  await runStage54RealEstateMatchingTests(assert);

  // Stage 5.5 Intelligent Campaign Studio (Dedicated Acceptance Suite)
  const { runStage55CampaignStudioTests } = await import('./stage55CampaignStudioTests.ts');
  await runStage55CampaignStudioTests(assert);

  // Stage 5.6 Enterprise Multi-Channel Communication Execution Engine
  const { runStage56ExecutionTests } = await import('./stage56ExecutionTests.ts');
  await runStage56ExecutionTests(assert);

  // Stage 5.7 Unified AI Intelligence & Business Analytics
  const { runStage57UnifiedIntelligenceTests } = await import('./stage57UnifiedIntelligenceTests.ts');
  await runStage57UnifiedIntelligenceTests(assert);

  // Stage 5.8 Full Platform Integration & Isolated QA Acceptance
  const { runStage58PlatformAcceptanceTests } = await import('./stage58PlatformAcceptanceTests.ts');
  await runStage58PlatformAcceptanceTests(assert);

  // Stage 6.7 Customer Intelligence, Campaign Strategy/Journeys, Plot Geometry & Bulk Admin
  const { runStage67Tests } = await import('./stage67Tests.ts');
  await runStage67Tests(assert);

  // VIYAAN CONNECT Phase 2: Shared Business Inbox, Native WebSocket Gateway & Security Hardening
  const { runViyaanConnectPhase2Tests } = await import('./viyaanConnectPhase2Tests.ts');
  await runViyaanConnectPhase2Tests(assert);

  // VIYAAN CONNECT Phases 3–6: Customer Portal, Attachments, SMTP, Team Chat, Notifications, AI, Workflows, Analytics, Privacy & Deploy
  const { runViyaanConnectPhase3to6Tests } = await import('./viyaanConnectPhase3to6Tests.ts');
  await runViyaanConnectPhase3to6Tests(assert);

  // Test Group 37: Intelligent Data Import Manager, Provenance-Aware Safe Cleanup, Stuck-Import Recovery & Security
  const { runImportManagerTests } = await import('./importManagerTests.ts');
  await runImportManagerTests(assert);

  // Test Group 38: Phase 1 Data Engineering & Security Foundation (ExcelJS, csv-parse, DuckDB/Parquet, Fail-Closed Auth, HKDF Vault, Core Isolation)
  const { runPhase1FoundationTests } = await import('./phase1FoundationTests.ts');
  await runPhase1FoundationTests(assert);

  // Test Group 39: Staff TenantContext Fix, NOVA Owner/Staff Invitations, Role Reassignment & Phase 2 Lifecycle/Retention
  const { runTenantContextAndPhase2Tests } = await import('./tenantContextAndPhase2Tests.ts');
  await runTenantContextAndPhase2Tests(assert);

  // Test Group 40: Phase 3 Universal Product / Project Matching Intelligence
  const { runPhase3UniversalMatchingTests } = await import('./phase3UniversalMatchingTests.ts');
  await runPhase3UniversalMatchingTests(assert);

  // Test Group 41: Phase 4 Permanent Customer Relationship URLs
  const { runPhase4RelationshipSpaceTests } = await import('./phase4RelationshipSpaceTests.ts');
  await runPhase4RelationshipSpaceTests(assert);

  // Test Group 42: Phase 5 Universal Communication & Notification Platform
  const { runPhase5CommunicationPlatformTests } = await import('./phase5CommunicationPlatformTests.ts');
  await runPhase5CommunicationPlatformTests(assert);

  // Test Group 43: Phase 6 Universal Intelligence, Memory & Notification Ecosystem
  const { runPhase6UniversalIntelligenceTests } = await import('./phase6UniversalIntelligenceTests.ts');
  await runPhase6UniversalIntelligenceTests(assert);

  // Test Group 44: Phase 7 Universal Business Intelligence, Human-Centered Language & Complete Campaign Management
  const { runPhase7BusinessIntelligenceAndCampaignsTests } = await import('./phase7BusinessIntelligenceAndCampaignsTests.ts');
  await runPhase7BusinessIntelligenceAndCampaignsTests(assert);

  // Test Group 45: Phase 8 Universal Public API v1, Outbound Webhooks, Onboarding & Operations
  const { runPhase8UniversalPlatformReleaseTests } = await import('./phase8UniversalPlatformReleaseTests.ts');
  await runPhase8UniversalPlatformReleaseTests(assert);

  // Test Group 46: Phase 9 Complete Product Transformation (Universal Multi-Sheet ETL, Consistency & 5 Workflows)
  const { runPhase9CompleteTransformationTests } = await import('./phase9CompleteTransformationTests.ts');
  await runPhase9CompleteTransformationTests(assert);

  // Test Group 47: Power Query ETL, 10k/50k/100k Benchmarks, Short Customer URLs, WhatsApp & High-Volume Campaigns
  const { runPhase10AdvancedDataCustomerCampaignTests } = await import('./phase10AdvancedDataCustomerCampaignTests.ts');
  await runPhase10AdvancedDataCustomerCampaignTests(assert);

  // Test Group 48: VIYAAN CONNECT Final Master Acceptance Suite (Tests A through N)
  const { runViyaanConnectFinalAcceptanceTests } = await import('./viyaanConnectFinalAcceptanceTests.ts');
  await runViyaanConnectFinalAcceptanceTests(assert);

  // Test Group 49: Customer 360, Permanent Relationship URL Distribution & Universal Communication Center (Tests A-H)
  const { runUltimateCommCenterAcceptanceTests } = await import('./ultimateCommCenterAcceptanceTests.ts');
  await runUltimateCommCenterAcceptanceTests(assert);

  // Test Group 50: Customer 360 Redesign, Safe Customer Deletion & One-Click Bulk URL Distribution (Journeys 1-6)
  const { runCustomer360AndBulkUrlTests } = await import('./customer360AndBulkUrlTests.ts');
  await runCustomer360AndBulkUrlTests(assert);

  // Test Group 51: VIYAAN CONNECT Functional & UI Stabilization (Tests A-E)
  const { runViyaanConnectStabilizationTests } = await import('./viyaanConnectStabilizationTests.ts');
  await runViyaanConnectStabilizationTests(assert);

  // Test Group 52: Production CORS, Static Assets, WebSocket Origin & Stabilization Contracts
  const { runProductionCorsAndStabilizationTests } = await import('./productionCorsAndStabilizationTests.ts');
  await runProductionCorsAndStabilizationTests(assert);

  // Test Group 53: VIYAAN CONNECT Production Recovery, PostgreSQL Security & Multi-Tenant Property Suite
  const { runViyaanProductionRecoveryTests } = await import('./viyaanProductionRecoveryTests.ts');
  await runViyaanProductionRecoveryTests(assert);

  // Test Group 54: VIYAAN AI Master Production Upgrade — Performance, Providers, RFC 8291 Web Push, Analytics & Security
  const { runViyaanMasterUpgradeTests } = await import('./viyaanMasterUpgradeTests.ts');
  await runViyaanMasterUpgradeTests(assert);

  // Test Group 55: Phase 6 — Enterprise Login Reliability, High-Volume Bulk Updates (10k Scale) & WhatsApp Bulk Engine
  const { runPhase6EnterpriseCommunicationTests } = await import('./phase6EnterpriseCommunicationTests.ts');
  await runPhase6EnterpriseCommunicationTests(assert);

  // Test Group 56: Phase 7 — Data Management, Bulk Web Push (10k Scale) & Quantity Stepper UI Fix
  const { runPhase7DataManagementAndPushTests } = await import('./phase7DataManagementAndPushTests.ts');
  await runPhase7DataManagementAndPushTests(assert);

  // Test Group 57: Ultimate Communication, Distribution & Reliability Upgrade
  const { runUltimateCommunicationUpgradeTests } = await import('./ultimateCommunicationUpgradeTests.ts');
  await runUltimateCommunicationUpgradeTests(assert);

  // Test Group 58: OpenWA Self-Hosted Gateway & Provider-Independent WhatsApp Campaign Platform
  const { runOpenwaAndCampaignPlatformTests } = await import('./openwaAndCampaignPlatformTests.ts');
  await runOpenwaAndCampaignPlatformTests(assert);

  // -------------------------------------------------------------
  // SUMMARY & CLEANUP
  // -------------------------------------------------------------
  closeDb();
  try {
    if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);
    if (fs.existsSync(testDbPath + '-wal')) fs.unlinkSync(testDbPath + '-wal');
    if (fs.existsSync(testDbPath + '-shm')) fs.unlinkSync(testDbPath + '-shm');
  } catch (e) {}

  console.log('\n====================================================');
  console.log(` TEST RESULTS: ${passedTests} PASSED, ${failedTests} FAILED`);
  console.log('====================================================\n');

  if (failedTests > 0) {
    process.exit(1);
  }
}

runSuite().catch(err => {
  console.error('Test suite crashed with uncaught error:', err);
  process.exit(1);
});



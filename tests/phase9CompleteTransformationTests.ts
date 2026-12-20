/**
 * Test Group 46: Phase 9 — Complete Product Transformation
 * Verifies:
 * 1. Regression fix for `Cannot read properties of undefined (reading 'name')`
 * 2. Universal multi-sheet ETL (Customers [20 rows + leading zeros], Projects, Customer Interactions, Follow-ups)
 * 3. Regression fix for Customer Directory (20) vs Business Assistant consistency
 * 4. All 5 Complete Business Workflows (A. Data, B. Customer + Relationship Space, C. Campaign + C360 Attribution, D. Intelligence, E. Daily Operations)
 * 5. Simplified 6-destination navigation & cross-tenant security isolation
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDb } from '../server/db/database.ts';
import { customerRepository } from '../server/repositories/customerRepository.ts';
import { answerBusinessQuestion } from '../server/services/aiBi/orchestrator.ts';
import { campaignLifecycleService } from '../server/services/campaigns/campaignLifecycleService.ts';
import { importMultiSheetWorkbook } from '../server/services/ingestion/orchestrator.ts';
import { buildXlsxBufferSync } from '../server/services/ingestion/spreadsheetAdapter.ts';
import { universalBusinessInsightsService } from '../server/services/intelligence/universalBusinessInsightsService.ts';
import { relationshipSpaceService } from '../server/services/relationship/relationshipSpaceService.ts';
import { TenantContext } from '../server/services/tenant/types.ts';
import { validateSelectedFile } from '../src/utils/dataHubPlainLanguage.ts';

type AssertFn = (condition: boolean, message: string) => void;

export async function runPhase9CompleteTransformationTests(assert: AssertFn) {
  console.log('\n--- TEST GROUP 46: Phase 9 Complete Product Transformation & 5 Business Workflows ---');
  const db = getDb();
  const now = new Date().toISOString();
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const nextWeek = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  // 1. Regression: validateSelectedFile handles undefined file safely (never throws reading 'name')
  const undefErr = validateSelectedFile(undefined as any);
  assert(typeof undefErr === 'string' && undefErr.length > 0, 'validateSelectedFile handles undefined file safely without reading .name crash');

  // Setup two isolated organizations
  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();

  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, 'Summit Realty Co', 'ACTIVE', ?, ?)`).run(orgA, `p9-a-${orgA.slice(0, 6)}`, now, now);
  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, 'Isolated Rival Co', 'ACTIVE', ?, ?)`).run(orgB, `p9-b-${orgB.slice(0, 6)}`, now, now);
  db.prepare(`INSERT INTO saas_organization_settings (organization_id, business_category, created_at, updated_at) VALUES (?, 'real_estate', ?, ?)`).run(orgA, now, now);

  const makeCtx = (orgId: string, userId: string): TenantContext => ({
    source: 'staff',
    organizationId: orgId,
    userId,
    membershipId: crypto.randomUUID(),
    membershipVersion: 1,
    roleKeys: ['OWNER'],
    permissions: [
      'org:read',
      'org:manage',
      'projects:read',
      'projects:write',
      'properties:read',
      'properties:write',
      'imports:apply',
      'analytics:read',
    ] as any,
    requestId: crypto.randomUUID(),
  });
  const ctxA = makeCtx(orgA, userA);
  const ctxB = makeCtx(orgB, userB);

  // =========================================================================
  // JOURNEY A: Universal Multi-Sheet Workbook ETL (20 Customers + Projects + Interactions + Follow-ups)
  // =========================================================================
  const customerRows: unknown[][] = [['Customer Code', 'Customer Name', 'Phone', 'Email', 'City']];
  for (let i = 1; i <= 20; i++) {
    const code = String(i).padStart(5, '0'); // Leading-zero code e.g. 00001..00020
    customerRows.push([
      code,
      `Customer Sample ${i}`,
      `98400100${String(i).padStart(2, '0')}`,
      `customer${i}@summit-example.com`,
      i % 2 === 0 ? 'Chennai' : 'Bengaluru',
    ]);
  }

  const projectRows: unknown[][] = [
    ['Project Name', 'Project Type', 'Location', 'City', 'Status'],
    ['Summit Green Meadows', 'PLOT', 'OMR Corridor', 'Chennai', 'ACTIVE'],
    ['Summit Sky Heights', 'APARTMENT', 'Whitefield', 'Bengaluru', 'ACTIVE'],
  ];

  const interactionRows: unknown[][] = [
    ['Customer Code', 'Customer Name', 'Interaction Type', 'Interaction Date', 'Interaction Summary', 'Project Name'],
    ['00001', 'Customer Sample 1', 'Site Visit', yesterday, 'Visited Summit Green Meadows phase 1 plots', 'Summit Green Meadows'],
    ['00002', 'Customer Sample 2', 'Phone Call', yesterday, 'Requested pricing brochure for Sky Heights', 'Summit Sky Heights'],
  ];

  const followupRows: unknown[][] = [
    ['Customer Code', 'Customer Name', 'Follow-up Title', 'Due Date', 'Priority', 'Status'],
    ['00001', 'Customer Sample 1', 'Share updated plot availability sheet', yesterday, 'HIGH', 'PENDING'],
    ['00002', 'Customer Sample 2', 'Confirm weekend site visit slot', yesterday, 'HIGH', 'PENDING'],
    ['00003', 'Customer Sample 3', 'Check loan pre-approval status', nextWeek, 'MEDIUM', 'PENDING'],
  ];

  const wbBuffer = buildXlsxBufferSync([
    { name: 'Follow-ups', rows: followupRows },
    { name: 'Customer Interactions', rows: interactionRows },
    { name: 'Customers', rows: customerRows },
    { name: 'Projects', rows: projectRows },
  ]);

  const etlRes = await importMultiSheetWorkbook(ctxA, {
    buffer: wbBuffer,
    filename: 'summit_master_workbook.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });

  assert(etlRes.sheetsProcessed === 4, `Journey A: Multi-sheet ETL processed all 4 sheets (got ${etlRes.sheetsProcessed})`);
  assert(
    etlRes.sheetResults[0]?.category === 'PROJECTS' && etlRes.sheetResults[1]?.category === 'CUSTOMERS',
    'Journey A: Dependency ordering imports PROJECTS before CUSTOMERS before Interactions and Follow-ups'
  );
  assert(etlRes.totalFailed === 0 && etlRes.totalApplied >= 27, `Journey A: All 27 records imported cleanly (applied=${etlRes.totalApplied})`);

  const totalCustomersInDir = await customerRepository.countCustomers(ctxA);
  assert(totalCustomersInDir === 20, `Journey A: Customer Directory shows exact 20 imported customers (got ${totalCustomersInDir})`);

  const firstCustRow = db
    .prepare(`SELECT id, external_customer_code, customer_name, last_interaction_at FROM customers WHERE organization_id = ? AND external_customer_code = '00001'`)
    .get(orgA) as any;
  assert(Boolean(firstCustRow?.id && firstCustRow.external_customer_code === '00001'), 'Journey A: Leading zeros preserved in customer code (00001)');
  assert(Boolean(firstCustRow?.last_interaction_at), 'Journey A: Imported interaction automatically updated customer last_interaction_at');

  const secondCustRow = db
    .prepare(`SELECT id FROM customers WHERE organization_id = ? AND external_customer_code = '00002'`)
    .get(orgA) as any;

  // =========================================================================
  // JOURNEY D: Data Consistency — Business Assistant & Insights see ALL 20 customers + overdue follow-ups
  // =========================================================================
  const pulse = await universalBusinessInsightsService.getBusinessPulse(ctxA);
  assert(
    pulse.hasCustomerData === true &&
      pulse.measurements.customers.total === 20 &&
      pulse.measurements.customers.pendingFollowups === 3 &&
      pulse.measurements.customers.overdueFollowups === 2,
    `Journey D: Business Pulse matches Customer Directory (20 customers, 3 pending, 2 overdue follow-ups)`
  );

  const deterministicSettings = {
    providerType: 'deterministic_only' as const,
    endpointUrl: null,
    modelName: null,
    externalAiEnabled: false,
    maxContextChars: 4000,
    timeoutMs: 5000,
  };

  const aiFollowupAns = await answerBusinessQuestion({
    ctx: ctxA,
    question: 'How many customers have overdue follow-ups?',
    settings: deterministicSettings,
    knowledgeDocs: [],
  });
  assert(
    aiFollowupAns.answer.includes('2') &&
      aiFollowupAns.answer.includes('OVERDUE') &&
      !aiFollowupAns.answer.toLowerCase().includes('no customer records'),
    'Journey D: Business Assistant accurately reports overdue follow-ups and never claims 0 customers when 20 exist'
  );
  assert(
    !/Insufficient Records|Verified Deterministic Engine|customer_followups|Queried organization-scoped/i.test(
      `${aiFollowupAns.answer} ${aiFollowupAns.calculationExplanation} ${aiFollowupAns.evidenceStrengthReason}`
    ),
    'Journey D: Business Assistant uses clean natural business language without SQL/developer jargon'
  );

  const aiCustAns = await answerBusinessQuestion({
    ctx: ctxA,
    question: 'Which customers have not interacted recently?',
    settings: deterministicSettings,
    knowledgeDocs: [],
  });
  assert(aiCustAns.answer.includes('20'), 'Journey D: Business Assistant recognizes all 20 customers consistently');

  // =========================================================================
  // JOURNEY B: Complete Customer 360 + Permanent Unique Relationship Space
  // =========================================================================
  const rs1 = await relationshipSpaceService.ensureRelationshipSpace(ctxA, { customerId: firstCustRow.id });
  const rs2 = await relationshipSpaceService.ensureRelationshipSpace(ctxA, { customerId: firstCustRow.id });
  assert(rs1.space.id === rs2.space.id, 'Journey B: Permanent Relationship Space stays unique and stable per customer');

  const c360Before = await customerRepository.getCustomer360(ctxA, firstCustRow.id);
  assert(
    Boolean(
      c360Before &&
        c360Before.activities.length >= 1 &&
        c360Before.followups.length >= 1 &&
        (c360Before as any).relationshipSpace?.id === rs1.space.id
    ),
    'Journey B: Customer 360 consolidates imported interactions, follow-ups, and permanent Relationship Space'
  );

  // =========================================================================
  // JOURNEY C: Campaign Audience Intelligence + Authorized Test Delivery -> Customer 360 Attribution
  // =========================================================================
  db.prepare(
    `INSERT INTO customer_comm_consents (id, organization_id, customer_id, channel_type, consent_status, consent_source, created_at, updated_at)
     VALUES (?, ?, ?, 'EMAIL', 'OPTED_IN', 'ADMIN_RECORD', ?, ?),
            (?, ?, ?, 'EMAIL', 'OPTED_OUT', 'CUSTOMER_REQUEST', ?, ?)`
  ).run(
    `cns_${crypto.randomUUID().slice(0, 8)}`, orgA, firstCustRow.id, now, now,
    `cns_${crypto.randomUUID().slice(0, 8)}`, orgA, secondCustRow.id, now, now
  );

  const audience = await campaignLifecycleService.evaluateAudienceIntelligence(ctxA, {
    segmentRule: 'OVERDUE_FOLLOWUPS',
    channel: 'EMAIL',
  });
  assert(
    audience.totalMatched === 2 && audience.eligibleCount === 1 && audience.excludedCount === 1,
    `Journey C: Audience Intelligence accurately separates eligible (1) from opted-out excluded (1)`
  );
  assert(
    audience.eligibleCustomers[0]?.customerId === firstCustRow.id &&
      audience.excludedCustomers[0]?.reason.toLowerCase().includes('opted out'),
    'Journey C: Consent enforcement excludes opted-out customer with clear reason'
  );

  const campId = `cmp_p9_${crypto.randomUUID().slice(0, 8)}`;
  db.prepare(
    `INSERT INTO campaign_studio_campaigns (
       id, organization_id, name, objective, campaign_type, description,
       selected_channels, primary_channel, status, created_by, created_at, updated_at
     ) VALUES (?, ?, 'Overdue Follow-up Check-in', 'Reconnect with waiting buyers', 'RETENTION', 'Helpful check-in',
       '["EMAIL"]', 'EMAIL', 'ACTIVE', ?, ?, ?)`
  ).run(campId, orgA, userA, now, now);

  db.prepare(
    `INSERT INTO comm_outbox_messages (
       id, organization_id, customer_id, channel, provider_name, recipient_address,
       subject, body_text, payload_json, idempotency_key, status, sent_at, delivered_at, created_by, created_at, updated_at
     ) VALUES (?, ?, ?, 'EMAIL', 'mock_email', 'customer1@summit-example.com',
       'Checking in on Summit Green Meadows', 'Hi, here is your latest plot sheet.', ?, ?, 'DELIVERED', ?, ?, ?, ?, ?)`
  ).run(`out_p9_${crypto.randomUUID().slice(0, 6)}`, orgA, firstCustRow.id, JSON.stringify({ campaignId: campId }), `idem_p9_${campId}`, now, now, userA, now, now);

  const c360AfterCamp = await customerRepository.getCustomer360(ctxA, firstCustRow.id);
  const campEntry = (c360AfterCamp?.campaignParticipation || []).find((cp: any) => cp.campaignId === campId);
  assert(
    Boolean(campEntry && campEntry.deliveryStatus === 'DELIVERED'),
    'Journey C: Customer 360 accurately reflects actual campaign DELIVERED attribution (distinct from ELIGIBLE/SENT)'
  );

  // =========================================================================
  // JOURNEY E: Daily Employee Operations — Complete Follow-up & Verify Live Sync
  // =========================================================================
  const openFup = c360AfterCamp!.followups.find((f: any) => f.status === 'PENDING');
  assert(Boolean(openFup?.id), 'Journey E: Employee sees open overdue follow-up on customer profile');
  db.prepare(`UPDATE customer_followups SET status = 'COMPLETED', completed_at = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
    .run(now, now, orgA, openFup.id);
  db.prepare(
    `INSERT INTO customer_activities (id, organization_id, customer_id, activity_type, title, details, source, occurred_at, created_at)
     VALUES (?, ?, ?, 'FOLLOWUP_COMPLETED', 'Completed follow-up call and sent plot sheet', '{}', 'STAFF', ?, ?)`
  ).run(`act_p9_done_${crypto.randomUUID().slice(0, 6)}`, orgA, firstCustRow.id, now, now);

  const pulseAfterOp = await universalBusinessInsightsService.getBusinessPulse(ctxA);
  const c360AfterOp = await customerRepository.getCustomer360(ctxA, firstCustRow.id);
  assert(
    pulseAfterOp.measurements.customers.overdueFollowups === 1 &&
      c360AfterOp!.activities.some((a: any) => a.activity_type === 'FOLLOWUP_COMPLETED'),
    'Journey E: Completing a follow-up updates Business Pulse overdue count (2 -> 1) and Customer 360 timeline immediately'
  );

  // =========================================================================
  // MISSION B & SECURITY: Grouped Business Navigation + Strict Cross-Tenant Isolation
  // =========================================================================
  const appShellSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/CRM/AppShell.tsx'), 'utf8');
  assert(
    appShellSrc.includes("label: 'Overview'") &&
      appShellSrc.includes("label: 'Business Management'") &&
      appShellSrc.includes("label: propertiesLabel") &&
      !appShellSrc.includes("label: 'Projects'") &&
      !appShellSrc.includes("label: 'Plot Inventory'") &&
      appShellSrc.includes("label: 'Customers'") &&
      appShellSrc.includes("label: 'Customer Intelligence'") &&
      appShellSrc.includes("label: 'Purchases'") &&
      appShellSrc.includes("label: 'Communication Center'") &&
      appShellSrc.includes("label: 'Follow-ups'") &&
      appShellSrc.includes("label: 'Campaigns'") &&
      appShellSrc.includes("label: 'Notifications'") &&
      appShellSrc.includes("label: 'Data Hub'") &&
      appShellSrc.includes("label: 'AI Assistant'") &&
      appShellSrc.includes("label: 'Analytics'") &&
      appShellSrc.includes("label: 'Integrations'") &&
      appShellSrc.includes("label: 'Documentation'") &&
      appShellSrc.includes("label: 'Team & Permissions'") &&
      appShellSrc.includes("label: 'Settings'"),
    'Mission B: Unified enterprise VIYAAN AI sidebar navigation exposes all 10 top-level destinations + preserved modules (Properties unifies Projects & Plot Inventory)'
  );

  const orgBCustomers = await customerRepository.countCustomers(ctxB);
  const orgBPulse = await universalBusinessInsightsService.getBusinessPulse(ctxB);
  const orgBAudience = await campaignLifecycleService.evaluateAudienceIntelligence(ctxB, {
    segmentRule: 'OVERDUE_FOLLOWUPS',
    channel: 'EMAIL',
  });
  assert(
    orgBCustomers === 0 && orgBPulse.measurements.customers.total === 0 && orgBAudience.totalMatched === 0,
    'Security: Cross-tenant isolation strictly prevents Organization B from accessing Organization A imported customers, insights, or audiences'
  );
}

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import express from 'express';
import { Server } from 'http';
import { getDb } from '../server/db/database.ts';
import { resetRateLimitsForTests } from '../server/middleware/security.ts';
import { aiBiRouter } from '../server/routes/aiBiApi.ts';
import { customerRouter } from '../server/routes/customerApi.ts';
import { intelligenceRouter } from '../server/routes/intelligenceApi.ts';
import { saasRouter } from '../server/routes/saasApi.ts';
import { intelligenceRepository } from '../server/repositories/intelligenceRepository.ts';
import { aiBiRepository } from '../server/repositories/aiBiRepository.ts';
import {
  DEFAULT_MATCHING_CONFIG,
  MATCHING_ALGORITHM_VERSION,
  assessPropertyIntelligence,
  comparePropertiesDeterministically,
  matchCustomerToProperties,
  normalizeWeights,
} from '../server/services/intelligence/realEstateMatchingEngine.ts';
import { TenantContext, TenantDomainError } from '../server/services/tenant/types.ts';

type AssertFn = (condition: boolean, message: string) => void;

export async function runStage54RealEstateMatchingTests(assert: AssertFn): Promise<void> {
  console.log('\n--- TEST GROUP 29: Stage 5.4 Real-Estate Intelligence, Plot Matching & Groq Ask Assistant ---');
  resetRateLimitsForTests();
  const realNovaDbPathBefore = path.resolve(process.cwd(), 'nova_explorer.db');
  let novaBaselineBefore: { orgId: string; projCount: number; propCount: number; custCount: number } | null = null;
  if (fs.existsSync(realNovaDbPathBefore)) {
    const snapDb = new Database(realNovaDbPathBefore, { readonly: true });
    try {
      const novaOrg = snapDb
        .prepare(`SELECT id FROM saas_organizations WHERE slug = 'nova-life-space' OR LOWER(display_name) LIKE '%nova%' LIMIT 1`)
        .get() as any;
      if (novaOrg) {
        novaBaselineBefore = {
          orgId: novaOrg.id,
          projCount: (snapDb.prepare(`SELECT COUNT(*) AS c FROM projects WHERE organization_id = ?`).get(novaOrg.id) as any)?.c || 0,
          propCount: (snapDb.prepare(`SELECT COUNT(*) AS c FROM properties WHERE organization_id = ? AND COALESCE(is_archived,0)=0 AND COALESCE(is_superseded,0)=0`).get(novaOrg.id) as any)?.c || 0,
          custCount: (snapDb.prepare(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ?`).get(novaOrg.id) as any)?.c || 0,
        };
      }
    } finally {
      snapDb.close();
    }
  }

  // 1. Property Intelligence & Freshness Engine (recordUpdatedAt vs sourceImportTimestamp vs lastVerifiedInventoryAt)
  const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);
  const freshProp = assessPropertyIntelligence(
    {
      id: 'p_fresh',
      projectId: 'proj_1',
      projectName: 'Green Acres',
      projectLocation: 'OMR',
      projectCity: 'Chennai',
      propertyNumber: 'A-101',
      propertyType: 'PLOT',
      status: 'AVAILABLE',
      areaSqft: 1200,
      facing: 'East',
      price: 2400000,
      recordUpdatedAt: new Date(nowMs - 60 * 60 * 1000).toISOString(),
      lastVerifiedInventoryAt: new Date(nowMs - 4 * 60 * 60 * 1000).toISOString(),
    },
    DEFAULT_MATCHING_CONFIG,
    nowMs
  );
  assert(
    freshProp.confirmedAvailable === true &&
      freshProp.pricePerSqft === 2000 &&
      freshProp.freshness.tier === 'FRESH' &&
      freshProp.reliability.trustState === 'VERIFIED',
    'Fresh available property computes exact pricePerSqft, FRESH tier, and VERIFIED trust state'
  );

  // Recent DB update WITHOUT verified/import timestamp must NEVER be treated as FRESH!
  const unverifiedUpdateProp = assessPropertyIntelligence(
    {
      id: 'p_unverified_ts',
      projectId: 'proj_1',
      projectName: 'Green Acres',
      projectLocation: 'OMR',
      projectCity: 'Chennai',
      propertyNumber: 'A-102',
      propertyType: 'PLOT',
      status: 'AVAILABLE',
      areaSqft: 1500,
      facing: null,
      price: null,
      recordUpdatedAt: new Date(nowMs - 5 * 60 * 1000).toISOString(),
      sourceImportTimestamp: null,
      lastVerifiedInventoryAt: null,
    },
    DEFAULT_MATCHING_CONFIG,
    nowMs
  );
  assert(
    unverifiedUpdateProp.freshness.tier === 'UNKNOWN' &&
      unverifiedUpdateProp.reliability.missingAttributes.includes('price') &&
      unverifiedUpdateProp.reliability.missingAttributes.includes('facing'),
    'Recent DB update without verified/import timestamp is classified UNKNOWN freshness and flags missing attributes honestly'
  );

  const staleAndConflictProp = assessPropertyIntelligence(
    {
      id: 'p_conflict',
      projectId: 'proj_1',
      projectName: 'Green Acres',
      projectLocation: 'OMR',
      projectCity: 'Chennai',
      propertyNumber: 'A-103',
      propertyType: 'PLOT',
      status: 'AVAILABLE',
      areaSqft: 1200,
      facing: 'North',
      price: 2500000,
      sourceImportTimestamp: new Date(nowMs - 300 * 60 * 60 * 1000).toISOString(),
      hasActivePurchaseConflict: true,
    },
    DEFAULT_MATCHING_CONFIG,
    nowMs
  );
  assert(
    staleAndConflictProp.freshness.tier === 'STALE' &&
      staleAndConflictProp.confirmedAvailable === false &&
      staleAndConflictProp.reliability.conflicting === true,
    'Active purchase conflict blocks confirmedAvailable and old import timestamp is marked STALE'
  );

  // 2. Deterministic Matching: Hard Constraints, Unavailable Exclusions, Missing-Data Neutrality & Weight Normalization
  const normW = normalizeWeights({ budget: 60, area: 40, location: 0, facing: 0, propertyType: 0, otherPreferences: 0 });
  assert(
    Math.abs(normW.budget + normW.area - 100) < 0.01 && normW.budget === 60,
    'Matching weights normalize cleanly to 100%'
  );

  const matchResult1 = matchCustomerToProperties({
    customer: {
      customerId: 'cust_demo',
      customerName: 'Ananya',
      explicitPreferences: {
        preferredCities: ['Chennai'],
        preferredCategories: ['PLOT'],
        budgetMin: 2000000,
        budgetMax: 3000000,
        preferredAreaMinSqft: 1200,
        preferredAreaMaxSqft: 1800,
        preferredFacing: 'East',
      },
      historicalPurchases: [],
    },
    properties: [
      {
        id: 'p1',
        projectId: 'proj_1',
        projectName: 'Green Acres',
        projectLocation: 'OMR',
        projectCity: 'Chennai',
        propertyNumber: 'P-1',
        propertyType: 'PLOT',
        status: 'AVAILABLE',
        areaSqft: 1500,
        facing: 'East',
        price: 2700000,
        lastVerifiedInventoryAt: new Date(nowMs - 2 * 3600 * 1000).toISOString(),
      },
      {
        id: 'p2',
        projectId: 'proj_1',
        projectName: 'Green Acres',
        projectLocation: 'OMR',
        projectCity: 'Chennai',
        propertyNumber: 'P-2',
        propertyType: 'PLOT',
        status: 'AVAILABLE',
        areaSqft: 1250,
        facing: 'West',
        price: 2950000,
        lastVerifiedInventoryAt: new Date(nowMs - 2 * 3600 * 1000).toISOString(),
      },
      {
        id: 'p_missing',
        projectId: 'proj_1',
        projectName: 'Green Acres',
        projectLocation: 'OMR',
        projectCity: 'Chennai',
        propertyNumber: 'P-MISS',
        propertyType: 'PLOT',
        status: 'AVAILABLE',
        areaSqft: null,
        facing: null,
        price: null,
        lastVerifiedInventoryAt: new Date(nowMs - 2 * 3600 * 1000).toISOString(),
      },
      {
        id: 'p_sold',
        projectId: 'proj_1',
        projectName: 'Green Acres',
        projectLocation: 'OMR',
        projectCity: 'Chennai',
        propertyNumber: 'P-SOLD',
        propertyType: 'PLOT',
        status: 'SOLD',
        areaSqft: 1500,
        facing: 'East',
        price: 2500000,
      },
      {
        id: 'p_overbudget',
        projectId: 'proj_1',
        projectName: 'Green Acres',
        projectLocation: 'OMR',
        projectCity: 'Chennai',
        propertyNumber: 'P-HIGH',
        propertyType: 'PLOT',
        status: 'AVAILABLE',
        areaSqft: 1800,
        facing: 'East',
        price: 4500000,
      },
    ],
    overrides: { maxBudgetHard: 3200000 },
    nowMs,
  });

  const matchResult2 = matchCustomerToProperties({
    customer: {
      customerId: 'cust_demo',
      customerName: 'Ananya',
      explicitPreferences: {
        preferredCities: ['Chennai'],
        preferredCategories: ['PLOT'],
        budgetMin: 2000000,
        budgetMax: 3000000,
        preferredAreaMinSqft: 1200,
        preferredAreaMaxSqft: 1800,
        preferredFacing: 'East',
      },
      historicalPurchases: [],
    },
    properties: [
      {
        id: 'p1',
        projectId: 'proj_1',
        projectName: 'Green Acres',
        projectLocation: 'OMR',
        projectCity: 'Chennai',
        propertyNumber: 'P-1',
        propertyType: 'PLOT',
        status: 'AVAILABLE',
        areaSqft: 1500,
        facing: 'East',
        price: 2700000,
        lastVerifiedInventoryAt: new Date(nowMs - 2 * 3600 * 1000).toISOString(),
      },
      {
        id: 'p2',
        projectId: 'proj_1',
        projectName: 'Green Acres',
        projectLocation: 'OMR',
        projectCity: 'Chennai',
        propertyNumber: 'P-2',
        propertyType: 'PLOT',
        status: 'AVAILABLE',
        areaSqft: 1250,
        facing: 'West',
        price: 2950000,
        lastVerifiedInventoryAt: new Date(nowMs - 2 * 3600 * 1000).toISOString(),
      },
      {
        id: 'p_missing',
        projectId: 'proj_1',
        projectName: 'Green Acres',
        projectLocation: 'OMR',
        projectCity: 'Chennai',
        propertyNumber: 'P-MISS',
        propertyType: 'PLOT',
        status: 'AVAILABLE',
        areaSqft: null,
        facing: null,
        price: null,
        lastVerifiedInventoryAt: new Date(nowMs - 2 * 3600 * 1000).toISOString(),
      },
      {
        id: 'p_sold',
        projectId: 'proj_1',
        projectName: 'Green Acres',
        projectLocation: 'OMR',
        projectCity: 'Chennai',
        propertyNumber: 'P-SOLD',
        propertyType: 'PLOT',
        status: 'SOLD',
        areaSqft: 1500,
        facing: 'East',
        price: 2500000,
      },
      {
        id: 'p_overbudget',
        projectId: 'proj_1',
        projectName: 'Green Acres',
        projectLocation: 'OMR',
        projectCity: 'Chennai',
        propertyNumber: 'P-HIGH',
        propertyType: 'PLOT',
        status: 'AVAILABLE',
        areaSqft: 1800,
        facing: 'East',
        price: 4500000,
      },
    ],
    overrides: { maxBudgetHard: 3200000 },
    nowMs,
  });

  assert(
    matchResult1.algorithmVersion === MATCHING_ALGORITHM_VERSION &&
      JSON.stringify(matchResult1.matches.map(m => [m.property.propertyId, m.compatibilityScore])) ===
        JSON.stringify(matchResult2.matches.map(m => [m.property.propertyId, m.compatibilityScore])),
    'Deterministic matching engine produces identical repeatable scores and rankings'
  );
  assert(
    matchResult1.matches[0]?.property.propertyId === 'p1' &&
      matchResult1.matches[0]?.compatibilityScore === 100 &&
      matchResult1.matches.every(m => m.property.propertyId !== 'p_sold' && m.property.propertyId !== 'p_overbudget'),
    'Matching ranks exact fit #1 and excludes SOLD and hard-budget-violating properties'
  );
  const missingMatch = matchResult1.matches.find(m => m.property.propertyId === 'p_missing');
  const budgetDim = missingMatch?.dimensions.find(d => d.dimension === 'budget');
  assert(
    Boolean(missingMatch) &&
      budgetDim?.status === 'MISSING_PROPERTY_DATA' &&
      budgetDim?.score === 0 &&
      missingMatch!.compatibilityScore < matchResult1.matches[0]!.compatibilityScore &&
      !missingMatch!.matchedPreferences.some(p => p.toLowerCase().includes('budget')),
    'Missing property attributes are never treated as positive matches'
  );
  assert(
    matchResult1.rankingDisclaimer.toLowerCase().includes('not predict purchase probability'),
    'Matching result explicitly disclaims that compatibility score is not a purchase probability'
  );

  const cmp = comparePropertiesDeterministically({
    properties: [
      { id: 'p1', projectId: 'proj_1', projectName: 'Green Acres', projectLocation: 'OMR', projectCity: 'Chennai', propertyNumber: 'P-1', propertyType: 'PLOT', status: 'AVAILABLE', areaSqft: 1500, facing: 'East', price: 2700000 },
      { id: 'p2', projectId: 'proj_1', projectName: 'Green Acres', projectLocation: 'OMR', projectCity: 'Chennai', propertyNumber: 'P-2', propertyType: 'PLOT', status: 'AVAILABLE', areaSqft: 1200, facing: 'West', price: 2400000 },
    ],
    nowMs,
  });
  assert(
    cmp.comparedCount === 2 && cmp.items[0].pricePerSqft === 1800 && cmp.items[1].pricePerSqft === 2000,
    'Deterministic property comparison computes exact side-by-side pricePerSqft'
  );

  // 3. Full HTTP API Integration, Independent Authorization, Reproducible History, Cross-Tenant Isolation & Groq Ask Assistant
  const app = express();
  app.use(express.json());
  app.use('/api/saas', saasRouter);
  app.use('/api/crm/customers', customerRouter);
  app.use('/api/crm/intelligence', intelligenceRouter);
  app.use('/api/crm/ai-bi', aiBiRouter);

  const server = await new Promise<Server>(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    const suffix = crypto.randomBytes(4).toString('hex');
    const orgAData = (await (
      await fetch(`${base}/api/saas/onboarding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyName: `Stage54 Alpha Realty ${suffix}`,
          account: { displayName: 'Alpha Owner', email: `s54.a.${suffix}@alpha.test`, password: 'StrongPassword123!' },
        }),
      })
    ).json()) as any;
    const tokenA = orgAData.token as string;
    const orgAId = orgAData.organization.id as string;

    const orgBData = (await (
      await fetch(`${base}/api/saas/onboarding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyName: `Stage54 Beta Realty ${suffix}`,
          account: { displayName: 'Beta Owner', email: `s54.b.${suffix}@beta.test`, password: 'StrongPassword123!' },
        }),
      })
    ).json()) as any;
    const tokenB = orgBData.token as string;
    const orgBId = orgBData.organization.id as string;

    // Seed Org A project + 3 properties directly in test SQLite DB
    const db = getDb();
    const projAId = `proj_s54_${suffix}`;
    const propA1 = `prop_s54_1_${suffix}`;
    const propA2 = `prop_s54_2_${suffix}`;
    const propA3Sold = `prop_s54_3_${suffix}`;
    const propA4Missing = `prop_s54_4_${suffix}`;
    const nowIso = new Date().toISOString();

    db.prepare(
      `INSERT INTO projects (id, organization_id, slug, name, project_type, location, city, status, last_verified_at, created_at, updated_at)
       VALUES (?, ?, ?, 'Alpha Park', 'PLOT', 'OMR', 'Chennai', 'ACTIVE', ?, ?, ?)`
    ).run(projAId, orgAId, `alpha-park-${suffix}`, nowIso, nowIso, nowIso);

    const insertProp = db.prepare(
      `INSERT INTO properties (id, organization_id, project_id, property_type, property_number, status, facing, area_sqft, price, is_archived, is_superseded, last_verified_at, published_at, created_at, updated_at)
       VALUES (?, ?, ?, 'PLOT', ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`
    );
    insertProp.run(propA1, orgAId, projAId, 'Plot-101', 'AVAILABLE', 'East', 1500, 2700000, nowIso, nowIso, nowIso, nowIso);
    insertProp.run(propA2, orgAId, projAId, 'Plot-102', 'AVAILABLE', 'West', 1250, 2900000, nowIso, nowIso, nowIso, nowIso);
    insertProp.run(propA3Sold, orgAId, projAId, 'Plot-103', 'SOLD', 'East', 1500, 2500000, nowIso, nowIso, nowIso, nowIso);
    insertProp.run(propA4Missing, orgAId, projAId, 'Plot-104', 'AVAILABLE', null, 1100, 2200000, nowIso, nowIso, nowIso, nowIso);

    // Create Org A customer + preferences via API
    const custCreateRes = (await (
      await fetch(`${base}/api/crm/customers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
        body: JSON.stringify({ customerName: 'Ramesh Iyer', city: 'Chennai' }),
      })
    ).json()) as any;
    const custAId = custCreateRes.customer.id as string;

    const prefPut = await fetch(`${base}/api/crm/customers/${custAId}/preferences`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        preferredCities: ['Chennai'],
        preferredCategories: ['PLOT'],
        budgetMin: 2000000,
        budgetMax: 3000000,
        preferredAreaMinSqft: 1200,
        preferredAreaMaxSqft: 1800,
        preferredFacing: 'East',
      }),
    });
    assert(prefPut.status === 200, 'Org A customer preferences saved via API');

    // Run matching via API
    const runRes = await fetch(`${base}/api/crm/intelligence/matching/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerId: custAId, saveHistory: true }),
    });
    assert(runRes.status === 201, 'POST /matching/run returns 201 and saves reproducible snapshot');
    const runData = (await runRes.json()) as any;
    assert(
      runData.runId &&
        runData.result.matches[0]?.property.propertyId === propA1 &&
        runData.result.excluded.some((e: any) => e.propertyId === propA3Sold),
      'API matching ranks Plot-101 #1 and excludes SOLD Plot-103'
    );

    // Update org matching weights -> config_version bumps to 2, while historical run #1 keeps original weights_snapshot!
    const cfgPatch = await fetch(`${base}/api/crm/intelligence/matching/config`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        weights: { budget: 50, area: 20, location: 10, facing: 10, propertyType: 5, otherPreferences: 5 },
      }),
    });
    assert(cfgPatch.status === 200, 'PATCH /matching/config succeeds and increments configVersion');
    const cfgData = (await cfgPatch.json()) as any;
    assert(cfgData.config.configVersion === 2 && cfgData.config.weights.budget === 50, 'Matching config version incremented to 2');

    const histData = (await (
      await fetch(`${base}/api/crm/intelligence/matching/history?customerId=${encodeURIComponent(custAId)}`, {
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
      })
    ).json()) as any;
    const savedRun = (histData.runs || []).find((r: any) => r.id === runData.runId);
    assert(
      Boolean(savedRun) && savedRun.config_version === 1 && savedRun.weights_snapshot.budget === 30,
      'Reproducible matching history preserves original config_version=1 and weights_snapshot=30 after config update'
    );

    // Independent Customer & Property Permission Check
    const propOnlyCtx: TenantContext = Object.freeze({
      organizationId: orgAId,
      membershipId: crypto.randomUUID(),
      userId: crypto.randomUUID(),
      roleKeys: Object.freeze(['CUSTOM_PROP_ONLY']),
      permissions: Object.freeze(['org:read', 'properties:read']), // missing projects:read!
      membershipVersion: 1,
      requestId: crypto.randomUUID(),
      source: 'staff' as const,
    });
    let propOnlyBlocked = false;
    try {
      await intelligenceRepository.runCustomerPropertyMatching(propOnlyCtx, { customerId: custAId, saveHistory: false });
    } catch (err) {
      propOnlyBlocked = err instanceof TenantDomainError && err.statusCode === 403 && err.code === 'PERMISSION_DENIED';
    }
    assert(propOnlyBlocked, 'Independent authorization blocks matching when caller has properties:read but lacks projects:read');

    const custOnlyCtx: TenantContext = Object.freeze({
      organizationId: orgAId,
      membershipId: crypto.randomUUID(),
      userId: crypto.randomUUID(),
      roleKeys: Object.freeze(['CUSTOM_CUST_ONLY']),
      permissions: Object.freeze(['org:read', 'projects:read']), // missing properties:read!
      membershipVersion: 1,
      requestId: crypto.randomUUID(),
      source: 'staff' as const,
    });
    let custOnlyBlocked = false;
    try {
      await intelligenceRepository.runCustomerPropertyMatching(custOnlyCtx, { customerId: custAId, saveHistory: false });
    } catch (err) {
      custOnlyBlocked = err instanceof TenantDomainError && err.statusCode === 403 && err.code === 'PERMISSION_DENIED';
    }
    assert(custOnlyBlocked, 'Independent authorization blocks matching when caller has projects:read but lacks properties:read');

    // Cross-Tenant Isolation: Org B cannot match Org A customer, read Org A history, or compare Org A properties
    const crossMatch = await fetch(`${base}/api/crm/intelligence/matching/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerId: custAId }),
    });
    assert(crossMatch.status === 404, 'Org B cannot run matching against Org A customer');

    const crossHist = (await (
      await fetch(`${base}/api/crm/intelligence/matching/history`, {
        headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId },
      })
    ).json()) as any;
    assert(Array.isArray(crossHist.runs) && crossHist.runs.length === 0, 'Org B cannot see Org A matching history');

    const crossCompare = await fetch(`${base}/api/crm/intelligence/properties/compare`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ propertyIds: [propA1, propA2] }),
    });
    assert(crossCompare.status === 404, 'Org B cannot compare Org A properties');

    // 4. Ask Assistant: Natural-Language Real-Estate Queries, Contextual Follow-Up, Groq Synthesis & Fallback
    const askFilterRes = (await (
      await fetch(`${base}/api/crm/ai-bi/ask`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Show available plots below 30 lakh' }),
      })
    ).json()) as any;
    assert(
      askFilterRes.success === true &&
        askFilterRes.executedOperations.includes('real_estate_property_filter_query') &&
        askFilterRes.answer.includes('Plot-101') &&
        !askFilterRes.answer.includes('Plot-103'),
      'Ask Assistant answers "Show available plots below 30 lakh" deterministically and excludes SOLD Plot-103'
    );

    const askMissingFacingRes = (await (
      await fetch(`${base}/api/crm/ai-bi/ask`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Which plots have missing facing information?' }),
      })
    ).json()) as any;
    assert(
      askMissingFacingRes.success === true && askMissingFacingRes.answer.includes('Plot-104'),
      'Ask Assistant identifies properties with missing facing information honestly'
    );

    // Multi-turn customer match -> contextual follow-up ("Why is the first one better?")
    const askMatchTurn1 = (await (
      await fetch(`${base}/api/crm/ai-bi/ask`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question: 'Find the best available plots for this customer',
          context: { customerId: custAId },
        }),
      })
    ).json()) as any;
    assert(
      askMatchTurn1.success === true &&
        askMatchTurn1.executedOperations.includes('customer_property_matching_engine') &&
        askMatchTurn1.answer.includes('Plot-101'),
      'Ask Assistant runs tenant-scoped deterministic matching when customerId context is provided'
    );

    const askFollowUpTurn2 = (await (
      await fetch(`${base}/api/crm/ai-bi/ask`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question: 'Why is the first one better?',
          conversationId: askMatchTurn1.conversationId,
        }),
      })
    ).json()) as any;
    assert(
      askFollowUpTurn2.success === true &&
        askFollowUpTurn2.executedOperations.includes('contextual_property_comparison') &&
        askFollowUpTurn2.answer.includes('Plot-101') &&
        askFollowUpTurn2.answer.includes('Plot-102'),
      'Contextual follow-up "Why is the first one better?" resolves prior ranked properties and revalidates tenant access'
    );

    // Missing context follow-up asks for clarification instead of guessing
    const askNoCtxFollowUp = (await (
      await fetch(`${base}/api/crm/ai-bi/ask`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Why is the first one better?' }),
      })
    ).json()) as any;
    assert(
      askNoCtxFollowUp.answerType === 'INSUFFICIENT_DATA',
      'Follow-up question without prior result set asks for clarification instead of guessing'
    );

    // Groq synthesis + 429 rate-limit fallback via existing providerLayer (no second Groq client)
    const staffCtxA: TenantContext = Object.freeze({
      organizationId: orgAId,
      membershipId: crypto.randomUUID(),
      userId: crypto.randomUUID(),
      roleKeys: Object.freeze(['OWNER']),
      permissions: Object.freeze(['org:read', 'org:manage', 'projects:read', 'properties:read']),
      membershipVersion: 1,
      requestId: crypto.randomUUID(),
      source: 'staff' as const,
    });
    await aiBiRepository.updateAiSettings(staffCtxA, {
      providerType: 'groq',
      modelName: 'llama-3.3-70b-versatile',
      externalAiEnabled: true,
    });
    const prevGroqKey = process.env.GROQ_API_KEY;
    process.env.GROQ_API_KEY = 'test-groq-key-do-not-log';
    try {
      const mockedGroqOk = await aiBiRepository.askAndPersist(staffCtxA, {
        question: 'Show available plots below 30 lakh',
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              choices: [{ message: { content: 'Grounded Groq Summary: Plot-101 (₹27,00,000) and Plot-102 (₹29,00,000) are available below ₹30 lakh.' } }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )) as any,
      });
      assert(
        mockedGroqOk.result.providerUsed.includes('groq:') && mockedGroqOk.result.answer.includes('Plot-101'),
        'Groq provider layer synthesizes grounded explanation cleanly when enabled'
      );

      const mockedGroq429 = await aiBiRepository.askAndPersist(staffCtxA, {
        question: 'Show available plots below 30 lakh',
        fetchImpl: (async () => new Response('rate limited', { status: 429 })) as any,
      });
      assert(
        mockedGroq429.result.providerUsed === 'deterministic_engine' &&
          mockedGroq429.result.fallbackReason === 'PROVIDER_RATE_LIMITED' &&
          mockedGroq429.result.answer.includes('Plot-101'),
        'Groq 429 rate-limit degrades gracefully to deterministic verified answer'
      );
    } finally {
      if (prevGroqKey === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = prevGroqKey;
    }

    // 5. Real NOVA Local Inventory Validation (STRICTLY READ-ONLY — zero mutations to nova_explorer.db!)
    const realNovaDbPath = path.resolve(process.cwd(), 'nova_explorer.db');
    if (fs.existsSync(realNovaDbPath)) {
      const roDb = new Database(realNovaDbPath, { readonly: true });
      try {
        const novaOrg = roDb
          .prepare(`SELECT id, display_name FROM saas_organizations WHERE slug = 'nova-life-space' OR LOWER(display_name) LIKE '%nova%' LIMIT 1`)
          .get() as any;
        if (novaOrg) {
          const projCount = (roDb.prepare(`SELECT COUNT(*) AS c FROM projects WHERE organization_id = ?`).get(novaOrg.id) as any)?.c || 0;
          const propRows = roDb
            .prepare(
              `SELECT pr.id, pr.project_id, pr.property_number, pr.property_type, pr.status, pr.area_sqft, pr.facing, pr.price, pr.updated_at,
                      p.name AS project_name, p.location AS project_location, p.city AS project_city
               FROM properties pr
               JOIN projects p ON p.id = pr.project_id
               WHERE pr.organization_id = ? AND COALESCE(pr.is_archived, 0) = 0 AND COALESCE(pr.is_superseded, 0) = 0`
            )
            .all(novaOrg.id) as any[];
          const custCount = (roDb.prepare(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ?`).get(novaOrg.id) as any)?.c || 0;

          const assessedNova = propRows.map(r =>
            assessPropertyIntelligence({
              id: r.id,
              projectId: r.project_id,
              projectName: r.project_name || '',
              projectLocation: r.project_location || '',
              projectCity: r.project_city || '',
              propertyNumber: r.property_number || '',
              propertyType: r.property_type || 'PLOT',
              status: r.status,
              areaSqft: r.area_sqft !== null ? Number(r.area_sqft) : null,
              facing: r.facing || null,
              price: r.price !== null ? Number(r.price) : null,
              recordUpdatedAt: r.updated_at || null,
            })
          );
          assert(
            projCount === 12 &&
              assessedNova.length === 287 &&
              (novaBaselineBefore === null || custCount === novaBaselineBefore.custCount),
            `Real NOVA read-only inventory assessment verified (${projCount} projects, ${assessedNova.length} active properties, ${custCount} customers preserved with zero fabricated customers added)`
          );
        }
      } finally {
        roDb.close();
      }
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

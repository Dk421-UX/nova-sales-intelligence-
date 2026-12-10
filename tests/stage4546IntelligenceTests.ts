import express from 'express';
import { Server } from 'http';
import { getDb } from '../server/db/database.ts';
import { saasRouter } from '../server/routes/saasApi.ts';
import { customerRouter } from '../server/routes/customerApi.ts';
import { retentionRouter } from '../server/routes/retentionApi.ts';
import { intelligenceRouter } from '../server/routes/intelligenceApi.ts';

export async function runStage4546IntelligenceTests(assertFn: (cond: boolean, msg: string) => void) {
  console.log('\n[TEST GROUP 22] Stages 4.5 + 4.6 Universal Inventory Intelligence & Business Opportunity Engine');

  const app = express();
  app.use(express.json());
  app.use('/api/saas', saasRouter);
  app.use('/api/crm/customers', customerRouter);
  app.use('/api/crm/retention', retentionRouter);
  app.use('/api/crm/intelligence', intelligenceRouter);

  const server: Server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    const suffix = Date.now().toString(36);

    // Onboard Org A (real estate) and Org B (retail)
    const dataA = await (await fetch(`${base}/api/saas/onboarding`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        companyName: `Intel Realty ${suffix}`,
        businessCategory: 'real_estate',
        account: { displayName: 'Intel Owner A', email: `intel.a.${suffix}@realty.test`, password: 'StrongPassword123!' },
      }),
    })).json() as any;
    const tokenA = dataA.token as string;
    const orgAId = dataA.organization.id as string;

    const dataB = await (await fetch(`${base}/api/saas/onboarding`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        companyName: `Retail Intel ${suffix}`,
        businessCategory: 'retail',
        account: { displayName: 'Intel Owner B', email: `intel.b.${suffix}@retail.test`, password: 'StrongPassword123!' },
      }),
    })).json() as any;
    const tokenB = dataB.token as string;
    const orgBId = dataB.organization.id as string;

    // 1. Configurable industry labels
    const ovB = ((await (await fetch(`${base}/api/crm/intelligence/overview`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId },
    })).json()) as any).overview;
    assertFn(ovB.labels.projectLabel === 'Catalog' && ovB.labels.inventoryLabel === 'Product', 'Non-real-estate company receives industry-appropriate terminology');

    const lblPatch = await fetch(`${base}/api/crm/intelligence/labels`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectLabel: 'Collection', inventoryLabel: 'SKU', unitLabel: 'Piece' }),
    });
    assertFn(lblPatch.status === 200, 'Company can customize intelligence terminology labels');

    // 2. Seed two Org A projects & properties (one complete available, one incomplete missing price/area, one AVAILABLE with a purchase -> conflict)
    const db = getDb();
    const now = new Date().toISOString();
    const proj1 = `proj_bi1_${suffix}`;
    const proj2 = `proj_bi2_${suffix}`;
    const prop1 = `prop_bi1_${suffix}`;
    const prop2 = `prop_bi2_${suffix}`;
    const prop3 = `prop_bi3_${suffix}`;

    db.prepare(`INSERT INTO projects (id, organization_id, slug, name, project_type, location, city, status, current_version, is_published, last_verified_at, created_at, updated_at) VALUES (?, ?, ?, 'Emerald Enclave', 'PLOT', 'OMR', 'Chennai', 'ACTIVE', 1, 1, ?, ?, ?)`).run(proj1, orgAId, `emerald-${suffix}`, now, now, now);
    db.prepare(`INSERT INTO projects (id, organization_id, slug, name, project_type, location, city, status, current_version, is_published, last_verified_at, created_at, updated_at) VALUES (?, ?, ?, 'Sunrise Meadows', 'PLOT', 'ECR', 'Chennai', 'ACTIVE', 1, 1, ?, ?, ?)`).run(proj2, orgAId, `sunrise-${suffix}`, now, now, now);

    db.prepare(`INSERT INTO properties (id, organization_id, project_id, property_number, property_type, status, area_sqft, facing, price, is_archived, last_verified_at, published_at, created_at, updated_at) VALUES (?, ?, ?, 'A-01', 'PLOT', 'AVAILABLE', 1200, 'East', 3200000, 0, ?, ?, ?, ?)`).run(prop1, orgAId, proj1, now, now, now, now);
    db.prepare(`INSERT INTO properties (id, organization_id, project_id, property_number, property_type, status, area_sqft, facing, price, is_archived, last_verified_at, published_at, created_at, updated_at) VALUES (?, ?, ?, 'A-02', 'PLOT', 'AVAILABLE', NULL, NULL, NULL, 0, ?, ?, ?, ?)`).run(prop2, orgAId, proj1, now, now, now, now);
    db.prepare(`INSERT INTO properties (id, organization_id, project_id, property_number, property_type, status, area_sqft, facing, price, is_archived, last_verified_at, published_at, created_at, updated_at) VALUES (?, ?, ?, 'B-01', 'PLOT', 'AVAILABLE', 1500, 'North', 4100000, 0, ?, ?, ?, ?)`).run(prop3, orgAId, proj2, now, now, now, now);

    // Create customer & purchase on prop1 (still marked AVAILABLE -> creates INVENTORY_PURCHASE_CONFLICT + PREVIOUS_BUYER_NEW_PROJECT for proj2)
    const cust = ((await (await fetch(`${base}/api/crm/customers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerName: 'Raghavendra Prasad', city: 'Chennai', contacts: [{ contactType: 'PHONE', value: '9840222333', isPrimary: true }] }),
    })).json()) as any).customer;

    await fetch(`${base}/api/crm/customers/purchases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerId: cust.id, projectId: proj1, propertyId: prop1, projectNameRaw: 'Emerald Enclave', propertyNumberRaw: 'A-01', amount: 3200000 }),
    });

    // 3. Inventory Intelligence Overview & Explorer
    const ovA = ((await (await fetch(`${base}/api/crm/intelligence/overview`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    })).json()) as any).overview;
    assertFn(
      ovA.inventoryOverview.totalProjects === 2 &&
        ovA.inventoryOverview.totalInventory === 3 &&
        ovA.inventoryOverview.incompleteRecords === 1 &&
        ovA.inventoryOverview.conflictRecords === 1,
      'Inventory intelligence accurately detects projects, incomplete records, and status/purchase conflicts'
    );

    const invSearch = await (await fetch(`${base}/api/crm/intelligence/inventory?completeness=CONFLICT`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    })).json() as any;
    assertFn(invSearch.total === 1 && invSearch.items[0].property.id === prop1, 'Inventory Explorer filters conflicting property cleanly');

    // 4. Opportunity Discovery & Human Review
    const discRes = await fetch(`${base}/api/crm/intelligence/opportunities/discover`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    });
    assertFn(discRes.status === 200, 'Business opportunity discovery executes cleanly');
    const discData = await discRes.json() as any;
    assertFn(discData.summary.discoveredCount >= 3, 'Discovery identifies conflict, data gap, and past-buyer outreach opportunities');

    const oppList = ((await (await fetch(`${base}/api/crm/intelligence/opportunities`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    })).json()) as any).opportunities as any[];
    assertFn(oppList.some(o => o.opportunity_type === 'INVENTORY_PURCHASE_CONFLICT'), 'Conflict opportunity includes supporting evidence');
    assertFn(oppList.some(o => o.opportunity_type === 'PROJECT_INVENTORY_DATA_GAP'), 'Data gap opportunity detected for incomplete project');
    assertFn(oppList.some(o => o.opportunity_type === 'PREVIOUS_BUYER_NEW_PROJECT'), 'Previous buyer opportunity surfaced for second available project');

    const revRes = await fetch(`${base}/api/crm/intelligence/opportunities/${oppList[0].id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'ACTIONED', reviewNotes: 'Verified with sales register' }),
    });
    assertFn(revRes.status === 200, 'Opportunity review decision persists cleanly');

    // 5. Inventory Status Update + Immutable Status History
    const stRes = await fetch(`${base}/api/crm/intelligence/inventory/${prop1}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ newStatus: 'BOOKED', newPrice: 3250000, reason: 'Confirmed booking against verified purchase' }),
    });
    assertFn(stRes.status === 201, 'Inventory status update records immutable history entry');

    const detail = await (await fetch(`${base}/api/crm/intelligence/inventory/${prop1}`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    })).json() as any;
    assertFn(
      detail.item.property.status === 'BOOKED' && detail.history.length === 1 && detail.linkedCustomers.length === 1,
      'Inventory detail returns updated status, change history, and linked customer'
    );

    // 6. Strict Cross-Company Isolation
    const crossOv = await fetch(`${base}/api/crm/intelligence/overview`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgAId },
    });
    assertFn(crossOv.status === 403, 'Cross-company access to intelligence overview is rejected with 403');

    const crossOpp = await fetch(`${base}/api/crm/intelligence/opportunities`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgAId },
    });
    assertFn(crossOpp.status === 403, 'Cross-company access to business opportunities is rejected with 403');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

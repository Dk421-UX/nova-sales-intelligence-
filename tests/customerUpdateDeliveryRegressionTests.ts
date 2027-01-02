import crypto from 'crypto';
import { getDb } from '../server/db/database.ts';
import { runMigrations } from '../server/db/migrations.ts';
import { businessUpdateService } from '../server/services/connect/businessUpdateService.ts';
import { relationshipSpaceService } from '../server/services/relationship/relationshipSpaceService.ts';
import type { ScopeContext } from '../server/repositories/types.ts';

function staffContext(organizationId: string): ScopeContext {
  return {
    organizationId,
    userId: crypto.randomUUID(),
    membershipId: crypto.randomUUID(),
    membershipVersion: 1,
    requestId: crypto.randomUUID(),
    roleKeys: ['OWNER'],
    permissions: ['org:manage', 'projects:write'],
    source: 'staff',
  };
}

export async function runCustomerUpdateDeliveryRegressionTests() {
  runMigrations(getDb());
  const db = getDb();
  const now = new Date().toISOString();
  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const customerIds = Array.from({ length: 10 }, () => `delivery_${crypto.randomUUID().slice(0, 12)}`);
  const largeCustomerIds = Array.from({ length: 1000 }, () => `delivery_large_${crypto.randomUUID().slice(0, 12)}`);
  const customerB = `delivery_b_${crypto.randomUUID().slice(0, 12)}`;
  const ctxA = staffContext(orgA);
  const ctxB = staffContext(orgB);

  db.prepare('INSERT INTO saas_organizations (id,slug,display_name,status,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run(orgA, `delivery-a-${orgA.slice(0, 8)}`, 'Delivery Test A', 'ACTIVE', now, now);
  db.prepare('INSERT INTO saas_organizations (id,slug,display_name,status,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run(orgB, `delivery-b-${orgB.slice(0, 8)}`, 'Delivery Test B', 'ACTIVE', now, now);
  const insertCustomer = db.prepare(
    'INSERT INTO customers (id,organization_id,customer_name,city,customer_status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)'
  );
  for (const [idx, id] of customerIds.entries()) {
    insertCustomer.run(id, orgA, `Delivery Customer ${idx + 1}`, 'Chennai', 'ACTIVE', now, now);
  }
  for (const [idx, id] of largeCustomerIds.entries()) {
    insertCustomer.run(id, orgA, `Large Delivery Customer ${idx + 1}`, 'Chennai', 'ACTIVE', now, now);
  }
  insertCustomer.run(customerB, orgB, 'Other Tenant Customer', 'Chennai', 'ACTIVE', now, now);
  db.prepare('UPDATE customers SET city = ? WHERE organization_id = ? AND id IN (?, ?)')
    .run('Bengaluru', orgA, customerIds[0], customerIds[1]);
  const segmentId = `segment_${crypto.randomUUID().slice(0, 12)}`;
  db.prepare(
    'INSERT INTO customer_segments (id, organization_id, name, description, logic_operator, conditions, last_member_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(segmentId, orgA, 'Bengaluru Customers', 'Regression segment', 'AND', JSON.stringify([{ field: 'city', operator: 'eq', value: 'Bengaluru' }]), 2, now, now);

  const individual = await businessUpdateService.sendInstantUpdate(ctxA, {
    title: 'Individual delivery {{customer_name}}',
    message: 'Persistent customer update.',
    audienceRule: 'INDIVIDUAL',
    targetCustomerId: customerIds[0],
    channels: ['PERSONAL_SPACE'],
  });
  const individualDelivery = db.prepare(
    "SELECT customer_id, channel, delivery_status FROM business_update_deliveries WHERE update_id = ? AND channel = 'PERSONAL_SPACE'"
  ).get(individual.updateId) as any;
  if (individualDelivery?.customer_id !== customerIds[0] || individualDelivery.channel !== 'PERSONAL_SPACE') {
    throw new Error('Individual publish did not create the customer-specific Relationship Space association.');
  }

  const bulk = await businessUpdateService.sendInstantUpdate(ctxA, {
    title: 'Bulk delivery {{customer_name}}',
    message: 'Available without browser push permission.',
    audienceRule: 'SELECTED_CUSTOMERS',
    targetCustomerIds: customerIds,
    channels: ['PERSONAL_SPACE'],
  });
  if (bulk.materializationStatus !== 'QUEUED' || bulk.recipientsSelected !== customerIds.length) {
    throw new Error('Bulk publish did not preserve the queued materialization contract and recipient total.');
  }
  await businessUpdateService.processDueScheduledUpdates();

  const bulkCount = (db.prepare(
    "SELECT COUNT(DISTINCT customer_id) AS c FROM business_update_deliveries WHERE organization_id = ? AND update_id = ? AND channel = 'PERSONAL_SPACE'"
  ).get(orgA, bulk.updateId) as any).c;
  if (Number(bulkCount) !== customerIds.length) {
    throw new Error(`Expected ${customerIds.length} persistent customer associations, found ${bulkCount}.`);
  }

  const customerLink = await relationshipSpaceService.issueShortShareLink(ctxA, { customerId: customerIds[3] });
  const customerOverview = await relationshipSpaceService.resolvePublicSpaceByToken(customerLink.shortCode);
  const visibleIds = (customerOverview.dashboard?.updates || []).map((item: any) => item.id);
  if (!visibleIds.includes(bulk.updateId)) {
    throw new Error('Bulk update association exists but is not visible in the customer Relationship Space DTO.');
  }
  if (visibleIds.includes(individual.updateId)) {
    throw new Error('Customer-specific update was exposed to a different customer in the same organization.');
  }

  const bulkPushRows = db.prepare(
    "SELECT COUNT(*) AS c FROM business_update_deliveries WHERE organization_id = ? AND update_id = ? AND channel = 'WEB_PUSH'"
  ).get(orgA, bulk.updateId) as any;
  if (Number(bulkPushRows?.c || 0) !== 0) {
    throw new Error('A Personal Space-only regression publish unexpectedly created push delivery rows.');
  }

  const segmentBulk = await businessUpdateService.sendInstantUpdate(ctxA, {
    title: 'Segment delivery {{customer_name}}',
    message: 'Saved segment update.',
    audienceRule: 'SEGMENT',
    targetSegmentId: segmentId,
    channels: ['PERSONAL_SPACE'],
  });
  if (segmentBulk.recipientsSelected !== 2 || segmentBulk.materializationStatus !== 'QUEUED') {
    throw new Error(`Saved segment publish resolved the wrong audience (${segmentBulk.recipientsSelected}/2).`);
  }
  await businessUpdateService.processDueScheduledUpdates();
  const segmentCount = (db.prepare(
    "SELECT COUNT(DISTINCT customer_id) AS c FROM business_update_deliveries WHERE organization_id = ? AND update_id = ? AND channel = 'PERSONAL_SPACE'"
  ).get(orgA, segmentBulk.updateId) as any).c;
  if (Number(segmentCount) !== 2) {
    throw new Error(`Expected 2 saved-segment Personal Space associations, found ${segmentCount}.`);
  }

  // Large-audience worker recovery simulation: process one bounded batch, expire its
  // lease as if the worker crashed, then resume until every intended recipient exists.
  const largeBulk = await businessUpdateService.sendInstantUpdate(ctxA, {
    title: 'Large bulk delivery {{customer_name}}',
    message: 'Durable large-audience update.',
    audienceRule: 'SELECTED_CUSTOMERS',
    targetCustomerIds: largeCustomerIds,
    channels: ['PERSONAL_SPACE'],
    batchSize: 100,
  });
  if (largeBulk.recipientsSelected !== largeCustomerIds.length || largeBulk.materializationStatus !== 'QUEUED') {
    throw new Error(`Large bulk publish did not preserve the selected audience (${largeBulk.recipientsSelected}/${largeCustomerIds.length}).`);
  }

  await businessUpdateService.processDueScheduledUpdates(10, new Date().toISOString(), 300, 100, 1);
  db.prepare('UPDATE business_updates SET scheduled_claimed_at = ? WHERE organization_id = ? AND id = ?')
    .run(new Date(Date.now() - 301_000).toISOString(), orgA, largeBulk.updateId);

  let largeStatus = '';
  for (let attempt = 0; attempt < 20; attempt++) {
    const state = db.prepare(
      'SELECT materialization_status FROM business_updates WHERE organization_id = ? AND id = ?'
    ).get(orgA, largeBulk.updateId) as { materialization_status?: string } | undefined;
    largeStatus = String(state?.materialization_status || '');
    if (largeStatus === 'COMPLETED' || largeStatus === 'PARTIALLY_COMPLETED') break;
    db.prepare('UPDATE business_updates SET scheduled_claimed_at = ? WHERE organization_id = ? AND id = ?')
      .run(new Date(Date.now() - 301_000).toISOString(), orgA, largeBulk.updateId);
    await businessUpdateService.processDueScheduledUpdates(10, new Date().toISOString(), 300, 100, 5);
  }
  if (largeStatus !== 'COMPLETED') {
    throw new Error(`Large bulk worker recovery did not finish: ${largeStatus || 'unknown status'}.`);
  }

  const largeBulkCount = (db.prepare(
    "SELECT COUNT(DISTINCT customer_id) AS c FROM business_update_deliveries WHERE organization_id = ? AND update_id = ? AND channel = 'PERSONAL_SPACE'"
  ).get(orgA, largeBulk.updateId) as any).c;
  if (Number(largeBulkCount) !== largeCustomerIds.length) {
    throw new Error(`Expected ${largeCustomerIds.length} large-audience associations, found ${largeBulkCount}.`);
  }
  const duplicateRows = db.prepare(
    "SELECT customer_id, COUNT(*) AS c FROM business_update_deliveries WHERE organization_id = ? AND update_id = ? AND channel = 'PERSONAL_SPACE' GROUP BY customer_id HAVING COUNT(*) > 1"
  ).all(orgA, largeBulk.updateId) as any[];
  if (duplicateRows.length > 0) {
    throw new Error('Large-audience retries created duplicate Personal Space delivery rows.');
  }

  // A completed retry is idempotent and must not create a second visible update.
  await businessUpdateService.materializeUpdateBatch(ctxA, largeBulk.updateId, 100);
  const largeBulkCountAfterRetry = (db.prepare(
    "SELECT COUNT(*) AS c FROM business_update_deliveries WHERE organization_id = ? AND update_id = ? AND channel = 'PERSONAL_SPACE'"
  ).get(orgA, largeBulk.updateId) as any).c;
  if (Number(largeBulkCountAfterRetry) !== largeCustomerIds.length) {
    throw new Error('Retrying a completed large update changed its visible Personal Space row count.');
  }

  const otherTenantLink = await relationshipSpaceService.issueShortShareLink(ctxB, { customerId: customerB });
  const otherTenantOverview = await relationshipSpaceService.resolvePublicSpaceByToken(otherTenantLink.shortCode);
  if ((otherTenantOverview.dashboard?.updates || []).some((item: any) => item.id === bulk.updateId)) {
    throw new Error('Customer update crossed the organization boundary.');
  }

  console.log(`PASS customer update delivery regression: individual, ${customerIds.length}-customer bulk, 2-customer saved segment, ${largeCustomerIds.length}-customer recovery, no-push persistence, idempotency, Relationship Space visibility, same-tenant isolation, and tenant isolation`);
}

if (process.argv[1]?.endsWith('customerUpdateDeliveryRegressionTests.ts')) {
  runCustomerUpdateDeliveryRegressionTests().catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}

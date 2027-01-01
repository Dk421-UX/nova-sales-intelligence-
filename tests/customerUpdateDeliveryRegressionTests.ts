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
  insertCustomer.run(customerB, orgB, 'Other Tenant Customer', 'Chennai', 'ACTIVE', now, now);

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

  const otherTenantLink = await relationshipSpaceService.issueShortShareLink(ctxB, { customerId: customerB });
  const otherTenantOverview = await relationshipSpaceService.resolvePublicSpaceByToken(otherTenantLink.shortCode);
  if ((otherTenantOverview.dashboard?.updates || []).some((item: any) => item.id === bulk.updateId)) {
    throw new Error('Customer update crossed the organization boundary.');
  }

  console.log(`PASS customer update delivery regression: individual, ${customerIds.length}-customer bulk, no-push persistence, Relationship Space visibility, and tenant isolation`);
}

if (process.argv[1]?.endsWith('customerUpdateDeliveryRegressionTests.ts')) {
  runCustomerUpdateDeliveryRegressionTests().catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}

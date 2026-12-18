/**
 * TEST GROUP 50: Customer 360 Redesign, Safe Customer Deletion & One-Click Bulk Relationship URL Distribution
 * End-to-End Journeys 1-6 (zero real messages sent; synthetic test tenants & records only).
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDb } from '../server/db/database.ts';
import { runMigrations } from '../server/db/migrations.ts';
import { customerRepository } from '../server/repositories/customerRepository.ts';
import { ScopeContext } from '../server/repositories/types.ts';
import { communicationOrchestrator } from '../server/services/communications/communicationOrchestrator.ts';
import { universalCommEngine } from '../server/services/communications/universalCommEngine.ts';
import { relationshipSpaceService } from '../server/services/relationship/relationshipSpaceService.ts';

function makeStaffCtx(
  orgId: string,
  userId: string,
  roleKeys: string[] = ['OWNER'],
  permissions: string[] = ['org:read', 'org:manage', 'properties:read', 'properties:write', 'projects:read', 'projects:write']
): ScopeContext {
  return {
    source: 'staff',
    organizationId: orgId,
    userId,
    membershipId: crypto.randomUUID(),
    roleKeys,
    permissions,
    membershipVersion: 1,
    requestId: `req_${crypto.randomBytes(4).toString('hex')}`,
  };
}

export async function runCustomer360AndBulkUrlTests(assert: (condition: boolean, label: string) => void) {
  console.log('\n--- TEST GROUP 50: Customer 360, Safe Delete & One-Click Bulk URL Distribution (Journeys 1-6) ---');
  const db = getDb();
  const now = new Date().toISOString();

  const orgA = `11111111-1111-4111-8111-${crypto.randomBytes(6).toString('hex')}`;
  const orgB = `22222222-2222-4222-8222-${crypto.randomBytes(6).toString('hex')}`;
  const adminA = crypto.randomUUID();
  const salesA = crypto.randomUUID();
  const adminB = crypto.randomUUID();

  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`).run(
    orgA,
    `j50-a-${crypto.randomBytes(3).toString('hex')}`,
    'Horizon Properties',
    now,
    now
  );
  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`).run(
    orgB,
    `j50-b-${crypto.randomBytes(3).toString('hex')}`,
    'Crest Realty',
    now,
    now
  );

  const ctxAdminA = makeStaffCtx(orgA, adminA, ['OWNER']);
  const ctxSalesA = makeStaffCtx(orgA, salesA, ['SALES'], ['org:read', 'properties:read', 'properties:write']);
  const ctxAdminB = makeStaffCtx(orgB, adminB, ['OWNER']);

  // =========================================================================
  // JOURNEY 1: Customer 360 — Profile, Edit, Contact Edit, Purchases, Timeline, Space
  // =========================================================================
  const created1 = await customerRepository.createCustomer(ctxAdminA, {
    customerName: 'Pranav Menon',
    externalCustomerCode: 'CUST-J1-001',
    city: 'Chennai',
    contacts: [
      { contactType: 'PHONE', value: '+919840112233', isPrimary: true },
      { contactType: 'EMAIL', value: 'pranav.menon@example.test', isPrimary: false },
    ],
  });
  const cust1Id = created1.customer.id;

  await customerRepository.updateCustomer(ctxAdminA, cust1Id, {
    city: 'Bengaluru',
    notes: 'Interested in corner plots near Whitefield',
  });
  const phoneContactId = created1.contacts[0].id;
  const updatedContact = await customerRepository.updateContact(ctxAdminA, cust1Id, phoneContactId, {
    verificationStatus: 'VERIFIED',
  }) as any;
  assert(updatedContact?.verification_status === 'VERIFIED', 'Journey 1: Contact verification status updated inline');

  await customerRepository.createPurchase(ctxAdminA, {
    customerId: cust1Id,
    projectNameRaw: 'Horizon Greens',
    propertyNumberRaw: 'Plot 14',
    amount: 4200000,
    purchaseDate: '2026-06-15',
    transactionStatus: 'BOOKED',
  });

  const space1 = await relationshipSpaceService.issueShortShareLink(ctxAdminA, { customerId: cust1Id, rotateIfExists: false });
  const profile1 = (await customerRepository.getCustomer360(ctxAdminA, cust1Id)) as any;
  assert(profile1?.customer?.city === 'Bengaluru', 'Journey 1: Customer 360 reflects edited profile details');
  assert((profile1?.purchases || []).length === 1, 'Journey 1: Customer 360 reflects recorded purchase');
  assert(Boolean(profile1?.relationshipSpace?.id === space1.space.id), 'Journey 1: Customer 360 includes Relationship Space metadata');
  assert(
    (profile1?.activities || []).some((a: any) => a.activity_type === 'CUSTOMER_PROFILE_UPDATED'),
    'Journey 1: Profile edits recorded in customer timeline activities'
  );

  // =========================================================================
  // JOURNEY 2: Safe Delete Customer (Soft Delete, Retention Guard, Recovery, Permanent Delete)
  // =========================================================================
  // 2a. Confirmation name mismatch rejected
  let mismatchRejected = false;
  try {
    await customerRepository.softDeleteCustomer(ctxAdminA, cust1Id, { confirmName: 'Wrong Name' });
  } catch (err: any) {
    mismatchRejected = err?.code === 'CONFIRMATION_NAME_MISMATCH';
  }
  assert(mismatchRejected, 'Journey 2: Delete requires exact customer name confirmation');

  // 2b. Legal/financial retention blocks permanent deletion when purchases exist
  const impact1 = await customerRepository.getDeletionImpact(ctxAdminA, cust1Id);
  assert(impact1.dependencies.purchasesCount === 1, 'Journey 2: Deletion impact reports dependent purchase count');
  assert(impact1.permanentDeleteAllowed === false, 'Journey 2: Permanent deletion blocked when financial/purchase records exist');
  let retentionBlocked = false;
  try {
    await customerRepository.permanentlyDeleteCustomer(ctxAdminA, cust1Id, { confirmName: 'Pranav Menon' });
  } catch (err: any) {
    retentionBlocked = err?.code === 'LEGAL_RETENTION_BLOCKED';
  }
  assert(retentionBlocked, 'Journey 2: Permanent deletion refuses to silently delete financial records');

  // 2c. Soft delete revokes Relationship Space, excludes from active directory & campaigns, records audit log
  const softDel = await customerRepository.softDeleteCustomer(ctxAdminA, cust1Id, {
    confirmName: 'Pranav Menon',
    reason: 'Duplicate test customer cleanup',
  });
  assert(softDel.deleted && softDel.mode === 'SOFT_DELETE' && softDel.relationshipSpaceRevoked, 'Journey 2: Soft delete succeeded & revoked Relationship Space');

  const activeListAfterDel = await customerRepository.listCustomers(ctxAdminA, {});
  assert(!activeListAfterDel.some((c: any) => c.id === cust1Id), 'Journey 2: Soft-deleted customer excluded from normal active CRM directory');

  const deletedListAfterDel = await customerRepository.listCustomers(ctxAdminA, { status: 'DELETED' });
  assert(deletedListAfterDel.some((c: any) => c.id === cust1Id), 'Journey 2: Soft-deleted customer visible in DELETED recovery filter');

  const spaceAfterDel = db
    .prepare(`SELECT status FROM customer_relationship_spaces WHERE organization_id = ? AND customer_id = ?`)
    .get(orgA, cust1Id) as any;
  assert(spaceAfterDel?.status === 'REVOKED', 'Journey 2: Relationship Space access revoked upon soft delete');

  const commOnDeleted = await universalCommEngine.enqueueMessage(ctxAdminA, {
    customerId: cust1Id,
    channel: 'EMAIL',
    messageCategory: 'CAMPAIGN',
    recipientAddress: 'pranav.menon@example.test',
    subject: 'Should be blocked',
    bodyText: 'Must never send to deleted customer',
  });
  assert(commOnDeleted.suppressed === true, 'Journey 2: Soft-deleted customer blocked from outbound communication engine');

  const previewDeleted = await communicationOrchestrator.validateAndPreviewDistribution(ctxAdminA, {
    channel: 'WHATSAPP_MESSENGER',
    bodyTemplate: 'Hello {{customer_name}} {{relationship_space_url}}',
    customerIds: [cust1Id],
    publicBaseUrlOverride: 'https://portal.example.test',
  });
  assert(
    previewDeleted.eligibleCount === 0 && previewDeleted.exclusionSummary.deletedOrUnavailable === 1,
    'Journey 2: Bulk distribution explicitly excludes soft-deleted customer'
  );

  const auditSoftRow = db
    .prepare(`SELECT action FROM audit_logs WHERE entity_id = ? AND action = 'DELETE_CUSTOMER_SOFT' LIMIT 1`)
    .get(cust1Id) as any;
  assert(auditSoftRow?.action === 'DELETE_CUSTOMER_SOFT', 'Journey 2: Soft delete recorded in immutable audit history');

  // 2d. Authorized restore works & logs RESTORE_CUSTOMER
  const restored = await customerRepository.restoreDeletedCustomer(ctxAdminA, cust1Id) as any;
  assert(restored?.customer_status === 'ACTIVE' && restored?.deleted_at === null, 'Journey 2: Authorized admin restored soft-deleted customer');
  const auditRestoreRow = db
    .prepare(`SELECT action FROM audit_logs WHERE entity_id = ? AND action = 'RESTORE_CUSTOMER' LIMIT 1`)
    .get(cust1Id) as any;
  assert(auditRestoreRow?.action === 'RESTORE_CUSTOMER', 'Journey 2: Restore event recorded in audit history');

  // 2e. Permanent delete on customer with zero financial records: blocked for non-admin, allowed for OWNER/ADMIN
  const disposable = await customerRepository.createCustomer(ctxAdminA, {
    customerName: 'Temp Lead',
    contacts: [{ contactType: 'PHONE', value: '+919840999888', isPrimary: true }],
  });
  let nonAdminBlocked = false;
  try {
    await customerRepository.permanentlyDeleteCustomer(ctxSalesA, disposable.customer.id, { confirmName: 'Temp Lead' });
  } catch (err: any) {
    nonAdminBlocked = err?.code === 'ADMIN_REQUIRED';
  }
  assert(nonAdminBlocked, 'Journey 2: Non-admin SALES role blocked from permanent deletion');

  const permDel = await customerRepository.permanentlyDeleteCustomer(ctxAdminA, disposable.customer.id, {
    confirmName: 'Temp Lead',
    reason: 'Verified test lead removal',
  });
  assert(permDel.deleted && permDel.mode === 'PERMANENT_DELETE', 'Journey 2: Authorized OWNER permanently deleted zero-purchase lead');
  const permAudit = db
    .prepare(`SELECT action FROM audit_logs WHERE entity_id = ? AND action = 'DELETE_CUSTOMER_PERMANENT' LIMIT 1`)
    .get(disposable.customer.id) as any;
  assert(permAudit?.action === 'DELETE_CUSTOMER_PERMANENT', 'Journey 2: Permanent deletion preserved immutable audit record');

  // =========================================================================
  // JOURNEY 3: Individual URL Distribution (Reuse Permanent URL, Open != Sent, Confirm Sent)
  // =========================================================================
  const indCust = await customerRepository.createCustomer(ctxAdminA, {
    customerName: 'Ananya Krishnan',
    city: 'Chennai',
    contacts: [{ contactType: 'PHONE', value: '+919840223344', isPrimary: true }],
  });
  const indId = indCust.customer.id;
  const linkA = await relationshipSpaceService.issueShortShareLink(ctxAdminA, { customerId: indId, rotateIfExists: false });
  const linkB = await relationshipSpaceService.issueShortShareLink(ctxAdminA, { customerId: indId, rotateIfExists: false });
  assert(linkA.shortRelationshipPath === linkB.shortRelationshipPath, 'Journey 3: Existing permanent URL reused without regenerating token');

  const indBatch = await communicationOrchestrator.createDistributionBatch(ctxAdminA, {
    name: 'Individual WhatsApp Link Share',
    channel: 'WHATSAPP_MESSENGER',
    bodyTemplate: 'Hello {{customer_name}}, your personal link: {{relationship_space_url}}',
    customerIds: [indId],
    publicBaseUrlOverride: 'https://portal.example.test',
  });
  const indItem = indBatch.items[0];
  assert(
    Boolean(indItem.composerUrl?.startsWith('https://wa.me/919840223344?text=')) &&
      indItem.renderedBody.includes(`https://portal.example.test${linkA.shortRelationshipPath}`),
    'Journey 3: WhatsApp composer targets exact recipient phone with personalized permanent URL'
  );
  const openedInd = await communicationOrchestrator.recordManualItemAction(ctxAdminA, indItem.id, 'OPEN_COMPOSER');
  assert(openedInd.status === 'MANUAL_COMPOSER_OPENED', 'Journey 3: Opening WhatsApp marks MANUAL_COMPOSER_OPENED (not SENT/DELIVERED)');
  const confirmedInd = await communicationOrchestrator.recordManualItemAction(ctxAdminA, indItem.id, 'CONFIRM_SENT');
  assert(confirmedInd.status === 'MANUALLY_CONFIRMED_SENT', 'Journey 3: Explicit confirm marks MANUALLY_CONFIRMED_SENT');

  // =========================================================================
  // JOURNEY 4: Bulk URL Distribution (20 Synthetic Customers + Exclusions + Duplicate Contact Warning)
  // =========================================================================
  const bulkIds: string[] = [];
  const expectedPathByCustomer = new Map<string, string>();
  for (let i = 1; i <= 20; i++) {
    const num = String(i).padStart(2, '0');
    const c = await customerRepository.createCustomer(ctxAdminA, {
      customerName: `Synthetic Customer ${num}`,
      city: 'Chennai',
      contacts: [{ contactType: 'PHONE', value: `+9198410000${num}`, isPrimary: true }],
    });
    bulkIds.push(c.customer.id);
    const sp = await relationshipSpaceService.issueShortShareLink(ctxAdminA, { customerId: c.customer.id, rotateIfExists: false });
    expectedPathByCustomer.set(c.customer.id, sp.shortRelationshipPath);
  }

  // Add edge-case recipients: missing phone, opted-out, revoked space, duplicate phone
  const missingPhoneCust = await customerRepository.createCustomer(ctxAdminA, { customerName: 'No Phone Lead', city: 'Chennai' });
  const optedOutCust = await customerRepository.createCustomer(ctxAdminA, {
    customerName: 'Opted Out Lead',
    contacts: [{ contactType: 'PHONE', value: '+919841009901', isPrimary: true }],
  });
  db.prepare(
    `INSERT INTO customer_comm_consents (id, organization_id, customer_id, channel_type, consent_status, consent_source, created_at, updated_at)
     VALUES (?, ?, ?, 'WHATSAPP', 'OPTED_OUT', 'TEST', ?, ?)`
  ).run(`cns_${crypto.randomBytes(4).toString('hex')}`, orgA, optedOutCust.customer.id, now, now);

  const revokedCust = await customerRepository.createCustomer(ctxAdminA, {
    customerName: 'Revoked Space Lead',
    contacts: [{ contactType: 'PHONE', value: '+919841009902', isPrimary: true }],
  });
  await relationshipSpaceService.issueShortShareLink(ctxAdminA, { customerId: revokedCust.customer.id, rotateIfExists: false });
  await relationshipSpaceService.revokeToken(ctxAdminA, revokedCust.customer.id, 'Revoked for J4 test');

  const dupPhoneCust = await customerRepository.createCustomer(ctxAdminA, {
    customerName: 'Shared Phone Spouse',
    contacts: [{ contactType: 'PHONE', value: '+919841000001', isPrimary: true }],
  });

  const allSelectedIds = [...bulkIds, missingPhoneCust.customer.id, optedOutCust.customer.id, revokedCust.customer.id, dupPhoneCust.customer.id];
  const bulkPreview = await communicationOrchestrator.validateAndPreviewDistribution(ctxAdminA, {
    channel: 'WHATSAPP_MESSENGER',
    bodyTemplate: 'Hello {{customer_name}},\nYour link: {{relationship_space_url}}',
    customerIds: allSelectedIds,
    publicBaseUrlOverride: 'https://portal.example.test',
  });

  assert(bulkPreview.totalRequested === 24, 'Journey 4: Distribution review evaluates all 24 selected customers');
  assert(bulkPreview.eligibleCount === 21 && bulkPreview.excludedCount === 3, 'Journey 4: Correctly identifies 21 eligible and 3 excluded recipients');
  assert(
    bulkPreview.exclusionSummary.missingContact === 1 &&
      bulkPreview.exclusionSummary.missingConsent === 1 &&
      bulkPreview.exclusionSummary.revokedOrUnavailableSpace === 1,
    'Journey 4: Exclusion summary categorizes missing phone, opt-out consent, and revoked space accurately'
  );
  assert(
    bulkPreview.duplicateRecipientWarnings.length === 1 &&
      bulkPreview.duplicateRecipientWarnings[0].recipientAddress === '+919841000001',
    'Journey 4: Duplicate recipient phone warning flagged clearly'
  );

  // Verify 1:1 URL isolation across all 20 synthetic customers
  const uniqueUrls = new Set<string>();
  let allUrlsMatchedExactOwner = true;
  for (const cid of bulkIds) {
    const rec = bulkPreview.recipients.find(r => r.customerId === cid);
    const expectedUrl = `https://portal.example.test${expectedPathByCustomer.get(cid)}`;
    if (!rec || !rec.eligible || rec.relationshipSpaceUrl !== expectedUrl || !rec.renderedBody.includes(expectedUrl)) {
      allUrlsMatchedExactOwner = false;
      break;
    }
    uniqueUrls.add(rec.relationshipSpaceUrl);
  }
  assert(allUrlsMatchedExactOwner && uniqueUrls.size === 20, 'Journey 4: All 20 customers received their own unique permanent Relationship URL (zero cross-customer leakage)');

  // Verify listCustomerIds filtered selection works
  const filteredIdsRes = await customerRepository.listCustomerIds(ctxAdminA, { q: 'Synthetic Customer' });
  assert(filteredIdsRes.ids.length === 20, 'Journey 4: Select-all-filtered API resolves all 20 matching synthetic customer IDs');

  // =========================================================================
  // JOURNEY 5: Assisted Sending (Open -> Confirm -> Skip -> Pause -> Resume -> Complete, No Ambiguous Counts)
  // =========================================================================
  const assistedIds = bulkIds.slice(0, 3);
  const assistedBatchRes = await communicationOrchestrator.createDistributionBatch(ctxAdminA, {
    name: 'Assisted WhatsApp Wave 1',
    channel: 'WHATSAPP_MESSENGER',
    bodyTemplate: 'Hello {{customer_name}}, link: {{relationship_space_url}}',
    customerIds: assistedIds,
    publicBaseUrlOverride: 'https://portal.example.test',
  });
  const batchId = assistedBatchRes.batch.id;
  const [it1, it2, it3] = assistedBatchRes.items;

  await communicationOrchestrator.recordManualItemAction(ctxAdminA, it1.id, 'OPEN_COMPOSER');
  await communicationOrchestrator.recordManualItemAction(ctxAdminA, it1.id, 'CONFIRM_SENT');
  const skipped2 = await communicationOrchestrator.recordManualItemAction(ctxAdminA, it2.id, 'SKIP');
  assert(skipped2.status === 'SKIPPED' && Boolean(skipped2.skippedAt), 'Journey 5: Recipient skipped cleanly with SKIPPED status & timestamp');

  const pausedBatch = await communicationOrchestrator.pauseBatch(ctxAdminA, batchId);
  assert(pausedBatch.status === 'PAUSED' && Boolean(pausedBatch.pausedAt), 'Journey 5: Assisted batch paused cleanly');

  const resumedBatch = await communicationOrchestrator.resumeBatch(ctxAdminA, batchId);
  assert(resumedBatch.status === 'IN_PROGRESS' && resumedBatch.pausedAt === null, 'Journey 5: Assisted batch resumed cleanly');
  assert(
    resumedBatch.metrics.manuallyConfirmed === 1 && resumedBatch.metrics.skipped === 1 && resumedBatch.metrics.remaining === 1,
    'Journey 5: Resume preserves processed & skipped counts without duplicating recipients'
  );

  await communicationOrchestrator.recordManualItemAction(ctxAdminA, it3.id, 'OPEN_COMPOSER');
  await communicationOrchestrator.recordManualItemAction(ctxAdminA, it3.id, 'CONFIRM_SENT');
  const finalBatch = await communicationOrchestrator.getBatchDetail(ctxAdminA, batchId);
  assert(
    finalBatch?.batch.status === 'COMPLETED' &&
      finalBatch.batch.metrics.totalRecipients === 3 &&
      finalBatch.batch.metrics.manuallyConfirmed === 2 &&
      finalBatch.batch.metrics.skipped === 1 &&
      finalBatch.batch.metrics.delivered === 0,
    'Journey 5: Final batch metrics accurately distinguish manuallyConfirmed (2), skipped (1), and delivered (0)'
  );

  // =========================================================================
  // JOURNEY 6: Security & Multi-Tenant Isolation + Migration 043/0038 Integrity
  // =========================================================================
  let crossTenantDeleteBlocked = false;
  try {
    await customerRepository.softDeleteCustomer(ctxAdminB, indId, { confirmName: 'Ananya Krishnan' });
  } catch (err: any) {
    crossTenantDeleteBlocked = err?.statusCode === 404;
  }
  assert(crossTenantDeleteBlocked, 'Journey 6: Cross-tenant customer deletion from Org B targeting Org A blocked');

  const crossTenantBatch = await communicationOrchestrator.getBatchDetail(ctxAdminB, batchId);
  assert(crossTenantBatch === null, 'Journey 6: Cross-tenant batch read from Org B returns null');

  let crossTenantActionBlocked = false;
  try {
    await communicationOrchestrator.recordManualItemAction(ctxAdminB, it1.id, 'SKIP');
  } catch (err: any) {
    crossTenantActionBlocked = err?.statusCode === 404;
  }
  assert(crossTenantActionBlocked, 'Journey 6: Cross-tenant manual distribution action blocked');

  // Verify Migration 043 idempotency & PostgreSQL 0038 SQL file
  runMigrations();
  const m43 = db.prepare(`SELECT name FROM schema_migrations WHERE version = 43`).get() as any;
  assert(m43?.name === '043_customer_soft_delete_and_comm_skip', 'Journey 6: SQLite Migration 043 applied and idempotent');

  const pg0038Path = path.join(process.cwd(), 'server', 'db', 'postgres', 'migrations', '0038_customer_soft_delete_and_comm_skip.sql');
  const pg0038Sql = fs.existsSync(pg0038Path) ? fs.readFileSync(pg0038Path, 'utf8') : '';
  assert(
    pg0038Sql.includes("'DELETED'") && pg0038Sql.includes("'SKIPPED'") && pg0038Sql.includes('deleted_at') && pg0038Sql.includes('paused_at'),
    'Journey 6: PostgreSQL Migration 0038 defines soft-delete columns, DELETED check, paused_at, and SKIPPED check'
  );
}

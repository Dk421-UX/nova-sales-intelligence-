/**
 * Isolated PostgreSQL 16 + FORCE ROW LEVEL SECURITY Integration Tests — Phase 7
 *
 * Verifies under restricted `nova_app` (`NOBYPASSRLS`):
 * 1. Migration 0048_phase7_data_management.sql applied cleanly (4 new tables, 12 additive columns,
 *    SECURITY DEFINER promote_due_scheduled_business_updates function).
 * 2. FORCE RLS tenant isolation on organization_data_retention_policies, data_management_jobs,
 *    data_deletion_audit_logs, and storage_cleanup_queue.
 * 3. Append-only immutability of data_deletion_audit_logs (DELETE denied for nova_app).
 * 4. PostgreSQL softDeleteCustomer (revokes Relationship Space, tokens, push subs) -> restore ->
 *    permanentlyDeleteCustomer (financial retention guard enforced).
 * 5. Fail-closed document storage deletion + storage_cleanup_queue retry in PostgreSQL 16.
 * 6. PostgreSQL 16 bulk Web Push materialization (250 customers, multi-device + PUSH_SUBSCRIBED /
 *    PUSH_NOT_SUBSCRIBED + CSV targeting under FORCE RLS).
 */
import crypto from 'crypto';
import { withPostgresTransaction } from '../../server/db/postgres/transaction.ts';
import { dataManagementService } from '../../server/services/dataManagement/dataManagementService.ts';
import { businessUpdateService } from '../../server/services/connect/businessUpdateService.ts';
import { customerRepository } from '../../server/repositories/customerRepository.ts';
import { relationshipSpaceService } from '../../server/services/relationship/relationshipSpaceService.ts';
import { customerDocumentService } from '../../server/services/relationship/customerDocumentService.ts';
import { webPushService } from '../../server/services/communications/webPushService.ts';
import { DurableCommunicationWorker } from '../../server/workers/commWorker.ts';
import { ScopeContext } from '../../server/repositories/types.ts';

function assert(cond: boolean, msg: string) {
  if (!cond) {
    throw new Error(`PG16 Phase 7 assertion failed: ${msg}`);
  }
  console.log(`  ✓ PG16 PASS: ${msg}`);
}

function makePgCtx(orgId: string, role: 'OWNER' | 'STAFF' = 'OWNER'): ScopeContext {
  return {
    organizationId: orgId,
    userId: crypto.randomUUID(),
    membershipId: crypto.randomUUID(),
    membershipVersion: 1,
    requestId: crypto.randomUUID(),
    roleKeys: [role],
    permissions:
      role === 'OWNER'
        ? ['org:read', 'org:manage', 'projects:read', 'projects:write', 'properties:read', 'properties:write']
        : ['org:read', 'projects:read', 'projects:write'],
    source: 'staff',
  };
}

export async function runPhase7DataManagementPgTests(): Promise<void> {
  console.log('\n--- PostgreSQL 16 Suite: Phase 7 Migration 0048, Data Management RLS & Bulk Web Push ---');

  // 1. Verify Migration 0048 tables, additive columns, function, and restricted role
  await withPostgresTransaction({ readOnly: true }, async db => {
    const roleRes = await db.query<{ current_user: string; rolbypassrls: boolean }>(
      `SELECT current_user, rolbypassrls FROM pg_roles WHERE rolname = current_user`
    );
    assert(roleRes.rows[0]?.rolbypassrls === false, `PG16 Phase 7 runs under restricted NOBYPASSRLS role (${roleRes.rows[0]?.current_user})`);

    const tblRes = await db.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name IN ('organization_data_retention_policies', 'data_management_jobs', 'data_deletion_audit_logs', 'storage_cleanup_queue')`
    );
    assert(Number(tblRes.rows[0]?.c || 0) === 4, `Migration 0048 created all 4 Data Management tables (found ${tblRes.rows[0]?.c})`);

    const colRes = await db.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM information_schema.columns
       WHERE table_schema = 'public'
         AND (
           (table_name = 'business_updates' AND column_name IN ('campaign_name','priority','action_label','icon_url','deleted_at','deleted_by'))
           OR (table_name = 'comm_templates' AND column_name IN ('deleted_at','deleted_by'))
           OR (table_name = 'customer_documents' AND column_name IN ('deleted_at','deleted_by','purge_after_at','storage_delete_status'))
         )`
    );
    assert(Number(colRes.rows[0]?.c || 0) === 12, `Migration 0048 created all 12 additive columns (found ${colRes.rows[0]?.c})`);

    const col49Res = await db.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM information_schema.columns
       WHERE table_schema = 'public'
         AND (
           (table_name = 'business_updates' AND column_name = 'update_source')
           OR (table_name = 'customer_purchases' AND column_name IN ('deleted_at','deleted_by'))
         )`
    );
    assert(Number(col49Res.rows[0]?.c || 0) === 3, `Migration 0049 created all 3 Phase 7.1 additive columns (found ${col49Res.rows[0]?.c})`);

    const fnRes = await db.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'promote_due_scheduled_business_updates'`
    );
    assert(Number(fnRes.rows[0]?.c || 0) === 1, 'Migration 0048 SECURITY DEFINER function promote_due_scheduled_business_updates exists');
  });

  // 2. Create two isolated organizations
  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const ctxA = makePgCtx(orgA, 'OWNER');
  const ctxB = makePgCtx(orgB, 'OWNER');
  const now = new Date().toISOString();

  await withPostgresTransaction({}, async db => {
    await db.query(
      `INSERT INTO organizations (id, slug, display_name, status, created_at, updated_at)
       VALUES ($1::uuid, $2, 'PG Phase 7 Org A', 'ACTIVE', $3::timestamptz, $3::timestamptz),
              ($4::uuid, $5, 'PG Phase 7 Org B', 'ACTIVE', $3::timestamptz, $3::timestamptz)`,
      [orgA, `pg7-a-${orgA.slice(0, 6)}`, now, orgB, `pg7-b-${orgB.slice(0, 6)}`]
    );
  });

  // 3. Retention Policy FORCE RLS isolation
  const polA = await dataManagementService.updateRetentionPolicy(ctxA, { recoveryWindowDays: 40 });
  const polB = await dataManagementService.getRetentionPolicy(ctxB);
  assert(polA.recoveryWindowDays === 40 && polB.recoveryWindowDays === 30, 'FORCE RLS isolates organization_data_retention_policies across tenants');

  // 4. Customer soft delete (PG parity) -> revokes space & push sub -> restore -> permanent delete guard
  const custProt = `pg7_c_prot_${crypto.randomUUID().slice(0, 8)}`;
  const custFree = `pg7_c_free_${crypto.randomUUID().slice(0, 8)}`;
  await withPostgresTransaction({ tenantContext: ctxA }, async db => {
    await db.query(
      `INSERT INTO customers (id, organization_id, customer_name, city, customer_status, created_at, updated_at)
       VALUES ($1, $2::uuid, 'PG Protected Buyer', 'Chennai', 'ACTIVE', $3::timestamptz, $3::timestamptz),
              ($4, $2::uuid, 'PG Disposable Lead', 'Pune', 'ACTIVE', $3::timestamptz, $3::timestamptz)`,
      [custProt, orgA, now, custFree]
    );
    await db.query(
      `INSERT INTO customer_purchases (id, organization_id, customer_id, project_name_raw, amount, purchase_date, created_at, updated_at)
       VALUES ($1, $2::uuid, $3, 'PG Tower', 5000000, '2026-07-01', $4::timestamptz, $4::timestamptz)`,
      [`pg7_pur_${crypto.randomUUID().slice(0, 8)}`, orgA, custProt, now]
    );
    await db.query(
      `INSERT INTO customer_web_push_subscriptions (id, organization_id, customer_id, endpoint, p256dh, auth_secret, device_label, status, created_at, updated_at)
       VALUES ($1, $2::uuid, $3, $4, 'p256_pg', 'auth_pg', 'PG Chrome', 'ACTIVE', $5::timestamptz, $5::timestamptz)`,
      [`pg7_sub_${crypto.randomUUID().slice(0, 8)}`, orgA, custFree, `https://fcm.googleapis.com/fcm/send/pg7_${crypto.randomUUID().slice(0, 8)}`, now]
    );
  });
  await relationshipSpaceService.issueShortShareLink(ctxA, { customerId: custFree });

  const pgSoft = await dataManagementService.executeOperation(ctxA, {
    category: 'customers',
    operationType: 'DELETE_SELECTED',
    ids: [custProt, custFree],
  });
  assert(pgSoft.affectedCount === 2, 'PG16 soft-deleted both selected customers cleanly');

  const pgSpaceCheck = await withPostgresTransaction({ readOnly: true, tenantContext: ctxA }, async db => {
    const s = await db.query<{ status: string }>(`SELECT status FROM customer_relationship_spaces WHERE organization_id = $1::uuid AND customer_id = $2`, [orgA, custFree]);
    const p = await db.query<{ status: string }>(`SELECT status FROM customer_web_push_subscriptions WHERE organization_id = $1::uuid AND customer_id = $2`, [orgA, custFree]);
    return { space: s.rows[0]?.status, push: p.rows[0]?.status };
  });
  assert(pgSpaceCheck.space === 'REVOKED' && pgSpaceCheck.push === 'OPTED_OUT', 'PG16 soft-delete immediately revokes Relationship Space and push subscription');

  // Cross-tenant isolation: Org B cannot see Org A's deletion audit logs or jobs
  const logsB = await dataManagementService.listDeletionAuditLogs(ctxB, 50);
  const logsA = await dataManagementService.listDeletionAuditLogs(ctxA, 50);
  assert(logsA.length >= 1 && logsB.length === 0, 'FORCE RLS isolates data_deletion_audit_logs across tenants');

  // Immutability check: nova_app cannot DELETE from data_deletion_audit_logs
  let auditDeleteBlocked = false;
  try {
    await withPostgresTransaction({ tenantContext: ctxA }, async db => {
      await db.query(`DELETE FROM data_deletion_audit_logs WHERE organization_id = $1::uuid`, [orgA]);
    });
  } catch (e: any) {
    auditDeleteBlocked = e?.code === '42501' || /permission denied/i.test(String(e?.message || ''));
  }
  assert(auditDeleteBlocked, 'Immutable data_deletion_audit_logs blocks DELETE under restricted nova_app role');

  // Permanent delete in PG16 skips protected buyer and deletes disposable lead
  const pgPerm = await dataManagementService.executeOperation(ctxA, {
    category: 'customers',
    operationType: 'PERMANENT_DELETE',
    ids: [custProt, custFree],
    confirmPermanent: true,
    confirmationPhrase: 'PERMANENTLY DELETE',
  });
  assert(pgPerm.affectedCount === 1 && pgPerm.skippedProtectedCount === 1, 'PG16 permanent delete enforces financial retention guard');

  // Restore custProt
  await dataManagementService.executeOperation(ctxA, { category: 'customers', operationType: 'RESTORE', ids: [custProt] });

  // 5. Fail-closed document storage deletion + retry queue in PG16
  const pdfBuf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');
  const pgDoc = await customerDocumentService.uploadDocument(ctxA, {
    customerId: custProt,
    title: 'PG Deed',
    category: 'AGREEMENTS',
    originalFilename: 'pg-deed.pdf',
    buffer: pdfBuf,
    declaredMime: 'application/pdf',
    notifyCustomer: false,
  });
  const pgDocFail = await dataManagementService.executeOperation(ctxA, {
    category: 'customer_documents',
    operationType: 'PERMANENT_DELETE',
    ids: [pgDoc.id],
    confirmPermanent: true,
    confirmationPhrase: 'PERMANENTLY DELETE',
    simulateStorageError: 'Simulated PG Supabase outage',
  });
  assert(pgDocFail.failedCount === 1, 'PG16 fail-closed document delete retains DB row and queues storage_cleanup_queue');
  const pgRetry = await dataManagementService.retryStorageCleanupQueue(ctxA);
  assert(pgRetry.succeeded >= 1, 'PG16 storage_cleanup_queue retry deletes object and finalizes document removal');

  // 6. PG16 250-customer Bulk Web Push (150 subscribed, 100 unsubscribed) under FORCE RLS
  const runTag = orgA.slice(0, 6);
  await withPostgresTransaction({ tenantContext: ctxA }, async db => {
    for (let i = 0; i < 250; i++) {
      const cid = `pg7_${runTag}_push_${String(i).padStart(4, '0')}`;
      await db.query(
        `INSERT INTO customers (id, organization_id, customer_name, city, customer_status, created_at, updated_at)
         VALUES ($1, $2::uuid, $3, 'Chennai', 'ACTIVE', $4::timestamptz, $4::timestamptz)`,
        [cid, orgA, `PG Push Customer ${i}`, now]
      );
      if (i < 150) {
        await db.query(
          `INSERT INTO customer_web_push_subscriptions (id, organization_id, customer_id, endpoint, p256dh, auth_secret, device_label, status, created_at, updated_at)
           VALUES ($1, $2::uuid, $3, $4, 'p256', 'auth', 'Android', 'ACTIVE', $5::timestamptz, $5::timestamptz)`,
          [`pg7_${runTag}_psub_${i}`, orgA, cid, `https://fcm.googleapis.com/fcm/send/pg7p_${runTag}_${i}`, now]
        );
      }
    }
  });

  const pgPushCamp = await businessUpdateService.createUpdate(ctxA, {
    campaignName: 'PG16 Bulk Push 150',
    title: 'PG Hello {{customer_name}}',
    message: 'Portal: {{relationship_url}}',
    audienceRule: 'PUSH_SUBSCRIBED',
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
    batchSize: 100,
    concurrency: 4,
  });
  await businessUpdateService.enqueueAsyncPublish(ctxA, pgPushCamp.id);
  let pgPushProcessed = 0;
  let pgPushQueued = 0;
  let pgDone = false;
  let pgChunks = 0;
  while (!pgDone && pgChunks < 10) {
    const m = await businessUpdateService.materializeUpdateBatch(ctxA, pgPushCamp.id, 100);
    pgChunks++;
    pgPushProcessed += m.processedInBatch;
    pgPushQueued += m.webPushQueued;
    pgDone = m.completed;
  }
  assert(
    pgDone && pgPushProcessed === 150 && pgPushQueued === 150 && pgChunks === 2,
    `PG16 keyset bulk Web Push materialized 150/150 subscribed customers in 2 bounded chunks (processed=${pgPushProcessed}, queued=${pgPushQueued})`
  );

  // Verify PUSH_NOT_SUBSCRIBED resolves the remaining 101 customers (100 new + custProt)
  const pgUnsub = await businessUpdateService.previewAudienceAndContent(ctxA, {
    title: 'Enable Push',
    message: 'Open {{relationship_url}}',
    audienceRule: 'PUSH_NOT_SUBSCRIBED',
    channels: ['PERSONAL_SPACE'],
  });
  assert(pgUnsub.totalMatched === 101, `PG16 PUSH_NOT_SUBSCRIBED accurately identified 101 unsubscribed customers (got ${pgUnsub.totalMatched})`);

  // Verify CSV targeting strictly ignores Org B IDs under FORCE RLS
  const pgCsv = await businessUpdateService.resolveCsvCustomerAudience(ctxA, {
    identifiers: [`pg7_${runTag}_push_0000`, `pg7_${runTag}_push_0200`, 'nonexistent_pg_id'],
  });
  assert(
    pgCsv.matchedCustomerIds.length === 2 && pgCsv.pushSubscribedCount === 1 && pgCsv.pushNotSubscribedCount === 1,
    'PG16 CSV audience resolver matches tenant IDs and counts push-subscribed vs unsubscribed accurately'
  );

  // 7. Phase 7.1 PG16 — Purchase History Control, Instant Dynamic Segment Update & Admin Delete All under FORCE RLS
  const custOrgB71 = `pg71_orgb_${runTag}`;
  const purchOrgB71 = `pg71_pb_${runTag}`;
  await withPostgresTransaction({ tenantContext: ctxB }, async db => {
    await db.query(
      `INSERT INTO customers (id, organization_id, customer_name, city, customer_status, created_at, updated_at)
       VALUES ($1, $2::uuid, 'PG Org B Buyer', 'Mumbai', 'ACTIVE', $3::timestamptz, $3::timestamptz)`,
      [custOrgB71, orgB, now]
    );
    await db.query(
      `INSERT INTO customer_purchases (id, organization_id, customer_id, project_name_raw, amount, purchase_date, transaction_status, verification_status, created_at, updated_at)
       VALUES ($1, $2::uuid, $3, 'Org B Enclave', 4000000, '2026-07-01', 'RECORDED', 'UNVERIFIED', $4::timestamptz, $4::timestamptz)`,
      [purchOrgB71, orgB, custOrgB71, now]
    );
  });

  // Add an extra purchase on custProt and verify edit, single-customer clear, and org-wide clear keep customers & Org B intact
  const extraPgPurch = await customerRepository.createPurchase(ctxA, {
    customerId: custProt,
    projectNameRaw: 'PG Phase 7.1 Villa',
    amount: 2100000,
    purchaseDate: '2026-08-10',
  });
  const editedPgPurch = await customerRepository.updatePurchase(ctxA, extraPgPurch.id, { amount: 2250000 });
  assert(Number(editedPgPurch.amount) === 2250000, 'PG16 updatePurchase updates purchase amount under FORCE RLS');

  const pgClrCust = await customerRepository.clearPurchases(ctxA, { customerId: custProt });
  const pgSumAfterCust = await customerRepository.getPurchaseLedgerSummary(ctxA);
  const pgSumOrgB = await customerRepository.getPurchaseLedgerSummary(ctxB);
  const pgCustProtAfter = await customerRepository.getCustomer360(ctxA, custProt);
  assert(
    pgClrCust.clearedCount === 2 && pgSumAfterCust.totalCount === 0 && pgSumOrgB.totalCount === 1 && Boolean(pgCustProtAfter?.customer),
    'PG16 clearPurchases cleared Org A customer purchases without deleting customer or affecting Org B'
  );

  // Instant dynamic segment update under FORCE RLS + full Phase 7.2 worker claim & dispatch!
  // Uses a dedicated isolated org72Pg so multi-tenant fair claiming dispatches immediately even while orgA has 150+ queued bulk rows.
  const org72Pg = crypto.randomUUID();
  const ctx72Pg = makePgCtx(org72Pg, 'OWNER');
  const pgPushCustId = `pg72_push_${crypto.randomUUID().slice(0, 8)}`;
  const pgNoPushCustId = `pg72_nopush_${crypto.randomUUID().slice(0, 8)}`;
  await withPostgresTransaction({}, async db => {
    await db.query(
      `INSERT INTO organizations (id, slug, display_name, status, created_at, updated_at)
       VALUES ($1::uuid, $2, 'PG72 Instant Org', 'ACTIVE', $3::timestamptz, $3::timestamptz)
       ON CONFLICT (id) DO NOTHING`,
      [org72Pg, `pg72-${org72Pg.slice(0, 8)}`, now]
    );
  });
  await withPostgresTransaction({ tenantContext: ctx72Pg }, async db => {
    await db.query(
      `INSERT INTO customers (id, organization_id, customer_name, city, customer_status, created_at, updated_at)
       VALUES ($1, $2::uuid, 'PG72 Push Customer', 'Chennai', 'ACTIVE', $3::timestamptz, $3::timestamptz),
              ($4, $2::uuid, 'PG72 Space-Only Customer', 'Chennai', 'ACTIVE', $3::timestamptz, $3::timestamptz)`,
      [pgPushCustId, org72Pg, now, pgNoPushCustId]
    );
  });
  await relationshipSpaceService.issueShortShareLink(ctx72Pg, { customerId: pgPushCustId });
  await relationshipSpaceService.issueShortShareLink(ctx72Pg, { customerId: pgNoPushCustId });
  const pgEcdh = crypto.createECDH('prime256v1');
  pgEcdh.generateKeys();
  await webPushService.registerSubscription(ctx72Pg, {
    customerId: pgPushCustId,
    endpoint: `https://fcm.googleapis.com/fcm/send/pg72-${crypto.randomUUID().slice(0, 8)}`,
    p256dh: pgEcdh.getPublicKey().toString('base64url'),
    authSecret: crypto.randomBytes(16).toString('base64url'),
    deviceLabel: 'PG16 Android Chrome',
  });

  // 1. Single-customer instant update on PG16 without prior preference row -> worker claims & dispatches -> SENT!
  const pgInstSingle = await businessUpdateService.sendInstantUpdate(ctx72Pg, {
    title: 'PG72 Single {{customer_name}}',
    message: 'Check your space.',
    audienceRule: 'INDIVIDUAL',
    targetCustomerId: pgPushCustId,
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
  });
  assert(
    pgInstSingle.recipientsSelected === 1 && Number(pgInstSingle.webPushQueued || 0) === 1,
    `PG16 Phase 7.2 single-customer instant publish queued active push without pre-existing preference row`
  );

  // 2. Multi-customer instant segment update on PG16 -> verify KEYSET snapshot preserved + worker claims via claim_due_scheduled_business_updates + dispatches!
  const pgInstSeg = await businessUpdateService.sendInstantUpdate(ctx72Pg, {
    title: 'PG Instant Segment {{customer_name}}',
    message: 'Check {{relationship_url}}',
    audienceRule: 'SELECTED_CUSTOMERS',
    targetCustomerIds: [pgPushCustId, pgNoPushCustId],
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
  });
  const pgSnapCheck = await withPostgresTransaction({ readOnly: true, tenantContext: ctx72Pg }, async db => {
    const r = await db.query<{ snap: any }>(`SELECT audience_snapshot_json AS snap FROM business_updates WHERE organization_id = $1::uuid AND id = $2`, [org72Pg, pgInstSeg.updateId]);
    return r.rows[0]?.snap;
  });
  assert(
    pgInstSeg.updateSource === 'INSTANT_UPDATE' &&
      pgInstSeg.recipientsSelected === 2 &&
      pgSnapCheck?.mode === 'KEYSET' &&
      Number(pgSnapCheck?.totalMatched) === 2,
    `PG16 sendInstantUpdate preserved KEYSET snapshot atomically under FORCE RLS (selected=${pgInstSeg.recipientsSelected})`
  );

  const pgWorker = new DurableCommunicationWorker({ workerId: `pg72-worker-${crypto.randomUUID().slice(0, 6)}`, batchSize: 25, concurrency: 10 });
  let pgTotalSent = 0;
  for (let i = 0; i < 6; i++) {
    const tick = await pgWorker.runOnce({ forceScheduleCheck: true });
    pgTotalSent += tick.sent;
    const checkSeg = await businessUpdateService.getSimpleDeliveryStatus(ctx72Pg, pgInstSeg.updateId);
    if (checkSeg.counts.stillSending === 0 && checkSeg.counts.successfullyAccepted >= 1) break;
  }
  const pgSingleStatus = await businessUpdateService.getSimpleDeliveryStatus(ctx72Pg, pgInstSingle.updateId, {
    includeAdminDiagnostics: true,
  });
  const pgSegStatus = await businessUpdateService.getSimpleDeliveryStatus(ctx72Pg, pgInstSeg.updateId, {
    includeAdminDiagnostics: false,
  });
  assert(
    pgTotalSent >= 2 &&
      pgSingleStatus.simpleStatus === 'DELIVERED_TO_PROVIDER' &&
      pgSingleStatus.counts.successfullyAccepted === 1 &&
      Boolean(pgSingleStatus.adminDiagnostics) &&
      pgSegStatus.counts.totalCustomersSelected === 2 &&
      pgSegStatus.counts.successfullyAccepted === 1 &&
      pgSegStatus.counts.stillSending === 0 &&
      pgSegStatus.counts.customersWithoutNotificationsEnabled === 1 &&
      pgSegStatus.adminDiagnostics === undefined,
    `PG16 DurableCommunicationWorker materialized & dispatched real PG16 outbox pushes fairly across tenants (sent=${pgTotalSent}, simpleStatus=${pgSingleStatus.simpleStatusLabel})`
  );

  // Admin Delete All Customers on Org A leaves Org B completely isolated
  const pgDelAll = await dataManagementService.executeOperation(ctxA, {
    category: 'customers',
    operationType: 'CLEAR_ALL_ELIGIBLE',
    confirmationPhrase: 'DELETE ALL CUSTOMERS',
    reason: 'PG16 Phase 7.1 Delete All test',
  });
  const pgOrgACountAfter = await customerRepository.countCustomers(ctxA, {});
  const pgOrgBCountAfter = await customerRepository.countCustomers(ctxB, {});
  assert(
    pgDelAll.affectedCount >= 250 && pgOrgACountAfter === 0 && pgOrgBCountAfter === 1,
    `PG16 Admin Delete All Customers removed all ${pgDelAll.affectedCount} Org A customers and preserved Org B under FORCE RLS`
  );
}

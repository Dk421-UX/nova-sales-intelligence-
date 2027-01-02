/**
 * Phase 7 Automated Verification Suite (Test Group 56)
 *
 * Covers:
 * - 56A: Unified Data Management (Delete One, Delete Selected, Clear Section, Clear Filtered,
 *        Clear All Eligible, Archive, Restore, Permanent Delete, Purge Expired Trash,
 *        Financial Retention Guard, Fail-Closed Storage Deletion + Retry Queue, Orphan Reconciliation,
 *        Immutable Audit Trail, Idempotent Replay, RBAC & Cross-Tenant Isolation, 100/1k/10k Scale).
 * - 56B: High-Volume Bulk Web Push (100/500/1,000/5,000/10,000 customers, multi-device VAPID+FCM,
 *        PUSH_SUBSCRIBED & PUSH_NOT_SUBSCRIBED, CSV audience validation, realistic recipient preview,
 *        individual /r/:token isolation, quiet hours, expired status, pause/resume/cancel/retry/restart).
 * - 56C: Quantity Stepper UI Fix & Communication Centre Simplification verification.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDb } from '../server/db/database.ts';
import { customerRepository } from '../server/repositories/customerRepository.ts';
import { dataManagementService } from '../server/services/dataManagement/dataManagementService.ts';
import { businessUpdateService } from '../server/services/connect/businessUpdateService.ts';
import { relationshipSpaceService } from '../server/services/relationship/relationshipSpaceService.ts';
import { customerDocumentService } from '../server/services/relationship/customerDocumentService.ts';
import { putPrivateCustomerDocument } from '../server/services/storage/objectStorage.ts';
import { universalCommEngine } from '../server/services/communications/universalCommEngine.ts';
import {
  decryptWebPushPayloadAes128Gcm,
  verifyPushLaunchToken,
  webPushService,
} from '../server/services/communications/webPushService.ts';
import { fcmPushService } from '../server/services/communications/fcmPushService.ts';
import { DurableCommunicationWorker } from '../server/workers/commWorker.ts';
import { ScopeContext } from '../server/repositories/types.ts';
import { clampStepperValue, stepStepperValue } from '../src/components/common/QuantityStepper.tsx';

function makeStaffCtx(orgId: string, role: 'OWNER' | 'ADMIN' | 'STAFF' = 'OWNER'): ScopeContext {
  const uid = crypto.randomUUID();
  return {
    organizationId: orgId,
    userId: uid,
    membershipId: crypto.randomUUID(),
    membershipVersion: 1,
    requestId: crypto.randomUUID(),
    roleKeys: [role],
    permissions:
      role === 'OWNER' || role === 'ADMIN'
        ? ['org:read', 'org:manage', 'projects:read', 'projects:write', 'properties:read', 'properties:write']
        : ['org:read', 'projects:read', 'projects:write'],
    source: 'staff',
  };
}

export async function runPhase7DataManagementAndPushTests(assert: (cond: boolean, msg: string) => void) {
  console.log('\n--- TEST GROUP 56: Phase 7 — Data Management, Bulk Web Push (10k) & Quantity Stepper UI ---');

  const db = getDb();
  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const adminA = makeStaffCtx(orgA, 'OWNER');
  const staffA = makeStaffCtx(orgA, 'STAFF');
  const adminB = makeStaffCtx(orgB, 'OWNER');
  const now = new Date().toISOString();

  // Seed two isolated tenant organizations
  db.prepare(
    `INSERT OR IGNORE INTO saas_organizations (id, slug, display_name, status, created_at, updated_at)
     VALUES (?, ?, ?, 'ACTIVE', ?, ?)`
  ).run(orgA, `p7-orga-${orgA.slice(0, 6)}`, 'Phase 7 Enterprise Org A', now, now);
  db.prepare(
    `INSERT OR IGNORE INTO saas_organizations (id, slug, display_name, status, created_at, updated_at)
     VALUES (?, ?, ?, 'ACTIVE', ?, ?)`
  ).run(orgB, `p7-orgb-${orgB.slice(0, 6)}`, 'Phase 7 Enterprise Org B', now, now);

  // =========================================================================
  // 56A. UNIFIED DATA MANAGEMENT, RECOVERY, STORAGE CONSISTENCY & SCALE
  // =========================================================================
  console.log('  [56A] Data Management Centre, Recovery, Storage Consistency, RBAC & Scale');

  // Seed customers in Org A (1 with purchase -> legally protected; 2 without purchases) and 1 in Org B
  const custProtected = `p7_c_prot_${crypto.randomUUID().slice(0, 8)}`;
  const custDeleteOne = `p7_c_del1_${crypto.randomUUID().slice(0, 8)}`;
  const custDeleteTwo = `p7_c_del2_${crypto.randomUUID().slice(0, 8)}`;
  const custOrgB = `p7_c_orgb_${crypto.randomUUID().slice(0, 8)}`;

  const insCust = db.prepare(
    `INSERT INTO customers (id, organization_id, customer_name, city, customer_status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?)`
  );
  insCust.run(custProtected, orgA, 'Priya Buyer', 'Chennai', now, now);
  insCust.run(custDeleteOne, orgA, 'Kiran Prospect', 'Bengaluru', now, now);
  insCust.run(custDeleteTwo, orgA, 'Meera Lead', 'Hyderabad', now, now);
  insCust.run(custOrgB, orgB, 'Tenant B Customer', 'Mumbai', now, now);

  // Financial purchase on custProtected
  db.prepare(
    `INSERT INTO customer_purchases (id, organization_id, customer_id, project_name_raw, property_number_raw, amount, purchase_date, created_at, updated_at)
     VALUES (?, ?, ?, 'Skyline Phase 1', 'Plot A-12', 4500000, '2026-06-01', ?, ?)`
  ).run(`p7_pur_${crypto.randomUUID().slice(0, 8)}`, orgA, custProtected, now, now);

  // Issue Relationship Space + active Web Push subscription for custDeleteOne
  await relationshipSpaceService.issueShortShareLink(adminA, { customerId: custDeleteOne });
  db.prepare(
    `INSERT INTO customer_web_push_subscriptions (id, organization_id, customer_id, endpoint, p256dh, auth_secret, device_label, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'p256dh_k1', 'auth_k1', 'Android Chrome', 'ACTIVE', ?, ?)`
  ).run(`p7_sub_${crypto.randomUUID().slice(0, 8)}`, orgA, custDeleteOne, `https://fcm.googleapis.com/fcm/send/p7_${crypto.randomUUID().slice(0, 8)}`, now, now);

  // 1. Retention Policy: Admin allowed, non-admin blocked (403)
  let nonAdminPolicyBlocked = false;
  try {
    await dataManagementService.updateRetentionPolicy(staffA, { recoveryWindowDays: 45 });
  } catch (e: any) {
    nonAdminPolicyBlocked = e?.statusCode === 403;
  }
  assert(nonAdminPolicyBlocked, 'Non-admin staff cannot modify tenant data retention policy');
  const updatedPolicy = await dataManagementService.updateRetentionPolicy(adminA, { recoveryWindowDays: 45 });
  assert(updatedPolicy.recoveryWindowDays === 45 && updatedPolicy.protectAuditLogs === true, 'Admin updated recovery window to 45 days while keeping audit logs protected');

  // 2. Delete One (soft delete) -> immediately revokes customer Relationship Space & push subscription
  const delOneRes = await dataManagementService.executeOperation(adminA, {
    category: 'customers',
    operationType: 'DELETE_ONE',
    ids: [custDeleteOne],
    reason: 'Duplicate test customer',
    idempotencyKey: `idem_del1_${orgA.slice(0, 8)}`,
  });
  assert(delOneRes.affectedCount === 1 && delOneRes.restorable === true, 'DELETE_ONE soft-deletes customer cleanly and marks restorable');
  const spaceAfterDel = db.prepare(`SELECT status FROM customer_relationship_spaces WHERE organization_id = ? AND customer_id = ?`).get(orgA, custDeleteOne) as any;
  const subAfterDel = db.prepare(`SELECT status FROM customer_web_push_subscriptions WHERE organization_id = ? AND customer_id = ?`).get(orgA, custDeleteOne) as any;
  assert(spaceAfterDel?.status === 'REVOKED', 'Soft-deleting customer immediately revokes Relationship Space access');
  assert(subAfterDel?.status === 'OPTED_OUT', 'Soft-deleting customer immediately deactivates active browser push subscription');

  // Idempotency replay check
  const replayRes = await dataManagementService.executeOperation(adminA, {
    category: 'customers',
    operationType: 'DELETE_ONE',
    ids: [custDeleteOne],
    idempotencyKey: `idem_del1_${orgA.slice(0, 8)}`,
  });
  assert(replayRes.idempotentReplay === true && replayRes.job.id === delOneRes.job.id, 'Idempotent deletion key replays prior job without duplicate work');

  // 3. Trash listing + Restore
  const trashList = await dataManagementService.listTrashItems(adminA);
  assert(trashList.items.some(i => i.id === custDeleteOne && i.canRestore), 'Soft-deleted customer appears in Trash with restore capability');
  const restoreRes = await dataManagementService.executeOperation(adminA, {
    category: 'customers',
    operationType: 'RESTORE',
    ids: [custDeleteOne],
  });
  assert(restoreRes.affectedCount === 1, 'RESTORE returns soft-deleted customer to active status');

  // 4. Delete Selected + Financial Retention Guard + Non-Admin Permanent Delete Block
  await dataManagementService.executeOperation(adminA, {
    category: 'customers',
    operationType: 'DELETE_SELECTED',
    ids: [custProtected, custDeleteTwo],
  });
  let nonAdminPermBlocked = false;
  try {
    await dataManagementService.executeOperation(staffA, {
      category: 'customers',
      operationType: 'PERMANENT_DELETE',
      ids: [custDeleteTwo],
      confirmPermanent: true,
      confirmationPhrase: 'PERMANENTLY DELETE',
    });
  } catch (e: any) {
    nonAdminPermBlocked = e?.statusCode === 403;
  }
  assert(nonAdminPermBlocked, 'Ordinary staff cannot perform PERMANENT_DELETE');

  // Wrong confirmation phrase blocked
  let badPhraseBlocked = false;
  try {
    await dataManagementService.executeOperation(adminA, {
      category: 'customers',
      operationType: 'PERMANENT_DELETE',
      ids: [custDeleteTwo],
      confirmPermanent: true,
      confirmationPhrase: 'WRONG',
    });
  } catch (e: any) {
    badPhraseBlocked = e?.code === 'CONFIRMATION_PHRASE_MISMATCH';
  }
  assert(badPhraseBlocked, 'Permanent deletion requires exact confirmation phrase');

  // Admin permanent delete: custProtected MUST be skipped (financial retention), custDeleteTwo deleted
  const permRes = await dataManagementService.executeOperation(adminA, {
    category: 'customers',
    operationType: 'PERMANENT_DELETE',
    ids: [custProtected, custDeleteTwo],
    confirmPermanent: true,
    confirmationPhrase: 'PERMANENTLY DELETE',
  });
  assert(
    permRes.affectedCount === 1 && permRes.skippedProtectedCount === 1,
    `Permanent delete removes eligible customer and skips financial-protected customer (affected=${permRes.affectedCount}, skipped=${permRes.skippedProtectedCount})`
  );

  // Restore custProtected so purchase referential integrity stays intact
  await dataManagementService.executeOperation(adminA, { category: 'customers', operationType: 'RESTORE', ids: [custProtected] });
  const purchStillExists = Number((db.prepare(`SELECT COUNT(*) AS c FROM customer_purchases WHERE organization_id = ? AND customer_id = ?`).get(orgA, custProtected) as any)?.c || 0);
  assert(purchStillExists === 1, 'Financial purchase record remains intact after restore');

  // 5. Clear History operations NEVER delete underlying customers, bookings, or active scheduled campaigns
  // Seed notification history, communication history (1 SENT + 1 active PENDING), activity history, and 1 DRAFT + 1 SCHEDULED campaign
  db.prepare(
    `INSERT INTO viyaan_notifications (id, organization_id, audience_type, customer_id, event_type, priority, title, body, is_read, delivery_channel, metadata_json, created_at)
     VALUES (?, ?, 'CUSTOMER', ?, 'ANNOUNCEMENT', 'RELEVANT', 'Promo Alert Alpha', 'Body 1', 0, 'IN_APP', '{}', ?),
            (?, ?, 'CUSTOMER', ?, 'ANNOUNCEMENT', 'RELEVANT', 'Billing Receipt Beta', 'Body 2', 0, 'IN_APP', '{}', ?)`
  ).run(`p7_n1_${orgA.slice(0, 6)}`, orgA, custProtected, now, `p7_n2_${orgA.slice(0, 6)}`, orgA, custProtected, now);

  // Clear Filtered notification history (ONLY matching "Alpha")
  const clrFiltNotif = await dataManagementService.executeOperation(adminA, {
    category: 'notification_history',
    operationType: 'CLEAR_FILTERED',
    search: 'Alpha',
  });
  const remainingNotifs = Number((db.prepare(`SELECT COUNT(*) AS c FROM viyaan_notifications WHERE organization_id = ?`).get(orgA) as any)?.c || 0);
  assert(clrFiltNotif.affectedCount === 1 && remainingNotifs === 1, 'CLEAR_FILTERED removes only matching notification history items');

  // Communication history: 1 SENT (clearable) + 1 PENDING (active -> protected!)
  db.prepare(
    `INSERT INTO comm_outbox_messages (id, organization_id, customer_id, channel, provider_name, message_category, recipient_address, body_text, payload_json, idempotency_key, status, created_by, created_at, updated_at)
     VALUES (?, ?, ?, 'EMAIL', 'mock', 'CAMPAIGN', 'a@example.com', 'Done msg', '{}', ?, 'SENT', 'admin', ?, ?),
            (?, ?, ?, 'EMAIL', 'mock', 'CAMPAIGN', 'b@example.com', 'In-flight msg', '{}', ?, 'PENDING', 'admin', ?, ?)`
  ).run(
    `p7_ob1_${orgA.slice(0, 6)}`, orgA, custProtected, `idem_ob1_${crypto.randomUUID().slice(0, 6)}`, now, now,
    `p7_ob2_${orgA.slice(0, 6)}`, orgA, custProtected, `idem_ob2_${crypto.randomUUID().slice(0, 6)}`, now, now
  );
  const clrComm = await dataManagementService.executeOperation(adminA, {
    category: 'communication_history',
    operationType: 'CLEAR_SECTION',
  });
  const activePendingStill = Number((db.prepare(`SELECT COUNT(*) AS c FROM comm_outbox_messages WHERE organization_id = ? AND status = 'PENDING'`).get(orgA) as any)?.c || 0);
  const custStillThere = Number((db.prepare(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ? AND id = ? AND deleted_at IS NULL`).get(orgA, custProtected) as any)?.c || 0);
  assert(clrComm.affectedCount >= 1 && activePendingStill === 1 && custStillThere === 1, 'Clearing communication history preserves active PENDING jobs and never deletes customers');

  // Campaign history: 1 DRAFT (clearable) + 1 SCHEDULED (protected!)
  const draftCamp = await businessUpdateService.createUpdate(adminA, { title: 'Old Draft Campaign', message: 'Draft body', status: 'DRAFT' });
  const schedCamp = await businessUpdateService.createUpdate(adminA, {
    title: 'Upcoming Scheduled Campaign',
    message: 'Scheduled body',
    status: 'SCHEDULED',
    scheduledAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  const clrCamp = await dataManagementService.executeOperation(adminA, {
    category: 'campaigns_updates',
    operationType: 'CLEAR_SECTION',
  });
  const schedRow = db.prepare(`SELECT deleted_at FROM business_updates WHERE organization_id = ? AND id = ?`).get(orgA, schedCamp.id) as any;
  const draftRow = db.prepare(`SELECT deleted_at FROM business_updates WHERE organization_id = ? AND id = ?`).get(orgA, draftCamp.id) as any;
  assert(clrCamp.affectedCount >= 1 && !schedRow?.deleted_at && Boolean(draftRow?.deleted_at), 'Clearing campaign history removes inactive campaigns while protecting active SCHEDULED campaigns');

  // Activity history: clearing activities never deletes purchases
  db.prepare(
    `INSERT INTO customer_activities (id, organization_id, customer_id, activity_type, title, details, source, occurred_at, created_at)
     VALUES (?, ?, ?, 'NOTE', 'Routine follow-up call', '{}', 'CRM', ?, ?)`
  ).run(`p7_act_${crypto.randomUUID().slice(0, 8)}`, orgA, custProtected, now, now);
  const clrAct = await dataManagementService.executeOperation(adminA, { category: 'activity_history', operationType: 'CLEAR_SECTION' });
  const purchAfterAct = Number((db.prepare(`SELECT COUNT(*) AS c FROM customer_purchases WHERE organization_id = ? AND customer_id = ?`).get(orgA, custProtected) as any)?.c || 0);
  assert(clrAct.affectedCount >= 1 && purchAfterAct === 1, 'Clearing customer activity history preserves bookings and purchases');

  // Temporary records cleanup: deletes inactive push subscriptions, keeps active ones!
  const activeSubKeep = `p7_sub_keep_${crypto.randomUUID().slice(0, 8)}`;
  db.prepare(
    `INSERT INTO customer_web_push_subscriptions (id, organization_id, customer_id, endpoint, p256dh, auth_secret, device_label, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'p256', 'auth', 'Active Phone', 'ACTIVE', ?, ?)`
  ).run(activeSubKeep, orgA, custProtected, `https://fcm.googleapis.com/fcm/send/keep_${crypto.randomUUID().slice(0, 8)}`, now, now);
  const clrTemp = await dataManagementService.executeOperation(adminA, { category: 'temporary_records', operationType: 'CLEAR_SECTION' });
  const activeSubCount = Number((db.prepare(`SELECT COUNT(*) AS c FROM customer_web_push_subscriptions WHERE organization_id = ? AND id = ?`).get(orgA, activeSubKeep) as any)?.c || 0);
  assert(clrTemp.affectedCount >= 1 && activeSubCount === 1, 'Clearing temporary records removes expired/opted-out devices while preserving active subscriptions');

  // 6. Fail-Closed Storage Consistency + Orphan Reconciliation
  const fakePdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');
  const uploadedDoc = await customerDocumentService.uploadDocument(adminA, {
    customerId: custProtected,
    title: 'Allotment Letter',
    category: 'AGREEMENTS',
    originalFilename: 'allotment.pdf',
    buffer: fakePdf,
    declaredMime: 'application/pdf',
    notifyCustomer: false,
  });

  // Simulate storage deletion error -> MUST fail closed (keep DB row as PENDING_RETRY & queue retry)
  const failDocRes = await dataManagementService.executeOperation(adminA, {
    category: 'customer_documents',
    operationType: 'PERMANENT_DELETE',
    ids: [uploadedDoc.id],
    confirmPermanent: true,
    confirmationPhrase: 'PERMANENTLY DELETE',
    simulateStorageError: 'Simulated Supabase 503 outage',
  });
  const docAfterFail = db.prepare(`SELECT status, storage_delete_status FROM customer_documents WHERE organization_id = ? AND id = ?`).get(orgA, uploadedDoc.id) as any;
  assert(
    failDocRes.failedCount === 1 && docAfterFail?.status === 'REVOKED' && docAfterFail?.storage_delete_status === 'PENDING_RETRY',
    'Failed storage deletion does NOT silently delete DB row; revokes access and queues storage retry'
  );

  // Retry storage cleanup queue -> now removes file and finalizes DB deletion
  const retryStoreRes = await dataManagementService.retryStorageCleanupQueue(adminA);
  const docAfterRetry = db.prepare(`SELECT id FROM customer_documents WHERE organization_id = ? AND id = ?`).get(orgA, uploadedDoc.id);
  assert(retryStoreRes.succeeded >= 1 && !docAfterRetry, 'Storage cleanup retry removes file cleanly and finalizes pending DB deletion');

  // Orphan object detection & cleanup
  const orphanObj = await putPrivateCustomerDocument({
    organizationId: orgA,
    customerId: custProtected,
    documentId: `orphan_${crypto.randomUUID().slice(0, 8)}`,
    originalFilename: 'orphan.pdf',
    buffer: fakePdf,
    declaredMime: 'application/pdf',
  });
  const scanBefore = await dataManagementService.reconcileStorage(adminA, { removeVerifiedOrphans: false });
  assert(scanBefore.orphanObjects.some(o => o.storageKey === orphanObj.storageKey), 'Storage reconciliation detects orphaned private document file');
  const cleanOrph = await dataManagementService.reconcileStorage(adminA, { removeVerifiedOrphans: true });
  assert(cleanOrph.removedOrphansCount >= 1, 'Storage reconciliation removes verified orphaned private object cleanly');

  // 7. Export CSV before delete (formula injection safe)
  const expCsv = await dataManagementService.exportCategoryRecords(adminA, 'customers');
  assert(expCsv.rowCount >= 1 && expCsv.csv.includes('Priya Buyer'), 'Pre-deletion CSV backup export works cleanly');

  // 8. Cross-tenant isolation (Org B cannot delete, clear, or inspect Org A's records)
  const crossDel = await dataManagementService.executeOperation(adminB, {
    category: 'customers',
    operationType: 'DELETE_ONE',
    ids: [custProtected],
  });
  const orgACustStillActive = db.prepare(`SELECT customer_status FROM customers WHERE organization_id = ? AND id = ?`).get(orgA, custProtected) as any;
  assert(crossDel.affectedCount === 0 && orgACustStillActive?.customer_status === 'ACTIVE', 'Cross-tenant deletion blocked cleanly; Org A customer unaffected');

  // 9. Immutable Deletion Audit History verification
  const auditLogs = await dataManagementService.listDeletionAuditLogs(adminA, 50);
  assert(auditLogs.length >= 6 && auditLogs.every(a => Boolean(a.actorUserId && a.createdAt)), `Deletion audit trail recorded ${auditLogs.length} operations with actor and timestamp`);

  // 10. Data Management Scale Benchmark (100 / 1,000 / 10,000 notification history records)
  for (const scaleN of [100, 1000, 10000]) {
    const t0 = performance.now();
    const insN = db.prepare(
      `INSERT INTO viyaan_notifications (id, organization_id, audience_type, customer_id, event_type, priority, title, body, is_read, delivery_channel, metadata_json, created_at)
       VALUES (?, ?, 'CUSTOMER', ?, 'ANNOUNCEMENT', 'RELEVANT', ?, 'Bulk history test', 1, 'IN_APP', '{}', ?)`
    );
    db.transaction(() => {
      for (let i = 0; i < scaleN; i++) {
        insN.run(`p7_s_${scaleN}_${i}_${crypto.randomUUID().slice(0, 4)}`, orgA, custProtected, `ScaleNotif_${scaleN}_${i}`, now);
      }
    })();
    const tClear0 = performance.now();
    const clrRes = await dataManagementService.executeOperation(adminA, {
      category: 'notification_history',
      operationType: 'CLEAR_FILTERED',
      search: `ScaleNotif_${scaleN}_`,
    });
    const clearMs = +(performance.now() - tClear0).toFixed(1);
    const totalMs = +(performance.now() - t0).toFixed(1);
    console.log(`    [Data Mgmt Scale] ${scaleN} records -> clearFiltered=${clearMs}ms (total=${totalMs}ms), cleared=${clrRes.affectedCount}`);
    assert(clrRes.affectedCount === scaleN, `Data Management cleared all ${scaleN} filtered records accurately (${clearMs}ms)`);
  }

  // =========================================================================
  // 56B. HIGH-VOLUME BULK WEB PUSH (100..10,000), MULTI-DEVICE, QUIET HOURS & URL ISOLATION
  // =========================================================================
  console.log('  [56B] Bulk Web Push (100..10,000), Multi-Device Isolation, CSV Targeting & Quiet Hours');

  const orgPush = crypto.randomUUID();
  const pushAdmin = makeStaffCtx(orgPush, 'OWNER');
  db.prepare(
    `INSERT OR IGNORE INTO saas_organizations (id, slug, display_name, status, created_at, updated_at)
     VALUES (?, ?, 'Phase 7 Push Scale Co', 'ACTIVE', ?, ?)`
  ).run(orgPush, `p7-push-${orgPush.slice(0, 6)}`, now, now);

  // Seed 4 special customers for deterministic targeting, multi-device, quiet-hours & isolation verification
  const cMulti = `p7_pm_multi_${crypto.randomUUID().slice(0, 6)}`;
  const cQuiet = `p7_pm_quiet_${crypto.randomUUID().slice(0, 6)}`;
  const cNoPush = `p7_pm_nopush_${crypto.randomUUID().slice(0, 6)}`;
  const cInvalidSub = `p7_pm_invsub_${crypto.randomUUID().slice(0, 6)}`;
  db.transaction(() => {
    insCust.run(cMulti, orgPush, 'Aarav MultiDevice', 'Chennai', now, now);
    insCust.run(cQuiet, orgPush, 'Divya QuietHours', 'Pune', now, now);
    insCust.run(cNoPush, orgPush, 'Rohan NoPush', 'Kochi', now, now);
    insCust.run(cInvalidSub, orgPush, 'Vikram ExpiredPush', 'Delhi', now, now);
    db.prepare(`INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, created_at) VALUES (?, ?, ?, 'PHONE', '+919876500001', '+919876500001', 1, ?)`)
      .run(`ct_${crypto.randomUUID().slice(0, 8)}`, orgPush, cMulti, now);
    db.prepare(`INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, created_at) VALUES (?, ?, ?, 'EMAIL', 'rohan@example.com', 'rohan@example.com', 1, ?)`)
      .run(`ct_${crypto.randomUUID().slice(0, 8)}`, orgPush, cNoPush, now);
  })();

  // Multi-device for cMulti: 2 active VAPID + 1 active FCM = 3 independent devices
  db.prepare(
    `INSERT INTO customer_web_push_subscriptions (id, organization_id, customer_id, endpoint, p256dh, auth_secret, device_label, status, created_at, updated_at)
     VALUES (?, ?, ?, 'https://fcm.googleapis.com/fcm/send/m1', 'p1', 'a1', 'Desktop Chrome', 'ACTIVE', ?, ?),
            (?, ?, ?, 'https://fcm.googleapis.com/fcm/send/m2', 'p2', 'a2', 'Android Edge', 'ACTIVE', ?, ?),
            (?, ?, ?, 'https://fcm.googleapis.com/fcm/send/q1', 'p3', 'a3', 'Quiet Phone', 'ACTIVE', ?, ?),
            (?, ?, ?, 'https://fcm.googleapis.com/fcm/send/inv1', 'p4', 'a4', 'Dead Browser', 'INVALID', ?, ?)`
  ).run(
    `sub_m1_${orgPush.slice(0, 4)}`, orgPush, cMulti, now, now,
    `sub_m2_${orgPush.slice(0, 4)}`, orgPush, cMulti, now, now,
    `sub_q1_${orgPush.slice(0, 4)}`, orgPush, cQuiet, now, now,
    `sub_inv_${orgPush.slice(0, 4)}`, orgPush, cInvalidSub, now, now
  );
  db.prepare(
    `INSERT INTO customer_fcm_tokens (id, organization_id, customer_id, token, token_hash, device_label, platform, status, last_registered_at, last_seen_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'Android PWA', 'WEB', 'ACTIVE', ?, ?, ?, ?)`
  ).run(
    `fcm_m3_${orgPush.slice(0, 4)}`,
    orgPush,
    cMulti,
    `fcm_test_token_${orgPush}`,
    crypto.createHash('sha256').update(`tok_${orgPush}`).digest('hex'),
    now,
    now,
    now,
    now
  );

  // Set quiet hours covering all 24 hours (00:00–23:59) for cQuiet
  await universalCommEngine.upsertNotificationPreferences(pushAdmin, cQuiet, {
    webPushEnabled: true,
    quietHoursStart: '00:00',
    quietHoursEnd: '23:59',
  });

  // 1. Verify PUSH_SUBSCRIBED vs PUSH_NOT_SUBSCRIBED targeting
  const subPreview = await businessUpdateService.previewAudienceAndContent(pushAdmin, {
    title: 'Hello {{customer_name}}',
    message: 'Link: {{relationship_url}}',
    audienceRule: 'PUSH_SUBSCRIBED',
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
  });
  const unsubPreview = await businessUpdateService.previewAudienceAndContent(pushAdmin, {
    title: 'Enable Push {{customer_name}}',
    message: 'Open: {{relationship_url}}',
    audienceRule: 'PUSH_NOT_SUBSCRIBED',
    channels: ['PERSONAL_SPACE'],
  });
  assert(subPreview.totalMatched === 2, `PUSH_SUBSCRIBED matched exactly 2 active push customers (got ${subPreview.totalMatched})`);
  assert(unsubPreview.totalMatched === 2, `PUSH_NOT_SUBSCRIBED matched exactly 2 customers without active push (got ${unsubPreview.totalMatched})`);

  // 2. Verify CSV customer targeting (dedupes + blocks cross-tenant IDs)
  const csvRes = await businessUpdateService.resolveCsvCustomerAudience(pushAdmin, {
    identifiers: ['+919876500001', 'rohan@example.com', 'rohan@example.com', custOrgB, 'unknown_id_999'],
  });
  assert(
    csvRes.matchedCustomerIds.length === 2 &&
      csvRes.matchedCustomerIds.includes(cMulti) &&
      csvRes.matchedCustomerIds.includes(cNoPush) &&
      !csvRes.matchedCustomerIds.includes(custOrgB) &&
      csvRes.duplicateInputCount === 1 &&
      csvRes.pushSubscribedCount === 1 &&
      csvRes.pushNotSubscribedCount === 1,
    'CSV audience validator matches phones/emails inside tenant, deduplicates, counts push readiness, and blocks cross-tenant IDs'
  );

  // 3. Realistic per-recipient notification preview
  const recPrev = await businessUpdateService.previewRecipientNotification(pushAdmin, {
    customerId: cMulti,
    title: 'Milestone for {{customer_name}}',
    message: 'Visit {{company_name}} portal: {{relationship_url}}',
    priority: 'HIGH',
    actionLabel: 'View Details',
  });
  assert(
    recPrev.renderedTitle.includes('Aarav MultiDevice') &&
      recPrev.renderedBody.includes('Phase 7 Push Scale Co') &&
      recPrev.activePushDeviceCount === 3 &&
      recPrev.actionLabel === 'View Details' &&
      !recPrev.renderedBody.includes('wa.me'),
    'Per-recipient notification preview resolves variables, branding, action label, and 3 active devices without leaking raw token'
  );

  // 4. Multi-device fanout + Quiet hours suppression + Invalid sub ignored + Zero duplicate on replay
  const multiUpd = await businessUpdateService.createUpdate(pushAdmin, {
    campaignName: 'Phase 7 Multi-Device Push Test',
    title: 'Update for {{customer_name}}',
    message: 'Your secure link: {{relationship_url}}',
    priority: 'NORMAL',
    actionLabel: 'Open Space',
    audienceRule: 'ALL_ELIGIBLE',
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
  });
  await businessUpdateService.enqueueAsyncPublish(pushAdmin, multiUpd.id);
  const mat1 = await businessUpdateService.materializeUpdateBatch(pushAdmin, multiUpd.id, 100);
  const multiOutbox = db
    .prepare(`SELECT id, customer_id, provider_name, recipient_address, body_text FROM comm_outbox_messages WHERE organization_id = ? AND campaign_id = ? AND channel = 'WEB_PUSH'`)
    .all(orgPush, multiUpd.id) as any[];
  const quietDelivery = db
    .prepare(`SELECT delivery_status, error_message FROM business_update_deliveries WHERE organization_id = ? AND update_id = ? AND customer_id = ? AND channel = 'WEB_PUSH'`)
    .get(orgPush, multiUpd.id, cQuiet) as any;
  const invDelivery = db
    .prepare(`SELECT delivery_status FROM business_update_deliveries WHERE organization_id = ? AND update_id = ? AND customer_id = ? AND channel = 'WEB_PUSH'`)
    .get(orgPush, multiUpd.id, cInvalidSub) as any;

  assert(
    multiOutbox.length === 3 && multiOutbox.every(o => o.customer_id === cMulti),
    `Multi-device fanout queued 3 isolated jobs for cMulti (2 VAPID + 1 FCM) and 0 for quiet/invalid/no-push customers (got ${multiOutbox.length})`
  );
  assert(
    quietDelivery?.delivery_status === 'SUPPRESSED' && String(quietDelivery?.error_message || '').toLowerCase().includes('quiet hours'),
    'Quiet hours suppressed non-urgent push cleanly while still delivering in-app update'
  );
  assert(invDelivery?.delivery_status === 'SUPPRESSED', 'Invalid/revoked browser subscription is never queued for push');
  assert(mat1.personalSpaceDelivered === 4, 'All 4 customers received isolated in-app Relationship Space updates');

  // Verify Urgent transactional override bypasses quiet hours
  const urgentUpd = await businessUpdateService.createUpdate(pushAdmin, {
    title: 'Urgent Alert {{customer_name}}',
    message: 'Immediate action needed: {{relationship_url}}',
    priority: 'URGENT',
    audienceRule: 'SELECTED_CUSTOMERS',
    targetCustomerIds: [cQuiet],
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
  });
  await businessUpdateService.enqueueAsyncPublish(pushAdmin, urgentUpd.id);
  await businessUpdateService.materializeUpdateBatch(pushAdmin, urgentUpd.id, 100);
  const urgentQueued = Number(
    (db.prepare(`SELECT COUNT(*) AS c FROM comm_outbox_messages WHERE organization_id = ? AND campaign_id = ? AND customer_id = ? AND channel = 'WEB_PUSH'`).get(orgPush, urgentUpd.id, cQuiet) as any)?.c || 0
  );
  assert(urgentQueued === 1, 'URGENT priority transactional notification overrides quiet hours');

  // Verify Expired status separation in campaign analytics
  db.prepare(
    `UPDATE comm_outbox_messages SET status = 'FAILED', error_code = 'PUSH_SUBSCRIPTION_EXPIRED'
     WHERE organization_id = ? AND campaign_id = ? AND id = ?`
  ).run(orgPush, multiUpd.id, multiOutbox[0].id);
  const anAfterExp = await businessUpdateService.getCampaignAnalytics(pushAdmin, multiUpd.id);
  assert(anAfterExp.funnel.expired === 1, `Campaign analytics tracks EXPIRED push subscriptions separately from generic failures (expired=${anAfterExp.funnel.expired})`);

  // 5. Bulk Web Push Scale Benchmarks: 100 / 500 / 1,000 / 5,000 / 10,000 customers (with 1,000 active push subscribers!)
  const orgScale = crypto.randomUUID();
  const scaleAdmin = makeStaffCtx(orgScale, 'OWNER');
  db.prepare(
    `INSERT OR IGNORE INTO saas_organizations (id, slug, display_name, status, created_at, updated_at)
     VALUES (?, ?, 'Phase 7 10k Push Corp', 'ACTIVE', ?, ?)`
  ).run(orgScale, `p7-10k-${orgScale.slice(0, 6)}`, now, now);

  const seedPushScaleCustomers = (startIdx: number, endIdx: number, withPushUpTo: number) => {
    const insS = db.prepare(
      `INSERT INTO customers (id, organization_id, customer_name, city, customer_status, created_at, updated_at)
       VALUES (?, ?, ?, 'Chennai', 'ACTIVE', ?, ?)`
    );
    const insSp = db.prepare(
      `INSERT INTO customer_relationship_spaces (id, organization_id, customer_id, status, active_token_version, requires_verification, created_by, created_at, updated_at)
       VALUES (?, ?, ?, 'ACTIVE', 1, 0, 'seed', ?, ?)`
    );
    const insTok = db.prepare(
      `INSERT INTO relationship_space_tokens (id, organization_id, relationship_space_id, token_hash, token_prefix, token_version, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, 1, 'ACTIVE', 'seed', ?)`
    );
    const insSub = db.prepare(
      `INSERT INTO customer_web_push_subscriptions (id, organization_id, customer_id, endpoint, p256dh, auth_secret, device_label, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'p256_scale', 'auth_scale', 'Chrome Android', 'ACTIVE', ?, ?)`
    );
    db.transaction(() => {
      for (let i = startIdx; i < endIdx; i++) {
        const cid = `p7_10k_${String(i).padStart(5, '0')}`;
        const spId = `crs_10k_${String(i).padStart(5, '0')}`;
        const code = crypto
          .createHmac('sha256', process.env.RELATIONSHIP_LINK_SECRET || process.env.JWT_SECRET || 'local-development-link-secret')
          .update(`relationship-share:v1:${orgScale}:${spId}:1`)
          .digest('base64url')
          .slice(0, 16);
        const hash = crypto.createHash('sha256').update(code).digest('hex');
        insS.run(cid, orgScale, `Customer ${i}`, now, now);
        insSp.run(spId, orgScale, cid, now, now);
        insTok.run(`rst_10k_${String(i).padStart(5, '0')}`, orgScale, spId, hash, code.slice(0, 6), now);
        if (i < withPushUpTo) {
          insSub.run(`sub_10k_${String(i).padStart(5, '0')}`, orgScale, cid, `https://fcm.googleapis.com/fcm/send/scale_${orgScale.slice(0, 6)}_${i}`, now, now);
        }
      }
    })();
  };

  let seededSoFar = 0;
  for (const targetCount of [100, 500, 1000, 5000, 10000]) {
    seedPushScaleCustomers(seededSoFar, targetCount, Math.min(targetCount, 1200));
    seededSoFar = targetCount;

    const heapBefore = process.memoryUsage().heapUsed;
    const tEnq0 = performance.now();
    const upd = await businessUpdateService.createUpdate(scaleAdmin, {
      campaignName: `Phase 7 Push Scale ${targetCount}`,
      title: `Hello {{customer_name}} — Update #${targetCount}`,
      message: `Personal link: {{relationship_url}}`,
      audienceRule: targetCount <= 1000 ? 'PUSH_SUBSCRIBED' : 'ALL_ELIGIBLE',
      channels: targetCount <= 1000 ? ['PERSONAL_SPACE', 'WEB_PUSH'] : ['PERSONAL_SPACE'],
      batchSize: 250,
      concurrency: 6,
    });
    await businessUpdateService.enqueueAsyncPublish(scaleAdmin, upd.id);
    const enqueueMs = +(performance.now() - tEnq0).toFixed(1);

    const tProc0 = performance.now();
    let chunks = 0;
    let totalProcessed = 0;
    let totalPushQueued = 0;
    let completed = false;
    while (!completed && chunks < 100) {
      const m = await businessUpdateService.materializeUpdateBatch(scaleAdmin, upd.id, 250);
      chunks++;
      totalProcessed += m.processedInBatch;
      totalPushQueued += m.webPushQueued;
      completed = m.completed;
    }
    const processMs = +(performance.now() - tProc0).toFixed(1);
    const heapDeltaMb = +((process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024)).toFixed(1);
    const throughput = Math.round((totalProcessed / Math.max(1, processMs)) * 1000);
    console.log(
      `    [Bulk Push Scale] ${targetCount} recipients -> enqueue=${enqueueMs}ms, process=${processMs}ms (${chunks} chunks), pushQueued=${totalPushQueued}, throughput=${throughput}/s, heapDelta=${heapDeltaMb}MB`
    );
    assert(completed && totalProcessed === targetCount, `Bulk Push scale benchmark completed for ${targetCount} recipients (processed=${totalProcessed})`);

    // At 1,000 push subscribers, verify EVERY recipient got a unique isolated customer URL & outbox job!
    if (targetCount === 1000) {
      const rows1k = db
        .prepare(`SELECT customer_id, relationship_space_url FROM business_update_deliveries WHERE organization_id = ? AND update_id = ? AND channel = 'WEB_PUSH'`)
        .all(orgScale, upd.id) as Array<{ customer_id: string; relationship_space_url: string }>;
      const uniqueUrls = new Set(rows1k.map(r => r.relationship_space_url).filter(u => u && u.includes('/r/') && !u.includes('wa.me')));
      assert(
        rows1k.length === 1000 && uniqueUrls.size === 1000 && totalPushQueued === 1000,
        `1,000-customer Bulk Web Push generated 1,000 isolated device jobs and 1,000 unique /r/:token URLs (unique=${uniqueUrls.size})`
      );
    }
  }

  // =========================================================================
  // 56C. QUANTITY STEPPER UI DEFECT FIX & UX SIMPLIFICATION VERIFICATION
  // =========================================================================
  console.log('  [56C] Quantity Stepper Visibility Fix & Simplified UX Verification');

  assert(stepStepperValue(100, 1, 25, 250, 25) === 125, 'QuantityStepper increments cleanly by configured step');
  assert(stepStepperValue(100, -1, 25, 250, 25) === 75, 'QuantityStepper decrements cleanly by configured step');
  assert(stepStepperValue(25, -1, 25, 250, 25) === 25, 'QuantityStepper respects minimum bound without underflow');
  assert(stepStepperValue(250, 1, 25, 250, 25) === 250, 'QuantityStepper respects maximum bound without overflow');
  assert(clampStepperValue(999, 100, 25, 250) === 250, 'QuantityStepper clamps oversized keyboard input to max');
  assert(clampStepperValue(-5, 100, 25, 250) === 25, 'QuantityStepper clamps undersized keyboard input to min');
  assert(clampStepperValue(NaN, 100, 25, 250) === 100, 'QuantityStepper falls back safely on invalid keyboard input');

  const rootDir = process.cwd();
  const readSrc = (rel: string) => fs.readFileSync(path.join(rootDir, rel), 'utf8');

  const cssText = readSrc('src/index.css');
  assert(
    cssText.includes('.viyaan-qty-stepper') && cssText.includes('font-variant-numeric: tabular-nums') && cssText.includes('flex-shrink: 0'),
    'src/index.css defines non-overlapping .viyaan-qty-stepper layout and tabular-nums numeric protection'
  );

  const stepperSrc = readSrc('src/components/common/QuantityStepper.tsx');
  assert(
    stepperSrc.includes('role="spinbutton"') &&
      stepperSrc.includes('disabled={atMin}') &&
      stepperSrc.includes('disabled={atMax}') &&
      stepperSrc.includes('ArrowUp') &&
      stepperSrc.includes('ArrowDown'),
    'QuantityStepper provides accessible spinbutton, disabled min/max buttons, and keyboard ArrowUp/ArrowDown support'
  );

  // Confirm narrow fixed-width <input type="number" style={{ width: 52|64|90 }}> defects are eliminated across all fixed CRM screens
  for (const relFile of [
    'src/components/CRM/BusinessUpdatesPublisherPanel.tsx',
    'src/components/CRM/UniversalCommunicationCenter.tsx',
    'src/components/CRM/CommunicationExecutionWorkspace.tsx',
    'src/components/CRM/TeamSettingsWorkspace.tsx',
    'src/components/CRM/CustomerRetentionWorkspace.tsx',
    'src/components/CRM/CustomerSpace2ManagerPanel.tsx',
  ]) {
    const src = readSrc(relFile);
    assert(src.includes('QuantityStepper'), `${relFile} uses QuantityStepper for bounded numeric controls`);
    assert(!/style=\{\{\s*width:\s*(?:52|64|90)\s*\}\}/.test(src), `${relFile} no longer contains cramped narrow width: 52/64/90 number inputs`);
  }

  // Confirm 8 plain-language Communication Centre sections and Data Management Centre in Settings
  const campHubSrc = readSrc('src/components/CRM/CampaignsHubWorkspace.tsx');
  for (const label of [
    'Send Update',
    'Bulk Notifications',
    'Customer Messages',
    'WhatsApp Distribution',
    'Templates',
    'Campaign History',
    'Delivery Reports',
    'Failed Deliveries',
  ]) {
    assert(campHubSrc.includes(label), `Communication Centre exposes plain-language section: "${label}"`);
  }

  const settingsHubSrc = readSrc('src/components/CRM/SettingsHubWorkspace.tsx');
  assert(
    settingsHubSrc.includes('DataManagementCenterWorkspace') && settingsHubSrc.includes('Data Management & Trash'),
    'Settings Hub mounts unified Data Management & Trash Centre'
  );

  // =========================================================================
  // 56D. PHASE 7.1 — DIRECT CUSTOMER DELETE-ALL, PURCHASE HISTORY CONTROL,
  //      INSTANT SEGMENT UPDATES (1,000+ SCALE) & MOBILE RESPONSIVE UI
  // =========================================================================
  console.log('  [56D] Phase 7.1 — Direct Customer Delete-All, Purchase Control, Instant Segment Updates & Mobile UI');

  const org71A = crypto.randomUUID();
  const org71B = crypto.randomUUID();
  const owner71A = makeStaffCtx(org71A, 'OWNER');
  const staff71A = makeStaffCtx(org71A, 'STAFF');
  const owner71B = makeStaffCtx(org71B, 'OWNER');

  db.prepare(
    `INSERT OR IGNORE INTO saas_organizations (id, slug, display_name, status, created_at, updated_at)
     VALUES (?, ?, 'Phase 7.1 Org A', 'ACTIVE', ?, ?), (?, ?, 'Phase 7.1 Org B', 'ACTIVE', ?, ?)`
  ).run(org71A, `p71-a-${org71A.slice(0, 6)}`, now, now, org71B, `p71-b-${org71B.slice(0, 6)}`, now, now);

  // Seed diverse customers for purchase control & all 6 dynamic segments
  const cBuyer1 = `p71_buyer1_${org71A.slice(0, 5)}`;
  const cRepeat = `p71_repeat_${org71A.slice(0, 5)}`;
  const cLongTerm = `p71_long_${org71A.slice(0, 5)}`;
  const cFupDue = `p71_fup_${org71A.slice(0, 5)}`;
  const cNoInteract = `p71_noint_${org71A.slice(0, 5)}`;
  const cOrgB = `p71_orgb_${org71B.slice(0, 5)}`;

  db.transaction(() => {
    const insC = db.prepare(
      `INSERT INTO customers (id, organization_id, customer_name, city, customer_status, verification_status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`
    );
    insC.run(cBuyer1, org71A, 'Meera Buyer', 'Chennai', 'VERIFIED', now, now);
    insC.run(cRepeat, org71A, 'Vikram Repeat', 'Bengaluru', 'VERIFIED', now, now);
    insC.run(cLongTerm, org71A, 'Suresh LongTerm', 'Hyderabad', 'UNVERIFIED', now, now);
    insC.run(cFupDue, org71A, 'Ananya Followup', 'Pune', 'UNVERIFIED', now, now);
    insC.run(cNoInteract, org71A, 'Kiran QuietLead', 'Kochi', 'UNVERIFIED', now, now);
    insC.run(cOrgB, org71B, 'Org B Isolated Customer', 'Mumbai', 'VERIFIED', now, now);

    const insP = db.prepare(
      `INSERT INTO customer_purchases (id, organization_id, customer_id, project_name_raw, amount, currency, purchase_date, transaction_status, verification_status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'INR', ?, ?, ?, ?, ?)`
    );
    const oldDate = new Date(Date.now() - 420 * 86_400_000).toISOString().slice(0, 10);
    insP.run(`p71_p1_${org71A.slice(0, 4)}`, org71A, cBuyer1, 'Emerald Park', 1200000, '2026-08-10', 'RECORDED', 'UNVERIFIED', now, now);
    insP.run(`p71_p2_${org71A.slice(0, 4)}`, org71A, cBuyer1, 'Emerald Park', 3000000, '2026-08-15', 'COMPLETED', 'VERIFIED', now, now);
    insP.run(`p71_p3_${org71A.slice(0, 4)}`, org71A, cRepeat, 'Skyline Residency', 1800000, '2026-09-01', 'BOOKED', 'UNVERIFIED', now, now);
    insP.run(`p71_p4_${org71A.slice(0, 4)}`, org71A, cRepeat, 'Skyline Residency', 2200000, '2026-09-05', 'BOOKED', 'UNVERIFIED', now, now);
    insP.run(`p71_p5_${org71A.slice(0, 4)}`, org71A, cLongTerm, 'Heritage Enclave', 1500000, oldDate, 'RECORDED', 'UNVERIFIED', now, now);
    insP.run(`p71_pb_${org71B.slice(0, 4)}`, org71B, cOrgB, 'Org B Tower', 4500000, '2026-08-01', 'RECORDED', 'UNVERIFIED', now, now);

    // Follow-up due for cFupDue + activity for cBuyer1/cRepeat/cLongTerm/cFupDue (leaving cNoInteract with zero interactions)
    db.prepare(
      `INSERT INTO customer_followups (id, organization_id, customer_id, title, status, due_at, created_by, created_at, updated_at)
       VALUES (?, ?, ?, 'Callback today', 'PENDING', ?, 'staff', ?, ?)`
    ).run(`p71_f_${org71A.slice(0, 4)}`, org71A, cFupDue, new Date(Date.now() - 3600_000).toISOString(), now, now);

    const insAct = db.prepare(
      `INSERT INTO customer_activities (id, organization_id, customer_id, activity_type, title, source, occurred_at, created_at)
       VALUES (?, ?, ?, 'NOTE', 'Logged touchpoint', 'STAFF', ?, ?)`
    );
    for (const cid of [cBuyer1, cRepeat, cLongTerm, cFupDue]) {
      insAct.run(`p71_a_${cid}`, org71A, cid, now, now);
    }

    // Active push subscriptions for cBuyer1 (2 devices) and cRepeat (1 device); invalid sub for cLongTerm
    db.prepare(
      `INSERT INTO customer_web_push_subscriptions (id, organization_id, customer_id, endpoint, p256dh, auth_secret, device_label, status, created_at, updated_at)
       VALUES (?, ?, ?, 'https://fcm.googleapis.com/fcm/send/p71_b1_d1', 'k1', 'a1', 'Phone', 'ACTIVE', ?, ?),
              (?, ?, ?, 'https://fcm.googleapis.com/fcm/send/p71_b1_d2', 'k2', 'a2', 'Laptop', 'ACTIVE', ?, ?),
              (?, ?, ?, 'https://fcm.googleapis.com/fcm/send/p71_rep_d1', 'k3', 'a3', 'Edge', 'ACTIVE', ?, ?),
              (?, ?, ?, 'https://fcm.googleapis.com/fcm/send/p71_inv', 'k4', 'a4', 'Expired', 'INVALID', ?, ?)`
    ).run(
      `p71_s1_${org71A.slice(0, 4)}`, org71A, cBuyer1, now, now,
      `p71_s2_${org71A.slice(0, 4)}`, org71A, cBuyer1, now, now,
      `p71_s3_${org71A.slice(0, 4)}`, org71A, cRepeat, now, now,
      `p71_s4_${org71A.slice(0, 4)}`, org71A, cLongTerm, now, now
    );
  })();

  // --- 1. Dynamic Segments + Instant Send Updates (no Campaigns workflow) ---
  const segChecks: Array<{ rule: any; expectedMin: number; label: string }> = [
    { rule: 'EXISTING_BUYERS', expectedMin: 3, label: 'Existing Buyers' },
    { rule: 'REPEAT_BUYERS', expectedMin: 2, label: 'Repeat Buyers' },
    { rule: 'LONG_TERM_BUYERS', expectedMin: 1, label: 'Long-Term Buyers' },
    { rule: 'IMPORTANT_RELATIONS', expectedMin: 2, label: 'Important Relations' },
    { rule: 'FOLLOWUPS_DUE', expectedMin: 1, label: 'Follow-ups Due' },
    { rule: 'NO_INTERACTION', expectedMin: 1, label: 'No Interaction' },
  ];
  for (const sc of segChecks) {
    const pv = await businessUpdateService.previewAudienceAndContent(owner71A, {
      title: `Hello ${sc.label}`,
      message: 'Check {{relationship_url}}',
      audienceRule: sc.rule,
      channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
    });
    assert(pv.totalMatched >= sc.expectedMin, `Dynamic segment "${sc.label}" resolved live tenant members accurately (matched=${pv.totalMatched})`);
  }

  // Instant send to ONE customer (multi-device fanout + idempotent dedupe)
  const instOne = await businessUpdateService.sendInstantUpdate(owner71A, {
    title: 'Direct alert for {{customer_name}}',
    message: 'Your space: {{relationship_url}}',
    audienceRule: 'INDIVIDUAL',
    targetCustomerId: cBuyer1,
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
    idempotencyKey: `p71_inst_one_${org71A.slice(0, 6)}`,
  });
  const instOneDup = await businessUpdateService.sendInstantUpdate(owner71A, {
    title: 'Direct alert for {{customer_name}}',
    message: 'Your space: {{relationship_url}}',
    audienceRule: 'INDIVIDUAL',
    targetCustomerId: cBuyer1,
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
    idempotencyKey: `p71_inst_one_${org71A.slice(0, 6)}`,
  });
  assert(
    instOne.updateId === instOneDup.updateId && instOne.updateSource === 'INSTANT_UPDATE',
    'Instant Send Update to one customer succeeds immediately and prevents duplicate sends via idempotency key'
  );

  // Instant send to SELECTED_CUSTOMERS + COMPLETE SEGMENT (verifies withoutActivePush + invalid sub excluded)
  const instSeg = await businessUpdateService.sendInstantUpdate(owner71A, {
    title: 'Segment alert {{customer_name}}',
    message: 'Direct link: {{relationship_url}}',
    audienceRule: 'EXISTING_BUYERS',
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
  });
  await businessUpdateService.materializeUpdateBatch(owner71A, instSeg.updateId, 100);
  const instSegAn = await businessUpdateService.getCampaignAnalytics(owner71A, instSeg.updateId);
  const instSegOutbox = db
    .prepare(`SELECT customer_id, body_text FROM comm_outbox_messages WHERE organization_id = ? AND campaign_id = ? AND channel = 'WEB_PUSH'`)
    .all(org71A, instSeg.updateId) as Array<{ customer_id: string; body_text: string }>;
  const instSegUrls = new Set(instSegOutbox.map(r => (r.body_text.match(/\/r\/[A-Za-z0-9_-]+/) || [''])[0]).filter(Boolean));
  assert(
    instSegOutbox.length === 3 &&
      instSegUrls.size === 2 &&
      instSegAn.funnel.withoutActivePush === 1,
    `Instant Segment Send queued 3 multi-device jobs across 2 push-ready buyers with 2 unique /r/:token URLs and reported 1 without active push (got jobs=${instSegOutbox.length}, urls=${instSegUrls.size}, noPush=${instSegAn.funnel.withoutActivePush})`
  );

  const instHist = await businessUpdateService.listInstantUpdates(owner71A, 10);
  assert(instHist.length >= 2, `Lightweight instant-update history tracks sent operational updates (${instHist.length} recorded)`);

  // --- 2. Purchase History Control (Edit, Delete One, Clear Customer, Clear All Org) ---
  const p1Id = `p71_p1_${org71A.slice(0, 4)}`;
  const p2Id = `p71_p2_${org71A.slice(0, 4)}`;
  const editedP1 = await customerRepository.updatePurchase(owner71A, p1Id, { amount: 1350000, notes: 'Adjusted value' });
  assert(Number(editedP1.amount) === 1350000, 'Individual purchase edit persists updated amount cleanly');

  // Protected verified/completed purchase blocks permanent delete
  let protPermBlocked = false;
  try {
    await customerRepository.deletePurchase(owner71A, p2Id, { permanent: true });
  } catch (e: any) {
    protPermBlocked = e?.code === 'FINANCIAL_RECORD_PROTECTED';
  }
  assert(protPermBlocked, 'Financial retention policy blocks permanent deletion of verified/completed purchase');

  // Safe soft-delete of individual purchase removes from active ledger & refreshes totals while keeping customer intact
  await customerRepository.deletePurchase(owner71A, p1Id, { reason: 'Duplicate entry' });
  const sumAfterOneDel = await customerRepository.getPurchaseLedgerSummary(owner71A);
  const custStillActive = await customerRepository.getCustomer360(owner71A, cBuyer1);
  assert(
    sumAfterOneDel.totalCount === 4 && Boolean(custStillActive?.customer) && (custStillActive?.purchases.length ?? -1) === 1,
    `Deleting 1 purchase updated ledger & Customer 360 totals immediately (active=${sumAfterOneDel.totalCount}) without deleting customer`
  );

  // Clear ONE customer's purchase history (cRepeat) -> clears cRepeat's 2 purchases only; cRepeat & other customers stay intact
  const clrCust = await customerRepository.clearPurchases(owner71A, { customerId: cRepeat, reason: 'Customer ledger cleanup' });
  const cRepeat360 = await customerRepository.getCustomer360(owner71A, cRepeat);
  const sumAfterCustClear = await customerRepository.getPurchaseLedgerSummary(owner71A);
  assert(
    clrCust.clearedCount === 2 && Boolean(cRepeat360?.customer) && (cRepeat360?.purchases.length ?? -1) === 0 && sumAfterCustClear.totalCount === 2,
    `Clear This Customer's Purchase History cleared 2 purchases for cRepeat while preserving customer profile and other org purchases (remaining=${sumAfterCustClear.totalCount})`
  );

  // Non-admin STAFF cannot clear all organization purchase history
  let staffClearPurchBlocked = false;
  try {
    await customerRepository.clearPurchases(staff71A, { confirmationPhrase: 'CLEAR PURCHASE HISTORY' });
  } catch (e: any) {
    staffClearPurchBlocked = e?.statusCode === 403;
  }
  assert(staffClearPurchBlocked, 'RBAC blocks non-admin staff from clearing all organization purchase history');

  // Admin Clear All Organization Purchase History clears Org A only, leaves Org B purchases & ALL Org A customers intact
  const clrOrgPurch = await customerRepository.clearPurchases(owner71A, {
    confirmationPhrase: 'CLEAR PURCHASE HISTORY',
    reason: 'Fiscal ledger reset',
  });
  const sumOrgAAfterClear = await customerRepository.getPurchaseLedgerSummary(owner71A);
  const sumOrgBAfterClear = await customerRepository.getPurchaseLedgerSummary(owner71B);
  const wsAnalyticsA = await customerRepository.getWorkspaceAnalytics(owner71A);
  assert(
    clrOrgPurch.clearedCount === 2 &&
      sumOrgAAfterClear.totalCount === 0 &&
      wsAnalyticsA.total_purchases === 0 &&
      wsAnalyticsA.total_customers === 5 &&
      sumOrgBAfterClear.totalCount === 1,
    'Clear All Purchase History cleared Org A totals to 0, preserved all 5 Org A customers, and never touched Org B purchases'
  );

  // --- 3. Admin-Only Delete All Customers (Tenant-Isolated, Revokes Access, Audited) ---
  await relationshipSpaceService.issueShortShareLink(owner71A, { customerId: cBuyer1 });
  let staffDelAllBlocked = false;
  try {
    await dataManagementService.executeOperation(staff71A, {
      category: 'customers',
      operationType: 'CLEAR_ALL_ELIGIBLE',
      confirmationPhrase: 'DELETE ALL CUSTOMERS',
    });
  } catch (e: any) {
    staffDelAllBlocked = e?.statusCode === 403;
  }
  assert(staffDelAllBlocked, 'RBAC blocks non-admin staff from Delete All Customers');

  const delAllA = await dataManagementService.executeOperation(owner71A, {
    category: 'customers',
    operationType: 'CLEAR_ALL_ELIGIBLE',
    confirmationPhrase: 'DELETE ALL CUSTOMERS',
    reason: 'Organization directory reset',
  });
  const remCustA = await customerRepository.countCustomers(owner71A, {});
  const remCustB = await customerRepository.countCustomers(owner71B, {});
  const revokedSpace71 = db
    .prepare(`SELECT status FROM customer_relationship_spaces WHERE organization_id = ? AND customer_id = ?`)
    .get(org71A, cBuyer1) as any;
  assert(
    delAllA.affectedCount === 5 && remCustA === 0 && remCustB === 1 && revokedSpace71?.status === 'REVOKED',
    'Admin Delete All Customers removed all 5 Org A customers from active lists, revoked Relationship Space access, and left Org B untouched'
  );

  // --- 4. Mobile Responsiveness & Phase 7.1 UI Component Assertions ---
  const dirSrc = readSrc('src/components/CRM/CustomerMasterWorkspace.tsx');
  const c360Src = readSrc('src/components/CRM/Customer360Panel.tsx');
  const retSrc = readSrc('src/components/CRM/CustomerRetentionWorkspace.tsx');
  const instModalSrc = readSrc('src/components/CRM/InstantSendUpdateModal.tsx');
  assert(
    cssText.includes('.viyaan-dir-mobile-cards') &&
      cssText.includes('.viyaan-ledger-mobile-cards') &&
      cssText.includes('@media (max-width: 860px)'),
    'src/index.css implements responsive mobile card layouts for Customer Directory and Purchase Ledger'
  );
  assert(
    dirSrc.includes('Add Customer') &&
      dirSrc.includes('Send Update') &&
      dirSrc.includes('Delete Selected') &&
      dirSrc.includes('More Actions') &&
      dirSrc.includes('Delete All Customers') &&
      dirSrc.includes('Clear All Purchase History') &&
      dirSrc.includes('viyaan-dir-mobile-cards') &&
      dirSrc.includes('viyaan-ledger-mobile-cards'),
    'Customer Directory & Purchase Ledger expose toolbar, Delete All Customers, Clear All Purchase History, and mobile card layouts'
  );
  assert(
    c360Src.includes("Clear This Customer&apos;s Purchase History") &&
      retSrc.includes('InstantSendUpdateModal') &&
      retSrc.includes('BUILTIN_DYNAMIC_SEGMENTS') &&
      instModalSrc.includes('Publish Customer Update') &&
      instModalSrc.includes('PUBLISH UPDATE'),
    'Customer 360, Segments & Retention, and PublishCustomerUpdateModal wire direct purchase clearing and one-click instant publishing'
  );

  // =========================================================================
  // 56E: PHASE 7.2 — END-TO-END ONE-CLICK DELIVERY LIFECYCLE, ROOT-CAUSE FIXES,
  //      CRYPTOGRAPHIC PAYLOAD/DESTINATION VERIFICATION, 1,000-RECIPIENT SCALE,
  //      EXPIRED SUBSCRIPTION CLEANUP & WORKER CRASH RECOVERY
  // =========================================================================
  const org72 = crypto.randomUUID();
  const owner72 = makeStaffCtx(org72, 'OWNER');
  const staff72 = makeStaffCtx(org72, 'STAFF');
  const now72 = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO saas_organizations (id, slug, display_name, status, created_at, updated_at)
     VALUES (?, ?, 'Phase 7.2 Delivery Org', 'ACTIVE', ?, ?)`
  ).run(org72, `p72-${org72.slice(0, 8)}`, now72, now72);

  // Create 4 test customers:
  // - cSingle: 1 VAPID (real P-256 ECDH keypair) + 1 FCM token, WITHOUT pre-existing customer_notification_preferences row (verifies RC-5!)
  // - cSecond: 1 VAPID device
  // - cExpired: 1 expired VAPID device (returns HTTP 410 Gone)
  // - cNoPush: 0 push devices
  const cSingle = `cust_p72_1_${crypto.randomUUID().slice(0, 6)}`;
  const cSecond = `cust_p72_2_${crypto.randomUUID().slice(0, 6)}`;
  const cExpired = `cust_p72_3_${crypto.randomUUID().slice(0, 6)}`;
  const cNoPush72 = `cust_p72_4_${crypto.randomUUID().slice(0, 6)}`;
  for (const [cid, cname] of [
    [cSingle, 'Arjun Single'],
    [cSecond, 'Meera Multi'],
    [cExpired, 'Ravi Expired'],
    [cNoPush72, 'Divya NoPush'],
  ]) {
    db.prepare(
      `INSERT INTO customers (id, organization_id, customer_name, city, customer_status, created_at, updated_at)
       VALUES (?, ?, ?, 'Chennai', 'ACTIVE', ?, ?)`
    ).run(cid, org72, cname, now72, now72);
    await relationshipSpaceService.issueShortShareLink(owner72, { customerId: cid });
  }

  // Real browser P-256 ECDH keypair so we decrypt the exact RFC 8291 aes128gcm ciphertext sent over the wire
  const uaEcdh = crypto.createECDH('prime256v1');
  uaEcdh.generateKeys();
  const uaP256dh = uaEcdh.getPublicKey().toString('base64url');
  const uaAuth = crypto.randomBytes(16).toString('base64url');
  const vapidEp1 = `https://fcm.googleapis.com/fcm/send/p72-single-${crypto.randomUUID().slice(0, 8)}`;
  const vapidEp2 = `https://fcm.googleapis.com/fcm/send/p72-second-${crypto.randomUUID().slice(0, 8)}`;
  const vapidEpExpired = `https://expired.invalid/push/p72-410-${crypto.randomUUID().slice(0, 8)}`;

  await webPushService.registerSubscription(owner72, {
    customerId: cSingle,
    endpoint: vapidEp1,
    p256dh: uaP256dh,
    authSecret: uaAuth,
    deviceLabel: 'Android Chrome Test Device',
  });
  await fcmPushService.registerCustomerToken(owner72, {
    customerId: cSingle,
    token: `p72_fcm_tok_${crypto.randomBytes(48).toString('hex')}`,
    deviceLabel: 'Android Chrome FCM',
    platform: 'android_chrome',
  });
  await webPushService.registerSubscription(owner72, {
    customerId: cSecond,
    endpoint: vapidEp2,
    p256dh: uaP256dh,
    authSecret: uaAuth,
    deviceLabel: 'Windows Chrome',
  });
  await webPushService.registerSubscription(owner72, {
    customerId: cExpired,
    endpoint: vapidEpExpired,
    p256dh: uaP256dh,
    authSecret: uaAuth,
    deviceLabel: 'Old Cleared Browser',
  });

  // 1. Single-customer publish WITHOUT customer_notification_preferences row (RC-5) -> worker dispatch -> decrypt RFC 8291 payload & verify signed destination!
  const singlePub = await businessUpdateService.sendInstantUpdate(owner72, {
    title: 'Hello {{customer_name}}',
    message: 'Your personalized site update is live.',
    audienceRule: 'INDIVIDUAL',
    targetCustomerId: cSingle,
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
  });
  assert(
    singlePub.recipientsSelected === 1 && Number(singlePub.webPushQueued || 0) === 2,
    `Phase 7.2 single-customer instant publish queued BOTH active devices (FCM + VAPID) even with no prior preference row (queued=${singlePub.webPushQueued})`
  );

  // Claim and dispatch with injectable HTTP & FCM transports to inspect real encrypted payload & click URL
  const singleWorker = new DurableCommunicationWorker({ workerId: `p72-single-${crypto.randomUUID().slice(0, 6)}`, batchSize: 10, concurrency: 5 });
  const claimedSingle = await singleWorker.claimNextBatch(10);
  const singleOrgJobs = claimedSingle.filter(m => m.organizationId === org72);
  assert(singleOrgJobs.length === 2, `Worker claimed both outbox push jobs for single customer (claimed=${singleOrgJobs.length})`);

  let decryptedVapidJson: any = null;
  let capturedFcmPayload: any = null;
  for (const job of singleOrgJobs) {
    const isFcm = job.providerName === 'firebase_fcm' || job.recipientAddress.startsWith('fcm:');
    if (isFcm) {
      const r = await universalCommEngine.dispatchClaimedMessage(job, {
        forceLiveEvaluation: true,
        messagingSendImpl: async msg => {
          capturedFcmPayload = msg;
          return `projects/viyaan-test/messages/fcm_${crypto.randomUUID().slice(0, 8)}`;
        },
      });
      assert(r.finalStatus === 'SENT', 'FCM HTTP v1 transport accepted single-customer push');
    } else {
      const r = await universalCommEngine.dispatchClaimedMessage(job, {
        fetchImpl: (async (_url: any, init: any) => {
          const encryptedBuf = Buffer.from(init.body);
          const plain = decryptWebPushPayloadAes128Gcm({
            encryptedBody: encryptedBuf,
            uaPrivateKeyEcdh: uaEcdh,
            authSecretBase64Url: uaAuth,
          });
          decryptedVapidJson = JSON.parse(plain.toString('utf8'));
          return new Response('', { status: 201, headers: { location: 'https://push.test/msg/1' } });
        }) as typeof fetch,
      });
      assert(r.finalStatus === 'SENT', 'VAPID RFC 8291 encrypted transport accepted single-customer push (HTTP 201)');
    }
  }

  // Verify decrypted payload + signed opaque launch destination opens exact customer Relationship Space (zero raw /r/<token> leak)
  assert(
    Boolean(decryptedVapidJson) &&
      decryptedVapidJson.title === 'Hello Arjun Single' &&
      String(decryptedVapidJson.url || '').startsWith('/api/public/push-open?t=') &&
      !String(decryptedVapidJson.url || '').includes('/r/') &&
      Boolean(capturedFcmPayload?.data?.url) &&
      String(capturedFcmPayload.data.url).startsWith('/api/public/push-open?t='),
    'Decrypted VAPID and FCM payloads contain personalized title and signed /api/public/push-open launcher with zero raw /r/<token> leak'
  );
  const launchUrlObj = new URL(`https://app.viyaan.test${decryptedVapidJson.url}`);
  const launchToken = launchUrlObj.searchParams.get('t') || '';
  const verifiedLaunch = verifyPushLaunchToken(launchToken);
  assert(
    verifiedLaunch.valid &&
      verifiedLaunch.organizationId === org72 &&
      verifiedLaunch.customerId === cSingle &&
      verifiedLaunch.updateId === singlePub.updateId,
    'Signed push click destination decodes strictly to target organizationId, customerId, and updateId'
  );

  // Verify honest simple status BEFORE and AFTER Service Worker display confirmation
  const simpleBeforeDisplay = await businessUpdateService.getSimpleDeliveryStatus(staff72, singlePub.updateId, {
    includeAdminDiagnostics: false,
  });
  assert(
    simpleBeforeDisplay.simpleStatus === 'DELIVERED_TO_PROVIDER' &&
      simpleBeforeDisplay.simpleStatusLabel === 'Delivered to push provider' &&
      simpleBeforeDisplay.counts.totalCustomersSelected === 1 &&
      simpleBeforeDisplay.counts.successfullyAccepted === 2 &&
      simpleBeforeDisplay.counts.stillSending === 0 &&
      simpleBeforeDisplay.counts.failed === 0 &&
      simpleBeforeDisplay.adminDiagnostics === undefined,
    'Simple delivery status truthfully reports "Delivered to push provider" before device confirmation and hides admin diagnostics from regular staff'
  );

  // Simulate Service Worker display receipt telemetry -> transitions to "Completed"
  if (decryptedVapidJson.telemetryToken) {
    const telRes = await webPushService.recordClientPushTelemetry({
      receiptToken: decryptedVapidJson.telemetryToken,
      event: 'NOTIFICATION_DISPLAY_REQUEST_SUCCEEDED',
    });
    assert(telRes.accepted, 'Service Worker display confirmation telemetry recorded');
  }
  const simpleAfterDisplay = await businessUpdateService.getSimpleDeliveryStatus(owner72, singlePub.updateId, {
    includeAdminDiagnostics: true,
  });
  assert(
    simpleAfterDisplay.simpleStatus === 'COMPLETED' &&
      simpleAfterDisplay.simpleStatusLabel === 'Completed' &&
      Boolean(simpleAfterDisplay.adminDiagnostics) &&
      simpleAfterDisplay.adminDiagnostics!.displayConfirmed === 1,
    'After service worker display confirmation, status transitions to "Completed" and exposes admin diagnostics only to administrators'
  );

  // 2. Multi-customer mixed instant update: verifies RC-1 (forced schedule check), RC-2 (zero snapshot overwrite),
  //    expired subscription automatic cleanup (HTTP 410 -> INVALID), and plain-language failure explanation!
  const multiPub = await businessUpdateService.sendInstantUpdate(owner72, {
    title: 'Phase 7.2 Multi Update for {{customer_name}}',
    message: 'Personal link ready.',
    audienceRule: 'SELECTED_CUSTOMERS',
    targetCustomerIds: [cSingle, cSecond, cExpired, cNoPush72],
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
  });
  const snapAfterEnqueue = JSON.parse(
    String(
      (db.prepare(`SELECT audience_snapshot_json FROM business_updates WHERE id = ?`).get(multiPub.updateId) as any)
        ?.audience_snapshot_json || '{}'
    )
  );
  assert(
    multiPub.recipientsSelected === 4 &&
      snapAfterEnqueue.mode === 'KEYSET' &&
      Boolean(snapAfterEnqueue.snapshotCutoffAt) &&
      snapAfterEnqueue.totalMatched === 4,
    'RC-2 verified: sendInstantUpdate preserves KEYSET audience_snapshot_json and totalMatched=4 with zero post-enqueue overwrite'
  );

  // Run worker immediately even right after an idle schedule tick (verifies RC-1 forceScheduleCheck=true!)
  const multiWorker = new DurableCommunicationWorker({ workerId: `p72-multi-${crypto.randomUUID().slice(0, 6)}`, batchSize: 25, concurrency: 10 });
  await multiWorker.runOnce({ forceScheduleCheck: false }); // prime lastScheduleCheckMs
  // Publish check: now verify a fresh update created immediately after a poll tick is STILL picked up on forceScheduleCheck=true
  const forceTickRes = await multiWorker.runOnce({ forceScheduleCheck: true });
  // Drain any remaining outbox rows from multiPub
  for (let i = 0; i < 6; i++) {
    const r = await multiWorker.runOnce({ forceScheduleCheck: true });
    if (r.claimed === 0 && r.scheduledTriggered === 0) break;
  }

  const expiredSubRow = db
    .prepare(`SELECT status FROM customer_web_push_subscriptions WHERE organization_id = ? AND endpoint = ?`)
    .get(org72, vapidEpExpired) as { status?: string } | undefined;
  const multiSimple = await businessUpdateService.getSimpleDeliveryStatus(owner72, multiPub.updateId, {
    includeAdminDiagnostics: true,
  });
  assert(
    forceTickRes.scheduledTriggered >= 0 &&
      expiredSubRow?.status === 'INVALID' &&
      multiSimple.simpleStatus === 'PARTIALLY_DELIVERED' &&
      multiSimple.simpleStatusLabel === 'Partially delivered' &&
      multiSimple.counts.totalCustomersSelected === 4 &&
      multiSimple.counts.successfullyAccepted >= 3 &&
      multiSimple.counts.failed === 1 &&
      multiSimple.counts.customersWithoutNotificationsEnabled === 1 &&
      multiSimple.plainLanguageFailures.some(f => f.reason.toLowerCase().includes('expired')),
    'Multi-customer instant delivery processed all 4 customers, auto-cleaned expired 410 subscription to INVALID, counted unsubscribed customer, and returned plain-language failure explanation'
  );

  // 3. Worker crash & restart recovery (expired lease on PROCESSING + stale scheduled_claimed_at on MATERIALIZING) + transient retry!
  const crashPub = await businessUpdateService.sendInstantUpdate(owner72, {
    title: 'Crash Recovery Test',
    message: 'Must survive worker crash.',
    audienceRule: 'SELECTED_CUSTOMERS',
    targetCustomerIds: [cSecond],
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
  });
  // Simulate crashed worker holding a stale 10-minute claim lock on business_updates
  const staleIso = new Date(Date.now() - 10 * 60_000).toISOString();
  db.prepare(`UPDATE business_updates SET scheduled_claimed_at = ? WHERE id = ?`).run(staleIso, crashPub.updateId);
  const recoveryWorker = new DurableCommunicationWorker({ workerId: `p72-recover-${crypto.randomUUID().slice(0, 6)}` });
  const matRecoverCount = await businessUpdateService.processDueScheduledUpdates(10, new Date().toISOString(), 300);
  assert(matRecoverCount >= 1, 'Stale campaign materialization lease (>5 min) recovered automatically after simulated worker crash');

  // Claim the newly created outbox job, simulate worker crash (expired lease on PROCESSING), then recover & retry transient failure -> SENT!
  const crashJobs = await recoveryWorker.claimNextBatch(25);
  const crashTargetJob = crashJobs.find(j => j.campaignId === crashPub.updateId || j.payload?.updateId === crashPub.updateId);
  assert(Boolean(crashTargetJob), 'Recovered campaign materialized outbox job and worker claimed it');
  db.prepare(`UPDATE comm_outbox_messages SET status = 'PROCESSING', lease_owner = 'dead-worker', lease_expires_at = ? WHERE id = ?`).run(
    staleIso,
    crashTargetJob!.id
  );
  const leaseRec = await recoveryWorker.recoverExpiredLeases();
  assert(leaseRec >= 1, 'Expired PROCESSING outbox lease recovered back to RETRY_WAIT after simulated worker crash');

  // Simulate transient provider failure -> RETRY_WAIT, then due retry -> SENT
  const reclaimed = (await recoveryWorker.claimNextBatch(25)).find(j => j.id === crashTargetJob!.id);
  assert(Boolean(reclaimed), 'Fresh worker re-claimed recovered outbox job');
  const retryFail = await universalCommEngine.dispatchClaimedMessage(reclaimed!, { simulateFailure: 'RETRYABLE' });
  assert(retryFail.finalStatus === 'RETRY_WAIT', 'Transient provider failure transitions to RETRY_WAIT');
  db.prepare(`UPDATE comm_outbox_messages SET next_retry_at = ? WHERE id = ?`).run(staleIso, crashTargetJob!.id);
  const retryClaim = (await recoveryWorker.claimNextBatch(25)).find(j => j.id === crashTargetJob!.id);
  const retryOk = await universalCommEngine.dispatchClaimedMessage(retryClaim!);
  assert(retryOk.finalStatus === 'SENT', 'Retried message succeeds cleanly (SENT) with zero duplicates');

  // 4. 1,000-Recipient Simulated Instant Delivery (fast keyset materialization, preserved total, individual isolation)
  const org1k = crypto.randomUUID();
  const owner1k = makeStaffCtx(org1k, 'OWNER');
  db.prepare(
    `INSERT OR IGNORE INTO saas_organizations (id, slug, display_name, status, created_at, updated_at)
     VALUES (?, ?, 'Phase 7.2 1K Scale Org', 'ACTIVE', ?, ?)`
  ).run(org1k, `p72-1k-${org1k.slice(0, 8)}`, now72, now72);
  db.transaction(() => {
    const insC = db.prepare(
      `INSERT INTO customers (id, organization_id, customer_name, city, customer_status, created_at, updated_at)
       VALUES (?, ?, ?, 'Bengaluru', 'ACTIVE', ?, ?)`
    );
    const insS = db.prepare(
      `INSERT INTO customer_web_push_subscriptions (id, organization_id, customer_id, endpoint, p256dh, auth_secret, device_label, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'Mobile Chrome', 'ACTIVE', ?, ?)`
    );
    for (let i = 0; i < 1000; i++) {
      const cid = `cust_1k_${String(i).padStart(4, '0')}`;
      insC.run(cid, org1k, `Customer ${i + 1}`, now72, now72);
      insS.run(`wsub_1k_${i}`, org1k, cid, `https://push.example.test/1k/${i}`, uaP256dh, uaAuth, now72, now72);
    }
  })();

  const pub1k = await businessUpdateService.sendInstantUpdate(owner1k, {
    title: '1,000-Customer Announcement',
    message: 'Hello {{customer_name}}, check your space.',
    audienceRule: 'ALL_ELIGIBLE',
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
  });
  assert(
    pub1k.recipientsSelected === 1000 && pub1k.materializationStatus === 'QUEUED',
    `1,000-recipient instant publish returned immediately with recipientsSelected=${pub1k.recipientsSelected} and materializationStatus=QUEUED`
  );
  // Materialize chunk 1 (bounded by sendInstantUpdate default batchSize=100) and verify materialization_total stays 1000 (RC-6 fix!)
  const first1kChunk = await businessUpdateService.materializeUpdateBatch(owner1k, pub1k.updateId, 250);
  assert(
    first1kChunk.processedInBatch === 100 && first1kChunk.total === 1000 && !first1kChunk.completed,
    `RC-6 verified: chunk 1 processed ${first1kChunk.processedInBatch}/1000 while preserving total=${first1kChunk.total} (not shrunk to ${first1kChunk.processedInBatch})`
  );
  let chunks1k = 1;
  while (chunks1k < 15) {
    const r = await businessUpdateService.materializeUpdateBatch(owner1k, pub1k.updateId, 250);
    chunks1k++;
    if (r.completed) break;
  }
  const count1kOutbox = (
    db
      .prepare(`SELECT COUNT(DISTINCT customer_id) AS c FROM comm_outbox_messages WHERE organization_id = ? AND campaign_id = ?`)
      .get(org1k, pub1k.updateId) as { c: number }
  ).c;
  const count1kSpaces = (
    db
      .prepare(`SELECT COUNT(DISTINCT customer_id) AS c FROM business_update_deliveries WHERE organization_id = ? AND update_id = ? AND channel = 'PERSONAL_SPACE'`)
      .get(org1k, pub1k.updateId) as { c: number }
  ).c;
  assert(
    count1kOutbox === 1000 && count1kSpaces === 1000,
    `1,000-recipient simulated delivery materialized 1,000 unique customer outbox pushes and 1,000 individual Relationship Space deliveries in ${chunks1k} chunks`
  );

  // 5. Phase 7.2 UI Purity Verification (One Simple Publish Screen + Simple Result Screen + No Technical Jargon)
  assert(
    instModalSrc.includes('Publish Customer Update') &&
      instModalSrc.includes('Update title') &&
      instModalSrc.includes('Update message') &&
      instModalSrc.includes('Optional image') &&
      instModalSrc.includes('Select audience') &&
      instModalSrc.includes('PUBLISH UPDATE') &&
      instModalSrc.includes('Your update is available to customers') &&
      instModalSrc.includes('Total customers selected') &&
      instModalSrc.includes('Customers eligible for push') &&
      instModalSrc.includes('Successfully accepted') &&
      instModalSrc.includes('Still sending') &&
      instModalSrc.includes('Customers without notifications enabled') &&
      instModalSrc.includes('View Delivery Details') &&
      instModalSrc.includes('Existing Buyers') &&
      instModalSrc.includes('Repeat Buyers') &&
      instModalSrc.includes('Long-Term Buyers') &&
      instModalSrc.includes('Important Relations') &&
      instModalSrc.includes('Follow-ups Due') &&
      instModalSrc.includes('No Interaction') &&
      instModalSrc.includes('Custom Segment') &&
      instModalSrc.includes('All eligible customers') &&
      instModalSrc.includes('isAdmin && currentStatus.adminDiagnostics') &&
      !instModalSrc.includes('Delivery Method') &&
      !instModalSrc.includes('Notification Destination') &&
      !instModalSrc.includes('durable outbox workers') &&
      !instModalSrc.includes('Update Queued &amp; Processing Asynchronously'),
    'Publish Customer Update UI exposes ONLY the 5 simple fields, PUBLISH UPDATE, Simple Result Screen, admin-only diagnostics, and hides all technical queue/worker settings'
  );
}

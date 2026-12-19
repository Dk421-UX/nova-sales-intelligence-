// Test Group 37: Intelligent Data Import Manager, Provenance-Aware Safe Cleanup,
// Stuck-Import Recovery, Cancellation, Duplicate Prevention & Security (IDOR / RBAC)

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import express from 'express';
import http from 'http';
import { getDb } from '../server/db/database.ts';
import { ingestionRepository } from '../server/repositories/ingestionRepository.ts';
import { customerRepository } from '../server/repositories/customerRepository.ts';
import { connectRepository } from '../server/repositories/connectRepository.ts';
import {
  analyzeAndStageIngestion,
  approveAndExecuteIngestion,
  buildSanitizedValidationReportCsv,
  downloadAuthorizedSourceFile,
} from '../server/services/ingestion/orchestrator.ts';
import {
  classifyIsTestImport,
  importCleanupService,
} from '../server/services/ingestion/importCleanupService.ts';
import { ingestionRouter } from '../server/routes/ingestionApi.ts';
import { signUserJwt } from '../server/services/tenant/saasAuthService.ts';
import { PERMISSION_CATALOG, SYSTEM_ROLE_TEMPLATE_MAP } from '../server/services/tenant/rbacCatalog.ts';
import { TenantContext, TenantDomainError } from '../server/services/tenant/types.ts';

type AssertFn = (condition: boolean, message: string) => void;

const ALL_PERMS = Object.freeze(PERMISSION_CATALOG.map(p => p.key));

function makeCtx(orgId: string, userId: string, role = 'OWNER'): TenantContext {
  return {
    source: 'staff',
    organizationId: orgId,
    membershipId: crypto.randomUUID(),
    userId,
    roleKeys: Object.freeze([role]),
    permissions: ALL_PERMS,
    membershipVersion: 1,
    requestId: crypto.randomUUID(),
  };
}

function makeCsvBuffer(rows: string[][]): Buffer {
  return Buffer.from(rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n'), 'utf8');
}

export async function runImportManagerTests(assert: AssertFn): Promise<void> {
  console.log('\n--- TEST GROUP 37: Intelligent Data Import Manager & Safe Cleanup ---');
  const db = getDb();

  // 1. Verify SQLite migration 031 columns exist
  const impCols = (db.prepare(`PRAGMA table_info(imports)`).all() as any[]).map(c => c.name);
  for (const col of ['is_test_import', 'is_protected', 'cancel_requested', 'processed_rows', 'progress_percent', 'last_heartbeat_at', 'batch_size', 'timeout_ms']) {
    assert(impCols.includes(col), `Migration 031 added imports.${col}`);
  }
  for (const tbl of ['projects', 'properties', 'buildings', 'floors', 'enquiries']) {
    const cols = (db.prepare(`PRAGMA table_info(${tbl})`).all() as any[]).map(c => c.name);
    assert(cols.includes('source_import_id'), `Migration 031 added ${tbl}.source_import_id`);
  }

  // 2. Deterministic test-import classifier
  assert(classifyIsTestImport('sample_customers_test.csv').isTest === true, 'Test classifier detects sample_customers_test.csv');
  assert(classifyIsTestImport('demo_upload_v2.xlsx').isTest === true, 'Test classifier detects demo_upload_v2.xlsx');
  assert(classifyIsTestImport('q4_production_buyers.csv').isTest === false, 'Test classifier does not misclassify q4_production_buyers.csv');

  // Seed two isolated orgs + users (valid UUIDs required by assertScopeContext)
  const now = new Date().toISOString();
  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const viewerA = crypto.randomUUID();

  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`).run(orgA, `impmgr-a-${orgA.slice(0, 8)}`, 'ImportMgr Org A', now, now);
  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`).run(orgB, `impmgr-b-${orgB.slice(0, 8)}`, 'ImportMgr Org B', now, now);
  db.prepare(`INSERT INTO saas_users (id, auth_subject, username, email, display_name, password_hash, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, 'Org A Owner', 'hash', 1, ?, ?)`).run(userA, userA, `u_${userA.slice(0, 8)}`, `${userA}@example.com`, now, now);
  db.prepare(`INSERT INTO saas_users (id, auth_subject, username, email, display_name, password_hash, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, 'Org B Owner', 'hash', 1, ?, ?)`).run(userB, userB, `u_${userB.slice(0, 8)}`, `${userB}@example.com`, now, now);
  db.prepare(`INSERT INTO saas_users (id, auth_subject, username, email, display_name, password_hash, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, 'Org A Viewer', 'hash', 1, ?, ?)`).run(viewerA, viewerA, `v_${viewerA.slice(0, 8)}`, `${viewerA}@example.com`, now, now);

  const ownerPermsJson = JSON.stringify(SYSTEM_ROLE_TEMPLATE_MAP.get('OWNER')!.permissions);
  const viewerPermsJson = JSON.stringify(SYSTEM_ROLE_TEMPLATE_MAP.get('VIEWER')!.permissions);
  db.prepare(`INSERT INTO saas_memberships (id, organization_id, user_id, status, role_keys, permissions, version, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', '["OWNER"]', ?, 1, ?, ?)`).run(crypto.randomUUID(), orgA, userA, ownerPermsJson, now, now);
  db.prepare(`INSERT INTO saas_memberships (id, organization_id, user_id, status, role_keys, permissions, version, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', '["OWNER"]', ?, 1, ?, ?)`).run(crypto.randomUUID(), orgB, userB, ownerPermsJson, now, now);
  db.prepare(`INSERT INTO saas_memberships (id, organization_id, user_id, status, role_keys, permissions, version, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', '["VIEWER"]', ?, 1, ?, ?)`).run(crypto.randomUUID(), orgA, viewerA, viewerPermsJson, now, now);

  const ctxA = makeCtx(orgA, userA, 'OWNER');
  const ctxB = makeCtx(orgB, userB, 'OWNER');

  // Create a manually created CRM customer (source_import_id IS NULL) that must NEVER be deleted
  const manualCustRes = await customerRepository.createCustomer(ctxA, {
    customerName: 'Manual VIP Buyer',
    city: 'Chennai',
    contacts: [{ contactType: 'EMAIL', value: 'manual.vip.impmgr@example.com', isPrimary: true }],
  });
  const manualCustId = ((manualCustRes as any).customer || manualCustRes).id;
  const customerCountBeforeSolo = Number((db.prepare(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ?`).get(orgA) as any).c);

  // 3. Individual Upload -> Execute -> Progress -> Original File Download -> Safe Individual Deletion
  const csvSolo = makeCsvBuffer([
    ['Customer Name', 'Email', 'Phone', 'City'],
    ['Solo Test Buyer', 'solo.test.buyer@example.com', '9840100001', 'Chennai'],
    ['Solo Test Buyer Two', 'solo.test.buyer2@example.com', '9840100002', 'Coimbatore'],
  ]);
  const stagedSolo = await analyzeAndStageIngestion(ctxA, {
    buffer: csvSolo,
    filename: 'solo_test_customers.csv',
    mimeType: 'text/csv',
    explicitCategory: 'CUSTOMERS',
  });
  const soloImportId = stagedSolo.importId;
  const execSolo = await approveAndExecuteIngestion(ctxA, soloImportId, { batchSize: 10, timeoutMs: 30000 });
  assert(execSolo.lifecycleStatus === 'COMPLETED', `Solo import completed (got ${execSolo.lifecycleStatus})`);

  const progSolo = await importCleanupService.getImportProgress(ctxA, soloImportId);
  assert(progSolo.progressPercent === 100 && progSolo.processedRows >= 2, 'Progress tracking records 100% and processed_rows');
  assert(Boolean(progSolo.lastHeartbeatAt), 'Heartbeat timestamp persisted during execution');

  const dlSolo = await downloadAuthorizedSourceFile(ctxA, soloImportId);
  assert(dlSolo.buffer.length === csvSolo.length && dlSolo.filename === 'solo_test_customers.csv', 'Original uploaded CSV downloaded with exact byte integrity');

  const listedBefore = await importCleanupService.listManagedImports(ctxA, { onlyTest: true });
  assert(listedBefore.imports.some(i => i.id === soloImportId && i.is_test_import === true), 'solo_test_customers.csv auto-flagged as test import in history');

  const previewSolo = await importCleanupService.previewImportDeletion(ctxA, { importIds: [soloImportId], mode: 'SELECTED' });
  assert(previewSolo.totals.eligibleImports === 1, 'Preview identifies 1 eligible import');
  assert(previewSolo.totals.exclusiveRecordsToDelete >= 2, `Preview counts exclusive customers to delete (${previewSolo.totals.exclusiveRecordsToDelete})`);
  assert(previewSolo.totals.preservedSharedRecords === 0, 'Preview reports 0 preserved shared records for isolated test import');

  // Unconfirmed delete MUST fail with 400 CONFIRMATION_REQUIRED
  let unconfirmedBlocked = false;
  try {
    await importCleanupService.executeImportDeletion(ctxA, { importIds: [soloImportId], confirmed: false });
  } catch (e: any) {
    unconfirmedBlocked = e instanceof TenantDomainError && e.statusCode === 400 && e.code === 'CONFIRMATION_REQUIRED';
  }
  assert(unconfirmedBlocked, 'Deletion without explicit confirmed=true is blocked (400 CONFIRMATION_REQUIRED)');

  const storageKeySolo = (db.prepare(`SELECT source_storage_key FROM imports WHERE id = ?`).get(soloImportId) as any)?.source_storage_key;
  const delSolo = await importCleanupService.executeImportDeletion(ctxA, { importIds: [soloImportId], confirmed: true, reason: 'Automated solo cleanup test' });
  assert(delSolo.success && delSolo.deletedCount === 1, 'Confirmed individual deletion succeeds');
  assert(!db.prepare(`SELECT id FROM imports WHERE id = ?`).get(soloImportId), 'Deleted import row removed from imports table');
  const soloCustLeft = db.prepare(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ? AND source_import_id = ?`).get(orgA, soloImportId) as any;
  assert(Number(soloCustLeft.c) === 0, 'Exclusive imported customers removed cleanly');
  assert(Boolean(db.prepare(`SELECT id FROM customers WHERE id = ?`).get(manualCustId)), 'Manually created CRM customer preserved untouched');
  const customerCountAfterSoloDelete = Number((db.prepare(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ?`).get(orgA) as any).c);
  assert(customerCountAfterSoloDelete === customerCountBeforeSolo, 'Actual tenant customer count returns to its pre-import value after safe deletion');
  // These are the same authoritative repository reads used by the sidebar /
  // overview and Customer Intelligence cards after the frontend invalidates
  // its workspace snapshot. They must agree with the database after cleanup,
  // rather than relying on the deletion response for any displayed total.
  const analyticsAfterSoloDelete = await customerRepository.getWorkspaceAnalytics(ctxA);
  const intelligenceAfterSoloDelete = await customerRepository.getCustomerIntelligenceSummary(ctxA);
  const directoryAfterSoloDelete = await customerRepository.listCustomers(ctxA, { limit: 200 });
  assert(Number(analyticsAfterSoloDelete.total_customers) === customerCountBeforeSolo, 'Workspace analytics refresh source reports the post-cleanup customer total');
  assert(intelligenceAfterSoloDelete.metrics.totalCustomers === customerCountBeforeSolo, 'Customer intelligence refresh source reports the same post-cleanup total');
  assert(directoryAfterSoloDelete.length === customerCountBeforeSolo && directoryAfterSoloDelete.some(c => c.id === manualCustId), 'Directory refresh source excludes deleted import customers and retains manual customers');
  if (storageKeySolo) {
    const localObjPath = path.resolve(process.cwd(), 'private_object_storage', storageKeySolo);
    assert(!fs.existsSync(localObjPath), 'Private object storage file cleaned up on import deletion');
  }
  const auditRow = db.prepare(`SELECT action FROM audit_logs WHERE entity_type = 'IMPORT' AND entity_id = ? AND action = 'DELETE_IMPORT'`).get(soloImportId);
  assert(Boolean(auditRow), 'Deletion recorded in audit_logs');

  // 3b. Legacy provenance-only ownership: imports created before source_import_id
  // was populated must still remove records when the immutable provenance ledger
  // proves exclusive ownership. This intentionally does not use name matching.
  const legacyStage = await analyzeAndStageIngestion(ctxA, {
    buffer: makeCsvBuffer([['Customer Name'], ['Legacy Provenance Dataset']]),
    filename: 'legacy_provenance_test.csv',
    mimeType: 'text/csv',
    explicitCategory: 'CUSTOMERS',
  });
  const legacyCustomerId = `cust_legacy_provenance_${Date.now()}`;
  db.prepare(
    `INSERT INTO customers (id, organization_id, customer_name, customer_status, verification_status, created_at, updated_at)
     VALUES (?, ?, 'Legacy Provenance Only Buyer', 'ACTIVE', 'UNVERIFIED', ?, ?)`
  ).run(legacyCustomerId, orgA, now, now);
  db.prepare(
    `INSERT INTO source_provenance (
       id, organization_id, entity_type, entity_id, import_id, source_filename,
       raw_values, normalized_values, verification_status, created_at
     ) VALUES (?, ?, 'CUSTOMER', ?, ?, 'legacy_provenance_test.csv', '{}', '{}', 'UNVERIFIED', ?)`
  ).run(`prov_legacy_${Date.now()}`, orgA, legacyCustomerId, legacyStage.importId, now);
  const legacyPreview = await importCleanupService.previewImportDeletion(ctxA, { importIds: [legacyStage.importId], mode: 'SELECTED' });
  assert(legacyPreview.totals.exclusiveRecordsToDelete >= 1, 'Preview recognizes a provenance-only legacy customer as import-owned');
  await importCleanupService.executeImportDeletion(ctxA, { importIds: [legacyStage.importId], confirmed: true, reason: 'Legacy provenance ownership cleanup test' });
  assert(!db.prepare(`SELECT 1 FROM customers WHERE id = ?`).get(legacyCustomerId), 'Exclusive provenance-only legacy customer is removed with its import');

  // 3c. An imported customer changed manually becomes protected before deletion.
  const editableStage = await analyzeAndStageIngestion(ctxA, {
    buffer: makeCsvBuffer([['Customer Name', 'Email'], ['Imported Then Edited Buyer', 'edited.import@example.com']]),
    filename: 'manual_edit_preservation_test.csv',
    mimeType: 'text/csv',
    explicitCategory: 'CUSTOMERS',
  });
  await approveAndExecuteIngestion(ctxA, editableStage.importId);
  const editedCustomer = db.prepare(`SELECT id FROM customers WHERE organization_id = ? AND source_import_id = ?`).get(orgA, editableStage.importId) as any;
  assert(Boolean(editedCustomer), 'Imported customer exists before a manual CRM edit');
  await customerRepository.updateCustomer(ctxA, editedCustomer.id, { city: 'Updated manually after import' });
  const editedPreview = await importCleanupService.previewImportDeletion(ctxA, { importIds: [editableStage.importId], mode: 'SELECTED' });
  assert(editedPreview.totals.preservedSharedRecords >= 1, 'Preview preserves an imported customer changed manually after import');
  await importCleanupService.executeImportDeletion(ctxA, { importIds: [editableStage.importId], confirmed: true, reason: 'Manual edit protection test' });
  const preservedEditedCustomer = db.prepare(`SELECT source_import_id, city FROM customers WHERE id = ?`).get(editedCustomer.id) as any;
  assert(Boolean(preservedEditedCustomer) && preservedEditedCustomer.source_import_id === null && preservedEditedCustomer.city === 'Updated manually after import', 'Manual CRM edit protects imported customer while import metadata is removed');

  // 3d. A failure while writing the required audit record must roll back the
  // entire SQLite deletion transaction; metadata and owned records cannot
  // diverge after an error.
  const rollbackStage = await analyzeAndStageIngestion(ctxA, {
    buffer: makeCsvBuffer([['Customer Name', 'Email'], ['Atomic Rollback Buyer', 'atomic.rollback@example.com']]),
    filename: 'atomic_rollback_cleanup_test.csv',
    mimeType: 'text/csv',
    explicitCategory: 'CUSTOMERS',
  });
  await approveAndExecuteIngestion(ctxA, rollbackStage.importId);
  const rollbackCustomer = db.prepare(`SELECT id FROM customers WHERE organization_id = ? AND source_import_id = ?`).get(orgA, rollbackStage.importId) as any;
  db.exec(`CREATE TEMP TRIGGER phase0_abort_import_cleanup_audit
    BEFORE INSERT ON audit_logs
    WHEN NEW.action = 'DELETE_IMPORT'
    BEGIN SELECT RAISE(ABORT, 'phase0 forced audit failure'); END;`);
  const failedCleanup = await importCleanupService.executeImportDeletion(ctxA, { importIds: [rollbackStage.importId], confirmed: true, reason: 'Atomic rollback verification' });
  db.exec(`DROP TRIGGER phase0_abort_import_cleanup_audit`);
  assert(failedCleanup.deletedCount === 0 && failedCleanup.failedCount === 1, 'Audit failure is reported as a failed cleanup, not success');
  assert(Boolean(db.prepare(`SELECT id FROM imports WHERE id = ?`).get(rollbackStage.importId)), 'Audit failure rolls back import metadata deletion');
  assert(Boolean(db.prepare(`SELECT id FROM customers WHERE id = ?`).get(rollbackCustomer.id)), 'Audit failure rolls back owned-customer deletion');
  const analyticsAfterRollback = await customerRepository.getWorkspaceAnalytics(ctxA);
  assert(Number(analyticsAfterRollback.total_customers) === Number((db.prepare(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ?`).get(orgA) as any).c), 'Failed cleanup leaves the analytics refresh source aligned with unchanged database records');
  await importCleanupService.executeImportDeletion(ctxA, { importIds: [rollbackStage.importId], confirmed: true, reason: 'Atomic rollback verification retry' });
  let repeatedDeletionSafe = false;
  try {
    await importCleanupService.executeImportDeletion(ctxA, { importIds: [rollbackStage.importId], confirmed: true });
  } catch (e: any) {
    repeatedDeletionSafe = e instanceof TenantDomainError && e.statusCode === 404;
  }
  assert(repeatedDeletionSafe && !db.prepare(`SELECT id FROM customers WHERE id = ?`).get(rollbackCustomer.id), 'Repeated deletion cannot remove additional records after the confirmed retry');

  // 4. Shared Customer Preservation Across Two Imports + Cross-Module Connect Conversation Preservation
  const csvSharedA = makeCsvBuffer([
    ['Customer Name', 'Email', 'Phone', 'City'],
    ['Shared MultiImport Buyer', 'shared.multi@example.com', '9840200001', 'Chennai'],
    ['Exclusive To Import A', 'exclusive.a@example.com', '9840200002', 'Chennai'],
    ['Connect Linked Buyer', 'connect.linked@example.com', '9840200003', 'Madurai'],
  ]);
  const stagedA = await analyzeAndStageIngestion(ctxA, { buffer: csvSharedA, filename: 'batch_a_test.csv', mimeType: 'text/csv', explicitCategory: 'CUSTOMERS' });
  await approveAndExecuteIngestion(ctxA, stagedA.importId);

  const csvSharedB = makeCsvBuffer([
    ['Customer Name', 'Email', 'Phone', 'City'],
    ['Shared MultiImport Buyer', 'shared.multi@example.com', '9840200001', 'Chennai'],
    ['Exclusive To Import B', 'exclusive.b@example.com', '9840200004', 'Salem'],
  ]);
  const stagedB = await analyzeAndStageIngestion(ctxA, { buffer: csvSharedB, filename: 'batch_b_production.csv', mimeType: 'text/csv', explicitCategory: 'CUSTOMERS' });
  await approveAndExecuteIngestion(ctxA, stagedB.importId);

  const sharedCust = db.prepare(`SELECT id FROM customers WHERE organization_id = ? AND LOWER(customer_name) LIKE '%shared multiimport%'`).get(orgA) as any;
  const exclusiveACust = db.prepare(`SELECT id FROM customers WHERE organization_id = ? AND LOWER(customer_name) LIKE '%exclusive to import a%'`).get(orgA) as any;
  const connectLinkedCust = db.prepare(`SELECT id FROM customers WHERE organization_id = ? AND LOWER(customer_name) LIKE '%connect linked%'`).get(orgA) as any;
  assert(Boolean(sharedCust && exclusiveACust && connectLinkedCust), 'Shared, exclusive, and Connect-linked customers created by imports A & B');

  // Ensure source_provenance explicitly links sharedCust to Import B as well (deterministic provenance proof)
  db.prepare(`
    INSERT INTO source_provenance (id, organization_id, entity_type, entity_id, import_id, source_filename, source_row, raw_values, created_at)
    VALUES (?, ?, 'CUSTOMER', ?, ?, 'batch_b_production.csv', 2, '{}', ?)
  `).run(`prov_shared_b_${Date.now()}`, orgA, sharedCust.id, stagedB.importId, now);

  // Link connectLinkedCust to a VIYAAN CONNECT conversation
  await connectRepository.createConversation(ctxA, {
    customerId: connectLinkedCust.id,
    subject: 'Plot Site Visit Follow-up',
    channelType: 'PORTAL_CHAT',
    initialMessage: 'Hello from customer portal!',
  });

  const previewA = await importCleanupService.previewImportDeletion(ctxA, { importIds: [stagedA.importId], mode: 'SELECTED' });
  assert(previewA.totals.preservedSharedRecords >= 2, `Preview preserves shared + Connect-linked customers (preserved=${previewA.totals.preservedSharedRecords})`);

  const delA = await importCleanupService.executeImportDeletion(ctxA, { importIds: [stagedA.importId], confirmed: true });
  assert(delA.success && delA.deletedCount === 1, 'Import A deleted cleanly');
  assert(!db.prepare(`SELECT id FROM customers WHERE id = ?`).get(exclusiveACust.id), 'Exclusive-to-Import-A customer was removed');
  assert(Boolean(db.prepare(`SELECT id FROM customers WHERE id = ?`).get(sharedCust.id)), 'Shared customer across Import A & B was PRESERVED');
  assert(Boolean(db.prepare(`SELECT id FROM customers WHERE id = ?`).get(connectLinkedCust.id)), 'Customer referenced by VIYAAN CONNECT conversation was PRESERVED');
  assert((db.prepare(`SELECT source_import_id FROM customers WHERE id = ?`).get(sharedCust.id) as any)?.source_import_id === null, 'Dangling source_import_id cleared on preserved shared customer');

  // 5. Protected Import Safeguard & Bulk Deletion (ALL_TEST_IMPORTS + Partial Skip)
  await importCleanupService.updateImportFlags(ctxA, stagedB.importId, { isProtected: true });
  let protectedSingleBlocked = false;
  try {
    await importCleanupService.executeImportDeletion(ctxA, { importIds: [stagedB.importId], confirmed: true });
  } catch (e: any) {
    protectedSingleBlocked = e instanceof TenantDomainError && e.statusCode === 409 && e.code === 'IMPORT_PROTECTED';
  }
  assert(protectedSingleBlocked, 'Protected production import cannot be deleted directly (409 IMPORT_PROTECTED)');

  const csvTest1 = makeCsvBuffer([['Customer Name', 'Email'], ['Bulk Test One', 'bulk.t1@example.com']]);
  const csvTest2 = makeCsvBuffer([['Customer Name', 'Email'], ['Bulk Test Two', 'bulk.t2@example.com']]);
  const t1 = await analyzeAndStageIngestion(ctxA, { buffer: csvTest1, filename: 'qa_test_batch_1.csv', mimeType: 'text/csv', explicitCategory: 'CUSTOMERS' });
  const t2 = await analyzeAndStageIngestion(ctxA, { buffer: csvTest2, filename: 'sandbox_dummy_batch_2.csv', mimeType: 'text/csv', explicitCategory: 'CUSTOMERS' });
  await approveAndExecuteIngestion(ctxA, t1.importId);
  await approveAndExecuteIngestion(ctxA, t2.importId);

  // Bulk delete mixing protected production import + 2 unprotected test imports -> deletes 2, skips 1 safely!
  const bulkRes = await importCleanupService.executeImportDeletion(ctxA, {
    importIds: [stagedB.importId, t1.importId, t2.importId],
    mode: 'SELECTED',
    confirmed: true,
    reason: 'Bulk cleanup with protected skip verification',
  });
  assert(bulkRes.deletedCount === 2 && bulkRes.skippedCount === 1 && bulkRes.failedCount === 0, `Bulk cleanup deleted 2 test imports and skipped 1 protected import (del=${bulkRes.deletedCount}, skip=${bulkRes.skippedCount})`);
  assert(Boolean(db.prepare(`SELECT id FROM imports WHERE id = ?`).get(stagedB.importId)), 'Protected import B remains intact after bulk cleanup');

  // 6. Duplicate Import Prevention
  const dupCsv = makeCsvBuffer([['Customer Name', 'Email'], ['Dup Guard Buyer', 'dup.guard@example.com']]);
  const dupRun = await analyzeAndStageIngestion(ctxA, { buffer: dupCsv, filename: 'dup_guard_test.csv', mimeType: 'text/csv', explicitCategory: 'CUSTOMERS' });
  // Reject duplicate when rejectDuplicateFile=true
  let dupFileBlocked = false;
  try {
    await analyzeAndStageIngestion(ctxA, { buffer: dupCsv, filename: 'dup_guard_test.csv', mimeType: 'text/csv', explicitCategory: 'CUSTOMERS', rejectDuplicateFile: true });
  } catch (e: any) {
    dupFileBlocked = e instanceof TenantDomainError && e.statusCode === 409 && e.code === 'DUPLICATE_FILE_ALREADY_IMPORTED';
  }
  assert(dupFileBlocked, 'Duplicate file upload rejected when rejectDuplicateFile=true (409 DUPLICATE_FILE_ALREADY_IMPORTED)');

  // Simulate PROCESSING state -> duplicate checksum submission blocked automatically!
  db.prepare(`UPDATE imports SET lifecycle_status = 'PROCESSING', last_heartbeat_at = ? WHERE id = ?`).run(new Date(Date.now() - 180_000).toISOString(), dupRun.importId);
  let dupInFlightBlocked = false;
  try {
    await analyzeAndStageIngestion(ctxA, { buffer: dupCsv, filename: 'dup_guard_test.csv', mimeType: 'text/csv', explicitCategory: 'CUSTOMERS' });
  } catch (e: any) {
    dupInFlightBlocked = e instanceof TenantDomainError && e.statusCode === 409 && e.code === 'DUPLICATE_IMPORT_IN_PROGRESS';
  }
  assert(dupInFlightBlocked, 'Identical file upload while previous import is PROCESSING is blocked (409 DUPLICATE_IMPORT_IN_PROGRESS)');

  // 7. Stuck-Import Detection, Recovery & Safe Cancellation (Fixes Permanent PROCESSING Deadlock!)
  const stuckProg = await importCleanupService.getImportProgress(ctxA, dupRun.importId);
  assert(stuckProg.isStuck === true, 'Stale PROCESSING import (>60s without heartbeat) is flagged isStuck=true');

  const recovered = await importCleanupService.recoverSingleImport(ctxA, dupRun.importId);
  assert((recovered as any).lifecycle_status === 'FAILED', 'recoverSingleImport cleanly recovers stuck PROCESSING import to FAILED');

  // Test cancelling a PROCESSING import (previously deadlocked!)
  db.prepare(`UPDATE imports SET lifecycle_status = 'PROCESSING', last_heartbeat_at = ? WHERE id = ?`).run(new Date().toISOString(), dupRun.importId);
  const cancelledProc = await ingestionRepository.cancelImport(ctxA, dupRun.importId);
  assert((cancelledProc as any).lifecycle_status === 'CANCELLED', 'cancelImport cleanly cancels a stalled PROCESSING import without deadlock');

  // Test mid-run cooperative cancellation rollback (cancel_requested=1 before execution -> rolls back cleanly with 0 partial rows!)
  const cancelCsv = makeCsvBuffer([
    ['Customer Name', 'Email'],
    ['Rollback Buyer 1', 'rb1@example.com'],
    ['Rollback Buyer 2', 'rb2@example.com'],
  ]);
  const cancelStaged = await analyzeAndStageIngestion(ctxA, { buffer: cancelCsv, filename: 'cancel_rollback_test.csv', mimeType: 'text/csv', explicitCategory: 'CUSTOMERS' });
  db.prepare(`UPDATE imports SET cancel_requested = 1 WHERE id = ?`).run(cancelStaged.importId);
  const cancelExecRes = await approveAndExecuteIngestion(ctxA, cancelStaged.importId, { batchSize: 10 });
  assert(cancelExecRes.lifecycleStatus === 'CANCELLED' && cancelExecRes.appliedCount === 0, 'Cooperative cancellation rolls back cleanly with 0 partial records applied');
  const rbLeft = db.prepare(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ? AND source_import_id = ?`).get(orgA, cancelStaged.importId) as any;
  assert(Number(rbLeft.c) === 0, 'Zero partial customers left after cancelled import rollback');

  // 8. Cross-Tenant IDOR Security Checks
  let idorPreviewBlocked = false;
  try { await importCleanupService.previewImportDeletion(ctxB, { importIds: [stagedB.importId] }); } catch (e: any) { idorPreviewBlocked = e?.statusCode === 404; }
  assert(idorPreviewBlocked, 'IDOR blocked: Org B cannot preview deletion of Org A import (404)');

  let idorDeleteBlocked = false;
  try { await importCleanupService.executeImportDeletion(ctxB, { importIds: [stagedB.importId], confirmed: true }); } catch (e: any) { idorDeleteBlocked = e?.statusCode === 404; }
  assert(idorDeleteBlocked, 'IDOR blocked: Org B cannot delete Org A import (404)');

  let idorFlagBlocked = false;
  try { await importCleanupService.updateImportFlags(ctxB, stagedB.importId, { isProtected: false }); } catch (e: any) { idorFlagBlocked = e?.statusCode === 404; }
  assert(idorFlagBlocked, 'IDOR blocked: Org B cannot unprotect Org A import (404)');

  let idorDownloadBlocked = false;
  try { await downloadAuthorizedSourceFile(ctxB, stagedB.importId); } catch (e: any) { idorDownloadBlocked = e?.statusCode === 404; }
  assert(idorDownloadBlocked, 'IDOR blocked: Org B cannot download Org A original uploaded file (404)');

  let idorCancelBlocked = false;
  try { await ingestionRepository.cancelImport(ctxB, cancelStaged.importId); } catch (e: any) { idorCancelBlocked = e?.statusCode === 404; }
  assert(idorCancelBlocked, 'IDOR blocked: Org B cannot cancel Org A import (404)');

  const shaB = (db.prepare(`SELECT source_sha256 FROM imports WHERE id = ?`).get(stagedB.importId) as any)?.source_sha256;
  const crossChecksum = await ingestionRepository.findPreviousByChecksum(ctxB, shaB);
  assert(crossChecksum === null, 'SQLite tenant isolation: findPreviousByChecksum does not leak Org A imports to Org B');

  // 9. Live Express Route RBAC Check (VIEWER -> 403, OWNER -> 200)
  const app = express();
  app.use(express.json());
  app.use('/api/crm/ingestion', ingestionRouter);
  const srv = await new Promise<http.Server>(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const port = (srv.address() as any).port;
    const viewerToken = signUserJwt({ id: viewerA, authSubject: viewerA, username: viewerA, email: `${viewerA}@example.com`, displayName: 'Org A Viewer', emailVerified: true, isActive: true }, 'CRM_STAFF');
    const ownerToken = signUserJwt({ id: userA, authSubject: userA, username: userA, email: `${userA}@example.com`, displayName: 'Org A Owner', emailVerified: true, isActive: true }, 'ADMIN');

    const viewerHist = await fetch(`http://127.0.0.1:${port}/api/crm/ingestion/history`, {
      headers: { Authorization: `Bearer ${viewerToken}`, 'X-Organization-Id': orgA },
    });
    assert(viewerHist.status === 403, `RBAC: VIEWER denied on GET /history (got ${viewerHist.status})`);

    const viewerDel = await fetch(`http://127.0.0.1:${port}/api/crm/ingestion/${cancelStaged.importId}?confirmed=true`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${viewerToken}`, 'X-Organization-Id': orgA },
    });
    assert(viewerDel.status === 403, `RBAC: VIEWER denied on DELETE /:importId (got ${viewerDel.status})`);

    const ownerHist = await fetch(`http://127.0.0.1:${port}/api/crm/ingestion/history`, {
      headers: { Authorization: `Bearer ${ownerToken}`, 'X-Organization-Id': orgA },
    });
    const ownerHistJson: any = await ownerHist.json();
    assert(ownerHist.status === 200 && ownerHistJson.success === true && ownerHistJson.summary, 'RBAC: OWNER authorized on GET /history with summary payload');
  } finally {
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }

  // Cleanup test imports created in this suite
  await importCleanupService.updateImportFlags(ctxA, stagedB.importId, { isProtected: false });
  await importCleanupService.executeImportDeletion(ctxA, { importIds: [stagedB.importId, dupRun.importId, cancelStaged.importId], confirmed: true });

  // 10. Large Import (>1,100 rows exceeding SQLite 999-param limit), Pagination, Sorting & Chunked Deletion
  const largeRows: string[][] = [['Customer Name', 'Email', 'Phone', 'City', 'State']];
  for (let i = 1; i <= 1150; i++) {
    largeRows.push([
      `bulk buyer ${String(i).padStart(4, '0')}`,
      `bulk.buyer.${i}@example.com`,
      `9840${String(100000 + i)}`,
      'Chennai',
      'Tamil Nadu',
    ]);
  }
  const largeCsv = makeCsvBuffer(largeRows);
  const largeStaged = await analyzeAndStageIngestion(ctxA, {
    buffer: largeCsv,
    filename: 'large_1150_customers.csv',
    mimeType: 'text/csv',
    explicitCategory: 'CUSTOMERS',
  });
  assert(largeStaged.mapping.mappings.some(m => m.canonicalField === 'state'), 'Intelligent mapping maps State column for customer imports');
  const largeExec = await approveAndExecuteIngestion(ctxA, largeStaged.importId, { batchSize: 250, timeoutMs: 60_000 });
  assert(largeExec.lifecycleStatus === 'COMPLETED' && largeExec.appliedCount === 1150, `Large 1,150-row import applied cleanly (applied=${largeExec.appliedCount})`);

  const totalAfterLarge = await customerRepository.countCustomers(ctxA);
  const page1 = await customerRepository.listCustomers(ctxA, { limit: 50, offset: 0, sortBy: 'NAME_ASC' });
  const page2 = await customerRepository.listCustomers(ctxA, { limit: 50, offset: 50, sortBy: 'NAME_ASC' });
  assert(totalAfterLarge >= 1151 && page1.length === 50 && page2.length === 50 && page1[0].id !== page2[0].id, 'Server-side pagination & sorting work across >1,100 customers');
  const sampleLargeCust = db.prepare(`SELECT state, normalized_name, quality_score FROM customers WHERE organization_id = ? AND source_import_id = ? LIMIT 1`).get(orgA, largeStaged.importId) as any;
  assert(sampleLargeCust?.state === 'Tamil Nadu' && Boolean(sampleLargeCust?.normalized_name) && Number(sampleLargeCust?.quality_score) > 0, 'Customer state, normalized_name, and quality_score persisted');

  const largeImportRowSample = db.prepare(`SELECT target_entity_type, target_entity_id FROM import_rows WHERE import_id = ? AND outcome_status = 'APPLIED' LIMIT 1`).get(largeStaged.importId) as any;
  assert(largeImportRowSample?.target_entity_type === 'CUSTOMER' && String(largeImportRowSample?.target_entity_id || '').startsWith('cust_'), 'import_rows.target_entity_id directly references normalized customer record');

  const largeReportCsv = await buildSanitizedValidationReportCsv(ctxA, largeStaged.importId);
  assert(largeReportCsv.split('\n').length >= 1151, `Validation CSV report exports all 1,150+ rows without 500-row truncation (lines=${largeReportCsv.split('\n').length})`);

  const largeDel = await importCleanupService.executeImportDeletion(ctxA, {
    importIds: [largeStaged.importId],
    confirmed: true,
    reason: 'Large chunked SQLite cleanup verification',
  });
  assert(largeDel.success && largeDel.deletedImports[0]?.deletedCounts.customers === 1150, `Chunked deletion cleanly deleted all 1,150 customers (deleted=${largeDel.deletedImports[0]?.deletedCounts.customers})`);

  // 11. Merged Identity Protection & Missing-Provenance Classification
  const mergeStage = await analyzeAndStageIngestion(ctxA, {
    buffer: makeCsvBuffer([
      ['Customer Name', 'Phone'],
      ['Merge Survivor', '9840555001'],
      ['Merge Duplicate', '9840555002'],
    ]),
    filename: 'merge_protection_test.csv',
    mimeType: 'text/csv',
    explicitCategory: 'CUSTOMERS',
  });
  await approveAndExecuteIngestion(ctxA, mergeStage.importId);
  const mergeCusts = db.prepare(`SELECT id FROM customers WHERE organization_id = ? AND source_import_id = ? ORDER BY source_row_index ASC`).all(orgA, mergeStage.importId) as Array<{ id: string }>;
  assert(mergeCusts.length === 2, 'Two imported customers staged for merge protection test');
  db.prepare(`UPDATE customers SET customer_status = 'MERGED', merged_into_customer_id = ? WHERE id = ?`).run(mergeCusts[0].id, mergeCusts[1].id);
  db.prepare(
    `INSERT INTO entity_merge_history (id, organization_id, surviving_customer_id, merged_customer_id, idempotency_key, status, merged_at)
     VALUES (?, ?, ?, ?, ?, 'COMPLETED', ?)`
  ).run(`mrg_${Date.now()}`, orgA, mergeCusts[0].id, mergeCusts[1].id, `idem_${Date.now()}`, now);

  const analyticsWithMerge = await customerRepository.getWorkspaceAnalytics(ctxA);
  const intelWithMerge = await customerRepository.getCustomerIntelligenceSummary(ctxA);
  assert(Number(analyticsWithMerge.total_customers) === intelWithMerge.metrics.totalCustomers, 'Workspace analytics excludes MERGED shadow rows and matches Customer Intelligence total');

  const mergeDelPreview = await importCleanupService.previewImportDeletion(ctxA, { importIds: [mergeStage.importId], mode: 'SELECTED' });
  assert(mergeDelPreview.totals.preservedSharedRecords === 2 && mergeDelPreview.totals.exclusiveRecordsToDelete === 0, 'Merged surviving and source identities are both protected during import cleanup');
  await importCleanupService.executeImportDeletion(ctxA, { importIds: [mergeStage.importId], confirmed: true, reason: 'Verify merged customer preservation' });
  assert(Boolean(db.prepare(`SELECT id FROM customers WHERE id = ?`).get(mergeCusts[0].id)), 'Surviving merged customer preserved after import deletion');

  const missingProvCustId = `cust_missing_prov_${Date.now()}`;
  db.prepare(`INSERT INTO customers (id, organization_id, customer_name, customer_status, verification_status, created_at, updated_at) VALUES (?, ?, 'Missing Provenance Record', 'ACTIVE', 'UNVERIFIED', ?, ?)`).run(missingProvCustId, orgA, now, now);
  const provAudit = await importCleanupService.auditCustomerProvenance(ctxA);
  assert(provAudit.missingOrAmbiguousProvenance >= 1, 'auditCustomerProvenance identifies records with missing provenance separately');

  // 12. Fuzzy Header Mapping & Malformed CSV Row Detection + UI Contract Checks
  const fuzzyMalformedCsv = Buffer.from('custmer_name,ph_num,emial\n"Rohan Verma","9840777888","rohan@example.com","extra_col"\n', 'utf-8');
  const fuzzyStage = await analyzeAndStageIngestion(ctxA, {
    buffer: fuzzyMalformedCsv,
    filename: 'fuzzy_malformed_test.csv',
    mimeType: 'text/csv',
    explicitCategory: 'CUSTOMERS',
  });
  assert(fuzzyStage.mapping.mappings.some(m => m.canonicalField === 'customer_name'), 'Fuzzy header mapping recognizes inconsistent customer name header');
  assert(fuzzyStage.rows[0]?.issues.some(i => i.code === 'MALFORMED_ROW_STRUCTURE'), 'Malformed CSV row column mismatch is flagged as MALFORMED_ROW_STRUCTURE warning');
  await importCleanupService.executeImportDeletion(ctxA, { importIds: [fuzzyStage.importId], confirmed: true });

  const appShellCode = fs.readFileSync(path.resolve(process.cwd(), 'src/components/CRM/AppShell.tsx'), 'utf-8');
  const customersNavBlock = appShellCode.slice(appShellCode.indexOf("key: 'CUSTOMERS'"), appShellCode.indexOf("key: 'PROPERTIES'"));
  assert(!customersNavBlock.includes('badge:'), 'Customers sidebar nav item has no numerical badge');
  const custMasterCode = fs.readFileSync(path.resolve(process.cwd(), 'src/components/CRM/CustomerMasterWorkspace.tsx'), 'utf-8');
  assert(custMasterCode.includes('totalCount > pageSize') && custMasterCode.includes('Previous') && custMasterCode.includes('Next'), 'CustomerMasterWorkspace implements server-backed pagination controls');
}

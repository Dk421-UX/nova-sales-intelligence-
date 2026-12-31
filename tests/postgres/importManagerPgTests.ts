// Live PostgreSQL 16 + FORCE RLS Verification for Intelligent Data Import Manager & Safe Cleanup (Migration 0026)

import crypto from 'crypto';
import { withPostgresTransaction } from '../../server/db/postgres/index.ts';
import { connectRepository } from '../../server/repositories/connectRepository.ts';
import { customerRepository } from '../../server/repositories/customerRepository.ts';
import { ingestionRepository } from '../../server/repositories/ingestionRepository.ts';
import { analyzeAndStageIngestion, approveAndExecuteIngestion } from '../../server/services/ingestion/orchestrator.ts';
import { importCleanupService } from '../../server/services/ingestion/importCleanupService.ts';
import { PERMISSION_CATALOG } from '../../server/services/tenant/rbacCatalog.ts';
import { TenantContext, TenantDomainError } from '../../server/services/tenant/types.ts';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(`Import Manager PG assertion failed: ${msg}`);
}

const ALL_PERMS = Object.freeze(PERMISSION_CATALOG.map(p => p.key));

function makeCsv(rows: string[][]): Buffer {
  return Buffer.from(rows.map(r => r.map(v => `"${v}"`).join(',')).join('\n'), 'utf8');
}

export async function runImportManagerPgTests(): Promise<void> {
  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();

  const ctxA: TenantContext = {
    source: 'staff',
    organizationId: orgA,
    membershipId: crypto.randomUUID(),
    userId: userA,
    roleKeys: Object.freeze(['OWNER']),
    permissions: ALL_PERMS,
    membershipVersion: 1,
    requestId: crypto.randomUUID(),
  };
  const ctxB: TenantContext = {
    source: 'staff',
    organizationId: orgB,
    membershipId: crypto.randomUUID(),
    userId: userB,
    roleKeys: Object.freeze(['OWNER']),
    permissions: ALL_PERMS,
    membershipVersion: 1,
    requestId: crypto.randomUUID(),
  };

  try {
    // 1. Verify Migration 0026 columns exist in PostgreSQL 16
    await withPostgresTransaction({ readOnly: true }, async db => {
      const impCols = (await db.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'imports'`
      )).rows.map(r => r.column_name);
      for (const c of ['is_test_import', 'is_protected', 'cancel_requested', 'processed_rows', 'progress_percent', 'last_heartbeat_at', 'batch_size', 'timeout_ms']) {
        assert(impCols.includes(c), `PG migration 0026 missing imports.${c}`);
      }
      for (const t of ['projects', 'properties', 'buildings', 'floors', 'enquiries']) {
        const cols = (await db.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`,
          [t]
        )).rows.map(r => r.column_name);
        assert(cols.includes('source_import_id'), `PG migration 0026 missing ${t}.source_import_id`);
      }
    });

    // Seed two organizations
    await withPostgresTransaction({}, async db => {
      await db.query(
        `INSERT INTO organizations (id, slug, display_name, status) VALUES ($1, $2, 'ImpMgr PG A', 'ACTIVE'), ($3, $4, 'ImpMgr PG B', 'ACTIVE')`,
        [orgA, `impmgr-pg-a-${orgA.slice(0, 8)}`, orgB, `impmgr-pg-b-${orgB.slice(0, 8)}`]
      );
    });

    // Create manual customer in Org A
    const manualRes = await customerRepository.createCustomer(ctxA, {
      customerName: 'PG Manual VIP',
      city: 'Chennai',
      contacts: [{ contactType: 'EMAIL', value: `manual.${orgA.slice(0, 6)}@example.com`, isPrimary: true }],
    });
    const manualId = ((manualRes as any).customer || manualRes).id;

    // 2. Upload + execute Import A (test) and Import B (production) with shared customer & Connect conversation
    const impA = await analyzeAndStageIngestion(ctxA, {
      buffer: makeCsv([
        ['Customer Name', 'Email', 'City'],
        ['PG Exclusive Buyer A', `excl.a.${orgA.slice(0, 6)}@example.com`, 'Chennai'],
        ['PG Shared Buyer', `shared.${orgA.slice(0, 6)}@example.com`, 'Chennai'],
        ['PG Connect Buyer', `conn.${orgA.slice(0, 6)}@example.com`, 'Coimbatore'],
      ]),
      filename: 'pg_sample_test_a.csv',
      mimeType: 'text/csv',
      explicitCategory: 'CUSTOMERS',
    });
    await approveAndExecuteIngestion(ctxA, impA.importId, { batchSize: 10 });

    const impB = await analyzeAndStageIngestion(ctxA, {
      buffer: makeCsv([
        ['Customer Name', 'Email', 'City'],
        ['PG Shared Buyer', `shared.${orgA.slice(0, 6)}@example.com`, 'Chennai'],
      ]),
      filename: 'pg_production_b.csv',
      mimeType: 'text/csv',
      explicitCategory: 'CUSTOMERS',
    });
    await approveAndExecuteIngestion(ctxA, impB.importId, { batchSize: 10 });

    // Locate Import A's customer IDs deterministically and add explicit provenance from Import B + Connect conversation
    let exclId = '';
    let sharedId = '';
    let connId = '';
    let preCleanupCount = 0;
    await withPostgresTransaction({}, async db => {
      const impARows = (
        await db.query<{ id: string; customer_name: string }>(
          `SELECT id, customer_name FROM customers WHERE organization_id = $1 AND source_import_id = $2`,
          [orgA, impA.importId]
        )
      ).rows;
      exclId = impARows.find(r => r.customer_name.includes('PG Exclusive Buyer A'))?.id || '';
      sharedId = impARows.find(r => r.customer_name.includes('PG Shared Buyer'))?.id || '';
      connId = impARows.find(r => r.customer_name.includes('PG Connect Buyer'))?.id || '';
      assert(Boolean(exclId && sharedId && connId), 'PG imports created exclusive, shared, and Connect customers');
      preCleanupCount = Number(
        (await db.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM customers WHERE organization_id = $1`, [orgA])).rows[0]?.c || 0
      );
      await db.query(
        `INSERT INTO source_provenance (id, organization_id, entity_type, entity_id, import_id, source_filename, source_row, raw_values)
         VALUES ($1, $2, 'CUSTOMER', $3, $4, 'pg_production_b.csv', 2, '{}'::jsonb)`,
        [`prov_${crypto.randomUUID()}`, orgA, sharedId, impB.importId]
      );
    });

    await connectRepository.createConversation(ctxA, {
      customerId: connId,
      subject: 'PG Connect Preservation Check',
      channelType: 'PORTAL_CHAT',
      initialMessage: 'Keep this customer safe!',
    });

    // Protect Import B
    await importCleanupService.updateImportFlags(ctxA, impB.importId, { isProtected: true });

    // 3. Cross-tenant RLS isolation check (Org B cannot see, preview, flag, or delete Org A's imports!)
    const orgBList = await importCleanupService.listManagedImports(ctxB);
    assert(!orgBList.imports.some(i => i.id === impA.importId || i.id === impB.importId), 'PG RLS: Org B cannot list Org A imports');

    let orgBDeleteBlocked = false;
    try {
      await importCleanupService.executeImportDeletion(ctxB, { importIds: [impA.importId], confirmed: true });
    } catch (e: any) {
      orgBDeleteBlocked = e instanceof TenantDomainError && e.statusCode === 404;
    }
    assert(orgBDeleteBlocked, 'PG RLS: Org B cannot delete Org A import');

    // 4. Bulk cleanup in PG: [impA (test), impB (protected)] -> deletes impA, skips impB, preserves shared + Connect + manual!
    const bulkPg = await importCleanupService.executeImportDeletion(ctxA, {
      importIds: [impA.importId, impB.importId],
      mode: 'SELECTED',
      confirmed: true,
      reason: 'PG 16 live verification cleanup',
    });
    assert(bulkPg.deletedCount === 1 && bulkPg.skippedCount === 1 && bulkPg.failedCount === 0, `PG bulk cleanup deleted 1 & skipped 1 protected (del=${bulkPg.deletedCount}, skip=${bulkPg.skippedCount})`);

    const expectedPostCleanupCount = preCleanupCount - 1;
    await withPostgresTransaction({ readOnly: true }, async db => {
      const remaining = (await db.query<{ id: string }>(`SELECT id FROM customers WHERE organization_id = $1`, [orgA])).rows.map(r => r.id);
      assert(remaining.length === expectedPostCleanupCount, `PG: exactly 1 exclusive customer removed (expected=${expectedPostCleanupCount}, actual=${remaining.length})`);
      assert(!remaining.includes(exclId), 'PG: Exclusive Import A customer removed');
      assert(remaining.includes(sharedId), 'PG: Shared customer preserved');
      assert(remaining.includes(connId), 'PG: Connect-referenced customer preserved');
      assert(remaining.includes(manualId), 'PG: Manually created customer preserved');
    });
    const pgAnalyticsAfterCleanup = await customerRepository.getWorkspaceAnalytics(ctxA);
    const pgIntelligenceAfterCleanup = await customerRepository.getCustomerIntelligenceSummary(ctxA);
    const pgDirectoryAfterCleanup = await customerRepository.listCustomers(ctxA, { limit: 200 });
    assert(Number(pgAnalyticsAfterCleanup.total_customers) === expectedPostCleanupCount, 'PG: workspace analytics refresh source reports the post-cleanup customer total');
    assert(pgIntelligenceAfterCleanup.metrics.totalCustomers === expectedPostCleanupCount, 'PG: customer intelligence refresh source reports the same post-cleanup total');
    assert(pgDirectoryAfterCleanup.length === expectedPostCleanupCount && !pgDirectoryAfterCleanup.some(c => c.id === exclId), 'PG: directory refresh source excludes deleted import customers');

    // 4b. Legacy normalized data may have a provenance link but no
    // source_import_id. Ownership must come from the immutable ledger, never
    // from a heuristic over customer names or contact values.
    const legacyImport = await analyzeAndStageIngestion(ctxA, {
      buffer: makeCsv([['Customer Name'], ['PG Legacy Provenance Dataset']]),
      filename: 'pg_legacy_provenance_test.csv',
      mimeType: 'text/csv',
      explicitCategory: 'CUSTOMERS',
    });
    const legacyCustomerId = `cust_pg_legacy_${crypto.randomUUID().replace(/-/g, '')}`;
    await withPostgresTransaction({}, async db => {
      await db.query(
        `INSERT INTO customers (id, organization_id, customer_name, customer_status, verification_status)
         VALUES ($1, $2, 'PG Legacy Provenance Buyer', 'ACTIVE', 'UNVERIFIED')`,
        [legacyCustomerId, orgA]
      );
      await db.query(
        `INSERT INTO source_provenance (id, organization_id, entity_type, entity_id, import_id, source_filename, raw_values)
         VALUES ($1, $2, 'CUSTOMER', $3, $4, 'pg_legacy_provenance_test.csv', '{}'::jsonb)`,
        [`prov_legacy_${crypto.randomUUID()}`, orgA, legacyCustomerId, legacyImport.importId]
      );
    });
    const legacyPreview = await importCleanupService.previewImportDeletion(ctxA, { importIds: [legacyImport.importId], mode: 'SELECTED' });
    assert(legacyPreview.totals.exclusiveRecordsToDelete >= 1, 'PG: preview recognizes provenance-only legacy customer as import-owned');
    await importCleanupService.executeImportDeletion(ctxA, { importIds: [legacyImport.importId], confirmed: true, reason: 'PG legacy provenance cleanup' });
    await withPostgresTransaction({ readOnly: true }, async db => {
      assert((await db.query(`SELECT 1 FROM customers WHERE id = $1`, [legacyCustomerId])).rows.length === 0, 'PG: exclusive provenance-only legacy customer removed');
    });

    // 4c. A manual CRM edit after import is a protected dependency, not an
    // instruction to erase the customer with the source import.
    const editedImport = await analyzeAndStageIngestion(ctxA, {
      buffer: makeCsv([['Customer Name', 'Email'], ['PG Imported Then Edited', `edited.${orgA.slice(0, 6)}@example.com`]]),
      filename: 'pg_manual_edit_preservation_test.csv',
      mimeType: 'text/csv',
      explicitCategory: 'CUSTOMERS',
    });
    await approveAndExecuteIngestion(ctxA, editedImport.importId, { batchSize: 10 });
    let editedCustomerId = '';
    await withPostgresTransaction({ readOnly: true }, async db => {
      editedCustomerId = (await db.query<{ id: string }>(`SELECT id FROM customers WHERE organization_id = $1 AND source_import_id = $2`, [orgA, editedImport.importId])).rows[0]?.id || '';
    });
    assert(Boolean(editedCustomerId), 'PG: imported customer exists before manual edit');
    await customerRepository.updateCustomer(ctxA, editedCustomerId, { city: 'Manually maintained city' });
    const editedPreview = await importCleanupService.previewImportDeletion(ctxA, { importIds: [editedImport.importId], mode: 'SELECTED' });
    assert(editedPreview.totals.preservedSharedRecords >= 1, 'PG: preview preserves manually edited imported customer');
    await importCleanupService.executeImportDeletion(ctxA, { importIds: [editedImport.importId], confirmed: true, reason: 'PG manual edit preservation' });
    await withPostgresTransaction({ readOnly: true }, async db => {
      const row = (await db.query<{ source_import_id: string | null; city: string }>(`SELECT source_import_id, city FROM customers WHERE id = $1`, [editedCustomerId])).rows[0];
      assert(Boolean(row) && row.source_import_id === null && row.city === 'Manually maintained city', 'PG: manual edit preserved while deleted import reference is cleared');
    });

    // 5. Stuck-import recovery on PG
    const impStuck = await analyzeAndStageIngestion(ctxA, {
      buffer: makeCsv([['Customer Name', 'Email'], ['PG Stuck Buyer', `stuck.${orgA.slice(0, 6)}@example.com`]]),
      filename: 'pg_stuck_test.csv',
      mimeType: 'text/csv',
      explicitCategory: 'CUSTOMERS',
    });
    await withPostgresTransaction({}, async db => {
      await db.query(`UPDATE imports SET lifecycle_status = 'PROCESSING', last_heartbeat_at = NOW() - INTERVAL '5 minutes' WHERE id = $1`, [impStuck.importId]);
    });
    const recPg = await importCleanupService.recoverSingleImport(ctxA, impStuck.importId);
    assert((recPg as any).lifecycle_status === 'FAILED', 'PG: recoverSingleImport recovered stalled PROCESSING import to FAILED');
    const cancelPg = await ingestionRepository.cancelImport(ctxA, impStuck.importId);
    assert((cancelPg as any).lifecycle_status === 'CANCELLED', 'PG: cancelImport transitioned import cleanly to CANCELLED');

    // 6. Merged Identity Protection & Missing Provenance Audit on PG
    const mergeImp = await analyzeAndStageIngestion(ctxA, {
      buffer: makeCsv([
        ['Customer Name', 'Phone'],
        ['PG Merge Survivor', '9840555111'],
        ['PG Merge Duplicate', '9840555112'],
      ]),
      filename: 'pg_merge_protection_test.csv',
      mimeType: 'text/csv',
      explicitCategory: 'CUSTOMERS',
    });
    await approveAndExecuteIngestion(ctxA, mergeImp.importId, { batchSize: 10 });
    let mergeCustIds: string[] = [];
    await withPostgresTransaction({}, async db => {
      const r = await db.query<{ id: string }>(`SELECT id FROM customers WHERE organization_id = $1 AND source_import_id = $2 ORDER BY source_row_index ASC`, [orgA, mergeImp.importId]);
      mergeCustIds = r.rows.map(x => x.id);
      await db.query(`UPDATE customers SET customer_status = 'MERGED', merged_into_customer_id = $1 WHERE id = $2`, [mergeCustIds[0], mergeCustIds[1]]);
      await db.query(
        `INSERT INTO entity_merge_history (id, organization_id, surviving_customer_id, merged_customer_id, idempotency_key, status, merged_at)
         VALUES ($1, $2, $3, $4, $5, 'COMPLETED', now())`,
        [`mrg_pg_${crypto.randomUUID().slice(0, 8)}`, orgA, mergeCustIds[0], mergeCustIds[1], `idem_${crypto.randomUUID()}`]
      );
    });
    const pgMergePreview = await importCleanupService.previewImportDeletion(ctxA, { importIds: [mergeImp.importId], mode: 'SELECTED' });
    assert(pgMergePreview.totals.preservedSharedRecords === 2 && pgMergePreview.totals.exclusiveRecordsToDelete === 0, 'PG: merged identities are preserved during import cleanup');
    await importCleanupService.executeImportDeletion(ctxA, { importIds: [mergeImp.importId], confirmed: true, reason: 'PG merged identity preservation test' });
    await withPostgresTransaction({ readOnly: true }, async db => {
      const surv = await db.query(`SELECT 1 FROM customers WHERE id = $1`, [mergeCustIds[0]]);
      assert(surv.rows.length === 1, 'PG: surviving merged customer remains intact after source import deletion');
    });
    const pgProvAudit = await importCleanupService.auditCustomerProvenance(ctxA);
    assert(pgProvAudit.mergedIdentities >= 1, 'PG: auditCustomerProvenance reports merged identities accurately');

    console.log('PASS: Import Manager & Safe Cleanup PG 16 + FORCE RLS suite verified.');
  } finally {
    await withPostgresTransaction({}, async db => {
      await db.query(`DELETE FROM entity_merge_history WHERE organization_id IN ($1, $2)`, [orgA, orgB]);
      await db.query(`DELETE FROM connect_conversations WHERE organization_id IN ($1, $2)`, [orgA, orgB]);
      await db.query(`DELETE FROM source_provenance WHERE organization_id IN ($1, $2)`, [orgA, orgB]);
      await db.query(`DELETE FROM ingestion_duplicate_candidates WHERE organization_id IN ($1, $2)`, [orgA, orgB]);
      await db.query(`DELETE FROM ingestion_records WHERE organization_id IN ($1, $2)`, [orgA, orgB]);
      await db.query(`DELETE FROM customer_contacts WHERE organization_id IN ($1, $2)`, [orgA, orgB]);
      await db.query(`DELETE FROM customer_purchases WHERE organization_id IN ($1, $2)`, [orgA, orgB]);
      await db.query(`DELETE FROM customers WHERE organization_id IN ($1, $2)`, [orgA, orgB]);
      await db.query(`DELETE FROM import_rows WHERE organization_id IN ($1, $2)`, [orgA, orgB]);
      await db.query(`DELETE FROM imports WHERE organization_id IN ($1, $2)`, [orgA, orgB]);
      await db.query(`DELETE FROM audit_logs WHERE organization_id IN ($1, $2)`, [orgA, orgB]);
      await db.query(`DELETE FROM organizations WHERE id IN ($1, $2)`, [orgA, orgB]);
    });
  }
}

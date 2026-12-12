// VIYAAN AI — Intelligent Data Import Manager, Provenance-Aware Cleanup & Stuck-Import Recovery
// Deterministic rules only (ZERO autonomous AI deletion). Supports PostgreSQL (FORCE RLS) & SQLite.
//
// Core Guarantees:
// 1. Strict tenant isolation (ctx.organizationId) and RBAC on every operation.
// 2. Exclusive-ownership deletion: ONLY deletes records owned exclusively by the deleted import(s).
// 3. Shared/merged record preservation: NEVER deletes a customer, property, or project that is
//    manually created (source_import_id IS NULL), linked to another import (source_provenance),
//    merged (entity_merge_history), or referenced by another business module (Connect conversations,
//    portal accounts, communications, purchases, activities, followups, layouts, drafts).
// 4. Atomic per-import transactions with FK-safe deletion order, private storage cleanup, and audit logs.

import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { auditRepository } from '../../repositories/auditRepository.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from '../../repositories/types.ts';
import { recordAuditLog } from '../auditService.ts';
import { deleteTenantImportObject } from '../storage/objectStorage.ts';
import { invalidateTenantPropertyCache } from '../tenantDomainService.ts';
import { TenantDomainError } from '../tenant/types.ts';

const TEST_IMPORT_PATTERN = /(^|[\s._-])(test|testing|sample|demo|dummy|mock|sandbox|staging|qa|temp|tmp|trial|dryrun|dry-run)([\s._-]|$)/i;

// Active in-process import execution tracker (prevents concurrent duplicate runs & enables cooperative cancel)
export interface ActiveImportHandle {
  organizationId: string;
  importId: string;
  startedAtMs: number;
  cancelRequested: boolean;
}

const activeImportExecutions = new Map<string, ActiveImportHandle>();

export function acquireImportExecutionLock(organizationId: string, importId: string): ActiveImportHandle {
  const key = `${organizationId}:${importId}`;
  if (activeImportExecutions.has(key)) {
    throw new TenantDomainError(409, 'IMPORT_IN_PROGRESS', 'This import is already being processed. Duplicate execution prevented.');
  }
  const handle: ActiveImportHandle = { organizationId, importId, startedAtMs: Date.now(), cancelRequested: false };
  activeImportExecutions.set(key, handle);
  return handle;
}

export function releaseImportExecutionLock(organizationId: string, importId: string): void {
  activeImportExecutions.delete(`${organizationId}:${importId}`);
}

export function requestInFlightImportCancel(organizationId: string, importId: string): boolean {
  const handle = activeImportExecutions.get(`${organizationId}:${importId}`);
  if (!handle) return false;
  handle.cancelRequested = true;
  return true;
}

export function isImportActivelyRunning(organizationId: string, importId: string): boolean {
  return activeImportExecutions.has(`${organizationId}:${importId}`);
}

export function classifyIsTestImport(filename: string, sheetName?: string | null): { isTest: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const fn = String(filename || '').trim();
  const sh = String(sheetName || '').trim();
  if (TEST_IMPORT_PATTERN.test(fn)) {
    reasons.push(`Filename "${fn}" matches test/sample naming pattern`);
  }
  if (sh && TEST_IMPORT_PATTERN.test(sh)) {
    reasons.push(`Sheet "${sh}" matches test/sample naming pattern`);
  }
  return { isTest: reasons.length > 0, reasons };
}

function parseJson<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try { return JSON.parse(val) as T; } catch { return fallback; }
  }
  return fallback;
}

export interface ImportOwnershipPlan {
  importId: string;
  filename: string;
  lifecycleStatus: string;
  datasetCategory: string;
  isTestImport: boolean;
  isProtected: boolean;
  eligible: boolean;
  blockReason: string | null;
  sourceStorageKey: string | null;
  exclusiveIds: {
    customers: string[];
    customerPurchases: string[];
    customerContacts: string[];
    properties: string[];
    projects: string[];
    buildings: string[];
    floors: string[];
    enquiries: string[];
  };
  exclusiveDeleteCounts: {
    customers: number;
    customerPurchases: number;
    customerContacts: number;
    properties: number;
    projects: number;
    buildings: number;
    floors: number;
    enquiries: number;
    ingestionRecords: number;
    importRows: number;
    totalBusinessRecords: number;
  };
  preservedSharedCounts: {
    sharedOrCrossModuleCustomers: number;
    protectedOrReferencedProperties: number;
    protectedOrReferencedProjects: number;
    totalPreserved: number;
    reasons: string[];
  };
}

const ID_CHUNK_SIZE = 400;

function chunkArray<T>(items: T[], size = ID_CHUNK_SIZE): T[][] {
  if (items.length <= size) return items.length ? [items] : [];
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function safeTableQuerySqlite(db: any, sql: string, params: unknown[]): any[] {
  try {
    return db.prepare(sql).all(...params) as any[];
  } catch {
    return [];
  }
}

function safeExecSqlite(db: any, sql: string, params: unknown[]): number {
  try {
    const res = db.prepare(sql).run(...params);
    return Number(res?.changes || 0);
  } catch {
    return 0;
  }
}

async function safeTableQueryPg(pg: any, sql: string, params: unknown[]): Promise<any[]> {
  try {
    await pg.query('SAVEPOINT sp_cleanup_probe');
    const res = await pg.query(sql, params);
    await pg.query('RELEASE SAVEPOINT sp_cleanup_probe');
    return res.rows || [];
  } catch {
    try { await pg.query('ROLLBACK TO SAVEPOINT sp_cleanup_probe'); } catch {}
    return [];
  }
}

async function safeExecPg(pg: any, sql: string, params: unknown[]): Promise<number> {
  try {
    await pg.query('SAVEPOINT sp_cleanup_exec');
    const res = await pg.query(sql, params);
    await pg.query('RELEASE SAVEPOINT sp_cleanup_exec');
    return Number(res?.rowCount || 0);
  } catch {
    try { await pg.query('ROLLBACK TO SAVEPOINT sp_cleanup_exec'); } catch {}
    return 0;
  }
}

async function computeImportOwnershipPlan(ctx: ScopeContext, importId: string, deletingBatchSet: Set<string>): Promise<ImportOwnershipPlan | null> {
  const orgId = ctx.organizationId;

  if (isPostgresEnabled()) {
    return runScopedRead(ctx, async pg => {
      const impRes = await pg.query<any>(`SELECT * FROM imports WHERE organization_id = $1 AND id = $2 LIMIT 1`, [orgId, importId]);
      const imp = impRes.rows[0];
      if (!imp) return null;

      const isProtected = Boolean(imp.is_protected);
      const isActivelyRunning = isImportActivelyRunning(orgId, importId);
      const blockReason = isProtected
        ? 'Import is marked as Protected production data. Unprotect it first if deletion is truly intended.'
        : isActivelyRunning
        ? 'Import is actively running right now. Cancel it first before deleting.'
        : null;

      // Ownership can be recorded directly on the normalized record, in the
      // immutable provenance ledger, or via import_rows target links. Never
      // guess ownership from customer names, contact values, or timestamps.
      const custRows = (await pg.query<{ id: string; customer_status: string; merged_into_customer_id: string | null }>(
        `SELECT c.id, c.customer_status, c.merged_into_customer_id
           FROM customers c
          WHERE c.organization_id = $1
            AND (
              c.source_import_id = $2
              OR EXISTS (
                SELECT 1 FROM source_provenance sp
                 WHERE sp.organization_id = c.organization_id
                   AND sp.entity_type = 'CUSTOMER'
                   AND sp.entity_id = c.id
                   AND sp.import_id = $2
              )
              OR EXISTS (
                SELECT 1 FROM import_rows ir
                 WHERE ir.organization_id = c.organization_id
                   AND ir.import_id = $2
                   AND ir.target_entity_id = c.id
                   AND ir.target_entity_type IN ('CUSTOMER', 'PURCHASE', 'INGESTION_CUSTOMERS', 'INGESTION_CUSTOMER_CONTACTS', 'INGESTION_PURCHASE_RECORDS')
              )
            )`,
        [orgId, importId]
      )).rows;

      const purchRows = (await pg.query<{ id: string }>(`SELECT id FROM customer_purchases WHERE organization_id = $1 AND source_import_id = $2`, [orgId, importId])).rows;
      const contactRows = (await pg.query<{ id: string }>(`SELECT id FROM customer_contacts WHERE organization_id = $1 AND source_import_id = $2`, [orgId, importId])).rows;
      const propRows = (await pg.query<{ id: string }>(`SELECT id FROM properties WHERE organization_id = $1 AND source_import_id = $2`, [orgId, importId])).rows;
      const projRows = (await pg.query<{ id: string }>(`SELECT id FROM projects WHERE organization_id = $1 AND source_import_id = $2`, [orgId, importId])).rows;
      const bldRows = (await pg.query<{ id: string }>(`SELECT id FROM buildings WHERE organization_id = $1 AND source_import_id = $2`, [orgId, importId])).rows;
      const flrRows = (await pg.query<{ id: string }>(`SELECT id FROM floors WHERE organization_id = $1 AND source_import_id = $2`, [orgId, importId])).rows;
      const enqRows = (await pg.query<{ id: string }>(`SELECT id FROM enquiries WHERE organization_id = $1 AND source_import_id = $2`, [orgId, importId])).rows;
      const ingRecCount = Number((await pg.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM ingestion_records WHERE organization_id = $1 AND import_id = $2`, [orgId, importId])).rows[0]?.c || 0);
      const importRowCount = Number((await pg.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM import_rows WHERE organization_id = $1 AND import_id = $2`, [orgId, importId])).rows[0]?.c || 0);

      const preservedReasons: string[] = [];
      const exclusiveCustomers: string[] = [];
      let preservedCustomers = 0;

      if (custRows.length > 0) {
        const custIds = custRows.map(r => r.id);
        const batchArr = Array.from(deletingBatchSet);

        const [
          otherProvRows,
          manualProvRows,
          extPurchRows,
          mergeRows,
          connectRows,
          portalRows,
          commMsgRows,
          commExecRows,
          commInbRows,
          actRows,
          fupRows,
          prefRows,
          consentRows,
          oppRows,
        ] = await Promise.all([
          safeTableQueryPg(
            pg,
            `SELECT DISTINCT entity_id AS cid FROM source_provenance
              WHERE organization_id = $1 AND entity_type = 'CUSTOMER' AND entity_id = ANY($2::text[])
                AND import_id IS NOT NULL AND import_id <> $3
                AND NOT (import_id = ANY($4::text[]))`,
            [orgId, custIds, importId, batchArr]
          ),
          safeTableQueryPg(
            pg,
            `SELECT DISTINCT entity_id AS cid FROM source_provenance
              WHERE organization_id = $1 AND entity_type = 'CUSTOMER' AND entity_id = ANY($2::text[])
                AND (
                  (import_id IS NULL AND COALESCE(manual_corrections, '{}'::jsonb) <> '{}'::jsonb)
                  OR source_filename IN ('MANUAL_CRM_EDIT', 'MANUAL_CRM_ENTRY')
                )`,
            [orgId, custIds]
          ),
          safeTableQueryPg(
            pg,
            `SELECT DISTINCT customer_id AS cid FROM customer_purchases
              WHERE organization_id = $1 AND customer_id = ANY($2::text[])
                AND (source_import_id IS NULL OR (source_import_id <> $3 AND NOT (source_import_id = ANY($4::text[]))))`,
            [orgId, custIds, importId, batchArr]
          ),
          safeTableQueryPg(
            pg,
            `SELECT surviving_customer_id, merged_customer_id FROM entity_merge_history
              WHERE organization_id = $1 AND (surviving_customer_id = ANY($2::text[]) OR merged_customer_id = ANY($2::text[]))`,
            [orgId, custIds]
          ),
          safeTableQueryPg(pg, `SELECT DISTINCT customer_id AS cid FROM connect_conversations WHERE organization_id = $1 AND customer_id = ANY($2::text[])`, [orgId, custIds]),
          safeTableQueryPg(pg, `SELECT DISTINCT customer_id AS cid FROM portal_customer_accounts WHERE organization_id = $1 AND customer_id = ANY($2::text[])`, [orgId, custIds]),
          safeTableQueryPg(pg, `SELECT DISTINCT customer_id AS cid FROM comm_messages WHERE organization_id = $1 AND customer_id = ANY($2::text[])`, [orgId, custIds]),
          safeTableQueryPg(pg, `SELECT DISTINCT customer_id AS cid FROM comm_execution_items WHERE organization_id = $1 AND customer_id = ANY($2::text[])`, [orgId, custIds]),
          safeTableQueryPg(pg, `SELECT DISTINCT customer_id AS cid FROM comm_inbound_messages WHERE organization_id = $1 AND customer_id = ANY($2::text[])`, [orgId, custIds]),
          safeTableQueryPg(pg, `SELECT DISTINCT customer_id AS cid FROM customer_activities WHERE organization_id = $1 AND customer_id = ANY($2::text[])`, [orgId, custIds]),
          safeTableQueryPg(pg, `SELECT DISTINCT customer_id AS cid FROM customer_followups WHERE organization_id = $1 AND customer_id = ANY($2::text[])`, [orgId, custIds]),
          safeTableQueryPg(pg, `SELECT DISTINCT customer_id AS cid FROM customer_preferences WHERE organization_id = $1 AND customer_id = ANY($2::text[])`, [orgId, custIds]),
          safeTableQueryPg(pg, `SELECT DISTINCT customer_id AS cid FROM customer_comm_consents WHERE organization_id = $1 AND customer_id = ANY($2::text[])`, [orgId, custIds]),
          safeTableQueryPg(pg, `SELECT DISTINCT customer_id AS cid FROM business_opportunities WHERE organization_id = $1 AND customer_id = ANY($2::text[])`, [orgId, custIds]),
        ]);

        const otherProvSet = new Set(otherProvRows.map(r => String(r.cid)));
        const manualSet = new Set(manualProvRows.map(r => String(r.cid)));
        const extPurchSet = new Set(extPurchRows.map(r => String(r.cid)));
        const mergedSet = new Set<string>();
        for (const m of mergeRows) {
          if (m.surviving_customer_id) mergedSet.add(String(m.surviving_customer_id));
          if (m.merged_customer_id) mergedSet.add(String(m.merged_customer_id));
        }
        const connectSet = new Set([
          ...connectRows.map(r => String(r.cid)),
          ...portalRows.map(r => String(r.cid)),
          ...commMsgRows.map(r => String(r.cid)),
          ...commExecRows.map(r => String(r.cid)),
          ...commInbRows.map(r => String(r.cid)),
        ]);
        const crmSet = new Set([
          ...actRows.map(r => String(r.cid)),
          ...fupRows.map(r => String(r.cid)),
          ...prefRows.map(r => String(r.cid)),
          ...consentRows.map(r => String(r.cid)),
          ...oppRows.map(r => String(r.cid)),
        ]);

        for (const c of custRows) {
          const isMerged = Boolean(c.merged_into_customer_id) || c.customer_status === 'MERGED' || mergedSet.has(c.id);
          const hasOther = otherProvSet.has(c.id);
          const hasManual = manualSet.has(c.id);
          const hasExtPurch = extPurchSet.has(c.id);
          const hasConnect = connectSet.has(c.id);
          const hasCrm = crmSet.has(c.id);

          if (hasOther || isMerged || hasManual || hasExtPurch || hasConnect || hasCrm) {
            preservedCustomers++;
            if (hasOther || isMerged) preservedReasons.push('Shared/merged customer linked to another import or merge history preserved');
            if (hasManual) preservedReasons.push('Customer changed manually after import preserved');
            if (hasExtPurch) preservedReasons.push('Customer with manual or other-import purchase history preserved');
            if (hasConnect) preservedReasons.push('Customer referenced by VIYAAN CONNECT conversations, portal, or communications preserved');
            if (hasCrm) preservedReasons.push('Customer with CRM activities, follow-ups, preferences, consents, or opportunities preserved');
          } else {
            exclusiveCustomers.push(c.id);
          }
        }
      }

      const exclusiveProperties: string[] = [];
      let preservedProperties = 0;
      if (propRows.length > 0) {
        const propIds = propRows.map(r => r.id);
        const batchArr = Array.from(deletingBatchSet);
        const [extPropPurch, draftRows] = await Promise.all([
          safeTableQueryPg(
            pg,
            `SELECT DISTINCT property_id AS pid FROM customer_purchases
              WHERE organization_id = $1 AND property_id = ANY($2::text[])
                AND (source_import_id IS NULL OR (source_import_id <> $3 AND NOT (source_import_id = ANY($4::text[]))))`,
            [orgId, propIds, importId, batchArr]
          ),
          safeTableQueryPg(pg, `SELECT DISTINCT property_id AS pid FROM draft_changes WHERE organization_id = $1 AND property_id = ANY($2::text[]) AND status = 'PENDING'`, [orgId, propIds]),
        ]);
        const protectedPropSet = new Set([...extPropPurch.map(r => String(r.pid)), ...draftRows.map(r => String(r.pid))]);
        for (const p of propRows) {
          if (protectedPropSet.has(p.id)) {
            preservedProperties++;
            preservedReasons.push('Property referenced by customer purchase or pending draft preserved');
          } else {
            exclusiveProperties.push(p.id);
          }
        }
      }

      const exclusiveProjects: string[] = [];
      let preservedProjects = 0;
      if (projRows.length > 0) {
        const projIds = projRows.map(r => r.id);
        const batchArr = Array.from(deletingBatchSet);
        const [extProjProps, layoutRows] = await Promise.all([
          safeTableQueryPg(
            pg,
            `SELECT DISTINCT project_id AS prid FROM properties
              WHERE organization_id = $1 AND project_id = ANY($2::text[])
                AND (source_import_id IS NULL OR (source_import_id <> $3 AND NOT (source_import_id = ANY($4::text[]))))`,
            [orgId, projIds, importId, batchArr]
          ),
          safeTableQueryPg(pg, `SELECT DISTINCT project_id AS prid FROM layouts WHERE organization_id = $1 AND project_id = ANY($2::text[])`, [orgId, projIds]),
        ]);
        const protectedProjSet = new Set([...extProjProps.map(r => String(r.prid)), ...layoutRows.map(r => String(r.prid))]);
        for (const pr of projRows) {
          if (protectedProjSet.has(pr.id)) {
            preservedProjects++;
            preservedReasons.push('Project with manual properties or uploaded layouts preserved');
          } else {
            exclusiveProjects.push(pr.id);
          }
        }
      }

      const uniqueReasons = Array.from(new Set(preservedReasons));
      const totalBusinessRecords =
        exclusiveCustomers.length +
        purchRows.length +
        exclusiveProperties.length +
        exclusiveProjects.length +
        bldRows.length +
        flrRows.length +
        enqRows.length;

      return {
        importId,
        filename: imp.filename,
        lifecycleStatus: imp.lifecycle_status || imp.status,
        datasetCategory: imp.dataset_category || 'PROPERTIES',
        isTestImport: Boolean(imp.is_test_import),
        isProtected,
        eligible: !blockReason,
        blockReason,
        sourceStorageKey: imp.source_storage_key || null,
        exclusiveIds: {
          customers: exclusiveCustomers,
          customerPurchases: purchRows.map(r => r.id),
          customerContacts: contactRows.map(r => r.id),
          properties: exclusiveProperties,
          projects: exclusiveProjects,
          buildings: bldRows.map(r => r.id),
          floors: flrRows.map(r => r.id),
          enquiries: enqRows.map(r => r.id),
        },
        exclusiveDeleteCounts: {
          customers: exclusiveCustomers.length,
          customerPurchases: purchRows.length,
          customerContacts: contactRows.length,
          properties: exclusiveProperties.length,
          projects: exclusiveProjects.length,
          buildings: bldRows.length,
          floors: flrRows.length,
          enquiries: enqRows.length,
          ingestionRecords: ingRecCount,
          importRows: importRowCount,
          totalBusinessRecords,
        },
        preservedSharedCounts: {
          sharedOrCrossModuleCustomers: preservedCustomers,
          protectedOrReferencedProperties: preservedProperties,
          protectedOrReferencedProjects: preservedProjects,
          totalPreserved: preservedCustomers + preservedProperties + preservedProjects,
          reasons: uniqueReasons,
        },
      };
    });
  }

  // SQLite path (set-based batched queries so 25k+ rows evaluate in milliseconds)
  const db = getDb();
  const imp = db.prepare(`SELECT * FROM imports WHERE organization_id = ? AND id = ? LIMIT 1`).get(orgId, importId) as any;
  if (!imp) return null;

  const isProtected = Boolean(imp.is_protected);
  const isActivelyRunning = isImportActivelyRunning(orgId, importId);
  const blockReason = isProtected
    ? 'Import is marked as Protected production data. Unprotect it first if deletion is truly intended.'
    : isActivelyRunning
    ? 'Import is actively running right now. Cancel it first before deleting.'
    : null;

  const custRows = safeTableQuerySqlite(
    db,
    `SELECT c.id, c.customer_status, c.merged_into_customer_id
       FROM customers c
      WHERE c.organization_id = ?
        AND (
          c.source_import_id = ?
          OR EXISTS (
            SELECT 1 FROM source_provenance sp
             WHERE sp.organization_id = c.organization_id
               AND sp.entity_type = 'CUSTOMER'
               AND sp.entity_id = c.id
               AND sp.import_id = ?
          )
          OR EXISTS (
            SELECT 1 FROM import_rows ir
             WHERE ir.import_id = ?
               AND ir.target_entity_id = c.id
               AND ir.target_entity_type IN ('CUSTOMER', 'PURCHASE', 'INGESTION_CUSTOMERS', 'INGESTION_CUSTOMER_CONTACTS', 'INGESTION_PURCHASE_RECORDS')
          )
        )`,
    [orgId, importId, importId, importId]
  );
  const purchRows = safeTableQuerySqlite(db, `SELECT id FROM customer_purchases WHERE organization_id = ? AND source_import_id = ?`, [orgId, importId]);
  const contactRows = safeTableQuerySqlite(db, `SELECT id FROM customer_contacts WHERE organization_id = ? AND source_import_id = ?`, [orgId, importId]);
  const propRows = safeTableQuerySqlite(db, `SELECT id FROM properties WHERE organization_id = ? AND source_import_id = ?`, [orgId, importId]);
  const projRows = safeTableQuerySqlite(db, `SELECT id FROM projects WHERE organization_id = ? AND source_import_id = ?`, [orgId, importId]);
  const bldRows = safeTableQuerySqlite(db, `SELECT id FROM buildings WHERE source_import_id = ?`, [importId]);
  const flrRows = safeTableQuerySqlite(db, `SELECT id FROM floors WHERE source_import_id = ?`, [importId]);
  const enqRows = safeTableQuerySqlite(db, `SELECT id FROM enquiries WHERE source_import_id = ?`, [importId]);
  const ingRecCount = Number((safeTableQuerySqlite(db, `SELECT COUNT(*) AS c FROM ingestion_records WHERE organization_id = ? AND import_id = ?`, [orgId, importId])[0]?.c) || 0);
  const importRowCount = Number((safeTableQuerySqlite(db, `SELECT COUNT(*) AS c FROM import_rows WHERE import_id = ?`, [importId])[0]?.c) || 0);

  const preservedReasons: string[] = [];
  const exclusiveCustomers: string[] = [];
  let preservedCustomers = 0;

  if (custRows.length > 0) {
    const custIds = custRows.map(r => String(r.id));
    const otherProvSet = new Set<string>();
    const manualSet = new Set<string>();
    const extPurchSet = new Set<string>();
    const mergedSet = new Set<string>();
    const connectSet = new Set<string>();
    const crmSet = new Set<string>();

    for (const chunk of chunkArray(custIds, ID_CHUNK_SIZE)) {
      const ph = chunk.map(() => '?').join(',');

      for (const r of safeTableQuerySqlite(
        db,
        `SELECT entity_id AS cid, import_id FROM source_provenance
          WHERE organization_id = ? AND entity_type = 'CUSTOMER' AND entity_id IN (${ph})
            AND import_id IS NOT NULL AND import_id <> ?`,
        [orgId, ...chunk, importId]
      )) {
        if (!deletingBatchSet.has(String(r.import_id))) otherProvSet.add(String(r.cid));
      }

      for (const r of safeTableQuerySqlite(
        db,
        `SELECT DISTINCT entity_id AS cid FROM source_provenance
          WHERE organization_id = ? AND entity_type = 'CUSTOMER' AND entity_id IN (${ph})
            AND (
              (import_id IS NULL AND COALESCE(manual_corrections, '{}') NOT IN ('{}', '[]', ''))
              OR source_filename IN ('MANUAL_CRM_EDIT', 'MANUAL_CRM_ENTRY')
            )`,
        [orgId, ...chunk]
      )) {
        manualSet.add(String(r.cid));
      }

      for (const r of safeTableQuerySqlite(
        db,
        `SELECT customer_id AS cid, source_import_id FROM customer_purchases
          WHERE organization_id = ? AND customer_id IN (${ph})
            AND (source_import_id IS NULL OR source_import_id <> ?)`,
        [orgId, ...chunk, importId]
      )) {
        if (!r.source_import_id || !deletingBatchSet.has(String(r.source_import_id))) {
          extPurchSet.add(String(r.cid));
        }
      }

      for (const m of safeTableQuerySqlite(
        db,
        `SELECT surviving_customer_id, merged_customer_id FROM entity_merge_history
          WHERE organization_id = ? AND (surviving_customer_id IN (${ph}) OR merged_customer_id IN (${ph}))`,
        [orgId, ...chunk, ...chunk]
      )) {
        if (m.surviving_customer_id) mergedSet.add(String(m.surviving_customer_id));
        if (m.merged_customer_id) mergedSet.add(String(m.merged_customer_id));
      }

      for (const tbl of ['connect_conversations', 'portal_customer_accounts', 'comm_messages', 'comm_execution_items', 'comm_inbound_messages']) {
        for (const r of safeTableQuerySqlite(db, `SELECT DISTINCT customer_id AS cid FROM ${tbl} WHERE organization_id = ? AND customer_id IN (${ph})`, [orgId, ...chunk])) {
          connectSet.add(String(r.cid));
        }
      }

      for (const tbl of ['customer_activities', 'customer_followups', 'customer_preferences', 'customer_comm_consents', 'business_opportunities']) {
        for (const r of safeTableQuerySqlite(db, `SELECT DISTINCT customer_id AS cid FROM ${tbl} WHERE organization_id = ? AND customer_id IN (${ph})`, [orgId, ...chunk])) {
          crmSet.add(String(r.cid));
        }
      }
    }

    for (const c of custRows) {
      const cid = String(c.id);
      const isMerged = Boolean(c.merged_into_customer_id) || c.customer_status === 'MERGED' || mergedSet.has(cid);
      const hasOther = otherProvSet.has(cid);
      const hasManual = manualSet.has(cid);
      const hasExtPurch = extPurchSet.has(cid);
      const hasConnect = connectSet.has(cid);
      const hasCrm = crmSet.has(cid);

      if (hasOther || isMerged || hasManual || hasExtPurch || hasConnect || hasCrm) {
        preservedCustomers++;
        if (hasOther || isMerged) preservedReasons.push('Shared/merged customer linked to another import or merge history preserved');
        if (hasManual) preservedReasons.push('Customer changed manually after import preserved');
        if (hasExtPurch) preservedReasons.push('Customer with manual or other-import purchase history preserved');
        if (hasConnect) preservedReasons.push('Customer referenced by VIYAAN CONNECT conversations, portal, or communications preserved');
        if (hasCrm) preservedReasons.push('Customer with CRM activities, follow-ups, preferences, consents, or opportunities preserved');
      } else {
        exclusiveCustomers.push(cid);
      }
    }
  }

  const exclusiveProperties: string[] = [];
  let preservedProperties = 0;
  for (const p of propRows) {
    const extPurch = safeTableQuerySqlite(
      db,
      `SELECT source_import_id FROM customer_purchases WHERE organization_id = ? AND property_id = ? AND (source_import_id IS NULL OR source_import_id <> ?) LIMIT 5`,
      [orgId, p.id, importId]
    );
    const hasExtPurch = extPurch.some(r => !r.source_import_id || !deletingBatchSet.has(String(r.source_import_id)));
    const drafts = safeTableQuerySqlite(db, `SELECT id FROM draft_changes WHERE property_id = ? AND status = 'PENDING' LIMIT 1`, [p.id]);
    if (hasExtPurch || drafts.length > 0) {
      preservedProperties++;
      preservedReasons.push('Property referenced by customer purchase or pending draft preserved');
    } else {
      exclusiveProperties.push(p.id);
    }
  }

  const exclusiveProjects: string[] = [];
  let preservedProjects = 0;
  for (const pr of projRows) {
    const extProps = safeTableQuerySqlite(
      db,
      `SELECT source_import_id FROM properties WHERE organization_id = ? AND project_id = ? AND (source_import_id IS NULL OR source_import_id <> ?) LIMIT 5`,
      [orgId, pr.id, importId]
    );
    const hasExtProp = extProps.some(r => !r.source_import_id || !deletingBatchSet.has(String(r.source_import_id)));
    const layouts = safeTableQuerySqlite(db, `SELECT id FROM layouts WHERE project_id = ? LIMIT 1`, [pr.id]);
    if (hasExtProp || layouts.length > 0) {
      preservedProjects++;
      preservedReasons.push('Project with manual properties or uploaded layouts preserved');
    } else {
      exclusiveProjects.push(pr.id);
    }
  }

  const uniqueReasons = Array.from(new Set(preservedReasons));
  const totalBusinessRecords =
    exclusiveCustomers.length +
    purchRows.length +
    exclusiveProperties.length +
    exclusiveProjects.length +
    bldRows.length +
    flrRows.length +
    enqRows.length;

  return {
    importId,
    filename: imp.filename,
    lifecycleStatus: imp.lifecycle_status || imp.status,
    datasetCategory: imp.dataset_category || 'PROPERTIES',
    isTestImport: Boolean(imp.is_test_import),
    isProtected,
    eligible: !blockReason,
    blockReason,
    sourceStorageKey: imp.source_storage_key || null,
    exclusiveIds: {
      customers: exclusiveCustomers,
      customerPurchases: purchRows.map(r => r.id),
      customerContacts: contactRows.map(r => r.id),
      properties: exclusiveProperties,
      projects: exclusiveProjects,
      buildings: bldRows.map(r => r.id),
      floors: flrRows.map(r => r.id),
      enquiries: enqRows.map(r => r.id),
    },
    exclusiveDeleteCounts: {
      customers: exclusiveCustomers.length,
      customerPurchases: purchRows.length,
      customerContacts: contactRows.length,
      properties: exclusiveProperties.length,
      projects: exclusiveProjects.length,
      buildings: bldRows.length,
      floors: flrRows.length,
      enquiries: enqRows.length,
      ingestionRecords: ingRecCount,
      importRows: importRowCount,
      totalBusinessRecords,
    },
    preservedSharedCounts: {
      sharedOrCrossModuleCustomers: preservedCustomers,
      protectedOrReferencedProperties: preservedProperties,
      protectedOrReferencedProjects: preservedProjects,
      totalPreserved: preservedCustomers + preservedProperties + preservedProjects,
      reasons: uniqueReasons,
    },
  };
}

export const importCleanupService = {
  async recoverStuckImports(ctx: ScopeContext, staleThresholdMs = 120_000): Promise<{ recoveredIds: string[] }> {
    assertStaffContext(ctx);
    const cutoffIso = new Date(Date.now() - staleThresholdMs).toISOString();
    const recoveredIds: string[] = [];

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async pg => {
        const stuckRes = await pg.query<{ id: string }>(
          `SELECT id FROM imports
           WHERE organization_id = $1 AND lifecycle_status = 'PROCESSING'
             AND COALESCE(last_heartbeat_at, started_at, created_at) < $2::timestamptz`,
          [ctx.organizationId, cutoffIso]
        );
        for (const r of stuckRes.rows) {
          if (isImportActivelyRunning(ctx.organizationId, r.id)) continue;
          await pg.query(
            `UPDATE imports
             SET lifecycle_status = 'FAILED', status = 'PREVIEW', completed_at = now(),
                 failure_summary = 'Execution stalled or worker restarted before completion. Safe to retry or delete.'
             WHERE organization_id = $1 AND id = $2 AND lifecycle_status = 'PROCESSING'`,
            [ctx.organizationId, r.id]
          );
          recoveredIds.push(r.id);
        }
      });
      return { recoveredIds };
    }

    const db = getDb();
    const stuckRows = db
      .prepare(
        `SELECT id FROM imports
         WHERE organization_id = ? AND lifecycle_status = 'PROCESSING'
           AND COALESCE(last_heartbeat_at, started_at, created_at) < ?`
      )
      .all(ctx.organizationId, cutoffIso) as Array<{ id: string }>;

    const nowIso = new Date().toISOString();
    for (const r of stuckRows) {
      if (isImportActivelyRunning(ctx.organizationId, r.id)) continue;
      db.prepare(
        `UPDATE imports
         SET lifecycle_status = 'FAILED', status = 'PREVIEW', completed_at = ?,
             failure_summary = 'Execution stalled or worker restarted before completion. Safe to retry or delete.'
         WHERE organization_id = ? AND id = ? AND lifecycle_status = 'PROCESSING'`
      ).run(nowIso, ctx.organizationId, r.id);
      recoveredIds.push(r.id);
    }
    return { recoveredIds };
  },

  async recoverSingleImport(ctx: ScopeContext, importId: string) {
    assertStaffContext(ctx);
    if (isImportActivelyRunning(ctx.organizationId, importId)) {
      requestInFlightImportCancel(ctx.organizationId, importId);
      throw new TenantDomainError(409, 'IMPORT_ACTIVE_CANCEL_REQUESTED', 'Cancellation requested for active import. It will stop at the next batch boundary.');
    }

    const nowIso = new Date().toISOString();
    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async pg => {
        const res = await pg.query<any>(
          `UPDATE imports
           SET lifecycle_status = 'FAILED', status = 'PREVIEW', cancel_requested = false, completed_at = now(),
               failure_summary = 'Recovered from stalled PROCESSING state by user. Ready to retry or delete.'
           WHERE organization_id = $1 AND id = $2 AND lifecycle_status = 'PROCESSING'
           RETURNING *`,
          [ctx.organizationId, importId]
        );
        if (!res.rows[0]) {
          throw new TenantDomainError(409, 'IMPORT_NOT_STUCK', 'Import is not found or not currently in PROCESSING state.');
        }
        return res.rows[0];
      });
    }

    const db = getDb();
    const res = db
      .prepare(
        `UPDATE imports
         SET lifecycle_status = 'FAILED', status = 'PREVIEW', cancel_requested = 0, completed_at = ?,
             failure_summary = 'Recovered from stalled PROCESSING state by user. Ready to retry or delete.'
         WHERE organization_id = ? AND id = ? AND lifecycle_status = 'PROCESSING'`
      )
      .run(nowIso, ctx.organizationId, importId);
    if (res.changes === 0) {
      throw new TenantDomainError(409, 'IMPORT_NOT_STUCK', 'Import is not found or not currently in PROCESSING state.');
    }
    return db.prepare(`SELECT * FROM imports WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, importId);
  },

  async listManagedImports(
    ctx: ScopeContext,
    filters: { q?: string; status?: string; category?: string; onlyTest?: boolean; limit?: number; offset?: number } = {}
  ) {
    assertStaffContext(ctx);
    // Automatically heal any truly stale processing imports (>2 min with no live worker)
    await this.recoverStuckImports(ctx, 120_000).catch(() => undefined);

    const limit = Math.max(1, Math.min(200, filters.limit || 50));
    const offset = Math.max(0, filters.offset || 0);
    const q = String(filters.q || '').trim().toLowerCase();
    const status = filters.status && filters.status !== 'ALL' ? String(filters.status).toUpperCase() : null;
    const category = filters.category && filters.category !== 'ALL' ? String(filters.category).toUpperCase() : null;

    let rows: any[] = [];
    if (isPostgresEnabled()) {
      rows = await runScopedRead(ctx, async pg => {
        const clauses = ['organization_id = $1'];
        const params: unknown[] = [ctx.organizationId];
        if (q) {
          params.push(`%${q}%`);
          clauses.push(`(LOWER(filename) LIKE $${params.length} OR LOWER(id) LIKE $${params.length})`);
        }
        if (status) {
          params.push(status);
          clauses.push(`lifecycle_status = $${params.length}`);
        }
        if (category) {
          params.push(category);
          clauses.push(`dataset_category = $${params.length}`);
        }
        if (filters.onlyTest) {
          clauses.push(`is_test_import = true`);
        }
        params.push(limit, offset);
        const res = await pg.query<any>(
          `SELECT id, filename, uploaded_by, detected_project_id, detected_sheet_name,
                  total_rows, valid_rows, conflict_rows, missing_rows, status,
                  dataset_category, classification_confidence, lifecycle_status,
                  source_storage_key, source_mime_type, source_size_bytes, source_sha256,
                  error_count, warning_count, started_at, completed_at, duration_ms,
                  failure_summary, created_at, profile_summary, duplicate_summary,
                  is_test_import, is_protected, cancel_requested, processed_rows,
                  progress_percent, last_heartbeat_at, batch_size, timeout_ms
           FROM imports
           WHERE ${clauses.join(' AND ')}
           ORDER BY created_at DESC
           LIMIT $${params.length - 1} OFFSET $${params.length}`,
          params
        );
        return res.rows;
      });
    } else {
      const db = getDb();
      const clauses = ['organization_id = ?'];
      const params: unknown[] = [ctx.organizationId];
      if (q) {
        clauses.push(`(LOWER(filename) LIKE ? OR LOWER(id) LIKE ?)`);
        params.push(`%${q}%`, `%${q}%`);
      }
      if (status) {
        clauses.push(`lifecycle_status = ?`);
        params.push(status);
      }
      if (category) {
        clauses.push(`dataset_category = ?`);
        params.push(category);
      }
      if (filters.onlyTest) {
        clauses.push(`is_test_import = 1`);
      }
      params.push(limit, offset);
      rows = db
        .prepare(`SELECT * FROM imports WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
        .all(...params) as any[];
    }

    // Count duplicate file checksums within returned workspace slice
    const shaCounts = new Map<string, number>();
    for (const r of rows) {
      if (r.source_sha256) shaCounts.set(r.source_sha256, (shaCounts.get(r.source_sha256) || 0) + 1);
    }

    const enriched = rows.map(r => {
      const isProcessing = r.lifecycle_status === 'PROCESSING';
      const active = isImportActivelyRunning(ctx.organizationId, r.id);
      const lastBeatMs = Date.parse(r.last_heartbeat_at || r.started_at || r.created_at || '');
      const isStuck = isProcessing && !active && Number.isFinite(lastBeatMs) && Date.now() - lastBeatMs > 60_000;
      return {
        ...r,
        is_test_import: Boolean(r.is_test_import),
        is_protected: Boolean(r.is_protected),
        cancel_requested: Boolean(r.cancel_requested),
        processed_rows: Number(r.processed_rows || 0),
        progress_percent: Number(r.progress_percent || (r.lifecycle_status === 'COMPLETED' ? 100 : 0)),
        source_size_bytes: Number(r.source_size_bytes || 0),
        has_source_file: Boolean(r.source_storage_key),
        duplicate_file_copies: r.source_sha256 ? shaCounts.get(r.source_sha256) || 1 : 1,
        is_actively_running: active,
        is_stuck: isStuck,
        profile_summary: parseJson(r.profile_summary, null),
        duplicate_summary: parseJson(r.duplicate_summary, null),
      };
    });

    const summary = {
      totalImports: enriched.length,
      testImportsCount: enriched.filter(i => i.is_test_import && !i.is_protected).length,
      protectedCount: enriched.filter(i => i.is_protected).length,
      stuckOrFailedCount: enriched.filter(i => i.is_stuck || i.lifecycle_status === 'FAILED').length,
      duplicateUploadsCount: enriched.filter(i => i.duplicate_file_copies > 1).length,
      totalRows: enriched.reduce((acc, i) => acc + Number(i.total_rows || 0), 0),
    };

    return { imports: enriched, summary };
  },

  async updateImportFlags(ctx: ScopeContext, importId: string, flags: { isTestImport?: boolean; isProtected?: boolean }) {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async pg => {
        const cur = await pg.query<any>(`SELECT id, is_test_import, is_protected FROM imports WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, importId]);
        if (!cur.rows[0]) throw new TenantDomainError(404, 'IMPORT_NOT_FOUND', `Import '${importId}' not found.`);
        const nextTest = flags.isTestImport !== undefined ? flags.isTestImport : Boolean(cur.rows[0].is_test_import);
        const nextProt = flags.isProtected !== undefined ? flags.isProtected : Boolean(cur.rows[0].is_protected);
        const upd = await pg.query<any>(
          `UPDATE imports SET is_test_import = $1, is_protected = $2 WHERE organization_id = $3 AND id = $4 RETURNING *`,
          [nextTest, nextProt, ctx.organizationId, importId]
        );
        await auditRepository.recordAuditLog(ctx, {
          entityType: 'IMPORT',
          entityId: importId,
          action: 'UPDATE_IMPORT_FLAGS',
          newValues: { isTestImport: nextTest, isProtected: nextProt },
        }, pg);
        return upd.rows[0];
      });
    }

    const db = getDb();
    const cur = db.prepare(`SELECT id, is_test_import, is_protected FROM imports WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, importId) as any;
    if (!cur) throw new TenantDomainError(404, 'IMPORT_NOT_FOUND', `Import '${importId}' not found.`);
    const nextTest = flags.isTestImport !== undefined ? flags.isTestImport : Boolean(cur.is_test_import);
    const nextProt = flags.isProtected !== undefined ? flags.isProtected : Boolean(cur.is_protected);
    db.prepare(`UPDATE imports SET is_test_import = ?, is_protected = ? WHERE organization_id = ? AND id = ?`).run(nextTest ? 1 : 0, nextProt ? 1 : 0, ctx.organizationId, importId);
    recordAuditLog({
      entity_type: 'IMPORT',
      entity_id: importId,
      action: 'UPDATE_IMPORT_FLAGS',
      new_values: { isTestImport: nextTest, isProtected: nextProt },
      performed_by: ctx.userId,
      user_role: ctx.roleKeys[0] || 'ADMIN',
    });
    return db.prepare(`SELECT * FROM imports WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, importId);
  },

  async getImportProgress(ctx: ScopeContext, importId: string) {
    assertStaffContext(ctx);
    let imp: any = null;
    let outcomeCounts: Record<string, number> = {};
    let topErrors: Array<{ rowIndex: number; message: string }> = [];

    if (isPostgresEnabled()) {
      await runScopedRead(ctx, async pg => {
        imp = (await pg.query<any>(`SELECT * FROM imports WHERE organization_id = $1 AND id = $2 LIMIT 1`, [ctx.organizationId, importId])).rows[0] || null;
        if (!imp) return;
        const cnts = (await pg.query<{ outcome_status: string; c: number }>(`SELECT outcome_status, COUNT(*)::int AS c FROM import_rows WHERE organization_id = $1 AND import_id = $2 GROUP BY outcome_status`, [ctx.organizationId, importId])).rows;
        for (const r of cnts) outcomeCounts[r.outcome_status] = Number(r.c);
        topErrors = (await pg.query<any>(
          `SELECT row_index, COALESCE(outcome_message, validation_message, 'Validation failure') AS message
           FROM import_rows
           WHERE organization_id = $1 AND import_id = $2 AND (outcome_status = 'FAILED' OR validation_tier = 'INVALID')
           ORDER BY row_index ASC LIMIT 25`,
          [ctx.organizationId, importId]
        )).rows.map(r => ({ rowIndex: Number(r.row_index), message: String(r.message) }));
      });
    } else {
      const db = getDb();
      imp = db.prepare(`SELECT * FROM imports WHERE organization_id = ? AND id = ? LIMIT 1`).get(ctx.organizationId, importId);
      if (imp) {
        const cnts = db.prepare(`SELECT outcome_status, COUNT(*) AS c FROM import_rows WHERE import_id = ? GROUP BY outcome_status`).all(importId) as any[];
        for (const r of cnts) outcomeCounts[r.outcome_status] = Number(r.c);
        topErrors = (db.prepare(
          `SELECT row_index, COALESCE(outcome_message, validation_message, 'Validation failure') AS message
           FROM import_rows
           WHERE import_id = ? AND (outcome_status = 'FAILED' OR validation_tier = 'INVALID')
           ORDER BY row_index ASC LIMIT 25`
        ).all(importId) as any[]).map(r => ({ rowIndex: Number(r.row_index), message: String(r.message) }));
      }
    }

    if (!imp) throw new TenantDomainError(404, 'IMPORT_NOT_FOUND', `Import '${importId}' not found.`);
    const active = isImportActivelyRunning(ctx.organizationId, importId);
    const lastBeatMs = Date.parse(imp.last_heartbeat_at || imp.started_at || imp.created_at || '');
    const isStuck = imp.lifecycle_status === 'PROCESSING' && !active && Number.isFinite(lastBeatMs) && Date.now() - lastBeatMs > 60_000;

    return {
      importId: imp.id,
      filename: imp.filename,
      lifecycleStatus: imp.lifecycle_status,
      totalRows: Number(imp.total_rows || 0),
      processedRows: Number(imp.processed_rows || 0),
      progressPercent: Number(imp.progress_percent || (imp.lifecycle_status === 'COMPLETED' ? 100 : 0)),
      batchSize: Number(imp.batch_size || 100),
      isActivelyRunning: active,
      isStuck,
      cancelRequested: Boolean(imp.cancel_requested),
      lastHeartbeatAt: imp.last_heartbeat_at || null,
      failureSummary: imp.failure_summary || null,
      outcomeCounts,
      topErrors,
    };
  },

  async resolveTargetImportIds(ctx: ScopeContext, options: { importIds?: string[]; mode?: 'SELECTED' | 'ALL_TEST_IMPORTS' }): Promise<string[]> {
    if (options.mode === 'ALL_TEST_IMPORTS') {
      if (isPostgresEnabled()) {
        return runScopedRead(ctx, async pg => {
          const res = await pg.query<{ id: string }>(
            `SELECT id FROM imports WHERE organization_id = $1 AND is_test_import = true AND is_protected = false ORDER BY created_at DESC LIMIT 200`,
            [ctx.organizationId]
          );
          return res.rows.map(r => r.id);
        });
      }
      const rows = getDb()
        .prepare(`SELECT id FROM imports WHERE organization_id = ? AND is_test_import = 1 AND is_protected = 0 ORDER BY created_at DESC LIMIT 200`)
        .all(ctx.organizationId) as Array<{ id: string }>;
      return rows.map(r => r.id);
    }

    const raw = Array.isArray(options.importIds) ? options.importIds : [];
    const deduped = Array.from(new Set(raw.map(id => String(id || '').trim()).filter(Boolean)));
    if (deduped.length === 0) {
      throw new TenantDomainError(400, 'NO_IMPORTS_SELECTED', 'At least one import ID must be selected.');
    }
    if (deduped.length > 100) {
      throw new TenantDomainError(400, 'TOO_MANY_IMPORTS', 'Bulk cleanup supports at most 100 imports per batch.');
    }
    return deduped;
  },

  async resolveEligibleBatchSet(ctx: ScopeContext, targetIds: string[]): Promise<Set<string>> {
    if (targetIds.length === 0) return new Set();
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async pg => {
        const res = await pg.query<{ id: string; is_protected: boolean }>(
          `SELECT id, is_protected FROM imports WHERE organization_id = $1 AND id = ANY($2::text[])`,
          [ctx.organizationId, targetIds]
        );
        return new Set(
          res.rows
            .filter(r => !r.is_protected && !isImportActivelyRunning(ctx.organizationId, r.id))
            .map(r => r.id)
        );
      });
    }
    const placeholders = targetIds.map(() => '?').join(',');
    const rows = getDb()
      .prepare(`SELECT id, is_protected FROM imports WHERE organization_id = ? AND id IN (${placeholders})`)
      .all(ctx.organizationId, ...targetIds) as Array<{ id: string; is_protected: number }>;
    return new Set(
      rows
        .filter(r => !r.is_protected && !isImportActivelyRunning(ctx.organizationId, r.id))
        .map(r => r.id)
    );
  },

  async previewImportDeletion(ctx: ScopeContext, options: { importIds?: string[]; mode?: 'SELECTED' | 'ALL_TEST_IMPORTS' }) {
    assertStaffContext(ctx);
    const targetIds = await this.resolveTargetImportIds(ctx, options);
    const batchSet = await this.resolveEligibleBatchSet(ctx, targetIds);

    const plans: ImportOwnershipPlan[] = [];
    const notFoundIds: string[] = [];

    for (const id of targetIds) {
      const plan = await computeImportOwnershipPlan(ctx, id, batchSet);
      if (!plan) notFoundIds.push(id);
      else plans.push(plan);
    }

    if (targetIds.length === 1 && notFoundIds.length === 1) {
      throw new TenantDomainError(404, 'IMPORT_NOT_FOUND', `Import '${targetIds[0]}' not found in this organization.`);
    }

    const eligiblePlans = plans.filter(p => p.eligible);
    const protectedPlans = plans.filter(p => p.isProtected);
    const blockedPlans = plans.filter(p => !p.eligible);

    const totals = {
      selectedImports: plans.length,
      notFoundImports: notFoundIds.length,
      eligibleImports: eligiblePlans.length,
      protectedImports: protectedPlans.length,
      blockedImports: blockedPlans.length,
      exclusiveRecordsToDelete: eligiblePlans.reduce((a, p) => a + p.exclusiveDeleteCounts.totalBusinessRecords, 0),
      stagedRowsToDelete: eligiblePlans.reduce((a, p) => a + p.exclusiveDeleteCounts.importRows + p.exclusiveDeleteCounts.ingestionRecords, 0),
      preservedSharedRecords: eligiblePlans.reduce((a, p) => a + p.preservedSharedCounts.totalPreserved, 0),
      storageFilesToDelete: eligiblePlans.filter(p => Boolean(p.sourceStorageKey)).length,
    };

    const recommendations: string[] = [];
    if (protectedPlans.length > 0) {
      recommendations.push(`${protectedPlans.length} protected import(s) will be skipped automatically to safeguard production data.`);
    }
    if (totals.preservedSharedRecords > 0) {
      recommendations.push(`${totals.preservedSharedRecords} shared or cross-module business record(s) will be preserved untouched; only exclusive provenance links from deleted imports will be removed.`);
    }
    if (eligiblePlans.length > 0 && totals.preservedSharedRecords === 0) {
      recommendations.push(`${eligiblePlans.length} import(s) have zero shared cross-module dependencies and are safe for clean removal.`);
    }

    return {
      mode: options.mode || 'SELECTED',
      imports: plans.map(({ exclusiveIds: _omit, ...publicPlan }) => publicPlan),
      notFoundIds,
      totals,
      recommendations,
    };
  },

  async executeImportDeletion(
    ctx: ScopeContext,
    options: { importIds?: string[]; mode?: 'SELECTED' | 'ALL_TEST_IMPORTS'; confirmed: boolean; reason?: string }
  ) {
    assertStaffContext(ctx);
    if (!options.confirmed) {
      throw new TenantDomainError(400, 'CONFIRMATION_REQUIRED', 'Explicit confirmation (confirmed: true) is required before deleting imports.');
    }

    const targetIds = await this.resolveTargetImportIds(ctx, options);
    const batchSet = await this.resolveEligibleBatchSet(ctx, targetIds);

    const deletedImports: Array<{ importId: string; filename: string; deletedCounts: ImportOwnershipPlan['exclusiveDeleteCounts']; preservedCount: number; storageCleaned: boolean }> = [];
    const skippedImports: Array<{ importId: string; filename?: string; reason: string }> = [];
    const failedImports: Array<{ importId: string; filename?: string; error: string }> = [];

    for (const importId of targetIds) {
      const plan = await computeImportOwnershipPlan(ctx, importId, batchSet);
      if (!plan) {
        if (targetIds.length === 1) {
          throw new TenantDomainError(404, 'IMPORT_NOT_FOUND', `Import '${importId}' not found in this organization.`);
        }
        skippedImports.push({ importId, reason: 'Import not found in organization.' });
        continue;
      }

      if (!plan.eligible) {
        if (targetIds.length === 1) {
          throw new TenantDomainError(409, plan.isProtected ? 'IMPORT_PROTECTED' : 'IMPORT_BUSY', plan.blockReason || 'Import cannot be deleted.');
        }
        skippedImports.push({ importId, filename: plan.filename, reason: plan.blockReason || 'Protected or busy' });
        continue;
      }

      try {
        const committedCounts = { ...plan.exclusiveDeleteCounts };
        if (isPostgresEnabled()) {
          await runScopedWrite(ctx, async pg => {
            const orgId = ctx.organizationId;
            await pg.query(`DELETE FROM source_provenance WHERE organization_id = $1 AND import_id = $2`, [orgId, importId]);
            await pg.query(`DELETE FROM ingestion_duplicate_candidates WHERE organization_id = $1 AND import_id = $2`, [orgId, importId]);
            const ingDel = await pg.query(`DELETE FROM ingestion_records WHERE organization_id = $1 AND import_id = $2`, [orgId, importId]);
            committedCounts.ingestionRecords = Number(ingDel.rowCount || 0);

            if (plan.exclusiveIds.customers.length > 0) {
              const custIds = plan.exclusiveIds.customers;
              await safeExecPg(pg, `DELETE FROM source_provenance WHERE organization_id = $1 AND entity_type = 'CUSTOMER' AND entity_id = ANY($2::text[])`, [orgId, custIds]);
              await safeExecPg(pg, `DELETE FROM data_quality_issues WHERE organization_id = $1 AND entity_id = ANY($2::text[])`, [orgId, custIds]);
              await safeExecPg(pg, `DELETE FROM entity_match_candidates WHERE organization_id = $1 AND (left_customer_id = ANY($2::text[]) OR right_customer_id = ANY($2::text[]))`, [orgId, custIds]);
              await safeExecPg(pg, `DELETE FROM field_conflicts WHERE organization_id = $1 AND (entity_id = ANY($2::text[]) OR related_entity_id = ANY($2::text[]))`, [orgId, custIds]);
              await safeExecPg(pg, `DELETE FROM customer_lifecycle_events WHERE organization_id = $1 AND customer_id = ANY($2::text[])`, [orgId, custIds]);
              await safeExecPg(pg, `DELETE FROM customer_aliases WHERE organization_id = $1 AND customer_id = ANY($2::text[])`, [orgId, custIds]);
              await safeExecPg(pg, `DELETE FROM customer_segments WHERE organization_id = $1 AND customer_id = ANY($2::text[])`, [orgId, custIds]);
              await safeExecPg(pg, `DELETE FROM retention_recommendations WHERE organization_id = $1 AND customer_id = ANY($2::text[])`, [orgId, custIds]);
              await safeExecPg(pg, `DELETE FROM property_matching_runs WHERE organization_id = $1 AND customer_id = ANY($2::text[])`, [orgId, custIds]);
              await safeExecPg(pg, `DELETE FROM connect_privacy_requests WHERE organization_id = $1 AND customer_id = ANY($2::text[])`, [orgId, custIds]);
              await safeExecPg(pg, `DELETE FROM customer_contacts WHERE organization_id = $1 AND customer_id = ANY($2::text[])`, [orgId, custIds]);
            }
            if (plan.exclusiveIds.customerContacts.length > 0) {
              const cntDel = await pg.query(`DELETE FROM customer_contacts WHERE organization_id = $1 AND id = ANY($2::text[])`, [orgId, plan.exclusiveIds.customerContacts]);
              committedCounts.customerContacts = Number(cntDel.rowCount || 0);
            }
            if (plan.exclusiveIds.customerPurchases.length > 0) {
              await safeExecPg(pg, `DELETE FROM source_provenance WHERE organization_id = $1 AND entity_type = 'PURCHASE' AND entity_id = ANY($2::text[])`, [orgId, plan.exclusiveIds.customerPurchases]);
              const purchDel = await pg.query(`DELETE FROM customer_purchases WHERE organization_id = $1 AND id = ANY($2::text[])`, [orgId, plan.exclusiveIds.customerPurchases]);
              committedCounts.customerPurchases = Number(purchDel.rowCount || 0);
            }
            if (plan.exclusiveIds.customers.length > 0) {
              const custDel = await pg.query(`DELETE FROM customers WHERE organization_id = $1 AND id = ANY($2::text[])`, [orgId, plan.exclusiveIds.customers]);
              committedCounts.customers = Number(custDel.rowCount || 0);
            }
            if (plan.exclusiveIds.enquiries.length > 0) {
              const enqDel = await pg.query(`DELETE FROM enquiries WHERE organization_id = $1 AND id = ANY($2::text[])`, [orgId, plan.exclusiveIds.enquiries]);
              committedCounts.enquiries = Number(enqDel.rowCount || 0);
            }
            if (plan.exclusiveIds.properties.length > 0) {
              const propDel = await pg.query(`DELETE FROM properties WHERE organization_id = $1 AND id = ANY($2::text[])`, [orgId, plan.exclusiveIds.properties]);
              committedCounts.properties = Number(propDel.rowCount || 0);
            }
            if (plan.exclusiveIds.floors.length > 0) {
              const flrDel = await pg.query(`DELETE FROM floors WHERE organization_id = $1 AND id = ANY($2::text[])`, [orgId, plan.exclusiveIds.floors]);
              committedCounts.floors = Number(flrDel.rowCount || 0);
            }
            if (plan.exclusiveIds.buildings.length > 0) {
              const bldDel = await pg.query(`DELETE FROM buildings WHERE organization_id = $1 AND id = ANY($2::text[])`, [orgId, plan.exclusiveIds.buildings]);
              committedCounts.buildings = Number(bldDel.rowCount || 0);
            }
            if (plan.exclusiveIds.projects.length > 0) {
              const projDel = await pg.query(`DELETE FROM projects WHERE organization_id = $1 AND id = ANY($2::text[])`, [orgId, plan.exclusiveIds.projects]);
              committedCounts.projects = Number(projDel.rowCount || 0);
            }
            // Clear dangling source_import_id references on preserved shared/cross-module records
            for (const tbl of ['customers', 'customer_purchases', 'customer_contacts', 'properties', 'projects', 'buildings', 'floors', 'enquiries']) {
              await safeTableQueryPg(pg, `UPDATE ${tbl} SET source_import_id = NULL WHERE organization_id = $1 AND source_import_id = $2`, [orgId, importId]);
            }
            await safeTableQueryPg(pg, `DELETE FROM dataset_relationships WHERE organization_id = $1 AND (source_import_id = $2 OR target_import_id = $2)`, [orgId, importId]);
            const rowDel = await pg.query(`DELETE FROM import_rows WHERE organization_id = $1 AND import_id = $2`, [orgId, importId]);
            committedCounts.importRows = Number(rowDel.rowCount || 0);
            committedCounts.totalBusinessRecords =
              committedCounts.customers +
              committedCounts.customerPurchases +
              committedCounts.properties +
              committedCounts.projects +
              committedCounts.buildings +
              committedCounts.floors +
              committedCounts.enquiries;
            await pg.query(`DELETE FROM imports WHERE organization_id = $1 AND id = $2`, [orgId, importId]);

            await auditRepository.recordAuditLog(ctx, {
              entityType: 'IMPORT',
              entityId: importId,
              action: targetIds.length > 1 ? 'BULK_DELETE_IMPORT' : 'DELETE_IMPORT',
              oldValues: { filename: plan.filename, datasetCategory: plan.datasetCategory, isTestImport: plan.isTestImport },
              newValues: {
                reason: options.reason || 'Authorized import cleanup',
                deletedCounts: committedCounts,
                preservedSharedCount: plan.preservedSharedCounts.totalPreserved,
              },
            }, pg);
          });
        } else {
          const db = getDb();
          const orgId = ctx.organizationId;
          const deleteByIds = (table: string, ids: string[], hasOrgCol = true, strict = true): number => {
            if (ids.length === 0) return 0;
            let deleted = 0;
            for (const chunk of chunkArray(ids, ID_CHUNK_SIZE)) {
              const placeholders = chunk.map(() => '?').join(',');
              const sql = hasOrgCol
                ? `DELETE FROM ${table} WHERE organization_id = ? AND id IN (${placeholders})`
                : `DELETE FROM ${table} WHERE id IN (${placeholders})`;
              const params = hasOrgCol ? [orgId, ...chunk] : chunk;
              if (strict) {
                deleted += Number(db.prepare(sql).run(...params)?.changes || 0);
              } else {
                deleted += safeExecSqlite(db, sql, params);
              }
            }
            return deleted;
          };

          const deleteByCustomerIds = (table: string, custIds: string[], col = 'customer_id') => {
            if (custIds.length === 0) return;
            for (const chunk of chunkArray(custIds, ID_CHUNK_SIZE)) {
              const ph = chunk.map(() => '?').join(',');
              safeExecSqlite(db, `DELETE FROM ${table} WHERE organization_id = ? AND ${col} IN (${ph})`, [orgId, ...chunk]);
            }
          };

          const tx = db.transaction(() => {
            db.prepare(`DELETE FROM source_provenance WHERE organization_id = ? AND import_id = ?`).run(orgId, importId);
            db.prepare(`DELETE FROM ingestion_duplicate_candidates WHERE organization_id = ? AND import_id = ?`).run(orgId, importId);
            const ingDel = db.prepare(`DELETE FROM ingestion_records WHERE organization_id = ? AND import_id = ?`).run(orgId, importId);
            committedCounts.ingestionRecords = Number(ingDel?.changes || 0);

            if (plan.exclusiveIds.customers.length > 0) {
              const custIds = plan.exclusiveIds.customers;
              for (const chunk of chunkArray(custIds, ID_CHUNK_SIZE)) {
                const ph = chunk.map(() => '?').join(',');
                safeExecSqlite(db, `DELETE FROM source_provenance WHERE organization_id = ? AND entity_type = 'CUSTOMER' AND entity_id IN (${ph})`, [orgId, ...chunk]);
                safeExecSqlite(db, `DELETE FROM entity_match_candidates WHERE organization_id = ? AND (left_customer_id IN (${ph}) OR right_customer_id IN (${ph}))`, [orgId, ...chunk, ...chunk]);
                safeExecSqlite(db, `DELETE FROM field_conflicts WHERE organization_id = ? AND (entity_id IN (${ph}) OR related_entity_id IN (${ph}))`, [orgId, ...chunk, ...chunk]);
              }
              deleteByCustomerIds('data_quality_issues', custIds, 'entity_id');
              deleteByCustomerIds('customer_lifecycle_events', custIds);
              deleteByCustomerIds('customer_aliases', custIds);
              deleteByCustomerIds('customer_segments', custIds);
              deleteByCustomerIds('retention_recommendations', custIds);
              deleteByCustomerIds('property_matching_runs', custIds);
              deleteByCustomerIds('connect_privacy_requests', custIds);
              deleteByCustomerIds('customer_contacts', custIds);
            }

            if (plan.exclusiveIds.customerPurchases.length > 0) {
              for (const chunk of chunkArray(plan.exclusiveIds.customerPurchases, ID_CHUNK_SIZE)) {
                const ph = chunk.map(() => '?').join(',');
                safeExecSqlite(db, `DELETE FROM source_provenance WHERE organization_id = ? AND entity_type = 'PURCHASE' AND entity_id IN (${ph})`, [orgId, ...chunk]);
              }
            }

            committedCounts.customerContacts = deleteByIds('customer_contacts', plan.exclusiveIds.customerContacts, true);
            committedCounts.customerPurchases = deleteByIds('customer_purchases', plan.exclusiveIds.customerPurchases, true);
            committedCounts.customers = deleteByIds('customers', plan.exclusiveIds.customers, true);
            committedCounts.enquiries = deleteByIds('enquiries', plan.exclusiveIds.enquiries, false);
            committedCounts.properties = deleteByIds('properties', plan.exclusiveIds.properties, true);
            committedCounts.floors = deleteByIds('floors', plan.exclusiveIds.floors, false);
            committedCounts.buildings = deleteByIds('buildings', plan.exclusiveIds.buildings, false);
            committedCounts.projects = deleteByIds('projects', plan.exclusiveIds.projects, true);

            // Clear dangling source_import_id references on preserved shared/cross-module records
            for (const tbl of ['customers', 'customer_purchases', 'customer_contacts', 'properties', 'projects']) {
              try { db.prepare(`UPDATE ${tbl} SET source_import_id = NULL WHERE organization_id = ? AND source_import_id = ?`).run(orgId, importId); } catch {}
            }
            for (const tbl of ['buildings', 'floors', 'enquiries']) {
              try { db.prepare(`UPDATE ${tbl} SET source_import_id = NULL WHERE source_import_id = ?`).run(importId); } catch {}
            }
            try { db.prepare(`DELETE FROM dataset_relationships WHERE organization_id = ? AND (source_import_id = ? OR target_import_id = ?)`).run(orgId, importId, importId); } catch {}
            const rowDel = db.prepare(`DELETE FROM import_rows WHERE import_id = ?`).run(importId);
            committedCounts.importRows = Number(rowDel?.changes || 0);
            committedCounts.totalBusinessRecords =
              committedCounts.customers +
              committedCounts.customerPurchases +
              committedCounts.properties +
              committedCounts.projects +
              committedCounts.buildings +
              committedCounts.floors +
              committedCounts.enquiries;
            db.prepare(`DELETE FROM imports WHERE organization_id = ? AND id = ?`).run(orgId, importId);
            // The audit record is part of the same SQLite transaction. If it
            // cannot be persisted, rollback the deletion rather than showing a
            // failed operation after data has already disappeared.
            recordAuditLog({
              entity_type: 'IMPORT',
              entity_id: importId,
              action: targetIds.length > 1 ? 'BULK_DELETE_IMPORT' : 'DELETE_IMPORT',
              old_values: { filename: plan.filename, datasetCategory: plan.datasetCategory, isTestImport: plan.isTestImport },
              new_values: {
                reason: options.reason || 'Authorized import cleanup',
                deletedCounts: committedCounts,
                preservedSharedCount: plan.preservedSharedCounts.totalPreserved,
              },
              performed_by: ctx.userId,
              user_role: ctx.roleKeys[0] || 'ADMIN',
            });
          });
          tx();
        }

        let storageCleaned = false;
        if (plan.sourceStorageKey) {
          try {
            await deleteTenantImportObject(ctx.organizationId, plan.sourceStorageKey);
            storageCleaned = true;
          } catch {
            storageCleaned = false;
          }
        }

        deletedImports.push({
          importId,
          filename: plan.filename,
          deletedCounts: committedCounts,
          preservedCount: plan.preservedSharedCounts.totalPreserved,
          storageCleaned,
        });
      } catch (err: any) {
        failedImports.push({
          importId,
          filename: plan.filename,
          error: err?.message || 'Atomic rollback triggered due to dependency constraint.',
        });
      }
    }

    if (deletedImports.length > 0) {
      invalidateTenantPropertyCache(ctx.organizationId);
    }

    return {
      success: failedImports.length === 0,
      deletedCount: deletedImports.length,
      skippedCount: skippedImports.length,
      failedCount: failedImports.length,
      deletedImports,
      skippedImports,
      failedImports,
    };
  },

  async auditCustomerProvenance(ctx: ScopeContext): Promise<{
    totalCustomers: number;
    importOwnedActiveImport: number;
    orphanedImportReferences: number;
    manualOrProtectedCustomers: number;
    missingOrAmbiguousProvenance: number;
    mergedIdentities: number;
    orphanedImportIds: Array<{ sourceImportId: string; count: number }>;
  }> {
    assertStaffContext(ctx);
    const orgId = ctx.organizationId;

    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async pg => {
        const res = await pg.query<any>(
          `SELECT
             COUNT(*)::int AS total_customers,
             COUNT(*) FILTER (WHERE c.customer_status = 'MERGED' OR c.merged_into_customer_id IS NOT NULL)::int AS merged_identities,
             COUNT(*) FILTER (
               WHERE c.source_import_id IS NOT NULL
                 AND EXISTS (SELECT 1 FROM imports i WHERE i.organization_id = c.organization_id AND i.id = c.source_import_id)
             )::int AS import_owned_active,
             COUNT(*) FILTER (
               WHERE c.source_import_id IS NOT NULL
                 AND NOT EXISTS (SELECT 1 FROM imports i WHERE i.organization_id = c.organization_id AND i.id = c.source_import_id)
             )::int AS orphaned_import_refs,
             COUNT(*) FILTER (
               WHERE c.source_import_id IS NULL
                 AND EXISTS (
                   SELECT 1 FROM source_provenance sp
                    WHERE sp.organization_id = c.organization_id AND sp.entity_type = 'CUSTOMER' AND sp.entity_id = c.id
                 )
             )::int AS manual_or_protected,
             COUNT(*) FILTER (
               WHERE c.source_import_id IS NULL
                 AND NOT EXISTS (
                   SELECT 1 FROM source_provenance sp
                    WHERE sp.organization_id = c.organization_id AND sp.entity_type = 'CUSTOMER' AND sp.entity_id = c.id
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM import_rows ir
                    WHERE ir.organization_id = c.organization_id AND ir.target_entity_id = c.id
                 )
             )::int AS missing_provenance
           FROM customers c
          WHERE c.organization_id = $1`,
          [orgId]
        );
        const orphRows = await pg.query<{ source_import_id: string; c: number }>(
          `SELECT c.source_import_id, COUNT(*)::int AS c
             FROM customers c
            WHERE c.organization_id = $1
              AND c.source_import_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM imports i WHERE i.organization_id = c.organization_id AND i.id = c.source_import_id)
            GROUP BY c.source_import_id`,
          [orgId]
        );
        const r = res.rows[0] || {};
        return {
          totalCustomers: Number(r.total_customers || 0),
          importOwnedActiveImport: Number(r.import_owned_active || 0),
          orphanedImportReferences: Number(r.orphaned_import_refs || 0),
          manualOrProtectedCustomers: Number(r.manual_or_protected || 0),
          missingOrAmbiguousProvenance: Number(r.missing_provenance || 0),
          mergedIdentities: Number(r.merged_identities || 0),
          orphanedImportIds: orphRows.rows.map(x => ({ sourceImportId: x.source_import_id, count: Number(x.c) })),
        };
      });
    }

    const db = getDb();
    const stats = db.prepare(
      `SELECT
         COUNT(*) AS total_customers,
         SUM(CASE WHEN c.customer_status = 'MERGED' OR c.merged_into_customer_id IS NOT NULL THEN 1 ELSE 0 END) AS merged_identities,
         SUM(CASE WHEN c.source_import_id IS NOT NULL AND EXISTS (SELECT 1 FROM imports i WHERE i.organization_id = c.organization_id AND i.id = c.source_import_id) THEN 1 ELSE 0 END) AS import_owned_active,
         SUM(CASE WHEN c.source_import_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM imports i WHERE i.organization_id = c.organization_id AND i.id = c.source_import_id) THEN 1 ELSE 0 END) AS orphaned_import_refs,
         SUM(CASE WHEN c.source_import_id IS NULL AND EXISTS (SELECT 1 FROM source_provenance sp WHERE sp.organization_id = c.organization_id AND sp.entity_type = 'CUSTOMER' AND sp.entity_id = c.id) THEN 1 ELSE 0 END) AS manual_or_protected,
         SUM(CASE WHEN c.source_import_id IS NULL AND NOT EXISTS (SELECT 1 FROM source_provenance sp WHERE sp.organization_id = c.organization_id AND sp.entity_type = 'CUSTOMER' AND sp.entity_id = c.id) AND NOT EXISTS (SELECT 1 FROM import_rows ir WHERE ir.target_entity_id = c.id) THEN 1 ELSE 0 END) AS missing_provenance
       FROM customers c
      WHERE c.organization_id = ?`
    ).get(orgId) as any;

    const orphRows = db.prepare(
      `SELECT c.source_import_id, COUNT(*) AS c
         FROM customers c
        WHERE c.organization_id = ?
          AND c.source_import_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM imports i WHERE i.organization_id = c.organization_id AND i.id = c.source_import_id)
        GROUP BY c.source_import_id`
    ).all(orgId) as Array<{ source_import_id: string; c: number }>;

    return {
      totalCustomers: Number(stats?.total_customers || 0),
      importOwnedActiveImport: Number(stats?.import_owned_active || 0),
      orphanedImportReferences: Number(stats?.orphaned_import_refs || 0),
      manualOrProtectedCustomers: Number(stats?.manual_or_protected || 0),
      missingOrAmbiguousProvenance: Number(stats?.missing_provenance || 0),
      mergedIdentities: Number(stats?.merged_identities || 0),
      orphanedImportIds: orphRows.map(x => ({ sourceImportId: x.source_import_id, count: Number(x.c) })),
    };
  },
};

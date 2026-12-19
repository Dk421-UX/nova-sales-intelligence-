import crypto from 'crypto';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import type { DbExecutor } from '../db/postgres/types.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { buildEntityKey, ExistingDuplicateLookup, hashDuplicateSignal } from '../services/ingestion/duplicateDetector.ts';
import {
  AnalyzedRowResult,
  DatasetCategory,
  DatasetClassificationResult,
  DatasetProfileSummary,
  DuplicateCandidateMatch,
  IngestionLifecycleStatus,
  MappingDetectionResult,
} from '../services/ingestion/types.ts';
import { auditRepository } from './auditRepository.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from './types.ts';
import { recordAuditLog } from '../services/auditService.ts';
import {
  acquireImportExecutionLock,
  classifyIsTestImport,
  isImportActivelyRunning,
  releaseImportExecutionLock,
  requestInFlightImportCancel,
} from '../services/ingestion/importCleanupService.ts';

function slugify(input: string): string {
  return String(input || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || `proj-${crypto.randomBytes(3).toString('hex')}`;
}

function parseJsonCol<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function getSqlOrgId(ctx: ScopeContext): string {
  return ctx.organizationId;
}

export const ingestionRepository = {
  async loadDuplicateLookup(ctx: ScopeContext, projectId?: string): Promise<ExistingDuplicateLookup> {
    assertStaffContext(ctx);
    const propertyKeys = new Map<string, { id: string; propertyNumber: string; status: string }>();
    const projectSlugsOrNames = new Map<string, { id: string; name: string }>();
    const ingestionSignals = new Map<string, { recordId: string; summary: string }>();

    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const projRes = await db.query<{ id: string; slug: string; name: string }>(
          `SELECT id, slug, name FROM projects WHERE organization_id = $1`,
          [ctx.organizationId]
        );
        for (const p of projRes.rows) {
          projectSlugsOrNames.set(p.slug.toLowerCase(), { id: p.id, name: p.name });
          projectSlugsOrNames.set(p.name.trim().toLowerCase(), { id: p.id, name: p.name });
        }

        const propSql = projectId
          ? `SELECT id, property_number, section_or_phase, status FROM properties
             WHERE organization_id = $1 AND project_id = $2 AND is_archived = false AND is_superseded = false
             LIMIT 10000`
          : `SELECT id, property_number, section_or_phase, status FROM properties
             WHERE organization_id = $1 AND is_archived = false AND is_superseded = false
             LIMIT 10000`;
        const propRes = await db.query<any>(propSql, projectId ? [ctx.organizationId, projectId] : [ctx.organizationId]);
        for (const row of propRes.rows) {
          const pNum = String(row.property_number).toLowerCase().replace(/[^a-z0-9]/g, '');
          const phase = String(row.section_or_phase || '').toLowerCase().replace(/[^a-z0-9]/g, '');
          propertyKeys.set(`${pNum}::${phase}`, { id: row.id, propertyNumber: row.property_number, status: row.status });
          if (!propertyKeys.has(pNum)) {
            propertyKeys.set(pNum, { id: row.id, propertyNumber: row.property_number, status: row.status });
          }
        }

        const custCodeRes = await db.query<{ id: string; external_customer_code: string }>(
          `SELECT id, external_customer_code FROM customers
           WHERE organization_id = $1 AND customer_status <> 'MERGED' AND external_customer_code IS NOT NULL
           LIMIT 50000`,
          [ctx.organizationId]
        );
        for (const c of custCodeRes.rows) {
          ingestionSignals.set(hashDuplicateSignal('customer_code', c.external_customer_code), {
            recordId: c.id,
            summary: 'CUSTOMER',
          });
        }

        const contactSigRes = await db.query<{ customer_id: string; contact_type: string; normalized_value: string }>(
          `SELECT cc.customer_id, cc.contact_type, cc.normalized_value
           FROM customer_contacts cc
           JOIN customers c ON c.organization_id = cc.organization_id AND c.id = cc.customer_id
           WHERE cc.organization_id = $1 AND c.customer_status <> 'MERGED' AND cc.normalized_value IS NOT NULL
           LIMIT 50000`,
          [ctx.organizationId]
        );
        for (const ct of contactSigRes.rows) {
          const sigType = ct.contact_type === 'EMAIL' || ct.contact_type === 'ALTERNATE_EMAIL' ? 'email' : 'phone';
          ingestionSignals.set(hashDuplicateSignal(sigType, ct.normalized_value), {
            recordId: ct.customer_id,
            summary: 'CUSTOMER',
          });
        }

        const sigRes = await db.query<{ id: string; dataset_category: string; normalized_data: Record<string, unknown> }>(
          `SELECT id, dataset_category, normalized_data
           FROM ingestion_records
           WHERE organization_id = $1
           ORDER BY created_at DESC
           LIMIT 5000`,
          [ctx.organizationId]
        );
        for (const rec of sigRes.rows) {
          const norm = rec.normalized_data || {};
          if (typeof norm.phone === 'string' && norm.phone) {
            const k = hashDuplicateSignal('phone', norm.phone);
            if (!ingestionSignals.has(k)) ingestionSignals.set(k, { recordId: rec.id, summary: rec.dataset_category });
          }
          if (typeof norm.email === 'string' && norm.email) {
            const k = hashDuplicateSignal('email', norm.email);
            if (!ingestionSignals.has(k)) ingestionSignals.set(k, { recordId: rec.id, summary: rec.dataset_category });
          }
          if (typeof norm.customer_code === 'string' && norm.customer_code) {
            const k = hashDuplicateSignal('customer_code', norm.customer_code);
            if (!ingestionSignals.has(k)) ingestionSignals.set(k, { recordId: rec.id, summary: rec.dataset_category });
          }
        }

        return { propertyKeys, projectSlugsOrNames, ingestionSignals };
      });
    }

    const db = getDb();
    const orgId = getSqlOrgId(ctx);
    const projs = db.prepare(`SELECT id, slug, name FROM projects WHERE organization_id = ?`).all(orgId) as Array<{ id: string; slug: string; name: string }>;
    for (const p of projs) {
      projectSlugsOrNames.set(p.slug.toLowerCase(), { id: p.id, name: p.name });
      projectSlugsOrNames.set(p.name.trim().toLowerCase(), { id: p.id, name: p.name });
    }
    const props = (projectId
      ? db.prepare(`SELECT id, property_number, section_or_phase, status FROM properties WHERE organization_id = ? AND project_id = ? AND is_archived = 0 AND is_superseded = 0 LIMIT 10000`).all(orgId, projectId)
      : db.prepare(`SELECT id, property_number, section_or_phase, status FROM properties WHERE organization_id = ? AND is_archived = 0 AND is_superseded = 0 LIMIT 10000`).all(orgId)) as any[];
    for (const row of props) {
      const pNum = String(row.property_number).toLowerCase().replace(/[^a-z0-9]/g, '');
      const phase = String(row.section_or_phase || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      propertyKeys.set(`${pNum}::${phase}`, { id: row.id, propertyNumber: row.property_number, status: row.status });
      if (!propertyKeys.has(pNum)) {
        propertyKeys.set(pNum, { id: row.id, propertyNumber: row.property_number, status: row.status });
      }
    }
    const custCodes = db
      .prepare(`SELECT id, external_customer_code FROM customers WHERE organization_id = ? AND customer_status <> 'MERGED' AND external_customer_code IS NOT NULL LIMIT 50000`)
      .all(orgId) as Array<{ id: string; external_customer_code: string }>;
    for (const c of custCodes) {
      ingestionSignals.set(hashDuplicateSignal('customer_code', c.external_customer_code), { recordId: c.id, summary: 'CUSTOMER' });
    }
    try {
      const contactSigs = db
        .prepare(
          `SELECT cc.customer_id, cc.contact_type, cc.normalized_value
           FROM customer_contacts cc
           JOIN customers c ON c.organization_id = cc.organization_id AND c.id = cc.customer_id
           WHERE cc.organization_id = ? AND c.customer_status <> 'MERGED' AND cc.normalized_value IS NOT NULL
           LIMIT 50000`
        )
        .all(orgId) as Array<{ customer_id: string; contact_type: string; normalized_value: string }>;
      for (const ct of contactSigs) {
        const sigType = ct.contact_type === 'EMAIL' || ct.contact_type === 'ALTERNATE_EMAIL' ? 'email' : 'phone';
        ingestionSignals.set(hashDuplicateSignal(sigType, ct.normalized_value), { recordId: ct.customer_id, summary: 'CUSTOMER' });
      }
    } catch {}
    const recs = db
      .prepare(`SELECT id, dataset_category, normalized_data FROM ingestion_records WHERE organization_id = ? ORDER BY created_at DESC LIMIT 5000`)
      .all(getSqlOrgId(ctx)) as Array<{ id: string; dataset_category: string; normalized_data: string }>;
    for (const rec of recs) {
      const norm = parseJsonCol<Record<string, unknown>>(rec.normalized_data, {});
      if (typeof norm.phone === 'string' && norm.phone) {
        const k = hashDuplicateSignal('phone', norm.phone);
        if (!ingestionSignals.has(k)) ingestionSignals.set(k, { recordId: rec.id, summary: rec.dataset_category });
      }
      if (typeof norm.email === 'string' && norm.email) {
        const k = hashDuplicateSignal('email', norm.email);
        if (!ingestionSignals.has(k)) ingestionSignals.set(k, { recordId: rec.id, summary: rec.dataset_category });
      }
      if (typeof norm.customer_code === 'string' && norm.customer_code) {
        const k = hashDuplicateSignal('customer_code', norm.customer_code);
        if (!ingestionSignals.has(k)) ingestionSignals.set(k, { recordId: rec.id, summary: rec.dataset_category });
      }
    }

    return { propertyKeys, projectSlugsOrNames, ingestionSignals };
  },

  async findPreviousByChecksum(ctx: ScopeContext, sha256: string): Promise<{ id: string; lifecycleStatus: string; filename: string; createdAt: string } | null> {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT id, lifecycle_status, filename, created_at
           FROM imports
           WHERE organization_id = $1 AND source_sha256 = $2
           ORDER BY CASE WHEN lifecycle_status = 'PROCESSING' THEN 0 ELSE 1 END, created_at DESC
           LIMIT 1`,
          [ctx.organizationId, sha256]
        );
        if (!res.rows[0]) return null;
        return {
          id: res.rows[0].id,
          lifecycleStatus: res.rows[0].lifecycle_status,
          filename: res.rows[0].filename,
          createdAt: new Date(res.rows[0].created_at).toISOString(),
        };
      });
    }
    const db = getDb();
    const row = db
      .prepare(
        `SELECT id, lifecycle_status, filename, created_at
         FROM imports
         WHERE organization_id = ? AND source_sha256 = ?
         ORDER BY CASE WHEN lifecycle_status = 'PROCESSING' THEN 0 ELSE 1 END, created_at DESC
         LIMIT 1`
      )
      .get(getSqlOrgId(ctx), sha256) as any;
    return row
      ? { id: row.id, lifecycleStatus: row.lifecycle_status, filename: row.filename, createdAt: row.created_at }
      : null;
  },

  async getTemplateMappings(ctx: ScopeContext, templateId: string): Promise<Record<string, string> | null> {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const res = await db.query<{ column_mappings: Record<string, string> }>(
          `SELECT column_mappings FROM ingestion_mapping_templates WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, templateId]
        );
        return res.rows[0]?.column_mappings || null;
      });
    }
    const db = getDb();
    const row = db
      .prepare(`SELECT column_mappings FROM ingestion_mapping_templates WHERE organization_id = ? AND id = ?`)
      .get(getSqlOrgId(ctx), templateId) as any;
    return row ? parseJsonCol<Record<string, string>>(row.column_mappings, {}) : null;
  },

  async listMappingTemplates(ctx: ScopeContext, category?: DatasetCategory) {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const sql = category
          ? `SELECT * FROM ingestion_mapping_templates WHERE organization_id = $1 AND dataset_category = $2 ORDER BY updated_at DESC`
          : `SELECT * FROM ingestion_mapping_templates WHERE organization_id = $1 ORDER BY updated_at DESC`;
        const res = await db.query<any>(sql, category ? [ctx.organizationId, category] : [ctx.organizationId]);
        return res.rows;
      });
    }
    const db = getDb();
    const rows = category
      ? db.prepare(`SELECT * FROM ingestion_mapping_templates WHERE organization_id = ? AND dataset_category = ? ORDER BY updated_at DESC`).all(getSqlOrgId(ctx), category)
      : db.prepare(`SELECT * FROM ingestion_mapping_templates WHERE organization_id = ? ORDER BY updated_at DESC`).all(getSqlOrgId(ctx));
    return (rows as any[]).map(r => ({ ...r, column_mappings: parseJsonCol(r.column_mappings, {}) }));
  },

  async saveMappingTemplate(
    ctx: ScopeContext,
    input: { name: string; datasetCategory: DatasetCategory; columnMappings: Record<string, string> }
  ) {
    assertStaffContext(ctx);
    const id = `tpl_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `INSERT INTO ingestion_mapping_templates (
             id, organization_id, name, dataset_category, column_mappings, created_by, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, now(), now())
           ON CONFLICT (organization_id, name, dataset_category)
           DO UPDATE SET column_mappings = EXCLUDED.column_mappings, updated_at = now()
           RETURNING *`,
          [id, ctx.organizationId, input.name.trim(), input.datasetCategory, JSON.stringify(input.columnMappings), ctx.userId]
        );
        return res.rows[0];
      });
    }

    const db = getDb();
    const existing = db
      .prepare(`SELECT id FROM ingestion_mapping_templates WHERE organization_id = ? AND name = ? AND dataset_category = ?`)
      .get(getSqlOrgId(ctx), input.name.trim(), input.datasetCategory) as any;
    const effectiveId = existing?.id || id;
    if (existing) {
      db.prepare(`UPDATE ingestion_mapping_templates SET column_mappings = ?, updated_at = ? WHERE id = ?`)
        .run(JSON.stringify(input.columnMappings), now, effectiveId);
    } else {
      db.prepare(
        `INSERT INTO ingestion_mapping_templates (id, organization_id, name, dataset_category, column_mappings, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(effectiveId, getSqlOrgId(ctx), input.name.trim(), input.datasetCategory, JSON.stringify(input.columnMappings), ctx.userId, now, now);
    }
    return {
      id: effectiveId,
      organization_id: getSqlOrgId(ctx),
      name: input.name.trim(),
      dataset_category: input.datasetCategory,
      column_mappings: input.columnMappings,
      created_by: ctx.userId,
      created_at: now,
      updated_at: now,
    };
  },

  async saveImportAnalysis(
    ctx: ScopeContext,
    input: {
      importId: string;
      isReanalysis?: boolean;
      filename: string;
      detectedProjectId?: string | null;
      detectedSheetName: string;
      classification: DatasetClassificationResult;
      mapping: MappingDetectionResult;
      profile: DatasetProfileSummary;
      rows: AnalyzedRowResult[];
      sourceStorageKey: string;
      sourceMimeType: string;
      sourceSizeBytes: number;
      sourceSha256: string;
      sourceEncoding: string;
      mappingTemplateId?: string | null;
      inferredSchema?: any[];
      lifecycleStatus: IngestionLifecycleStatus;
      durationMs: number;
    }
  ): Promise<void> {
    assertStaffContext(ctx);
    const errorCount = input.rows.reduce((acc, r) => acc + r.issues.filter(i => i.severity === 'ERROR').length, 0);
    const warningCount = input.rows.reduce((acc, r) => acc + r.issues.filter(i => i.severity !== 'ERROR').length, 0);
    const duplicateSummary = {
      exact: input.profile.exactDuplicateRows,
      probable: input.profile.probableDuplicateRows,
      possible: input.profile.possibleMatchRows,
    };
    const changeSummary = {
      totalRows: input.profile.totalRows,
      validRows: input.profile.validRows,
      warningRows: input.profile.warningRows,
      invalidRows: input.profile.invalidRows,
      needsReviewRows: input.profile.needsReviewRows,
      emptyRows: input.profile.emptyRows,
    };

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        if (input.isReanalysis) {
          const check = await db.query<{ status: string }>(
            `SELECT status FROM imports WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
            [ctx.organizationId, input.importId]
          );
          if (!check.rows[0]) {
            throw new TenantDomainError(404, 'IMPORT_NOT_FOUND', `Import '${input.importId}' not found.`);
          }
          if (check.rows[0].status === 'APPLIED') {
            throw new TenantDomainError(409, 'IMPORT_ALREADY_APPLIED', 'Completed import cannot be reanalyzed.');
          }
          await db.query(`DELETE FROM ingestion_duplicate_candidates WHERE organization_id = $1 AND import_id = $2`, [ctx.organizationId, input.importId]);
          await db.query(`DELETE FROM import_rows WHERE organization_id = $1 AND import_id = $2`, [ctx.organizationId, input.importId]);

          await db.query(
            `UPDATE imports
             SET detected_project_id = $3,
                 detected_sheet_name = $4,
                 total_rows = $5,
                 valid_rows = $6,
                 conflict_rows = $7,
                 missing_rows = $8,
                 change_summary = $9::jsonb,
                 dataset_category = $10,
                 classification_confidence = $11,
                 lifecycle_status = $12,
                 mapping_config = $13::jsonb,
                 mapping_template_id = $14,
                 profile_summary = $15::jsonb,
                 duplicate_summary = $16::jsonb,
                 error_count = $17,
                 warning_count = $18,
                 duration_ms = $19
             WHERE organization_id = $1 AND id = $2`,
            [
              ctx.organizationId,
              input.importId,
              input.detectedProjectId || null,
              input.detectedSheetName,
              input.profile.totalRows,
              input.profile.validRows + input.profile.warningRows,
              input.profile.exactDuplicateRows + input.profile.probableDuplicateRows,
              input.profile.invalidRows,
              JSON.stringify(changeSummary),
              input.classification.category,
              input.classification.confidence,
              input.lifecycleStatus,
              JSON.stringify(input.mapping),
              input.mappingTemplateId || null,
              JSON.stringify(input.profile),
              JSON.stringify(duplicateSummary),
              errorCount,
              warningCount,
              input.durationMs,
            ]
          );
        } else {
          const testAuto = classifyIsTestImport(input.filename, input.detectedSheetName).isTest;
          await db.query(
            `INSERT INTO imports (
               id, organization_id, filename, uploaded_by, detected_project_id, detected_sheet_name,
               total_rows, valid_rows, conflict_rows, missing_rows, status, change_summary,
               dataset_category, classification_confidence, lifecycle_status,
               source_storage_key, source_mime_type, source_size_bytes, source_sha256, source_encoding,
               mapping_config, mapping_template_id, profile_summary, duplicate_summary,
               error_count, warning_count, duration_ms, is_test_import
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10, 'PREVIEW', $11::jsonb,
               $12, $13, $14,
               $15, $16, $17, $18, $19,
               $20::jsonb, $21, $22::jsonb, $23::jsonb,
               $24, $25, $26, $27
             )`,
            [
              input.importId,
              ctx.organizationId,
              input.filename,
              ctx.userId,
              input.detectedProjectId || null,
              input.detectedSheetName,
              input.profile.totalRows,
              input.profile.validRows + input.profile.warningRows,
              input.profile.exactDuplicateRows + input.profile.probableDuplicateRows,
              input.profile.invalidRows,
              JSON.stringify(changeSummary),
              input.classification.category,
              input.classification.confidence,
              input.lifecycleStatus,
              input.sourceStorageKey,
              input.sourceMimeType,
              input.sourceSizeBytes,
              input.sourceSha256,
              input.sourceEncoding,
              JSON.stringify(input.mapping),
              input.mappingTemplateId || null,
              JSON.stringify(input.profile),
              JSON.stringify(duplicateSummary),
              errorCount,
              warningCount,
              input.durationMs,
              testAuto,
            ]
          );
        }

        // Batch insert import_rows & duplicate candidates (chunk size 100) for memory & round-trip efficiency
        const chunkSize = 100;
        for (let i = 0; i < input.rows.length; i += chunkSize) {
          const chunk = input.rows.slice(i, i + chunkSize);
          const rowValuesSql: string[] = [];
          const rowParams: unknown[] = [];
          const dupValuesSql: string[] = [];
          const dupParams: unknown[] = [];

          for (const r of chunk) {
            const summaryMsg = r.issues.map(iss => `${iss.code}: ${iss.message}`).slice(0, 3).join('; ') || null;
            const base = rowParams.length;
            rowValuesSql.push(
              `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}::jsonb, $${base + 6}::jsonb, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}::jsonb, $${base + 11}, $${base + 12}::jsonb, 'PENDING')`
            );
            rowParams.push(
              `irow_${input.importId}_${r.rowIndex}_${crypto.randomBytes(2).toString('hex')}`,
              ctx.organizationId,
              input.importId,
              r.rowIndex,
              JSON.stringify(r.rawObject),
              JSON.stringify(r.normalizedObject),
              r.legacyValidationStatus,
              summaryMsg,
              r.validationTier,
              JSON.stringify(r.issues),
              r.duplicateStatus,
              JSON.stringify(r.duplicateMatches)
            );

            for (const m of r.duplicateMatches) {
              const dBase = dupParams.length;
              dupValuesSql.push(
                `($${dBase + 1}, $${dBase + 2}, $${dBase + 3}, $${dBase + 4}, $${dBase + 5}, $${dBase + 6}, $${dBase + 7}, $${dBase + 8}, $${dBase + 9}, $${dBase + 10}, $${dBase + 11}::jsonb)`
              );
              dupParams.push(
                `dup_${input.importId}_${r.rowIndex}_${crypto.randomBytes(2).toString('hex')}`,
                ctx.organizationId,
                input.importId,
                r.rowIndex,
                input.classification.category,
                m.matchTier,
                m.signalType,
                m.matchKey,
                m.existingEntityType || null,
                m.existingEntityId || null,
                JSON.stringify({ summary: m.summary, conflictingRowIndex: m.conflictingRowIndex || null })
              );
            }
          }

          if (rowValuesSql.length > 0) {
            await db.query(
              `INSERT INTO import_rows (
                 id, organization_id, import_id, row_index, raw_data, normalized_data,
                 validation_status, validation_message, validation_tier, issues,
                 duplicate_status, duplicate_matches, outcome_status
               ) VALUES ${rowValuesSql.join(', ')}`,
              rowParams
            );
          }
          if (dupValuesSql.length > 0) {
            await db.query(
              `INSERT INTO ingestion_duplicate_candidates (
                 id, organization_id, import_id, row_index, dataset_category,
                 match_tier, signal_type, match_key, existing_entity_type, existing_entity_id, summary
               ) VALUES ${dupValuesSql.join(', ')}`,
              dupParams
            );
          }
        }

        await auditRepository.recordAuditLog(
          ctx,
          {
            entityType: 'IMPORT',
            entityId: input.importId,
            projectId: input.detectedProjectId || null,
            action: input.isReanalysis ? 'REANALYZE_INGESTION' : 'ANALYZE_INGESTION',
            newValues: {
              filename: input.filename,
              datasetCategory: input.classification.category,
              lifecycleStatus: input.lifecycleStatus,
              totalRows: input.profile.totalRows,
              errorCount,
              warningCount,
              storageKey: input.sourceStorageKey,
            },
          },
          db
        );
      });
      return;
    }

    // SQLite local compatibility transaction
    const db = getDb();
    const sqlOrgId = getSqlOrgId(ctx);
    const now = new Date().toISOString();
    const tx = db.transaction(() => {
      if (input.isReanalysis) {
        const existing = db.prepare(`SELECT status FROM imports WHERE organization_id = ? AND id = ?`).get(sqlOrgId, input.importId) as any;
        if (!existing) throw new TenantDomainError(404, 'IMPORT_NOT_FOUND', `Import '${input.importId}' not found.`);
        if (existing.status === 'APPLIED') throw new TenantDomainError(409, 'IMPORT_ALREADY_APPLIED', 'Completed import cannot be reanalyzed.');
        db.prepare(`DELETE FROM ingestion_duplicate_candidates WHERE import_id = ?`).run(input.importId);
        db.prepare(`DELETE FROM import_rows WHERE import_id = ?`).run(input.importId);
        db.prepare(
          `UPDATE imports SET
             detected_project_id = ?, detected_sheet_name = ?, total_rows = ?, valid_rows = ?,
             conflict_rows = ?, missing_rows = ?, change_summary = ?, dataset_category = ?,
             classification_confidence = ?, lifecycle_status = ?, mapping_config = ?,
             mapping_template_id = ?, profile_summary = ?, duplicate_summary = ?,
             error_count = ?, warning_count = ?, duration_ms = ?
           WHERE organization_id = ? AND id = ?`
        ).run(
          input.detectedProjectId || null,
          input.detectedSheetName,
          input.profile.totalRows,
          input.profile.validRows + input.profile.warningRows,
          input.profile.exactDuplicateRows + input.profile.probableDuplicateRows,
          input.profile.invalidRows,
          JSON.stringify(changeSummary),
          input.classification.category,
          input.classification.confidence,
          input.lifecycleStatus,
          JSON.stringify(input.mapping),
          input.mappingTemplateId || null,
          JSON.stringify(input.profile),
          JSON.stringify(duplicateSummary),
          errorCount,
          warningCount,
          input.durationMs,
          sqlOrgId,
          input.importId
        );
      } else {
        const testAuto = classifyIsTestImport(input.filename, input.detectedSheetName).isTest ? 1 : 0;
        db.prepare(
          `INSERT INTO imports (
             id, organization_id, filename, uploaded_by, detected_project_id, detected_sheet_name,
             total_rows, valid_rows, conflict_rows, missing_rows, status, change_summary, created_at,
             dataset_category, classification_confidence, lifecycle_status,
             source_storage_key, source_mime_type, source_size_bytes, source_sha256, source_encoding,
             mapping_config, mapping_template_id, profile_summary, duplicate_summary,
             error_count, warning_count, duration_ms, is_test_import
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PREVIEW', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          input.importId,
          sqlOrgId,
          input.filename,
          ctx.userId,
          input.detectedProjectId || null,
          input.detectedSheetName,
          input.profile.totalRows,
          input.profile.validRows + input.profile.warningRows,
          input.profile.exactDuplicateRows + input.profile.probableDuplicateRows,
          input.profile.invalidRows,
          JSON.stringify(changeSummary),
          now,
          input.classification.category,
          input.classification.confidence,
          input.lifecycleStatus,
          input.sourceStorageKey,
          input.sourceMimeType,
          input.sourceSizeBytes,
          input.sourceSha256,
          input.sourceEncoding,
          JSON.stringify(input.mapping),
          input.mappingTemplateId || null,
          JSON.stringify(input.profile),
          JSON.stringify(duplicateSummary),
          errorCount,
          warningCount,
          input.durationMs,
          testAuto
        );
      }

      const insertRowStmt = db.prepare(
        `INSERT INTO import_rows (
           id, import_id, row_index, raw_data, normalized_data, validation_status, validation_message,
           validation_tier, issues, duplicate_status, duplicate_matches, outcome_status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')`
      );
      const insertDupStmt = db.prepare(
        `INSERT INTO ingestion_duplicate_candidates (
           id, organization_id, import_id, row_index, dataset_category,
           match_tier, signal_type, match_key, existing_entity_type, existing_entity_id, summary, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      for (const r of input.rows) {
        const summaryMsg = r.issues.map(iss => `${iss.code}: ${iss.message}`).slice(0, 3).join('; ') || null;
        insertRowStmt.run(
          `irow_${input.importId}_${r.rowIndex}_${crypto.randomBytes(2).toString('hex')}`,
          input.importId,
          r.rowIndex,
          JSON.stringify(r.rawObject),
          JSON.stringify(r.normalizedObject),
          r.legacyValidationStatus,
          summaryMsg,
          r.validationTier,
          JSON.stringify(r.issues),
          r.duplicateStatus,
          JSON.stringify(r.duplicateMatches)
        );
        for (const m of r.duplicateMatches) {
          insertDupStmt.run(
            `dup_${input.importId}_${r.rowIndex}_${crypto.randomBytes(2).toString('hex')}`,
            getSqlOrgId(ctx),
            input.importId,
            r.rowIndex,
            input.classification.category,
            m.matchTier,
            m.signalType,
            m.matchKey,
            m.existingEntityType || null,
            m.existingEntityId || null,
            JSON.stringify({ summary: m.summary, conflictingRowIndex: m.conflictingRowIndex || null }),
            now
          );
        }
      }
    });
    tx();
    recordAuditLog({
      entity_type: 'IMPORT',
      entity_id: input.importId,
      project_id: input.detectedProjectId || null,
      action: input.isReanalysis ? 'REANALYZE_INGESTION' : 'ANALYZE_INGESTION',
      new_values: { filename: input.filename, datasetCategory: input.classification.category, lifecycleStatus: input.lifecycleStatus },
      performed_by: ctx.userId,
      user_role: ctx.roleKeys[0] || 'ADMIN',
    });
  },

  async listImportHistory(ctx: ScopeContext, limit = 30, offset = 0) {
    assertStaffContext(ctx);
    const safeLimit = Math.max(1, Math.min(100, limit));
    const safeOffset = Math.max(0, offset);

    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT id, filename, uploaded_by, detected_project_id, detected_sheet_name,
                  total_rows, valid_rows, conflict_rows, missing_rows, status,
                  dataset_category, classification_confidence, lifecycle_status,
                  error_count, warning_count, started_at, completed_at, duration_ms,
                  failure_summary, created_at, profile_summary, duplicate_summary
           FROM imports
           WHERE organization_id = $1
           ORDER BY created_at DESC
           LIMIT $2 OFFSET $3`,
          [ctx.organizationId, safeLimit, safeOffset]
        );
        return res.rows;
      });
    }

    const db = getDb();
    const rows = db
      .prepare(`SELECT * FROM imports WHERE organization_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?`)
      .all(getSqlOrgId(ctx), safeLimit, safeOffset) as any[];
    return rows.map(r => ({
      ...r,
      profile_summary: parseJsonCol(r.profile_summary, null),
      duplicate_summary: parseJsonCol(r.duplicate_summary, null),
      change_summary: parseJsonCol(r.change_summary, null),
    }));
  },

  async getImportDetail(
    ctx: ScopeContext,
    importId: string,
    filters: { validationTier?: string; duplicateStatus?: string; limit?: number; offset?: number } = {}
  ) {
    assertStaffContext(ctx);
    const limit = Math.max(1, Math.min(500, filters.limit || 200));
    const offset = Math.max(0, filters.offset || 0);

    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const impRes = await db.query<any>(
          `SELECT * FROM imports WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, importId]
        );
        if (!impRes.rows[0]) return null;

        const clauses = ['organization_id = $1', 'import_id = $2'];
        const params: unknown[] = [ctx.organizationId, importId];
        if (filters.validationTier) {
          params.push(filters.validationTier);
          clauses.push(`validation_tier = $${params.length}`);
        }
        if (filters.duplicateStatus) {
          params.push(filters.duplicateStatus);
          clauses.push(`duplicate_status = $${params.length}`);
        }
        params.push(limit, offset);

        const rowsRes = await db.query<any>(
          `SELECT * FROM import_rows
           WHERE ${clauses.join(' AND ')}
           ORDER BY row_index ASC
           LIMIT $${params.length - 1} OFFSET $${params.length}`,
          params
        );

        const dupRes = await db.query<any>(
          `SELECT * FROM ingestion_duplicate_candidates
           WHERE organization_id = $1 AND import_id = $2
           ORDER BY row_index ASC`,
          [ctx.organizationId, importId]
        );

        return {
          importRecord: impRes.rows[0],
          rows: rowsRes.rows,
          duplicateCandidates: dupRes.rows,
        };
      });
    }

    const db = getDb();
    const imp = db.prepare(`SELECT * FROM imports WHERE organization_id = ? AND id = ?`).get(getSqlOrgId(ctx), importId) as any;
    if (!imp) return null;

    const clauses = ['import_id = ?'];
    const params: unknown[] = [importId];
    if (filters.validationTier) {
      clauses.push('validation_tier = ?');
      params.push(filters.validationTier);
    }
    if (filters.duplicateStatus) {
      clauses.push('duplicate_status = ?');
      params.push(filters.duplicateStatus);
    }
    params.push(limit, offset);
    const rows = db
      .prepare(`SELECT * FROM import_rows WHERE ${clauses.join(' AND ')} ORDER BY row_index ASC LIMIT ? OFFSET ?`)
      .all(...params) as any[];
    const dups = db
      .prepare(`SELECT * FROM ingestion_duplicate_candidates WHERE import_id = ? ORDER BY row_index ASC`)
      .all(importId) as any[];

    return {
      importRecord: {
        ...imp,
        mapping_config: parseJsonCol(imp.mapping_config, null),
        profile_summary: parseJsonCol(imp.profile_summary, null),
        duplicate_summary: parseJsonCol(imp.duplicate_summary, null),
        change_summary: parseJsonCol(imp.change_summary, null),
      },
      rows: rows.map(r => ({
        ...r,
        raw_data: parseJsonCol(r.raw_data, {}),
        normalized_data: parseJsonCol(r.normalized_data, {}),
        issues: parseJsonCol(r.issues, []),
        duplicate_matches: parseJsonCol(r.duplicate_matches, []),
      })),
      duplicateCandidates: dups.map(d => ({ ...d, summary: parseJsonCol(d.summary, {}) })),
    };
  },

  async cancelImport(ctx: ScopeContext, importId: string) {
    assertStaffContext(ctx);
    const activeCancelled = requestInFlightImportCancel(ctx.organizationId, importId);

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const cur = await db.query<any>(
          `SELECT id, lifecycle_status FROM imports WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, importId]
        );
        if (!cur.rows[0]) {
          throw new TenantDomainError(404, 'IMPORT_NOT_FOUND', `Import '${importId}' not found in organization.`);
        }
        if (cur.rows[0].lifecycle_status === 'COMPLETED') {
          throw new TenantDomainError(409, 'IMPORT_CANNOT_CANCEL', 'Completed import cannot be cancelled; use Safe Delete instead.');
        }

        if (cur.rows[0].lifecycle_status === 'PROCESSING' && activeCancelled) {
          const res = await db.query<any>(
            `UPDATE imports SET cancel_requested = true WHERE organization_id = $1 AND id = $2 RETURNING *`,
            [ctx.organizationId, importId]
          );
          return { ...res.rows[0], cancelPending: true };
        }

        const res = await db.query<any>(
          `UPDATE imports
           SET status = 'REJECTED', lifecycle_status = 'CANCELLED', cancel_requested = true,
               completed_at = now(), failure_summary = 'Cancelled safely by user.'
           WHERE organization_id = $1 AND id = $2 AND lifecycle_status <> 'COMPLETED'
           RETURNING *`,
          [ctx.organizationId, importId]
        );
        await auditRepository.recordAuditLog(ctx, {
          entityType: 'IMPORT',
          entityId: importId,
          action: 'CANCEL_INGESTION',
          newValues: { lifecycleStatus: 'CANCELLED', wasStaleProcessing: cur.rows[0].lifecycle_status === 'PROCESSING' },
        }, db);
        return res.rows[0];
      });
    }

    const db = getDb();
    const sqlOrgId = getSqlOrgId(ctx);
    const imp = db.prepare(`SELECT lifecycle_status FROM imports WHERE organization_id = ? AND id = ?`).get(sqlOrgId, importId) as any;
    if (!imp) throw new TenantDomainError(404, 'IMPORT_NOT_FOUND', `Import '${importId}' not found.`);
    if (imp.lifecycle_status === 'COMPLETED') {
      throw new TenantDomainError(409, 'IMPORT_CANNOT_CANCEL', 'Completed import cannot be cancelled; use Safe Delete instead.');
    }
    if (imp.lifecycle_status === 'PROCESSING' && activeCancelled) {
      db.prepare(`UPDATE imports SET cancel_requested = 1 WHERE organization_id = ? AND id = ?`).run(sqlOrgId, importId);
      return { id: importId, lifecycle_status: 'PROCESSING', cancel_requested: true, cancelPending: true };
    }
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE imports SET status = 'REJECTED', lifecycle_status = 'CANCELLED', cancel_requested = 1, completed_at = ?, failure_summary = 'Cancelled safely by user.'
       WHERE organization_id = ? AND id = ?`
    ).run(now, sqlOrgId, importId);
    recordAuditLog({
      entity_type: 'IMPORT',
      entity_id: importId,
      action: 'CANCEL_INGESTION',
      new_values: { lifecycleStatus: 'CANCELLED', wasStaleProcessing: imp.lifecycle_status === 'PROCESSING' },
      performed_by: ctx.userId,
      user_role: ctx.roleKeys[0] || 'ADMIN',
    });
    return { id: importId, lifecycle_status: 'CANCELLED', completed_at: now };
  },

  async executeApprovedImport(
    ctx: ScopeContext,
    importId: string,
    options: { skipInvalid?: boolean; allowWarnings?: boolean; retryOnly?: boolean; batchSize?: number; timeoutMs?: number } = {}
  ) {
    assertStaffContext(ctx);
    const startMs = Date.now();
    const skipInvalid = options.skipInvalid !== false;
    const allowWarnings = options.allowWarnings !== false;
    const batchSize = Math.max(10, Math.min(1000, Number(options.batchSize || 100)));
    const timeoutMs = Math.max(5_000, Math.min(300_000, Number(options.timeoutMs || 120_000)));
    const activeHandle = acquireImportExecutionLock(ctx.organizationId, importId);

    try {
    if (isPostgresEnabled()) {
      return await runScopedWrite(ctx, async db => {
        const impRes = await db.query<any>(
          `SELECT * FROM imports WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
          [ctx.organizationId, importId]
        );
        const imp = impRes.rows[0];
        if (!imp) {
          throw new TenantDomainError(404, 'IMPORT_NOT_FOUND', `Import '${importId}' not found in organization.`);
        }
        if (imp.lifecycle_status === 'CANCELLED') {
          throw new TenantDomainError(409, 'IMPORT_CANCELLED', 'Cancelled import cannot be executed.');
        }
        if (Boolean(imp.cancel_requested)) {
          await db.query(
            `UPDATE imports SET status = 'REJECTED', lifecycle_status = 'CANCELLED', completed_at = now(), failure_summary = 'Cancelled cleanly prior to batch execution.'
             WHERE organization_id = $1 AND id = $2`,
            [ctx.organizationId, importId]
          );
          return {
            success: false,
            idempotentReplay: false,
            importId,
            lifecycleStatus: 'CANCELLED' as IngestionLifecycleStatus,
            appliedCount: 0,
            skippedCount: 0,
            failedCount: 0,
            durationMs: Date.now() - startMs,
            message: 'Import was cancelled before execution.',
          };
        }
        if (imp.lifecycle_status === 'PROCESSING') {
          const lastBeat = Date.parse(imp.last_heartbeat_at || imp.started_at || imp.created_at || '');
          const isStale = Number.isFinite(lastBeat) && Date.now() - lastBeat > 120_000;
          if (!isStale) {
            throw new TenantDomainError(409, 'IMPORT_IN_PROGRESS', 'Import execution is already in progress.');
          }
        }
        if (imp.lifecycle_status === 'COMPLETED' || imp.status === 'APPLIED') {
          return {
            success: true,
            idempotentReplay: true,
            importId,
            lifecycleStatus: 'COMPLETED' as IngestionLifecycleStatus,
            appliedCount: 0,
            skippedCount: 0,
            failedCount: 0,
            message: 'Import was already completed; idempotent replay prevented duplicate persistence.',
          };
        }

        await db.query(
          `UPDATE imports
           SET lifecycle_status = 'PROCESSING', cancel_requested = false, batch_size = $3, timeout_ms = $4,
               started_at = COALESCE(started_at, now()), last_heartbeat_at = now()
           WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, importId, batchSize, timeoutMs]
        );

        const rowFilter = options.retryOnly
          ? `AND outcome_status IN ('PENDING', 'FAILED')`
          : `AND outcome_status <> 'APPLIED'`;
        const rowsRes = await db.query<any>(
          `SELECT * FROM import_rows WHERE organization_id = $1 AND import_id = $2 ${rowFilter} ORDER BY row_index ASC`,
          [ctx.organizationId, importId]
        );

        const projectLookup = new Map<string, { id: string; project_type: string }>();
        const projRows = await db.query<{ id: string; slug: string; name: string; project_type: string }>(
          `SELECT id, slug, name, project_type FROM projects WHERE organization_id = $1`,
          [ctx.organizationId]
        );
        for (const p of projRows.rows) {
          projectLookup.set(p.id, p);
          projectLookup.set(p.slug.toLowerCase(), p);
          projectLookup.set(p.name.trim().toLowerCase(), p);
        }

        let appliedCount = 0;
        let skippedCount = 0;
        let failedCount = 0;
        let processedCount = 0;
        const totalToProcess = Math.max(1, rowsRes.rows.length);
        const category = (imp.dataset_category || 'PROPERTIES') as DatasetCategory;

        for (let b = 0; b < rowsRes.rows.length; b += batchSize) {
          if (activeHandle.cancelRequested) {
            throw new TenantDomainError(409, 'IMPORT_CANCELLED_MID_RUN', 'Import cancelled cleanly mid-execution; uncommitted changes rolled back.');
          }
          if (Date.now() - startMs > timeoutMs) {
            throw new TenantDomainError(408, 'IMPORT_TIMEOUT', `Import exceeded configured timeout (${timeoutMs}ms); transaction rolled back cleanly.`);
          }

          const batch = rowsRes.rows.slice(b, b + batchSize);
          for (const row of batch) {
            const tier = row.validation_tier || 'VALID';
            if (tier === 'INVALID' || (!allowWarnings && tier === 'WARNING')) {
              if (!skipInvalid && tier === 'INVALID') {
                throw new TenantDomainError(400, 'IMPORT_HAS_INVALID_ROWS', `Row ${row.row_index} failed validation.`);
              }
              await db.query(
                `UPDATE import_rows SET outcome_status = 'SKIPPED', outcome_message = $3 WHERE organization_id = $1 AND id = $2`,
                [ctx.organizationId, row.id, row.validation_message || 'Skipped invalid row']
              );
              skippedCount++;
              processedCount++;
              continue;
            }

            if (row.duplicate_status === 'EXACT_DUPLICATE' && category !== 'PROPERTIES' && category !== 'INVENTORY' && category !== 'PROJECTS') {
              await db.query(
                `UPDATE import_rows SET outcome_status = 'SKIPPED', outcome_message = 'Skipped exact duplicate candidate to preserve identity integrity.' WHERE organization_id = $1 AND id = $2`,
                [ctx.organizationId, row.id]
              );
              skippedCount++;
              processedCount++;
              continue;
            }

            const norm = parseJsonCol<Record<string, unknown>>(row.normalized_data, {});
            const raw = parseJsonCol<Record<string, unknown>>(row.raw_data, {});

            await db.query('SAVEPOINT ingest_row_sp');
            try {
              const target = await persistRowPostgres(db, ctx.organizationId, imp, row, category, norm, raw, projectLookup);
              await db.query('RELEASE SAVEPOINT ingest_row_sp');
              await db.query(
                `UPDATE import_rows
                 SET outcome_status = 'APPLIED', target_entity_type = $3, target_entity_id = $4, outcome_message = NULL
                 WHERE organization_id = $1 AND id = $2`,
                [ctx.organizationId, row.id, target.entityType, target.entityId]
              );
              appliedCount++;
            } catch (rowErr: any) {
              await db.query('ROLLBACK TO SAVEPOINT ingest_row_sp');
              await db.query(
                `UPDATE import_rows SET outcome_status = 'FAILED', outcome_message = $3 WHERE organization_id = $1 AND id = $2`,
                [ctx.organizationId, row.id, rowErr?.message || 'Row persistence failure']
              );
              failedCount++;
            }
            processedCount++;
          }

          const pct = Math.min(100, Math.round((processedCount / totalToProcess) * 100));
          await db.query(
            `UPDATE imports SET processed_rows = $3, progress_percent = $4, last_heartbeat_at = now() WHERE organization_id = $1 AND id = $2`,
            [ctx.organizationId, importId, processedCount, pct]
          );
        }

        const durationMs = Date.now() - startMs;
        const lifecycleStatus: IngestionLifecycleStatus =
          failedCount > 0 && appliedCount === 0
            ? 'FAILED'
            : failedCount > 0
              ? 'PARTIALLY_COMPLETED'
              : 'COMPLETED';
        const legacyStatus = lifecycleStatus === 'FAILED' ? 'PREVIEW' : 'APPLIED';

        await db.query(
          `UPDATE imports
           SET status = $3,
               lifecycle_status = $4,
               processed_rows = $5,
               progress_percent = 100,
               last_heartbeat_at = now(),
               completed_at = now(),
               duration_ms = $6,
               failure_summary = $7
           WHERE organization_id = $1 AND id = $2`,
          [
            ctx.organizationId,
            importId,
            legacyStatus,
            lifecycleStatus,
            processedCount,
            durationMs,
            failedCount > 0 ? `${failedCount} rows failed during execution; inspect row outcomes or retry.` : null,
          ]
        );

        await auditRepository.recordAuditLog(
          ctx,
          {
            entityType: 'IMPORT',
            entityId: importId,
            projectId: imp.detected_project_id || null,
            action: 'EXECUTE_UNIVERSAL_IMPORT',
            newValues: { category, lifecycleStatus, appliedCount, skippedCount, failedCount, durationMs, batchSize },
          },
          db
        );

        return {
          success: lifecycleStatus !== 'FAILED',
          idempotentReplay: false,
          importId,
          lifecycleStatus,
          appliedCount,
          skippedCount,
          failedCount,
          durationMs,
        };
      });
    }

    // SQLite fallback with batching, progress heartbeat, cooperative cancellation & timeout rollback
    const db = getDb();
    const sqlOrgId = getSqlOrgId(ctx);
    const imp = db.prepare(`SELECT * FROM imports WHERE organization_id = ? AND id = ?`).get(sqlOrgId, importId) as any;
    if (!imp) throw new TenantDomainError(404, 'IMPORT_NOT_FOUND', `Import '${importId}' not found.`);
    if (imp.lifecycle_status === 'CANCELLED') throw new TenantDomainError(409, 'IMPORT_CANCELLED', 'Cancelled import cannot be executed.');
    if (Boolean(imp.cancel_requested)) {
      const doneIso = new Date().toISOString();
      db.prepare(
        `UPDATE imports SET status = 'REJECTED', lifecycle_status = 'CANCELLED', completed_at = ?, failure_summary = 'Cancelled cleanly prior to batch execution.'
         WHERE organization_id = ? AND id = ?`
      ).run(doneIso, sqlOrgId, importId);
      return {
        success: false,
        idempotentReplay: false,
        importId,
        lifecycleStatus: 'CANCELLED' as IngestionLifecycleStatus,
        appliedCount: 0,
        skippedCount: 0,
        failedCount: 0,
        durationMs: Date.now() - startMs,
        message: 'Import was cancelled before execution.',
      };
    }
    if (imp.lifecycle_status === 'PROCESSING') {
      const lastBeat = Date.parse(imp.last_heartbeat_at || imp.started_at || imp.created_at || '');
      const isStale = Number.isFinite(lastBeat) && Date.now() - lastBeat > 120_000;
      if (!isStale) {
        throw new TenantDomainError(409, 'IMPORT_IN_PROGRESS', 'Import execution is already in progress.');
      }
    }
    if (imp.lifecycle_status === 'COMPLETED' || imp.status === 'APPLIED') {
      return {
        success: true,
        idempotentReplay: true,
        importId,
        lifecycleStatus: 'COMPLETED' as IngestionLifecycleStatus,
        appliedCount: 0,
        skippedCount: 0,
        failedCount: 0,
        message: 'Import was already completed.',
      };
    }

    const rowFilter = options.retryOnly ? `AND outcome_status IN ('PENDING', 'FAILED')` : `AND outcome_status <> 'APPLIED'`;
    const rows = db.prepare(`SELECT * FROM import_rows WHERE import_id = ? ${rowFilter} ORDER BY row_index ASC`).all(importId) as any[];
    const category = (imp.dataset_category || 'PROPERTIES') as DatasetCategory;
    let appliedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let processedCount = 0;
    const totalToProcess = Math.max(1, rows.length);

    const tx = db.transaction(() => {
      const startIso = new Date().toISOString();
      db.prepare(
        `UPDATE imports SET lifecycle_status = 'PROCESSING', cancel_requested = 0, batch_size = ?, timeout_ms = ?, started_at = COALESCE(started_at, ?), last_heartbeat_at = ?
         WHERE organization_id = ? AND id = ?`
      ).run(batchSize, timeoutMs, startIso, startIso, sqlOrgId, importId);

      const checkCancelStmt = db.prepare(`SELECT cancel_requested FROM imports WHERE organization_id = ? AND id = ?`);
      const markSkipStmt = db.prepare(`UPDATE import_rows SET outcome_status = 'SKIPPED', outcome_message = ? WHERE id = ?`);
      const markAppliedStmt = db.prepare(`UPDATE import_rows SET outcome_status = 'APPLIED', target_entity_type = ?, target_entity_id = ?, outcome_message = NULL WHERE id = ?`);
      const markFailedStmt = db.prepare(`UPDATE import_rows SET outcome_status = 'FAILED', outcome_message = ? WHERE id = ?`);
      const updateProgressStmt = db.prepare(`UPDATE imports SET processed_rows = ?, progress_percent = ?, last_heartbeat_at = ? WHERE organization_id = ? AND id = ?`);

      for (let b = 0; b < rows.length; b += batchSize) {
        const dbCancelRow = checkCancelStmt.get(sqlOrgId, importId) as any;
        if (activeHandle.cancelRequested || Boolean(dbCancelRow?.cancel_requested)) {
          throw new TenantDomainError(409, 'IMPORT_CANCELLED_MID_RUN', 'Import cancelled cleanly mid-execution; uncommitted changes rolled back.');
        }
        if (Date.now() - startMs > timeoutMs) {
          throw new TenantDomainError(408, 'IMPORT_TIMEOUT', `Import exceeded configured timeout (${timeoutMs}ms); transaction rolled back cleanly.`);
        }

        const batch = rows.slice(b, b + batchSize);
        for (const row of batch) {
          const tier = row.validation_tier || 'VALID';
          if (tier === 'INVALID' || (!allowWarnings && tier === 'WARNING')) {
            if (!skipInvalid && tier === 'INVALID') {
              throw new TenantDomainError(400, 'IMPORT_HAS_INVALID_ROWS', `Row ${row.row_index} failed validation.`);
            }
            markSkipStmt.run(row.validation_message || 'Skipped invalid row', row.id);
            skippedCount++;
            processedCount++;
            continue;
          }
          if (row.duplicate_status === 'EXACT_DUPLICATE' && category !== 'PROPERTIES' && category !== 'INVENTORY' && category !== 'PROJECTS') {
            markSkipStmt.run('Skipped exact duplicate candidate', row.id);
            skippedCount++;
            processedCount++;
            continue;
          }

          const norm = parseJsonCol<Record<string, unknown>>(row.normalized_data, {});
          const raw = parseJsonCol<Record<string, unknown>>(row.raw_data, {});
          try {
            const target = persistRowSqlite(db, sqlOrgId, imp, row, category, norm, raw);
            markAppliedStmt.run(target.entityType, target.entityId, row.id);
            appliedCount++;
          } catch (err: any) {
            markFailedStmt.run(err?.message || 'Row persistence failure', row.id);
            failedCount++;
          }
          processedCount++;
        }

        const pct = Math.min(100, Math.round((processedCount / totalToProcess) * 100));
        updateProgressStmt.run(processedCount, pct, new Date().toISOString(), sqlOrgId, importId);
      }

      const durationMs = Date.now() - startMs;
      const lifecycleStatus: IngestionLifecycleStatus =
        failedCount > 0 && appliedCount === 0 ? 'FAILED' : failedCount > 0 ? 'PARTIALLY_COMPLETED' : 'COMPLETED';
      const legacyStatus = lifecycleStatus === 'FAILED' ? 'PREVIEW' : 'APPLIED';
      const doneIso = new Date().toISOString();
      db.prepare(
        `UPDATE imports SET status = ?, lifecycle_status = ?, processed_rows = ?, progress_percent = 100, last_heartbeat_at = ?, completed_at = ?, duration_ms = ?, failure_summary = ?
         WHERE organization_id = ? AND id = ?`
      ).run(legacyStatus, lifecycleStatus, processedCount, doneIso, doneIso, durationMs, failedCount > 0 ? `${failedCount} rows failed.` : null, sqlOrgId, importId);
    });

    try {
      tx();
    } catch (err: any) {
      // Atomic rollback already undid partial row writes! Record terminal FAILED/CANCELLED state cleanly so import never sticks in PROCESSING.
      const errIso = new Date().toISOString();
      if (err?.code === 'IMPORT_CANCELLED_MID_RUN') {
        db.prepare(
          `UPDATE imports SET status = 'REJECTED', lifecycle_status = 'CANCELLED', completed_at = ?, duration_ms = ?, failure_summary = ? WHERE organization_id = ? AND id = ?`
        ).run(errIso, Date.now() - startMs, err.message, sqlOrgId, importId);
        return {
          success: false,
          idempotentReplay: false,
          importId,
          lifecycleStatus: 'CANCELLED' as IngestionLifecycleStatus,
          appliedCount: 0,
          skippedCount: 0,
          failedCount: 0,
          durationMs: Date.now() - startMs,
          message: err.message,
        };
      }
      if (err?.code === 'IMPORT_TIMEOUT') {
        db.prepare(
          `UPDATE imports SET status = 'PREVIEW', lifecycle_status = 'FAILED', completed_at = ?, duration_ms = ?, failure_summary = ? WHERE organization_id = ? AND id = ?`
        ).run(errIso, Date.now() - startMs, err.message, sqlOrgId, importId);
      }
      throw err;
    }

    const durationMs = Date.now() - startMs;
    const lifecycleStatus: IngestionLifecycleStatus =
      failedCount > 0 && appliedCount === 0 ? 'FAILED' : failedCount > 0 ? 'PARTIALLY_COMPLETED' : 'COMPLETED';
    recordAuditLog({
      entity_type: 'IMPORT',
      entity_id: importId,
      project_id: imp.detected_project_id || null,
      action: 'EXECUTE_UNIVERSAL_IMPORT',
      new_values: { category, lifecycleStatus, appliedCount, skippedCount, failedCount, durationMs, batchSize },
      performed_by: ctx.userId,
      user_role: ctx.roleKeys[0] || 'ADMIN',
    });

    return {
      success: lifecycleStatus !== 'FAILED',
      idempotentReplay: false,
      importId,
      lifecycleStatus,
      appliedCount,
      skippedCount,
      failedCount,
      durationMs,
    };
    } finally {
      releaseImportExecutionLock(ctx.organizationId, importId);
    }
  },
};

async function persistRowPostgres(
  db: DbExecutor,
  organizationId: string,
  imp: any,
  row: any,
  category: DatasetCategory,
  norm: Record<string, unknown>,
  raw: Record<string, unknown>,
  projectLookup: Map<string, { id: string; project_type: string }>
): Promise<{ entityType: string; entityId: string }> {
  const resolveProject = (): { id: string; project_type: string } | null => {
    if (typeof norm.project_slug === 'string' && projectLookup.has(norm.project_slug.toLowerCase())) {
      return projectLookup.get(norm.project_slug.toLowerCase())!;
    }
    if (typeof norm.project_name === 'string' && projectLookup.has(norm.project_name.trim().toLowerCase())) {
      return projectLookup.get(norm.project_name.trim().toLowerCase())!;
    }
    if (imp.detected_project_id && projectLookup.has(imp.detected_project_id)) {
      return projectLookup.get(imp.detected_project_id)!;
    }
    return null;
  };

  if (category === 'PROJECTS') {
    const name = String(norm.project_name || '');
    const slug = slugify(String(norm.project_slug || name));
    const existing = projectLookup.get(slug);
    const id = existing?.id || `proj_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
    const pType = String(norm.project_type || 'PLOT');
    await db.query(
      `INSERT INTO projects (
         id, organization_id, slug, name, project_type, location, city, description, status, source_import_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (organization_id, slug) DO UPDATE SET
         name = EXCLUDED.name,
         location = EXCLUDED.location,
         city = COALESCE(NULLIF(EXCLUDED.city, ''), projects.city),
         status = EXCLUDED.status,
         updated_at = now()`,
      [id, organizationId, slug, name, pType, String(norm.location || 'TBD'), String(norm.city || ''), norm.notes ?? null, String(norm.status || 'ACTIVE'), imp.id]
    );
    projectLookup.set(slug, { id, project_type: pType });
    projectLookup.set(name.trim().toLowerCase(), { id, project_type: pType });
    return { entityType: 'PROJECT', entityId: id };
  }

  if (category === 'PROPERTIES' || category === 'INVENTORY') {
    const project = resolveProject();
    if (!project) {
      throw new Error('Missing or unresolved project reference for property row.');
    }
    const propNum = String(norm.property_number || '').trim();
    const phase = norm.section_or_phase ? String(norm.section_or_phase) : null;
    const pType = String(
      norm.property_type ||
        (project.project_type === 'APARTMENT' ? 'APARTMENT' : project.project_type === 'COMMERCIAL' ? 'COMMERCIAL_SHOP' : 'PLOT')
    );

    const existing = await db.query<{ id: string }>(
      `SELECT id FROM properties
       WHERE organization_id = $1 AND project_id = $2 AND property_number = $3
         AND COALESCE(section_or_phase, '') = COALESCE($4, '')
         AND is_archived = false AND is_superseded = false`,
      [organizationId, project.id, propNum, phase]
    );

    if (existing.rows[0]) {
      await db.query(
        `UPDATE properties SET
           status = COALESCE($3, status),
           facing = COALESCE($4, facing),
           area_sqft = COALESCE($5, area_sqft),
           price = COALESCE($6, price),
           unit_type = COALESCE($7, unit_type),
           source_document = $8,
           source_sheet = $9,
           source_row = $10,
           last_verified_at = now(),
           updated_at = now()
         WHERE organization_id = $1 AND id = $2`,
        [
          organizationId,
          existing.rows[0].id,
          norm.status ?? null,
          norm.facing ?? null,
          norm.area_sqft ?? null,
          norm.price ?? null,
          norm.unit_type ?? null,
          imp.filename,
          imp.detected_sheet_name,
          row.row_index,
        ]
      );
      return { entityType: 'PROPERTY', entityId: existing.rows[0].id };
    }

    const id = `prop_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
    await db.query(
      `INSERT INTO properties (
         id, organization_id, project_id, property_type, property_number, status,
         section_or_phase, facing, area_sqft, price, unit_type,
         source_document, source_sheet, source_row, source_import_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        id,
        organizationId,
        project.id,
        pType,
        propNum,
        String(norm.status || 'AVAILABLE'),
        phase,
        norm.facing ?? null,
        norm.area_sqft ?? null,
        norm.price ?? null,
        norm.unit_type ?? null,
        imp.filename,
        imp.detected_sheet_name,
        row.row_index,
        imp.id,
      ]
    );
    return { entityType: 'PROPERTY', entityId: id };
  }

  if (category === 'BUILDINGS') {
    const project = resolveProject();
    if (!project) throw new Error('Missing or unresolved project reference for building row.');
    const id = `bld_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
    await db.query(
      `INSERT INTO buildings (id, organization_id, project_id, name, total_floors, description, source_import_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, organizationId, project.id, String(norm.building_name), Number(norm.total_floors || 1), norm.notes ?? null, imp.id]
    );
    return { entityType: 'BUILDING', entityId: id };
  }

  if (category === 'FLOORS') {
    const project = resolveProject();
    const bRes = await db.query<{ id: string }>(
      project
        ? `SELECT id FROM buildings WHERE organization_id = $1 AND project_id = $2 AND LOWER(name) = LOWER($3) LIMIT 1`
        : `SELECT id FROM buildings WHERE organization_id = $1 AND LOWER(name) = LOWER($2) LIMIT 1`,
      project ? [organizationId, project.id, String(norm.building_name || '')] : [organizationId, String(norm.building_name || '')]
    );
    const buildingId = bRes.rows[0]?.id;
    if (!buildingId) throw new Error(`Building '${norm.building_name || ''}' not found in organization.`);
    const id = `flr_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
    await db.query(
      `INSERT INTO floors (id, organization_id, building_id, floor_number, floor_name, source_import_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, organizationId, buildingId, Number(norm.floor_number ?? 0), String(norm.floor_name || ''), imp.id]
    );
    return { entityType: 'FLOOR', entityId: id };
  }

  if (category === 'ENQUIRIES') {
    const project = resolveProject();
    if (project) {
      const id = `enq_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
      await db.query(
        `INSERT INTO enquiries (id, organization_id, project_id, customer_name, customer_phone, customer_email, message, status, source_import_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          id,
          organizationId,
          project.id,
          String(norm.customer_name),
          String(norm.phone || ''),
          norm.email ?? null,
          norm.notes ?? null,
          String(norm.status || 'NEW'),
          imp.id,
        ]
      );
      return { entityType: 'ENQUIRY', entityId: id };
    }
  }

  if (category === 'CUSTOMER_INTERACTIONS' || category === 'FOLLOW_UPS') {
    const nowPg = new Date().toISOString();
    const custName = String(norm.customer_name || '').trim();
    const normalizedName = custName.toLowerCase().replace(/[^a-z0-9\s.'-]/g, ' ').replace(/\s+/g, ' ').trim();
    let matchedCustId: string | null = null;

    if (norm.customer_code) {
      const r = await db.query<{ id: string }>(
        `SELECT id FROM customers WHERE organization_id = $1 AND COALESCE(customer_status, 'ACTIVE') <> 'MERGED' AND LOWER(external_customer_code) = LOWER($2) LIMIT 1`,
        [organizationId, String(norm.customer_code)]
      );
      matchedCustId = r.rows[0]?.id || null;
    }
    if (!matchedCustId && (norm.phone || norm.email)) {
      const contactVals = [norm.phone, norm.email].filter((v): v is string => typeof v === 'string' && v.length > 0);
      if (contactVals.length > 0) {
        const r = await db.query<{ id: string }>(
          `SELECT c.id FROM customers c
           JOIN customer_contacts cc ON cc.organization_id = c.organization_id AND cc.customer_id = c.id
           WHERE c.organization_id = $1 AND COALESCE(c.customer_status, 'ACTIVE') <> 'MERGED' AND cc.normalized_value = ANY($2::text[])
           LIMIT 1`,
          [organizationId, contactVals]
        );
        matchedCustId = r.rows[0]?.id || null;
      }
    }
    if (!matchedCustId && normalizedName) {
      const r = await db.query<{ id: string }>(
        `SELECT id FROM customers WHERE organization_id = $1 AND COALESCE(customer_status, 'ACTIVE') <> 'MERGED' AND normalized_name = $2 LIMIT 1`,
        [organizationId, normalizedName]
      );
      matchedCustId = r.rows[0]?.id || null;
    }
    if (!matchedCustId && custName) {
      const createdId = `cust_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
      await db.query(
        `INSERT INTO customers (
           id, organization_id, external_customer_code, customer_name, normalized_name,
           customer_status, verification_status, source_import_id, source_row_index, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, 'ACTIVE', 'UNVERIFIED', $6, $7, $8::timestamptz, $8::timestamptz)`,
        [createdId, organizationId, norm.customer_code ? String(norm.customer_code) : null, custName, normalizedName || null, imp.id, row.row_index, nowPg]
      );
      matchedCustId = createdId;
    }

    if (matchedCustId) {
      const proj = resolveProject();
      if (category === 'CUSTOMER_INTERACTIONS') {
        const actId = `act_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
        const actType = String(norm.interaction_type || 'INTERACTION').trim().toUpperCase().slice(0, 40) || 'INTERACTION';
        const summary = String(norm.interaction_summary || norm.notes || `${actType} recorded`).trim();
        const occurredAt = typeof norm.interaction_date === 'string' && norm.interaction_date.trim() ? norm.interaction_date.trim() : nowPg;
        const dedupeKey = `import:${imp.id}:row:${row.row_index}`;
        await db.query(
          `INSERT INTO customer_activities (
             id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, provenance_ref, occurred_at, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'IMPORT', $7, $8, $9, $10::timestamptz, $11::timestamptz)
           ON CONFLICT (organization_id, dedupe_key) DO NOTHING`,
          [
            actId,
            organizationId,
            matchedCustId,
            actType,
            summary,
            JSON.stringify({ projectId: proj?.id || null, projectName: norm.project_name || null, assignedTo: norm.assigned_to || null, notes: norm.notes || null }),
            dedupeKey,
            norm.assigned_to ? String(norm.assigned_to) : null,
            imp.id,
            occurredAt,
            nowPg,
          ]
        );
        await db.query(
          `UPDATE customers SET last_interaction_at = GREATEST(COALESCE(last_interaction_at, $1::timestamptz), $1::timestamptz), updated_at = $2::timestamptz
           WHERE organization_id = $3 AND id = $4`,
          [occurredAt, nowPg, organizationId, matchedCustId]
        );
        return { entityType: 'CUSTOMER_ACTIVITY', entityId: actId };
      }

      const fupId = `fup_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
      const title = String(norm.followup_title || norm.notes || 'Customer follow-up').trim();
      const dueAt = typeof norm.due_date === 'string' && norm.due_date.trim() ? norm.due_date.trim() : nowPg;
      const rawStatus = String(norm.status || 'PENDING').trim().toUpperCase();
      const fupStatus = rawStatus === 'COMPLETED' || rawStatus === 'CLOSED' ? 'COMPLETED' : rawStatus === 'CANCELLED' ? 'CANCELLED' : 'PENDING';
      const idemKey = `import:${imp.id}:fup:${row.row_index}`;
      await db.query(
        `INSERT INTO customer_followups (
           id, organization_id, customer_id, category, title, notes, due_at, status, idempotency_key, created_by, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8, $9, $10, $11::timestamptz, $11::timestamptz)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [
          fupId,
          organizationId,
          matchedCustId,
          String(norm.priority || 'General Follow-up').slice(0, 60),
          title,
          norm.notes ? String(norm.notes) : (norm.project_name ? `Project: ${String(norm.project_name)}` : null),
          dueAt,
          fupStatus,
          idemKey,
          norm.assigned_to ? String(norm.assigned_to) : 'import',
          nowPg,
        ]
      );
      return { entityType: 'CUSTOMER_FOLLOWUP', entityId: fupId };
    }
  }

  let normalizedTargetType: string | null = null;
  let normalizedTargetId: string | null = null;

  // CUSTOMERS, CUSTOMER_CONTACTS, PURCHASE_RECORDS -> promote to normalized Customer Master / Purchases + Provenance (zero auto-merging)
  if (category === 'CUSTOMERS' || category === 'CUSTOMER_CONTACTS' || category === 'PURCHASE_RECORDS') {
    const custName = String(norm.customer_name || '').trim() || 'Unnamed Customer';
    const normalizedName = custName.toLowerCase().replace(/[^a-z0-9\s.'-]/g, ' ').replace(/\s+/g, ' ').trim() || null;
    const nameParts = custName.split(/\s+/);
    const firstName = nameParts[0] || null;
    const lastName = nameParts.length > 1 ? nameParts.slice(1).join(' ') : null;
    const qualityScore = norm.phone || norm.email ? (row.validation_tier === 'VALID' ? 100 : 85) : 70;

    // Idempotent within same (import_id, row_index); for PURCHASE_RECORDS also link to existing authoritative customer if code/contact matches
    let existingCust = await db.query<{ id: string }>(
      `SELECT id FROM customers WHERE organization_id = $1 AND source_import_id = $2 AND source_row_index = $3 LIMIT 1`,
      [organizationId, imp.id, row.row_index]
    );
    if (!existingCust.rows[0] && category === 'PURCHASE_RECORDS') {
      if (norm.customer_code) {
        existingCust = await db.query<{ id: string }>(
          `SELECT id FROM customers WHERE organization_id = $1 AND customer_status <> 'MERGED' AND LOWER(external_customer_code) = LOWER($2) LIMIT 1`,
          [organizationId, String(norm.customer_code)]
        );
      }
      if (!existingCust.rows[0] && (norm.phone || norm.email)) {
        const contactVals = [norm.phone, norm.email].filter((v): v is string => typeof v === 'string' && v.length > 0);
        if (contactVals.length > 0) {
          existingCust = await db.query<{ id: string }>(
            `SELECT c.id FROM customers c
             JOIN customer_contacts cc ON cc.organization_id = c.organization_id AND cc.customer_id = c.id
             WHERE c.organization_id = $1 AND c.customer_status <> 'MERGED' AND cc.normalized_value = ANY($2::text[])
             LIMIT 1`,
            [organizationId, contactVals]
          );
        }
      }
    }
    const custId = existingCust.rows[0]?.id || `cust_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
    if (!existingCust.rows[0]) {
      await db.query(
        `INSERT INTO customers (
           id, organization_id, external_customer_code, customer_name, first_name, last_name,
           normalized_name, quality_score, address, city, state, country,
           customer_status, verification_status, notes, source_import_id, source_row_index
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'ACTIVE', 'UNVERIFIED', $13, $14, $15)`,
        [
          custId,
          organizationId,
          norm.customer_code ? String(norm.customer_code) : null,
          custName,
          firstName,
          lastName,
          normalizedName,
          qualityScore,
          norm.location ? String(norm.location) : null,
          norm.city ? String(norm.city) : null,
          norm.state ? String(norm.state) : null,
          norm.country ? String(norm.country) : null,
          norm.notes ? String(norm.notes) : null,
          imp.id,
          row.row_index,
        ]
      );

      const addContactPg = async (type: 'PHONE' | 'ALTERNATE_PHONE' | 'EMAIL', rawVal: unknown, normVal: unknown, isPrimary: boolean) => {
        if (!rawVal && !normVal) return;
        await db.query(
          `INSERT INTO customer_contacts (
             id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, verification_status, source_import_id, source_row_index
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'UNVERIFIED', $8, $9)`,
          [
            `cnt_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`,
            organizationId,
            custId,
            type,
            String(rawVal || normVal),
            normVal ? String(normVal) : null,
            isPrimary,
            imp.id,
            row.row_index,
          ]
        );
      };
      await addContactPg('PHONE', raw.Mobile || raw.Phone || raw['Phone Number'] || norm.phone, norm.phone, true);
      await addContactPg('ALTERNATE_PHONE', raw['Alternate Phone'] || norm.alternate_phone, norm.alternate_phone, false);
      await addContactPg('EMAIL', raw.Email || raw.Mail || raw['Email Address'] || norm.email, norm.email, !norm.phone);
    }

    let finalEntityType: string = 'CUSTOMER';
    let finalEntityId: string = custId;

    if (category === 'PURCHASE_RECORDS') {
      const existingPurch = await db.query<{ id: string }>(
        `SELECT id FROM customer_purchases WHERE organization_id = $1 AND source_import_id = $2 AND source_row_index = $3 LIMIT 1`,
        [organizationId, imp.id, row.row_index]
      );
      const purchId = existingPurch.rows[0]?.id || `purch_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
      if (!existingPurch.rows[0]) {
        const proj = resolveProject();
        let propId: string | null = null;
        if (proj && norm.property_number) {
          const propRes = await db.query<{ id: string }>(
            `SELECT id FROM properties WHERE organization_id = $1 AND project_id = $2 AND LOWER(property_number) = LOWER($3) AND is_archived = false AND is_superseded = false LIMIT 1`,
            [organizationId, proj.id, String(norm.property_number)]
          );
          propId = propRes.rows[0]?.id || null;
        }
        await db.query(
          `INSERT INTO customer_purchases (
             id, organization_id, customer_id, purchase_reference, project_id, project_name_raw,
             property_id, property_number_raw, purchase_date, amount, currency,
             transaction_status, verification_status, source_import_id, source_row_index, notes
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::date, $10, 'INR', 'RECORDED', 'UNVERIFIED', $11, $12, $13)`,
          [
            purchId,
            organizationId,
            custId,
            norm.source_reference ? String(norm.source_reference) : null,
            proj?.id || null,
            norm.project_name ? String(norm.project_name) : null,
            propId,
            norm.property_number ? String(norm.property_number) : null,
            typeof norm.purchase_date === 'string' ? norm.purchase_date : null,
            typeof norm.purchase_amount === 'number' ? norm.purchase_amount : null,
            imp.id,
            row.row_index,
            norm.notes ? String(norm.notes) : null,
          ]
        );
      }
      finalEntityType = 'PURCHASE';
      finalEntityId = purchId;
    }

    normalizedTargetType = finalEntityType;
    normalizedTargetId = finalEntityId;

    await db.query(
      `INSERT INTO source_provenance (
         id, organization_id, entity_type, entity_id, import_id, import_row_id,
         source_filename, source_row, raw_values, normalized_values, verification_status
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, 'UNVERIFIED')`,
      [
        `prov_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`,
        organizationId,
        finalEntityType,
        finalEntityId,
        imp.id,
        row.id,
        imp.filename,
        row.row_index,
        JSON.stringify(raw),
        JSON.stringify(norm),
      ]
    );
  }

  const entityKey = buildEntityKey(category, norm, row.row_index);
  const id = `ingrec_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
  const res = await db.query<{ id: string }>(
    `INSERT INTO ingestion_records (
       id, organization_id, import_id, import_row_id, dataset_category, entity_key,
       raw_data, normalized_data, duplicate_status, source_checksum
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10)
     ON CONFLICT (organization_id, dataset_category, entity_key)
     DO UPDATE SET
       raw_data = EXCLUDED.raw_data,
       normalized_data = EXCLUDED.normalized_data,
       duplicate_status = EXCLUDED.duplicate_status,
       import_id = EXCLUDED.import_id,
       updated_at = now()
     RETURNING id`,
    [
      id,
      organizationId,
      imp.id,
      row.id,
      category,
      entityKey,
      JSON.stringify(raw),
      JSON.stringify(norm),
      row.duplicate_status || 'NO_MATCH',
      imp.source_sha256 || null,
    ]
  );
  if (normalizedTargetType && normalizedTargetId) {
    return { entityType: normalizedTargetType, entityId: normalizedTargetId };
  }
  return { entityType: `INGESTION_${category}`, entityId: res.rows[0]?.id || id };
}

function persistRowSqlite(
  db: any,
  organizationId: string,
  imp: any,
  row: any,
  category: DatasetCategory,
  norm: Record<string, unknown>,
  raw: Record<string, unknown>
): { entityType: string; entityId: string } {
  const now = new Date().toISOString();
  const resolveProject = (): any => {
    if (typeof norm.project_slug === 'string') {
      const p = db.prepare(`SELECT id, project_type FROM projects WHERE organization_id = ? AND LOWER(slug) = LOWER(?)`).get(organizationId, norm.project_slug);
      if (p) return p;
    }
    if (typeof norm.project_name === 'string') {
      const p = db.prepare(`SELECT id, project_type FROM projects WHERE organization_id = ? AND LOWER(name) = LOWER(?)`).get(organizationId, norm.project_name);
      if (p) return p;
    }
    if (imp.detected_project_id) {
      return db.prepare(`SELECT id, project_type FROM projects WHERE organization_id = ? AND id = ?`).get(organizationId, imp.detected_project_id);
    }
    return null;
  };

  if (category === 'PROJECTS') {
    const name = String(norm.project_name || '');
    const slug = slugify(String(norm.project_slug || name));
    const existing = db.prepare(`SELECT id FROM projects WHERE organization_id = ? AND slug = ?`).get(organizationId, slug) as any;
    if (existing) {
      db.prepare(`UPDATE projects SET name = ?, location = ?, city = COALESCE(NULLIF(?, ''), city), status = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
        .run(name, String(norm.location || 'TBD'), String(norm.city || ''), String(norm.status || 'ACTIVE'), now, organizationId, existing.id);
      return { entityType: 'PROJECT', entityId: existing.id };
    }
    const id = `proj_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
    const uniqueSlug = db.prepare(`SELECT 1 FROM projects WHERE slug = ?`).get(slug) ? `${slug}-${crypto.randomBytes(2).toString('hex')}` : slug;
    db.prepare(
      `INSERT INTO projects (id, organization_id, slug, name, project_type, location, city, description, status, source_import_id, last_verified_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, organizationId, uniqueSlug, name, String(norm.project_type || 'PLOT'), String(norm.location || 'TBD'), String(norm.city || ''), norm.notes ?? null, String(norm.status || 'ACTIVE'), imp.id, now, now, now);
    return { entityType: 'PROJECT', entityId: id };
  }

  if (category === 'PROPERTIES' || category === 'INVENTORY') {
    const project = resolveProject();
    if (!project) throw new Error('Missing or unresolved project reference for property row.');
    const propNum = String(norm.property_number || '').trim();
    const phase = norm.section_or_phase ? String(norm.section_or_phase) : null;
    const pType = String(
      norm.property_type ||
        (project.project_type === 'APARTMENT' ? 'APARTMENT' : project.project_type === 'COMMERCIAL' ? 'COMMERCIAL_SHOP' : 'PLOT')
    );

    const existing = db.prepare(
      `SELECT id FROM properties WHERE organization_id = ? AND project_id = ? AND property_number = ? AND COALESCE(section_or_phase, '') = COALESCE(?, '') AND is_archived = 0 AND is_superseded = 0`
    ).get(organizationId, project.id, propNum, phase) as any;

    if (existing) {
      db.prepare(
        `UPDATE properties SET status = COALESCE(?, status), facing = COALESCE(?, facing), area_sqft = COALESCE(?, area_sqft),
         price = COALESCE(?, price), unit_type = COALESCE(?, unit_type), source_document = ?, source_sheet = ?, source_row = ?, last_verified_at = ?, updated_at = ? WHERE organization_id = ? AND id = ?`
      ).run(norm.status ?? null, norm.facing ?? null, norm.area_sqft ?? null, norm.price ?? null, norm.unit_type ?? null, imp.filename, imp.detected_sheet_name, row.row_index, now, now, organizationId, existing.id);
      return { entityType: 'PROPERTY', entityId: existing.id };
    }

    const id = `prop_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
    db.prepare(
      `INSERT INTO properties (id, organization_id, project_id, property_type, property_number, status, section_or_phase, facing, area_sqft, price, unit_type, source_document, source_sheet, source_row, source_import_id, last_verified_at, created_at, updated_at, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, organizationId, project.id, pType, propNum, String(norm.status || 'AVAILABLE'), phase, norm.facing ?? null, norm.area_sqft ?? null, norm.price ?? null, norm.unit_type ?? null, imp.filename, imp.detected_sheet_name, row.row_index, imp.id, now, now, now, now);
    return { entityType: 'PROPERTY', entityId: id };
  }

  if (category === 'BUILDINGS') {
    const project = resolveProject();
    if (!project) throw new Error('Missing or unresolved project reference for building row.');
    const id = `bld_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
    db.prepare(`INSERT INTO buildings (id, project_id, name, total_floors, description, source_import_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(id, project.id, String(norm.building_name), Number(norm.total_floors || 1), norm.notes ?? null, imp.id, now);
    return { entityType: 'BUILDING', entityId: id };
  }

  if (category === 'FLOORS') {
    const bRow = db.prepare(`SELECT id FROM buildings WHERE LOWER(name) = LOWER(?) LIMIT 1`).get(String(norm.building_name || '')) as any;
    if (!bRow) throw new Error(`Building '${norm.building_name || ''}' not found.`);
    const id = `flr_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
    db.prepare(`INSERT INTO floors (id, building_id, floor_number, floor_name, source_import_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, bRow.id, Number(norm.floor_number ?? 0), String(norm.floor_name || ''), imp.id, now);
    return { entityType: 'FLOOR', entityId: id };
  }

  if (category === 'ENQUIRIES') {
    const project = resolveProject();
    if (project) {
      const id = `enq_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
      db.prepare(`INSERT INTO enquiries (id, project_id, customer_name, customer_phone, customer_email, message, status, source_import_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, project.id, String(norm.customer_name), String(norm.phone || ''), norm.email ?? null, norm.notes ?? null, String(norm.status || 'NEW'), imp.id, now);
      return { entityType: 'ENQUIRY', entityId: id };
    }
  }

  if (category === 'CUSTOMER_INTERACTIONS' || category === 'FOLLOW_UPS') {
    const custName = String(norm.customer_name || '').trim();
    const normalizedName = custName.toLowerCase().replace(/[^a-z0-9\s.'-]/g, ' ').replace(/\s+/g, ' ').trim();
    let matchedCust: { id: string } | undefined;

    if (norm.customer_code) {
      matchedCust = db
        .prepare(`SELECT id FROM customers WHERE organization_id = ? AND COALESCE(customer_status, 'ACTIVE') <> 'MERGED' AND LOWER(external_customer_code) = LOWER(?) LIMIT 1`)
        .get(organizationId, String(norm.customer_code)) as { id: string } | undefined;
    }
    if (!matchedCust && (norm.phone || norm.email)) {
      const contactVals = [norm.phone, norm.email].filter((v): v is string => typeof v === 'string' && v.length > 0);
      if (contactVals.length > 0) {
        const ph = contactVals.map(() => '?').join(',');
        matchedCust = db
          .prepare(
            `SELECT c.id FROM customers c
             JOIN customer_contacts cc ON cc.organization_id = c.organization_id AND cc.customer_id = c.id
             WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') <> 'MERGED' AND cc.normalized_value IN (${ph})
             LIMIT 1`
          )
          .get(organizationId, ...contactVals) as { id: string } | undefined;
      }
    }
    if (!matchedCust && normalizedName) {
      matchedCust = db
        .prepare(`SELECT id FROM customers WHERE organization_id = ? AND COALESCE(customer_status, 'ACTIVE') <> 'MERGED' AND normalized_name = ? LIMIT 1`)
        .get(organizationId, normalizedName) as { id: string } | undefined;
    }
    if (!matchedCust && custName) {
      const createdId = `cust_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
      db.prepare(
        `INSERT INTO customers (
           id, organization_id, external_customer_code, customer_name, normalized_name,
           customer_status, verification_status, source_import_id, source_row_index, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'ACTIVE', 'UNVERIFIED', ?, ?, ?, ?)`
      ).run(createdId, organizationId, norm.customer_code ? String(norm.customer_code) : null, custName, normalizedName || null, imp.id, row.row_index, now, now);
      matchedCust = { id: createdId };
    }

    if (matchedCust) {
      const proj = resolveProject();
      if (category === 'CUSTOMER_INTERACTIONS') {
        const actId = `act_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
        const actType = String(norm.interaction_type || 'INTERACTION').trim().toUpperCase().slice(0, 40) || 'INTERACTION';
        const summary = String(norm.interaction_summary || norm.notes || `${actType} recorded`).trim();
        const occurredAt = typeof norm.interaction_date === 'string' && norm.interaction_date.trim() ? norm.interaction_date.trim() : now;
        const dedupeKey = `import:${imp.id}:row:${row.row_index}`;
        db.prepare(
          `INSERT OR IGNORE INTO customer_activities (
             id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, provenance_ref, occurred_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'IMPORT', ?, ?, ?, ?, ?)`
        ).run(
          actId,
          organizationId,
          matchedCust.id,
          actType,
          summary,
          JSON.stringify({ projectId: proj?.id || null, projectName: proj?.name || norm.project_name || null, assignedTo: norm.assigned_to || null, notes: norm.notes || null }),
          dedupeKey,
          norm.assigned_to ? String(norm.assigned_to) : null,
          imp.id,
          occurredAt,
          now
        );
        db.prepare(
          `UPDATE customers SET last_interaction_at = CASE WHEN last_interaction_at IS NULL OR last_interaction_at < ? THEN ? ELSE last_interaction_at END, updated_at = ?
           WHERE organization_id = ? AND id = ?`
        ).run(occurredAt, occurredAt, now, organizationId, matchedCust.id);
        return { entityType: 'CUSTOMER_ACTIVITY', entityId: actId };
      }

      const fupId = `fup_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
      const title = String(norm.followup_title || norm.notes || 'Customer follow-up').trim();
      const dueAt = typeof norm.due_date === 'string' && norm.due_date.trim() ? norm.due_date.trim() : now;
      const rawStatus = String(norm.status || 'PENDING').trim().toUpperCase();
      const fupStatus = rawStatus === 'COMPLETED' || rawStatus === 'CLOSED' ? 'COMPLETED' : rawStatus === 'CANCELLED' ? 'CANCELLED' : 'PENDING';
      const idemKey = `import:${imp.id}:fup:${row.row_index}`;
      db.prepare(
        `INSERT OR IGNORE INTO customer_followups (
           id, organization_id, customer_id, category, title, notes, due_at, status, idempotency_key, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        fupId,
        organizationId,
        matchedCust.id,
        String(norm.priority || 'General Follow-up').slice(0, 60),
        title,
        norm.notes ? String(norm.notes) : (proj?.name ? `Project: ${proj.name}` : null),
        dueAt,
        fupStatus,
        idemKey,
        norm.assigned_to ? String(norm.assigned_to) : 'import',
        now,
        now
      );
      return { entityType: 'CUSTOMER_FOLLOWUP', entityId: fupId };
    }
  }

  let normalizedTargetType: string | null = null;
  let normalizedTargetId: string | null = null;

  if (category === 'CUSTOMERS' || category === 'CUSTOMER_CONTACTS' || category === 'PURCHASE_RECORDS') {
    const custName = String(norm.customer_name || '').trim() || 'Unnamed Customer';
    const normalizedName = custName.toLowerCase().replace(/[^a-z0-9\s.'-]/g, ' ').replace(/\s+/g, ' ').trim() || null;
    const parts = custName.split(/\s+/);
    const qualityScore = norm.phone || norm.email ? (row.validation_tier === 'VALID' ? 100 : 85) : 70;

    let existingCust = db
      .prepare(`SELECT id FROM customers WHERE organization_id = ? AND source_import_id = ? AND source_row_index = ? LIMIT 1`)
      .get(organizationId, imp.id, row.row_index) as { id: string } | undefined;

    if (!existingCust && category === 'PURCHASE_RECORDS') {
      if (norm.customer_code) {
        existingCust = db
          .prepare(`SELECT id FROM customers WHERE organization_id = ? AND customer_status <> 'MERGED' AND LOWER(external_customer_code) = LOWER(?) LIMIT 1`)
          .get(organizationId, String(norm.customer_code)) as { id: string } | undefined;
      }
      if (!existingCust && (norm.phone || norm.email)) {
        const contactVals = [norm.phone, norm.email].filter((v): v is string => typeof v === 'string' && v.length > 0);
        if (contactVals.length > 0) {
          const ph = contactVals.map(() => '?').join(',');
          existingCust = db
            .prepare(
              `SELECT c.id FROM customers c
               JOIN customer_contacts cc ON cc.organization_id = c.organization_id AND cc.customer_id = c.id
               WHERE c.organization_id = ? AND c.customer_status <> 'MERGED' AND cc.normalized_value IN (${ph})
               LIMIT 1`
            )
            .get(organizationId, ...contactVals) as { id: string } | undefined;
        }
      }
    }

    const custId = existingCust?.id || `cust_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
    if (!existingCust) {
      db.prepare(
        `INSERT INTO customers (
           id, organization_id, external_customer_code, customer_name, first_name, last_name,
           normalized_name, quality_score, address, city, state, country,
           customer_status, verification_status, notes, source_import_id, source_row_index, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 'UNVERIFIED', ?, ?, ?, ?, ?)`
      ).run(
        custId,
        organizationId,
        norm.customer_code ? String(norm.customer_code) : null,
        custName,
        parts[0] || null,
        parts.length > 1 ? parts.slice(1).join(' ') : null,
        normalizedName,
        qualityScore,
        norm.location ? String(norm.location) : null,
        norm.city ? String(norm.city) : null,
        norm.state ? String(norm.state) : null,
        norm.country ? String(norm.country) : null,
        norm.notes ? String(norm.notes) : null,
        imp.id,
        row.row_index,
        now,
        now
      );

      const addContactSql = (type: string, rawVal: unknown, normVal: unknown, isPrimary: boolean) => {
        if (!rawVal && !normVal) return;
        db.prepare(
          `INSERT INTO customer_contacts (
             id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, verification_status, source_import_id, source_row_index, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'UNVERIFIED', ?, ?, ?)`
        ).run(
          `cnt_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`,
          organizationId,
          custId,
          type,
          String(rawVal || normVal),
          normVal ? String(normVal) : null,
          isPrimary ? 1 : 0,
          imp.id,
          row.row_index,
          now
        );
      };
      addContactSql('PHONE', raw.Mobile || raw.Phone || raw['Phone Number'] || norm.phone, norm.phone, true);
      addContactSql('ALTERNATE_PHONE', raw['Alternate Phone'] || norm.alternate_phone, norm.alternate_phone, false);
      addContactSql('EMAIL', raw.Email || raw.Mail || raw['Email Address'] || norm.email, norm.email, !norm.phone);
    }

    let finalEntityType = 'CUSTOMER';
    let finalEntityId = custId;

    if (category === 'PURCHASE_RECORDS') {
      const existingPurch = db
        .prepare(`SELECT id FROM customer_purchases WHERE organization_id = ? AND source_import_id = ? AND source_row_index = ? LIMIT 1`)
        .get(organizationId, imp.id, row.row_index) as { id: string } | undefined;
      const purchId = existingPurch?.id || `purch_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
      if (!existingPurch) {
        const proj = resolveProject();
        let propId: string | null = null;
        if (proj && norm.property_number) {
          const pr = db.prepare(`SELECT id FROM properties WHERE project_id = ? AND LOWER(property_number) = LOWER(?) AND is_archived = 0 AND is_superseded = 0 LIMIT 1`)
            .get(proj.id, String(norm.property_number)) as any;
          propId = pr?.id || null;
        }
        db.prepare(
          `INSERT INTO customer_purchases (
             id, organization_id, customer_id, purchase_reference, project_id, project_name_raw,
             property_id, property_number_raw, purchase_date, amount, currency,
             transaction_status, verification_status, source_import_id, source_row_index, notes, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', 'RECORDED', 'UNVERIFIED', ?, ?, ?, ?, ?)`
        ).run(
          purchId,
          organizationId,
          custId,
          norm.source_reference ? String(norm.source_reference) : null,
          proj?.id || null,
          norm.project_name ? String(norm.project_name) : null,
          propId,
          norm.property_number ? String(norm.property_number) : null,
          typeof norm.purchase_date === 'string' ? norm.purchase_date : null,
          typeof norm.purchase_amount === 'number' ? norm.purchase_amount : null,
          imp.id,
          row.row_index,
          norm.notes ? String(norm.notes) : null,
          now,
          now
        );
      }
      finalEntityType = 'PURCHASE';
      finalEntityId = purchId;
    }

    normalizedTargetType = finalEntityType;
    normalizedTargetId = finalEntityId;

    db.prepare(
      `INSERT INTO source_provenance (
         id, organization_id, entity_type, entity_id, import_id, import_row_id,
         source_filename, source_row, raw_values, normalized_values, verification_status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'UNVERIFIED', ?)`
    ).run(
      `prov_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`,
      organizationId,
      finalEntityType,
      finalEntityId,
      imp.id,
      row.id,
      imp.filename,
      row.row_index,
      JSON.stringify(raw),
      JSON.stringify(norm),
      now
    );
  }

  const entityKey = buildEntityKey(category, norm, row.row_index);
  const existing = db
    .prepare(`SELECT id FROM ingestion_records WHERE organization_id = ? AND dataset_category = ? AND entity_key = ?`)
    .get(organizationId, category, entityKey) as any;
  const id = existing?.id || `ingrec_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
  if (existing) {
    db.prepare(`UPDATE ingestion_records SET import_id = ?, import_row_id = ?, raw_data = ?, normalized_data = ?, duplicate_status = ?, source_checksum = ?, updated_at = ? WHERE id = ?`)
      .run(imp.id, row.id, JSON.stringify(raw), JSON.stringify(norm), row.duplicate_status || 'NO_MATCH', imp.source_sha256 || null, now, id);
  } else {
    db.prepare(
      `INSERT INTO ingestion_records (id, organization_id, import_id, import_row_id, dataset_category, entity_key, raw_data, normalized_data, duplicate_status, source_checksum, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, organizationId, imp.id, row.id, category, entityKey, JSON.stringify(raw), JSON.stringify(norm), row.duplicate_status || 'NO_MATCH', imp.source_sha256 || null, now, now);
  }
  if (normalizedTargetType && normalizedTargetId) {
    return { entityType: normalizedTargetType, entityId: normalizedTargetId };
  }
  return { entityType: `INGESTION_${category}`, entityId: id };
}

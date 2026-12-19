import crypto from 'crypto';
import type { DbExecutor } from '../db/postgres/types.ts';
import type { DuplicateImportPolicy } from '../services/excelService.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { auditRepository } from './auditRepository.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from './types.ts';

export interface ImportRowInput {
  rowIndex: number;
  rawData: unknown;
  normalizedData: unknown;
  validationStatus: 'VALID' | 'INVALID' | 'CONFLICT' | 'DUPLICATE' | 'MISSING';
  validationMessage?: string | null;
}

export const importRepository = {
  async createImportPreview(
    ctx: ScopeContext,
    input: {
      filename: string;
      detectedProjectId: string;
      detectedSheetName: string;
      totalRows: number;
      validRows: number;
      conflictRows: number;
      missingRows: number;
      changeSummary: Record<string, unknown>;
      rows: ImportRowInput[];
    },
    tx?: DbExecutor
  ): Promise<string> {
    assertStaffContext(ctx);
    return runScopedWrite(ctx, async db => {
      const projCheck = await db.query(
        `SELECT 1 FROM projects WHERE organization_id = $1 AND id = $2`,
        [ctx.organizationId, input.detectedProjectId]
      );
      if (!projCheck.rows[0]) {
        throw new TenantDomainError(404, 'PROJECT_NOT_FOUND', 'Target project does not belong to this organization.');
      }

      const importId = `imp_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
      await db.query(
        `INSERT INTO imports (
           id, organization_id, filename, uploaded_by, detected_project_id,
           detected_sheet_name, total_rows, valid_rows, conflict_rows, missing_rows,
           status, change_summary
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'PREVIEW', $11::jsonb)`,
        [
          importId,
          ctx.organizationId,
          input.filename,
          ctx.userId,
          input.detectedProjectId,
          input.detectedSheetName,
          input.totalRows,
          input.validRows,
          input.conflictRows,
          input.missingRows,
          JSON.stringify(input.changeSummary || {}),
        ]
      );

      // Batch-insert import_rows in chunks of 100 to avoid N sequential WAN round trips
      const CHUNK_SIZE = 100;
      const ts = Date.now();
      for (let i = 0; i < input.rows.length; i += CHUNK_SIZE) {
        const chunk = input.rows.slice(i, i + CHUNK_SIZE);
        const values: unknown[] = [];
        const placeholders: string[] = [];
        for (const row of chunk) {
          const baseIdx = values.length;
          values.push(
            `irow_${ts}_${row.rowIndex}_${crypto.randomBytes(2).toString('hex')}`,
            ctx.organizationId,
            importId,
            row.rowIndex,
            JSON.stringify(row.rawData ?? {}),
            JSON.stringify(row.normalizedData ?? {}),
            row.validationStatus,
            row.validationMessage ?? null
          );
          placeholders.push(
            `($${baseIdx + 1}, $${baseIdx + 2}, $${baseIdx + 3}, $${baseIdx + 4}, $${baseIdx + 5}::jsonb, $${baseIdx + 6}::jsonb, $${baseIdx + 7}, $${baseIdx + 8})`
          );
        }
        if (placeholders.length > 0) {
          await db.query(
            `INSERT INTO import_rows (
               id, organization_id, import_id, row_index, raw_data, normalized_data,
               validation_status, validation_message
             ) VALUES ${placeholders.join(', ')}`,
            values
          );
        }
      }

      return importId;
    }, tx);
  },

  async listImportHistory(
    ctx: ScopeContext,
    projectId?: string,
    limit = 25,
    tx?: DbExecutor
  ) {
    assertStaffContext(ctx);
    return runScopedRead(ctx, async db => {
      const params: unknown[] = [ctx.organizationId];
      let projectClause = '';
      if (projectId) {
        params.push(projectId);
        projectClause = `AND i.detected_project_id = $${params.length}`;
      }
      params.push(Math.min(Math.max(limit, 1), 100));
      const res = await db.query<any>(
        `SELECT i.*, p.name AS project_name
         FROM imports i
         LEFT JOIN projects p ON p.organization_id = i.organization_id AND p.id = i.detected_project_id
         WHERE i.organization_id = $1 ${projectClause}
         ORDER BY i.created_at DESC
         LIMIT $${params.length}`,
        params
      );
      return res.rows;
    }, tx);
  },

  async getImportWithRows(ctx: ScopeContext, importId: string, tx?: DbExecutor) {
    assertStaffContext(ctx);
    return runScopedRead(ctx, async db => {
      const impRes = await db.query<any>(
        `SELECT * FROM imports WHERE organization_id = $1 AND id = $2`,
        [ctx.organizationId, importId]
      );
      if (!impRes.rows[0]) return null;

      const rowsRes = await db.query<any>(
        `SELECT * FROM import_rows WHERE organization_id = $1 AND import_id = $2 ORDER BY row_index ASC`,
        [ctx.organizationId, importId]
      );
      return {
        importRecord: impRes.rows[0],
        rows: rowsRes.rows,
      };
    }, tx);
  },

  async applyImportBatch(
    ctx: ScopeContext,
    importId: string,
    options: { skipInvalid?: boolean; duplicatePolicy?: DuplicateImportPolicy; rowActions?: Record<number, any> } = {},
    tx?: DbExecutor
  ) {
    assertStaffContext(ctx);
    const duplicatePolicy: DuplicateImportPolicy = options.duplicatePolicy || 'UPDATE';

    return runScopedWrite(ctx, async db => {
      const impRes = await db.query<any>(
        `SELECT * FROM imports WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [ctx.organizationId, importId]
      );
      const importRec = impRes.rows[0];
      if (!importRec) {
        throw new TenantDomainError(404, 'IMPORT_NOT_FOUND', `Import record '${importId}' not found in organization.`);
      }
      if (importRec.status === 'APPLIED') {
        throw new TenantDomainError(409, 'IMPORT_ALREADY_APPLIED', 'This import batch has already been applied.');
      }

      const projectRes = await db.query<any>(
        `SELECT id, project_type FROM projects WHERE organization_id = $1 AND id = $2`,
        [ctx.organizationId, importRec.detected_project_id]
      );
      const project = projectRes.rows[0];
      if (!project) {
        throw new TenantDomainError(404, 'PROJECT_NOT_FOUND', 'Target project not found in organization.');
      }

      const rowsRes = await db.query<any>(
        `SELECT * FROM import_rows WHERE organization_id = $1 AND import_id = $2 ORDER BY row_index ASC`,
        [ctx.organizationId, importId]
      );

      // Load all active existing properties for this project in ONE query to eliminate N per-row SELECTs
      const existingPropsRes = await db.query<any>(
        `SELECT id, property_number, section_or_phase, status
         FROM properties
         WHERE organization_id = $1 AND project_id = $2 AND is_archived = false AND is_superseded = false`,
        [ctx.organizationId, project.id]
      );
      const existingByKey = new Map<string, { id: string; status: string }>();
      for (const ep of existingPropsRes.rows) {
        const key = `${String(ep.property_number).trim().toLowerCase()}::${String(ep.section_or_phase || '').trim().toLowerCase()}`;
        existingByKey.set(key, { id: ep.id, status: ep.status });
      }

      let appliedCount = 0;
      let createdCount = 0;
      let updatedCount = 0;
      let skippedCount = 0;
      let failedCount = 0;
      const errors: Array<{ rowIndex: number; propertyNumber: string; error: string }> = [];
      const defaultPropertyType =
        project.project_type === 'APARTMENT'
          ? 'APARTMENT'
          : project.project_type === 'COMMERCIAL'
            ? 'COMMERCIAL_SHOP'
            : 'PLOT';

      for (const row of rowsRes.rows) {
        const data = typeof row.normalized_data === 'string' ? JSON.parse(row.normalized_data) : (row.normalized_data || {});
        const rowAct = options.rowActions?.[row.row_index];
        const actKind = typeof rowAct === 'string' ? rowAct : rowAct?.action;

        if (actKind === 'SKIP' || actKind === 'EXCLUDE') {
          skippedCount++;
          continue;
        }

        if (row.validation_status === 'INVALID') {
          if (actKind === 'SET_STATUS' && rowAct?.status) {
            data.status = rowAct.status;
          } else if (options.skipInvalid) {
            skippedCount++;
            failedCount++;
            errors.push({
              rowIndex: row.row_index,
              propertyNumber: data.propertyNumber || '',
              error: row.validation_message || 'Invalid row skipped',
            });
            continue;
          } else {
            throw new TenantDomainError(400, 'IMPORT_HAS_INVALID_ROWS', `Row ${row.row_index} failed validation: ${row.validation_message}`);
          }
        } else if (row.validation_status === 'DUPLICATE') {
          if (actKind !== 'KEEP') {
            skippedCount++;
            continue;
          }
        } else if (row.validation_status === 'MISSING') {
          skippedCount++;
          continue;
        } else if (row.validation_status !== 'VALID' && row.validation_status !== 'CONFLICT') {
          skippedCount++;
          continue;
        }

        const propKey = `${String(data.propertyNumber || '').trim().toLowerCase()}::${String(data.sectionOrPhase || '').trim().toLowerCase()}`;
        const existing = existingByKey.get(propKey);
        const priceVal = data.price !== undefined && data.price !== null && Number.isFinite(Number(data.price)) ? Number(data.price) : null;
        const priceDisplay = priceVal !== null ? `₹${priceVal.toLocaleString('en-IN')}` : null;
        const resolvedPropType =
          data.propertyType === 'APARTMENT' || data.propertyType === 'COMMERCIAL_SHOP' || data.propertyType === 'PLOT'
            ? data.propertyType
            : defaultPropertyType;

        if (existing) {
          if (duplicatePolicy === 'SKIP' || duplicatePolicy === 'IMPORT_NEW_ONLY') {
            skippedCount++;
            continue;
          }
          await db.query(
            `UPDATE properties
             SET status = COALESCE($3, status),
                 facing = COALESCE($4, facing),
                 area_sqft = COALESCE($5, area_sqft),
                 price = COALESCE($6, price),
                 price_display = COALESCE($7, price_display),
                 unit_type = COALESCE($8, unit_type),
                 plinth_area_sqft = COALESCE($9, plinth_area_sqft),
                 common_area_sqft = COALESCE($10, common_area_sqft),
                 uds_sqft = COALESCE($11, uds_sqft),
                 source_document = $12,
                 source_sheet = $13,
                 source_row = $14,
                 last_verified_at = now(),
                 updated_at = now()
             WHERE organization_id = $1 AND id = $2`,
            [
              ctx.organizationId,
              existing.id,
              data.status || null,
              data.facing ?? null,
              data.areaSqft ?? null,
              priceVal,
              priceDisplay,
              data.unitType ?? null,
              data.plinthArea ?? null,
              data.commonArea ?? null,
              data.uds ?? null,
              importRec.filename,
              importRec.detected_sheet_name,
              row.row_index,
            ]
          );
          appliedCount++;
          updatedCount++;
        } else {
          const newId = `prop_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`;
          await db.query(
            `INSERT INTO properties (
               id, organization_id, project_id, property_type, property_number,
               status, section_or_phase, facing, area_sqft, price, price_display,
               unit_type, plinth_area_sqft, common_area_sqft, uds_sqft,
               source_document, source_sheet, source_row
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
            [
              newId,
              ctx.organizationId,
              project.id,
              resolvedPropType,
              data.propertyNumber,
              data.status || 'AVAILABLE',
              data.sectionOrPhase ?? null,
              data.facing ?? null,
              data.areaSqft ?? null,
              priceVal,
              priceDisplay,
              data.unitType ?? null,
              data.plinthArea ?? null,
              data.commonArea ?? null,
              data.uds ?? null,
              importRec.filename,
              importRec.detected_sheet_name,
              row.row_index,
            ]
          );
          existingByKey.set(propKey, { id: newId, status: data.status || 'AVAILABLE' });
          appliedCount++;
          createdCount++;
        }
      }

      await db.query(
        `UPDATE imports SET status = 'APPLIED' WHERE organization_id = $1 AND id = $2`,
        [ctx.organizationId, importId]
      );

      await db.query(
        `UPDATE projects
         SET status = CASE WHEN status = 'INVENTORY_PENDING' THEN 'ACTIVE' ELSE status END,
             last_verified_at = now(),
             updated_at = now()
         WHERE organization_id = $1 AND id = $2`,
        [ctx.organizationId, project.id]
      );

      await auditRepository.recordAuditLog(ctx, {
        entityType: 'IMPORT',
        entityId: importId,
        projectId: project.id,
        action: 'APPLY_IMPORT',
        newValues: { appliedCount, createdCount, updatedCount, skippedCount, failedCount, duplicatePolicy, filename: importRec.filename },
      }, db);

      return {
        success: true,
        importId,
        appliedCount,
        createdCount,
        updatedCount,
        skippedCount,
        failedCount,
        errors,
        message: `Successfully applied ${appliedCount} record(s) (${createdCount} created, ${updatedCount} updated, ${skippedCount} skipped).`,
      };
    }, tx);
  },
};

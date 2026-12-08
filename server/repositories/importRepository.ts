import crypto from 'crypto';
import type { DbExecutor } from '../db/postgres/types.ts';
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

      for (const row of input.rows) {
        await db.query(
          `INSERT INTO import_rows (
             id, organization_id, import_id, row_index, raw_data, normalized_data,
             validation_status, validation_message
           ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8)`,
          [
            `irow_${Date.now()}_${row.rowIndex}_${crypto.randomBytes(2).toString('hex')}`,
            ctx.organizationId,
            importId,
            row.rowIndex,
            JSON.stringify(row.rawData ?? {}),
            JSON.stringify(row.normalizedData ?? {}),
            row.validationStatus,
            row.validationMessage ?? null,
          ]
        );
      }

      return importId;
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
    options: { skipInvalid?: boolean; rowActions?: Record<number, any> } = {},
    tx?: DbExecutor
  ) {
    assertStaffContext(ctx);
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

      let appliedCount = 0;
      let skippedCount = 0;
      const propertyType = project.project_type === 'APARTMENT' ? 'APARTMENT' : project.project_type === 'COMMERCIAL' ? 'COMMERCIAL_SHOP' : 'PLOT';

      for (const row of rowsRes.rows) {
        const data = row.normalized_data || {};
        if (row.validation_status === 'INVALID' || row.validation_status === 'DUPLICATE') {
          if (options.skipInvalid || options.rowActions?.[row.row_index] === 'SKIP') {
            skippedCount++;
            continue;
          }
          throw new TenantDomainError(400, 'IMPORT_HAS_INVALID_ROWS', `Row ${row.row_index} failed validation: ${row.validation_message}`);
        }
        if (row.validation_status !== 'VALID') {
          skippedCount++;
          continue;
        }

        const existingRes = await db.query<any>(
          `SELECT id, status FROM properties
           WHERE organization_id = $1
             AND project_id = $2
             AND property_number = $3
             AND COALESCE(section_or_phase, '') = COALESCE($4, '')
             AND is_archived = false
             AND is_superseded = false`,
          [ctx.organizationId, project.id, data.propertyNumber, data.sectionOrPhase ?? null]
        );

        if (existingRes.rows[0]) {
          await db.query(
            `UPDATE properties
             SET status = COALESCE($3, status),
                 facing = COALESCE($4, facing),
                 area_sqft = COALESCE($5, area_sqft),
                 source_document = $6,
                 source_sheet = $7,
                 source_row = $8,
                 last_verified_at = now(),
                 updated_at = now()
             WHERE organization_id = $1 AND id = $2`,
            [
              ctx.organizationId,
              existingRes.rows[0].id,
              data.status || null,
              data.facing ?? null,
              data.areaSqft ?? null,
              importRec.filename,
              importRec.detected_sheet_name,
              row.row_index,
            ]
          );
        } else {
          await db.query(
            `INSERT INTO properties (
               id, organization_id, project_id, property_type, property_number,
               status, section_or_phase, facing, area_sqft, unit_type,
               source_document, source_sheet, source_row
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
            [
              `prop_${Date.now()}_${row.row_index}_${crypto.randomBytes(2).toString('hex')}`,
              ctx.organizationId,
              project.id,
              propertyType,
              data.propertyNumber,
              data.status || 'AVAILABLE',
              data.sectionOrPhase ?? null,
              data.facing ?? null,
              data.areaSqft ?? null,
              data.unitType ?? null,
              importRec.filename,
              importRec.detected_sheet_name,
              row.row_index,
            ]
          );
        }
        appliedCount++;
      }

      await db.query(
        `UPDATE imports SET status = 'APPLIED' WHERE organization_id = $1 AND id = $2`,
        [ctx.organizationId, importId]
      );

      await auditRepository.recordAuditLog(ctx, {
        entityType: 'IMPORT',
        entityId: importId,
        projectId: project.id,
        action: 'APPLY_IMPORT',
        newValues: { appliedCount, skippedCount, filename: importRec.filename },
      }, db);

      return { success: true, appliedCount, skippedCount, importId };
    }, tx);
  },
};

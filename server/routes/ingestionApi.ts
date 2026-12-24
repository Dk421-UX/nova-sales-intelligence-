import { NextFunction, Response, Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import { authenticateToken, AuthRequest, requirePermission, requireRole, resolveTenantContext } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { ingestionRepository } from '../repositories/ingestionRepository.ts';
import type { ScopeContext } from '../repositories/types.ts';
import { CANONICAL_FIELDS, CATEGORY_SCHEMAS } from '../services/ingestion/canonicalSchema.ts';
import {
  analyzeAndStageIngestion,
  approveAndExecuteIngestion,
  buildSanitizedValidationReportCsv,
  downloadAuthorizedSourceFile,
  getAuthorizedSourceDownload,
  importMultiSheetWorkbook,
  reanalyzeStoredIngestion,
} from '../services/ingestion/orchestrator.ts';
import { importCleanupService } from '../services/ingestion/importCleanupService.ts';
import { backgroundImportService } from '../services/ingestion/backgroundImportService.ts';
import { analyzeWorkbookIntelligence } from '../services/ingestion/workbookIntelligence.ts';
import {
  discoverWorkspaceDatasetRelationships,
  listWorkspaceRelationships,
  updateRelationshipStatus,
} from '../services/ingestion/crossDatasetAnalyzer.ts';
import { DATASET_CATEGORIES, DatasetCategory } from '../services/ingestion/types.ts';
import {
  applyTransformationPipeline,
  computeCustomerRefreshDiff,
  discoverAndValidateRelationships,
  profileDatasetTable,
  TabularTable,
  TransformationStep,
} from '../services/ingestion/powerQueryEngine.ts';
import { readXlsxStreamAsync } from '../services/ingestion/spreadsheetAdapter.ts';
import { assertStorageKeyBelongsToOrganization, getTenantImportObject, MAX_INGESTION_FILE_BYTES } from '../services/storage/objectStorage.ts';
import { PermissionKey, TenantDomainError } from '../services/tenant/types.ts';
import { withSaasTenant } from './saasApi.ts';

const ingestionUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_INGESTION_FILE_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (/\.(xlsx|xls|csv|tsv)$/i.test(file.originalname)) {
      return cb(null, true);
    }
    return cb(new Error('Unsupported file extension. Allowed formats: .xlsx, .xls, .csv, .tsv'));
  },
});

function withIngestionTenant(permission: PermissionKey = 'imports:apply') {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (isPostgresEnabled()) {
      return resolveTenantContext(req, res, () => requirePermission(permission)(req, res, next));
    }
    // Stage 5.2A: Use real server-derived TenantContext in SQLite mode too (never hardcode NOVA org for other tenants)
    return withSaasTenant(permission)(req, res, next);
  };
}

function getScopeContext(req: AuthRequest): ScopeContext {
  if (req.tenantContext) {
    return req.tenantContext;
  }
  throw new TenantDomainError(403, 'TENANT_CONTEXT_REQUIRED', 'Verified organization context is required for data ingestion.');
}

function handleIngestionError(res: Response, err: any, fallback = 'Ingestion request failed.', defaultStatus = 400) {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  const status = typeof err?.statusCode === 'number' ? err.statusCode : defaultStatus;
  return res.status(status).json({ error: err?.message || fallback });
}

const templateSchema = z.object({
  name: z.string().trim().min(2).max(120),
  datasetCategory: z.enum(DATASET_CATEGORIES),
  columnMappings: z.record(z.string(), z.string()),
}).strict();

const reanalyzeSchema = z.object({
  projectId: z.string().trim().max(160).nullable().optional(),
  sheetName: z.string().trim().max(160).optional(),
  explicitCategory: z.enum(DATASET_CATEGORIES).optional(),
  manualMappings: z.record(z.string(), z.string()).optional(),
  templateId: z.string().trim().max(160).nullable().optional(),
  headerRowIndex: z.number().int().min(0).max(50).optional(),
}).strict();

const approveSchema = z.object({
  skipInvalid: z.boolean().optional(),
  allowWarnings: z.boolean().optional(),
  batchSize: z.number().int().min(10).max(1000).optional(),
  timeoutMs: z.number().int().min(5000).max(300000).optional(),
}).strict();

const cleanupPreviewSchema = z.object({
  importIds: z.array(z.string().trim().min(1).max(160)).max(100).optional(),
  mode: z.enum(['SELECTED', 'ALL_TEST_IMPORTS']).optional(),
}).strict();

const cleanupExecuteSchema = z.object({
  importIds: z.array(z.string().trim().min(1).max(160)).max(100).optional(),
  mode: z.enum(['SELECTED', 'ALL_TEST_IMPORTS']).optional(),
  confirmed: z.boolean(),
  reason: z.string().trim().max(300).optional(),
}).strict();

const updateFlagsSchema = z.object({
  isTestImport: z.boolean().optional(),
  isProtected: z.boolean().optional(),
}).strict();

export const ingestionRouter = Router();

ingestionRouter.post(
  '/import-workbook',
  rateLimit('ingestion_upload', 15, 60_000),
  authenticateToken,
  withIngestionTenant('imports:apply'),
  ingestionUpload.single('file'),
  async (req: AuthRequest, res: Response) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'Please upload an Excel (.xlsx) or CSV (.csv) file.' });
      }
      const result = await importMultiSheetWorkbook(getScopeContext(req), {
        buffer: req.file.buffer,
        filename: req.file.originalname,
        mimeType: req.file.mimetype || 'application/octet-stream',
        skipInvalid: req.body?.skipInvalid !== 'false',
        allowWarnings: req.body?.allowWarnings !== 'false',
      });
      res.status(201).json({ success: true, ...result });
    } catch (err) {
      handleIngestionError(res, err, 'Multi-sheet workbook import failed.');
    }
  }
);

ingestionRouter.post(
  '/transform/preview',
  authenticateToken,
  withIngestionTenant('imports:apply'),
  async (req: AuthRequest, res: Response) => {
    try {
      const ctx = getScopeContext(req);
      const { importId, sheetName, steps = [], table } = req.body || {};
      let sourceTable: TabularTable | null = null;
      const auxTables: Record<string, TabularTable> = {};

      if (table && Array.isArray(table.columns) && Array.isArray(table.rows)) {
        sourceTable = {
          name: String(table.name || 'Dataset'),
          columns: table.columns.map(String),
          rows: table.rows.slice(0, 5000),
        };
      } else if (importId) {
        const detail = await ingestionRepository.getImportDetail(ctx, String(importId), { limit: 1 });
        if (!detail?.importRecord?.source_storage_key) {
          return res.status(404).json({ error: 'Staged dataset file not found.' });
        }
        assertStorageKeyBelongsToOrganization(ctx.organizationId, detail.importRecord.source_storage_key);
        const buf = await getTenantImportObject(ctx.organizationId, detail.importRecord.source_storage_key);
        const wb = await readXlsxStreamAsync(buf);
        const targetSheet = sheetName && wb.sheets[String(sheetName)] ? String(sheetName) : wb.sheetNames[0];
        for (const sName of wb.sheetNames) {
          const s = wb.sheets[sName];
          if (!s || s.rows.length === 0) continue;
          const headerRow = (s.rows[0] || []).map((h, i) => String(h ?? `Column_${i + 1}`).trim() || `Column_${i + 1}`);
          const dataRows = s.rows.slice(1, 5001).map(r => {
            const obj: Record<string, unknown> = {};
            headerRow.forEach((h, i) => { obj[h] = r[i] ?? null; });
            return obj;
          });
          const tbl: TabularTable = { name: sName, columns: headerRow, rows: dataRows };
          if (sName === targetSheet) sourceTable = tbl;
          else auxTables[sName] = tbl;
        }
      }

      if (!sourceTable) {
        return res.status(400).json({ error: 'Provide either an importId or a table payload to preview transformations.' });
      }

      const result = applyTransformationPipeline(sourceTable, Array.isArray(steps) ? (steps as TransformationStep[]) : [], auxTables);
      res.json({
        success: true,
        tableName: result.table.name,
        columns: result.table.columns,
        totalRows: result.table.rows.length,
        previewRows: result.table.rows.slice(0, 100),
        profile: result.profile,
        stepResults: result.stepResults,
        availableAuxiliaryTables: Object.keys(auxTables),
      });
    } catch (err) {
      handleIngestionError(res, err, 'Unable to preview data transformations.');
    }
  }
);

ingestionRouter.post(
  '/transform/relationships',
  authenticateToken,
  withIngestionTenant('imports:apply'),
  async (req: AuthRequest, res: Response) => {
    try {
      const ctx = getScopeContext(req);
      const { importId } = req.body || {};
      const detail = await ingestionRepository.getImportDetail(ctx, String(importId || ''), { limit: 1 });
      if (!detail?.importRecord?.source_storage_key) {
        return res.status(404).json({ error: 'Staged workbook not found for relationship analysis.' });
      }
      assertStorageKeyBelongsToOrganization(ctx.organizationId, detail.importRecord.source_storage_key);
      const buf = await getTenantImportObject(ctx.organizationId, detail.importRecord.source_storage_key);
      const wb = await readXlsxStreamAsync(buf);
      const tables: TabularTable[] = [];
      for (const sName of wb.sheetNames) {
        const s = wb.sheets[sName];
        if (!s || s.rows.length < 2) continue;
        const headers = (s.rows[0] || []).map((h, i) => String(h ?? `Column_${i + 1}`).trim() || `Column_${i + 1}`);
        const rows = s.rows.slice(1, 2001).map(r => {
          const obj: Record<string, unknown> = {};
          headers.forEach((h, i) => { obj[h] = r[i] ?? null; });
          return obj;
        });
        tables.push({ name: sName, columns: headers, rows });
      }
      const profiles = tables.map(t => profileDatasetTable(t));
      const relationships = discoverAndValidateRelationships(tables);
      res.json({ success: true, sheetCount: tables.length, profiles, relationships });
    } catch (err) {
      handleIngestionError(res, err, 'Unable to analyze workbook relationships.');
    }
  }
);

ingestionRouter.post(
  '/transform/refresh-diff',
  authenticateToken,
  withIngestionTenant('imports:apply'),
  async (req: AuthRequest, res: Response) => {
    try {
      const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
      const diff = computeCustomerRefreshDiff(getScopeContext(req), rows);
      res.json({ success: true, diff });
    } catch (err) {
      handleIngestionError(res, err, 'Unable to compute refresh diff.');
    }
  }
);

ingestionRouter.get(
  '/transform/recipes',
  authenticateToken,
  withIngestionTenant('imports:apply'),
  async (req: AuthRequest, res: Response) => {
    try {
      const ctx = getScopeContext(req);
      const { listTransformRecipesAsync } = await import('../services/ingestion/powerQueryEngine.ts');
      const recipes = await listTransformRecipesAsync(ctx);
      res.json({ success: true, recipes });
    } catch (err) {
      handleIngestionError(res, err, 'Unable to load saved transformation recipes.');
    }
  }
);

ingestionRouter.post(
  '/transform/recipes',
  authenticateToken,
  withIngestionTenant('imports:apply'),
  async (req: AuthRequest, res: Response) => {
    try {
      const ctx = getScopeContext(req);
      const { saveTransformRecipeAsync } = await import('../services/ingestion/powerQueryEngine.ts');
      const recipe = await saveTransformRecipeAsync(ctx, {
        name: String(req.body?.name || ''),
        description: typeof req.body?.description === 'string' ? req.body.description : null,
        targetEntity: typeof req.body?.targetEntity === 'string' ? req.body.targetEntity : 'CUSTOMERS',
        steps: Array.isArray(req.body?.steps) ? req.body.steps : [],
        dateLocalePreference: req.body?.dateLocalePreference === 'MDY' ? 'MDY' : 'DMY',
      });
      res.status(201).json({ success: true, recipe });
    } catch (err) {
      handleIngestionError(res, err, 'Unable to save transformation recipe.');
    }
  }
);

ingestionRouter.delete(
  '/transform/recipes/:recipeId',
  authenticateToken,
  withIngestionTenant('imports:apply'),
  async (req: AuthRequest, res: Response) => {
    try {
      const ctx = getScopeContext(req);
      const { deleteTransformRecipeAsync } = await import('../services/ingestion/powerQueryEngine.ts');
      const deleted = await deleteTransformRecipeAsync(ctx, String(req.params.recipeId));
      res.json({ success: true, deleted });
    } catch (err) {
      handleIngestionError(res, err, 'Unable to delete transformation recipe.');
    }
  }
);

ingestionRouter.get('/schema', authenticateToken, withIngestionTenant('imports:apply'), (_req, res: Response) => {
  res.json({
    success: true,
    categories: Object.values(CATEGORY_SCHEMAS),
    canonicalFields: Object.values(CANONICAL_FIELDS),
  });
});

ingestionRouter.get('/templates', authenticateToken, withIngestionTenant('imports:apply'), async (req: AuthRequest, res: Response) => {
  try {
    const category = req.query.category && DATASET_CATEGORIES.includes(String(req.query.category) as DatasetCategory)
      ? (String(req.query.category) as DatasetCategory)
      : undefined;
    const templates = await ingestionRepository.listMappingTemplates(getScopeContext(req), category);
    res.json({ success: true, templates });
  } catch (err: any) {
    handleIngestionError(res, err, 'Failed to load mapping templates.', 500);
  }
});

ingestionRouter.post(
  '/templates',
  authenticateToken,
  withIngestionTenant('imports:apply'),
  validateBody(templateSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const template = await ingestionRepository.saveMappingTemplate(getScopeContext(req), req.body);
      res.status(201).json({ success: true, template });
    } catch (err: any) {
      handleIngestionError(res, err, 'Failed to save mapping template.');
    }
  }
);

ingestionRouter.post(
  '/upload-analyze',
  rateLimit('upload', Number(process.env.UPLOAD_RATE_LIMIT || 20), 60_000),
  authenticateToken,
  withIngestionTenant('imports:apply'),
  ingestionUpload.single('file'),
  async (req: AuthRequest, res: Response) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'Spreadsheet or CSV file is required.' });
      }
      let manualMappings: Record<string, string> | undefined;
      if (req.body.manualMappings) {
        try {
          manualMappings = typeof req.body.manualMappings === 'string'
            ? JSON.parse(req.body.manualMappings)
            : req.body.manualMappings;
        } catch {
          return res.status(400).json({ error: 'Invalid manualMappings JSON payload.' });
        }
      }

      const rawCategory = req.body.datasetCategory ? String(req.body.datasetCategory) : undefined;
      const explicitCategory =
        rawCategory && DATASET_CATEGORIES.includes(rawCategory as DatasetCategory)
          ? (rawCategory as DatasetCategory)
          : undefined;

      const analysis = await analyzeAndStageIngestion(getScopeContext(req), {
        buffer: req.file.buffer,
        filename: req.file.originalname,
        mimeType: req.file.mimetype,
        projectId: req.body.projectId ? String(req.body.projectId) : null,
        sheetName: req.body.sheetName ? String(req.body.sheetName) : undefined,
        explicitCategory,
        manualMappings,
        templateId: req.body.templateId ? String(req.body.templateId) : null,
        rejectDuplicateFile: req.body.rejectDuplicateFile === 'true' || req.body.rejectDuplicateFile === true,
      });

      res.json({ success: true, analysis });
    } catch (err: any) {
      handleIngestionError(res, err, 'Failed to analyze uploaded file.');
    }
  }
);

ingestionRouter.post(
  '/:importId/reanalyze',
  authenticateToken,
  withIngestionTenant('imports:apply'),
  validateBody(reanalyzeSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const analysis = await reanalyzeStoredIngestion(getScopeContext(req), String(req.params.importId), req.body);
      res.json({ success: true, analysis });
    } catch (err: any) {
      handleIngestionError(res, err, 'Failed to reanalyze stored import.');
    }
  }
);

ingestionRouter.post(
  '/:importId/approve',
  authenticateToken,
  withIngestionTenant('imports:apply'),
  validateBody(approveSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await approveAndExecuteIngestion(getScopeContext(req), String(req.params.importId), {
        skipInvalid: req.body.skipInvalid ?? true,
        allowWarnings: req.body.allowWarnings ?? true,
        batchSize: req.body.batchSize,
        timeoutMs: req.body.timeoutMs,
      });
      res.json(result);
    } catch (err: any) {
      handleIngestionError(res, err, 'Failed to execute approved import.');
    }
  }
);

ingestionRouter.post(
  '/:importId/retry',
  authenticateToken,
  withIngestionTenant('imports:apply'),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await approveAndExecuteIngestion(getScopeContext(req), String(req.params.importId), {
        skipInvalid: true,
        allowWarnings: true,
        retryOnly: true,
      });
      res.json(result);
    } catch (err: any) {
      handleIngestionError(res, err, 'Failed to retry import.');
    }
  }
);

ingestionRouter.post(
  '/:importId/cancel',
  authenticateToken,
  withIngestionTenant('imports:apply'),
  async (req: AuthRequest, res: Response) => {
    try {
      const cancelled = await ingestionRepository.cancelImport(getScopeContext(req), String(req.params.importId));
      res.json({ success: true, importRecord: cancelled });
    } catch (err: any) {
      handleIngestionError(res, err, 'Failed to cancel import.');
    }
  }
);

ingestionRouter.get('/history', authenticateToken, withIngestionTenant('imports:apply'), async (req: AuthRequest, res: Response) => {
  try {
    const result = await importCleanupService.listManagedImports(getScopeContext(req), {
      q: req.query.q ? String(req.query.q) : undefined,
      status: req.query.status ? String(req.query.status) : undefined,
      category: req.query.category ? String(req.query.category) : undefined,
      onlyTest: req.query.onlyTest === 'true',
      limit: req.query.limit ? Number(req.query.limit) : 50,
      offset: req.query.offset ? Number(req.query.offset) : 0,
    });
    res.json({ success: true, ...result });
  } catch (err: any) {
    handleIngestionError(res, err, 'Failed to load import history.', 500);
  }
});

ingestionRouter.post(
  '/cleanup/preview',
  authenticateToken,
  withIngestionTenant('imports:apply'),
  validateBody(cleanupPreviewSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const preview = await importCleanupService.previewImportDeletion(getScopeContext(req), req.body);
      res.json({ success: true, preview });
    } catch (err: any) {
      handleIngestionError(res, err, 'Failed to preview import cleanup.');
    }
  }
);

ingestionRouter.post(
  '/cleanup/execute',
  authenticateToken,
  withIngestionTenant('org:manage'),
  validateBody(cleanupExecuteSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await importCleanupService.executeImportDeletion(getScopeContext(req), req.body);
      res.json(result);
    } catch (err: any) {
      handleIngestionError(res, err, 'Failed to execute bulk import cleanup.');
    }
  }
);

ingestionRouter.get('/relationships', authenticateToken, withIngestionTenant('imports:apply'), async (req: AuthRequest, res: Response) => {
  try {
    const relationships = await listWorkspaceRelationships(getScopeContext(req));
    res.json({ success: true, relationships });
  } catch (err: any) {
    handleIngestionError(res, err, 'Failed to load dataset relationships.', 500);
  }
});

ingestionRouter.post('/relationships/discover', authenticateToken, withIngestionTenant('imports:apply'), async (req: AuthRequest, res: Response) => {
  try {
    const focusImportId = req.body?.importId ? String(req.body.importId) : undefined;
    const discovered = await discoverWorkspaceDatasetRelationships(getScopeContext(req), focusImportId);
    const relationships = await listWorkspaceRelationships(getScopeContext(req));
    res.json({ success: true, newlyDiscovered: discovered.length, relationships });
  } catch (err: any) {
    handleIngestionError(res, err, 'Failed to discover cross-dataset relationships.', 500);
  }
});

ingestionRouter.patch(
  '/relationships/:relationshipId',
  authenticateToken,
  withIngestionTenant('imports:apply'),
  validateBody(z.object({ status: z.enum(['CONFIRMED', 'DISMISSED']) }).strict()),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await updateRelationshipStatus(getScopeContext(req), String(req.params.relationshipId), req.body.status);
      res.json({ success: true, ...result });
    } catch (err: any) {
      handleIngestionError(res, err, 'Failed to update relationship status.');
    }
  }
);

ingestionRouter.get('/:importId', authenticateToken, withIngestionTenant('imports:apply'), async (req: AuthRequest, res: Response) => {
  try {
    const detail = await ingestionRepository.getImportDetail(getScopeContext(req), String(req.params.importId), {
      validationTier: req.query.validationTier ? String(req.query.validationTier) : undefined,
      duplicateStatus: req.query.duplicateStatus ? String(req.query.duplicateStatus) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : 200,
      offset: req.query.offset ? Number(req.query.offset) : 0,
    });
    if (!detail) {
      return res.status(404).json({ error: 'Import record not found in organization.' });
    }
    res.json({ success: true, ...detail });
  } catch (err: any) {
    handleIngestionError(res, err, 'Failed to fetch import detail.');
  }
});

ingestionRouter.get('/:importId/report', authenticateToken, withIngestionTenant('imports:apply'), async (req: AuthRequest, res: Response) => {
  try {
    const format = String(req.query.format || 'csv').toLowerCase();
    const importId = String(req.params.importId);
    if (format === 'json') {
      const detail = await ingestionRepository.getImportDetail(getScopeContext(req), importId, { limit: 500 });
      if (!detail) return res.status(404).json({ error: 'Import record not found in organization.' });
      return res.json({ success: true, report: detail });
    }
    const csv = await buildSanitizedValidationReportCsv(getScopeContext(req), importId);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="ingestion-report-${importId.replace(/[^a-zA-Z0-9_-]/g, '')}.csv"`);
    return res.send(csv);
  } catch (err: any) {
    handleIngestionError(res, err, 'Failed to export validation report.');
  }
});

ingestionRouter.get('/:importId/source-access', authenticateToken, withIngestionTenant('imports:apply'), async (req: AuthRequest, res: Response) => {
  try {
    const access = await getAuthorizedSourceDownload(getScopeContext(req), String(req.params.importId));
    res.json({ success: true, ...access });
  } catch (err: any) {
    handleIngestionError(res, err, 'Failed to generate source file access.', 404);
  }
});

ingestionRouter.get('/:importId/source-download', authenticateToken, withIngestionTenant('imports:apply'), async (req: AuthRequest, res: Response) => {
  try {
    const file = await downloadAuthorizedSourceFile(getScopeContext(req), String(req.params.importId));
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename.replace(/"/g, '')}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(file.buffer);
  } catch (err: any) {
    handleIngestionError(res, err, 'Failed to download original uploaded file.', 404);
  }
});

ingestionRouter.post(
  '/workbook-preview',
  rateLimit('ingestion_upload', 20, 60_000),
  authenticateToken,
  withIngestionTenant('imports:apply'),
  ingestionUpload.single('file'),
  async (req: AuthRequest, res: Response) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'Please upload an Excel (.xlsx) or CSV (.csv) workbook to inspect.' });
      }
      const report = analyzeWorkbookIntelligence(req.file.buffer, req.file.originalname);
      res.json({ success: true, workbook: report });
    } catch (err) {
      handleIngestionError(res, err, 'Workbook inspection failed.');
    }
  }
);

ingestionRouter.post(
  '/:importId/approve-async',
  rateLimit('ingestion_approve_async', 20, 60_000),
  authenticateToken,
  withIngestionTenant('imports:apply'),
  validateBody(approveSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const queued = await backgroundImportService.enqueueApprovedImportAsync(
        getScopeContext(req),
        String(req.params.importId),
        req.body || {}
      );
      res.status(202).json({ success: true, ...queued });
    } catch (err) {
      handleIngestionError(res, err, 'Failed to queue background import execution.');
    }
  }
);

ingestionRouter.get('/:importId/progress', authenticateToken, withIngestionTenant('imports:apply'), async (req: AuthRequest, res: Response) => {
  try {
    const progress = await importCleanupService.getImportProgress(getScopeContext(req), String(req.params.importId));
    res.json({ success: true, progress });
  } catch (err: any) {
    handleIngestionError(res, err, 'Failed to load import progress.', 404);
  }
});

ingestionRouter.post('/:importId/recover', authenticateToken, withIngestionTenant('imports:apply'), async (req: AuthRequest, res: Response) => {
  try {
    const importRecord = await importCleanupService.recoverSingleImport(getScopeContext(req), String(req.params.importId));
    res.json({ success: true, importRecord });
  } catch (err: any) {
    handleIngestionError(res, err, 'Failed to recover stuck import.');
  }
});

ingestionRouter.patch(
  '/:importId/flags',
  authenticateToken,
  withIngestionTenant('org:manage'),
  validateBody(updateFlagsSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const importRecord = await importCleanupService.updateImportFlags(getScopeContext(req), String(req.params.importId), req.body);
      res.json({ success: true, importRecord });
    } catch (err: any) {
      handleIngestionError(res, err, 'Failed to update import protection/test flags.');
    }
  }
);

ingestionRouter.delete('/:importId', authenticateToken, withIngestionTenant('imports:apply'), async (req: AuthRequest, res: Response) => {
  try {
    const confirmed = req.query.confirmed === 'true' || req.body?.confirmed === true;
    const reason = req.body?.reason ? String(req.body.reason) : 'Individual import deletion via Data Import Manager';
    const result = await importCleanupService.executeImportDeletion(getScopeContext(req), {
      importIds: [String(req.params.importId)],
      mode: 'SELECTED',
      confirmed,
      reason,
    });
    res.json(result);
  } catch (err: any) {
    handleIngestionError(res, err, 'Failed to delete import.');
  }
});

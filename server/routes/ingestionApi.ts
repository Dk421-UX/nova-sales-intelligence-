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
  getAuthorizedSourceDownload,
  reanalyzeStoredIngestion,
} from '../services/ingestion/orchestrator.ts';
import {
  discoverWorkspaceDatasetRelationships,
  listWorkspaceRelationships,
  updateRelationshipStatus,
} from '../services/ingestion/crossDatasetAnalyzer.ts';
import { DATASET_CATEGORIES, DatasetCategory } from '../services/ingestion/types.ts';
import { MAX_INGESTION_FILE_BYTES } from '../services/storage/objectStorage.ts';
import { PermissionKey, TenantDomainError } from '../services/tenant/types.ts';

const LOCAL_DEV_ORG_ID = '00000000-0000-4000-8000-000000000001';
const LOCAL_DEV_USER_ID = '00000000-0000-4000-8000-000000000002';
const LOCAL_DEV_MEMBERSHIP_ID = '00000000-0000-4000-8000-000000000003';

const ingestionUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_INGESTION_FILE_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (/\.(xlsx|xls|csv)$/i.test(file.originalname)) {
      return cb(null, true);
    }
    return cb(new Error('Unsupported file extension. Allowed formats: .xlsx, .xls, .csv'));
  },
});

function withIngestionTenant(permission: PermissionKey = 'imports:apply') {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (isPostgresEnabled()) {
      return resolveTenantContext(req, res, () => requirePermission(permission)(req, res, next));
    }
    return requireRole(['ADMIN', 'CRM_STAFF'])(req, res, next);
  };
}

function getScopeContext(req: AuthRequest): ScopeContext {
  if (req.tenantContext) {
    return req.tenantContext;
  }
  return Object.freeze({
    organizationId: LOCAL_DEV_ORG_ID,
    userId: LOCAL_DEV_USER_ID,
    membershipId: LOCAL_DEV_MEMBERSHIP_ID,
    roleKeys: Object.freeze([req.user?.role || 'ADMIN']),
    permissions: Object.freeze(['imports:apply', 'projects:read', 'properties:read'] as PermissionKey[]),
    membershipVersion: 1,
    requestId: 'local-sqlite-ingestion',
    source: 'staff' as const,
  });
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
}).strict();

export const ingestionRouter = Router();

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
    const limit = req.query.limit ? Number(req.query.limit) : 30;
    const offset = req.query.offset ? Number(req.query.offset) : 0;
    const imports = await ingestionRepository.listImportHistory(getScopeContext(req), limit, offset);
    res.json({ success: true, imports });
  } catch (err: any) {
    handleIngestionError(res, err, 'Failed to load import history.', 500);
  }
});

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

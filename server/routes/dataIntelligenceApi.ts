import { Response, Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { dataIntelligenceRepository } from '../repositories/dataIntelligenceRepository.ts';
import { MAX_INGESTION_FILE_BYTES } from '../services/storage/objectStorage.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { withSaasTenant } from './saasApi.ts';

function handleDiError(res: Response, err: unknown, fallback = 'Data intelligence request failed.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  const msg = err instanceof Error ? err.message : fallback;
  const status = /invalid|unsupported|empty|exceeds|rejected/i.test(msg) ? 400 : 500;
  return res.status(status).json({ error: msg || fallback });
}

const workbookUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_INGESTION_FILE_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (/\.(xlsx|xls|csv)$/i.test(file.originalname)) return cb(null, true);
    return cb(new Error('Unsupported file extension. Only .xlsx, .xls, and .csv are permitted.'));
  },
});

const createSourceSchema = z.object({
  name: z.string().trim().min(2).max(140),
  sourceType: z.enum(['FILE_UPLOAD', 'SPREADSHEET', 'CSV', 'API_FUTURE', 'DATABASE_FUTURE', 'CLOUD_STORAGE_FUTURE']).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  retentionDays: z.number().int().min(30).max(3650).optional(),
  dataClassification: z.enum(['PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'RESTRICTED', 'PERSONAL_DATA']).optional(),
}).strict();

const createCustomSchema = z.object({
  entityKey: z.string().trim().min(2).max(80),
  displayName: z.string().trim().min(2).max(120),
  industryProfile: z.string().trim().min(2).max(60).optional(),
  fields: z.array(
    z.object({
      key: z.string().trim().min(1).max(80),
      label: z.string().trim().min(1).max(120),
      dataType: z.string().trim().min(2).max(40),
      required: z.boolean().optional(),
      sensitivity: z.enum(['PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'PERSONAL_DATA']).optional(),
      description: z.string().trim().max(300).optional(),
    }).strict()
  ).min(1).max(80),
}).strict();

const reviewDriftSchema = z.object({
  reviewStatus: z.enum(['ACKNOWLEDGED', 'ACCEPTED', 'REJECTED']),
}).strict();

export const dataIntelligenceRouter = Router();

dataIntelligenceRouter.get('/observability', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const summary = await dataIntelligenceRepository.getObservabilitySummary(req.tenantContext!);
    res.json({ success: true, summary });
  } catch (err) {
    handleDiError(res, err, 'Failed to load data observability summary.');
  }
});

dataIntelligenceRouter.get('/sources', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const sources = await dataIntelligenceRepository.listSources(req.tenantContext!);
    res.json({ success: true, sources });
  } catch (err) {
    handleDiError(res, err, 'Failed to list registered data sources.');
  }
});

dataIntelligenceRouter.post('/sources', authenticateToken, withSaasTenant('imports:apply'), validateBody(createSourceSchema), async (req: AuthRequest, res: Response) => {
  try {
    const source = await dataIntelligenceRepository.createSource(req.tenantContext!, req.body);
    res.status(201).json({ success: true, source });
  } catch (err) {
    handleDiError(res, err, 'Failed to register data source.');
  }
});

dataIntelligenceRouter.get('/schemas', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const schemas = await dataIntelligenceRepository.listSchemas(req.tenantContext!);
    res.json({ success: true, ...schemas });
  } catch (err) {
    handleDiError(res, err, 'Failed to load semantic schemas.');
  }
});

dataIntelligenceRouter.post('/schemas', authenticateToken, withSaasTenant('org:manage'), validateBody(createCustomSchema), async (req: AuthRequest, res: Response) => {
  try {
    const schema = await dataIntelligenceRepository.createCustomSchemaVersion(req.tenantContext!, req.body);
    res.status(201).json({ success: true, schema });
  } catch (err) {
    handleDiError(res, err, 'Failed to save custom schema version.');
  }
});

dataIntelligenceRouter.get('/catalog', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const assets = await dataIntelligenceRepository.listCatalogAssets(req.tenantContext!, {
      q: req.query.q ? String(req.query.q) : undefined,
      assetType: req.query.assetType ? String(req.query.assetType) : undefined,
    });
    res.json({ success: true, assets });
  } catch (err) {
    handleDiError(res, err, 'Failed to search data catalog.');
  }
});

dataIntelligenceRouter.get('/drift-events', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const events = await dataIntelligenceRepository.listDriftEvents(
      req.tenantContext!,
      req.query.reviewStatus ? String(req.query.reviewStatus) : undefined
    );
    res.json({ success: true, events });
  } catch (err) {
    handleDiError(res, err, 'Failed to load schema drift events.');
  }
});

dataIntelligenceRouter.patch(
  '/drift-events/:eventId',
  authenticateToken,
  withSaasTenant('imports:apply'),
  validateBody(reviewDriftSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const event = await dataIntelligenceRepository.reviewDriftEvent(
        req.tenantContext!,
        String(req.params.eventId),
        req.body.reviewStatus
      );
      res.json({ success: true, event });
    } catch (err) {
      handleDiError(res, err, 'Failed to update schema drift review status.');
    }
  }
);

dataIntelligenceRouter.post(
  '/analyze-workbook',
  rateLimit('workbook_inspect', 20, 60_000),
  authenticateToken,
  withSaasTenant('imports:apply'),
  workbookUpload.single('file'),
  async (req: AuthRequest, res: Response) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'Spreadsheet (.xlsx/.xls) or .csv file is required.' });
      }
      const result = await dataIntelligenceRepository.inspectAndCatalogWorkbook(req.tenantContext!, {
        buffer: req.file.buffer,
        fileName: req.file.originalname,
        sourceId: req.body?.sourceId ? String(req.body.sourceId) : null,
        dataClassification: req.body?.dataClassification ? String(req.body.dataClassification) : 'INTERNAL',
      });
      res.status(201).json({ success: true, ...result });
    } catch (err) {
      handleDiError(res, err, 'Workbook intelligence analysis failed.');
    }
  }
);


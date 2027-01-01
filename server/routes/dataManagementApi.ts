import { Response, Router } from 'express';
import { z } from 'zod';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { withSaasTenant } from './saasApi.ts';
import {
  DataManagementCategory,
  dataManagementService,
  DataOperationType,
} from '../services/dataManagement/dataManagementService.ts';
import { TenantDomainError } from '../services/tenant/types.ts';

const categoryEnum = z.enum([
  'customers',
  'customer_documents',
  'campaigns_updates',
  'templates',
  'notification_history',
  'communication_history',
  'activity_history',
  'search_ai_history',
  'import_history',
  'temporary_records',
  'properties',
]);

const operationTypeEnum = z.enum([
  'DELETE_ONE',
  'DELETE_SELECTED',
  'CLEAR_SECTION',
  'CLEAR_FILTERED',
  'CLEAR_ALL_ELIGIBLE',
  'ARCHIVE',
  'RESTORE',
  'PERMANENT_DELETE',
  'PURGE_EXPIRED_TRASH',
  'STORAGE_RECONCILE',
]);

const retentionPatchSchema = z
  .object({
    recoveryWindowDays: z.number().int().min(1).max(365).optional(),
    notificationHistoryDays: z.number().int().min(7).max(3650).optional(),
    communicationHistoryDays: z.number().int().min(7).max(3650).optional(),
    temporaryRecordsDays: z.number().int().min(1).max(365).optional(),
    protectFinancialRecords: z.boolean().optional(),
    protectAuditLogs: z.boolean().optional(),
  })
  .strict();

const operationSchema = z
  .object({
    category: categoryEnum,
    operationType: operationTypeEnum,
    ids: z.array(z.string().trim().min(1).max(160)).max(2000).optional(),
    search: z.string().trim().max(160).optional(),
    statusFilter: z.string().trim().max(40).optional(),
    olderThanDays: z.number().int().min(1).max(3650).optional(),
    reason: z.string().trim().max(400).optional(),
    confirmPermanent: z.boolean().optional(),
    confirmationPhrase: z.string().trim().max(120).optional(),
    idempotencyKey: z.string().trim().max(120).optional(),
    asyncIfLarge: z.boolean().optional(),
  })
  .strict();

function handleError(res: Response, err: unknown, fallback: string) {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  console.error('[DataManagement API Error]', err instanceof Error ? err.message : 'unknown error');
  return res.status(500).json({ error: fallback });
}

export const dataManagementRouter = Router();

dataManagementRouter.get(
  '/overview',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const overview = await dataManagementService.getOverview(req.tenantContext!);
      res.json({ success: true, ...overview });
    } catch (err) {
      handleError(res, err, 'Failed to load data management overview.');
    }
  }
);

dataManagementRouter.get(
  '/retention-policy',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const policy = await dataManagementService.getRetentionPolicy(req.tenantContext!);
      res.json({ success: true, policy });
    } catch (err) {
      handleError(res, err, 'Failed to load retention policy.');
    }
  }
);

dataManagementRouter.put(
  '/retention-policy',
  authenticateToken,
  withSaasTenant('org:manage'),
  rateLimit('data_mgmt_retention', 30, 15 * 60_000, { keyStrategy: 'user_or_tenant' }),
  validateBody(retentionPatchSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const policy = await dataManagementService.updateRetentionPolicy(req.tenantContext!, req.body);
      res.json({ success: true, policy });
    } catch (err) {
      handleError(res, err, 'Failed to update retention policy.');
    }
  }
);

dataManagementRouter.get(
  '/categories/:category/records',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const parsedCat = categoryEnum.safeParse(req.params.category);
      if (!parsedCat.success) {
        return res.status(400).json({ error: 'Invalid data category.', code: 'INVALID_DATA_CATEGORY' });
      }
      const result = await dataManagementService.listCategoryRecords(
        req.tenantContext!,
        parsedCat.data as DataManagementCategory,
        {
          search: typeof req.query.search === 'string' ? req.query.search : undefined,
          status: typeof req.query.status === 'string' ? req.query.status : undefined,
          includeDeleted: req.query.includeDeleted === 'true',
          limit: req.query.limit ? Number(req.query.limit) : 50,
          offset: req.query.offset ? Number(req.query.offset) : 0,
        }
      );
      res.json({ success: true, ...result });
    } catch (err) {
      handleError(res, err, 'Failed to load records for this category.');
    }
  }
);

dataManagementRouter.get(
  '/categories/:category/export.csv',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const parsedCat = categoryEnum.safeParse(req.params.category);
      if (!parsedCat.success) {
        return res.status(400).json({ error: 'Invalid data category.', code: 'INVALID_DATA_CATEGORY' });
      }
      const idsRaw = typeof req.query.ids === 'string' ? req.query.ids.split(',').map(s => s.trim()).filter(Boolean) : undefined;
      const exported = await dataManagementService.exportCategoryRecords(
        req.tenantContext!,
        parsedCat.data as DataManagementCategory,
        {
          ids: idsRaw,
          search: typeof req.query.search === 'string' ? req.query.search : undefined,
          includeDeleted: req.query.includeDeleted !== 'false',
        }
      );
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${exported.filename}"`);
      res.setHeader('Cache-Control', 'no-store');
      res.send(exported.csv);
    } catch (err) {
      handleError(res, err, 'Failed to export records.');
    }
  }
);

dataManagementRouter.get(
  '/trash',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const trash = await dataManagementService.listTrashItems(req.tenantContext!, {
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        limit: req.query.limit ? Number(req.query.limit) : 100,
      });
      res.json({ success: true, ...trash });
    } catch (err) {
      handleError(res, err, 'Failed to load recently deleted items.');
    }
  }
);

dataManagementRouter.post(
  '/preview',
  authenticateToken,
  withSaasTenant('projects:write'),
  validateBody(operationSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const preview = await dataManagementService.previewOperation(req.tenantContext!, {
        ...req.body,
        category: req.body.category as DataManagementCategory,
        operationType: req.body.operationType as DataOperationType,
      });
      res.json({ success: true, preview });
    } catch (err) {
      handleError(res, err, 'Failed to preview data operation impact.');
    }
  }
);

dataManagementRouter.post(
  '/execute',
  authenticateToken,
  withSaasTenant('projects:write'),
  rateLimit('data_mgmt_execute', 60, 15 * 60_000, { keyStrategy: 'user_or_tenant' }),
  validateBody(operationSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const headerIdem = typeof req.headers['x-idempotency-key'] === 'string' ? req.headers['x-idempotency-key'] : undefined;
      const result = await dataManagementService.executeOperation(req.tenantContext!, {
        ...req.body,
        category: req.body.category as DataManagementCategory,
        operationType: req.body.operationType as DataOperationType,
        idempotencyKey: req.body.idempotencyKey || headerIdem,
      });
      res.json({ success: true, ...result });
    } catch (err) {
      handleError(res, err, 'Failed to execute data management operation.');
    }
  }
);

dataManagementRouter.get(
  '/jobs',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const jobs = await dataManagementService.listJobs(
        req.tenantContext!,
        req.query.limit ? Number(req.query.limit) : 30
      );
      res.json({ success: true, jobs });
    } catch (err) {
      handleError(res, err, 'Failed to load data management jobs.');
    }
  }
);

dataManagementRouter.get(
  '/jobs/:jobId',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const job = await dataManagementService.getJobById(req.tenantContext!, String(req.params.jobId));
      if (!job) {
        return res.status(404).json({ error: 'Data management job not found.', code: 'JOB_NOT_FOUND' });
      }
      res.json({ success: true, job });
    } catch (err) {
      handleError(res, err, 'Failed to load data management job status.');
    }
  }
);

dataManagementRouter.get(
  '/audit-logs',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const logs = await dataManagementService.listDeletionAuditLogs(
        req.tenantContext!,
        req.query.limit ? Number(req.query.limit) : 50
      );
      res.json({ success: true, logs });
    } catch (err) {
      handleError(res, err, 'Failed to load deletion history.');
    }
  }
);

dataManagementRouter.get(
  '/storage/reconcile',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const report = await dataManagementService.reconcileStorage(req.tenantContext!, {
        removeVerifiedOrphans: false,
      });
      res.json({ success: true, report });
    } catch (err) {
      handleError(res, err, 'Failed to inspect object storage consistency.');
    }
  }
);

dataManagementRouter.post(
  '/storage/reconcile',
  authenticateToken,
  withSaasTenant('org:manage'),
  rateLimit('data_mgmt_storage_reconcile', 20, 15 * 60_000, { keyStrategy: 'user_or_tenant' }),
  validateBody(z.object({ removeVerifiedOrphans: z.boolean().optional() }).strict()),
  async (req: AuthRequest, res: Response) => {
    try {
      const report = await dataManagementService.reconcileStorage(req.tenantContext!, {
        removeVerifiedOrphans: Boolean(req.body.removeVerifiedOrphans),
      });
      res.json({ success: true, report });
    } catch (err) {
      handleError(res, err, 'Failed to reconcile object storage.');
    }
  }
);

dataManagementRouter.post(
  '/storage/retry-cleanup',
  authenticateToken,
  withSaasTenant('org:manage'),
  rateLimit('data_mgmt_storage_retry', 20, 15 * 60_000, { keyStrategy: 'user_or_tenant' }),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await dataManagementService.retryStorageCleanupQueue(req.tenantContext!);
      res.json({ success: true, ...result });
    } catch (err) {
      handleError(res, err, 'Failed to retry pending storage cleanups.');
    }
  }
);

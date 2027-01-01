/**
 * VIYAAN CONNECT — Universal Communication Center API (`/api/crm/comm-center/*`)
 * Unified endpoints for Individual & Bulk Relationship URL Distribution across
 * WhatsApp Messenger (manual assisted), WhatsApp Cloud API, SMS, and Email.
 */
import express, { Response } from 'express';
import { z } from 'zod';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { communicationOrchestrator } from '../services/communications/communicationOrchestrator.ts';
import { resolveWhatsAppProviderStatus } from '../services/communications/providers/whatsappProviders.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { withSaasTenant } from './saasApi.ts';

function handleCommCenterError(res: Response, err: unknown, fallback = 'Communication Center operation failed.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  console.error('[Comm Center API Error]', { message: err instanceof Error ? err.message : 'unknown error' });
  return res.status(500).json({ error: fallback });
}

const channelEnum = z.enum(['WHATSAPP_MESSENGER', 'WHATSAPP_CLOUD_API', 'SMS', 'EMAIL']);
const modeEnum = z.enum(['MANUAL_ASSISTED', 'AUTOMATED_PROVIDER']);
const purposeEnum = z.enum(['RELATIONSHIP_URL_SHARE', 'PROJECT_UPDATE', 'FOLLOWUP', 'GENERAL', 'CAMPAIGN']);

const previewSchema = z.object({
  channel: channelEnum,
  deliveryMode: modeEnum.optional(),
  purpose: purposeEnum.optional(),
  subjectTemplate: z.string().trim().max(200).nullable().optional(),
  bodyTemplate: z.string().trim().min(2).max(4000),
  templateId: z.string().trim().max(160).nullable().optional(),
  customerIds: z.array(z.string().trim().min(1).max(160)).max(10000).optional(),
  excludeCustomerIds: z.array(z.string().trim().min(1).max(160)).max(2000).optional(),
  segmentId: z.string().trim().max(160).nullable().optional(),
  audienceRule: z.string().trim().max(80).nullable().optional(),
  targetProjectId: z.string().trim().max(160).nullable().optional(),
  targetBookingId: z.string().trim().max(160).nullable().optional(),
  targetLocation: z.string().trim().max(160).nullable().optional(),
  requirePublicUrl: z.boolean().optional(),
  previewLimit: z.number().int().min(5).max(500).optional(),
}).strict();

const createBatchSchema = previewSchema.extend({
  name: z.string().trim().min(2).max(180),
  batchSize: z.number().int().min(25).max(250).optional(),
  concurrency: z.number().int().min(1).max(10).optional(),
}).strict();

const addSuppressionSchema = z.object({
  channelType: z.enum(['WHATSAPP_OFFICIAL', 'EMAIL_SMTP', 'SMS_DLT']),
  contact: z.string().trim().min(3).max(200),
  customerId: z.string().trim().max(160).nullable().optional(),
  reason: z.string().trim().min(2).max(120),
  notes: z.string().trim().max(400).nullable().optional(),
}).strict();

const dispatchSchema = z.object({
  confirmed: z.boolean(),
  resumeOnly: z.boolean().optional(),
}).strict();

const manualActionSchema = z.object({
  action: z.enum(['OPEN_COMPOSER', 'CONFIRM_SENT', 'SKIP', 'CANCEL']),
}).strict();

export const communicationCenterRouter = express.Router();

communicationCenterRouter.post(
  '/preview',
  authenticateToken,
  withSaasTenant('org:read'),
  rateLimit('comm-center-preview', 60, 60_000),
  validateBody(previewSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const preview = await communicationOrchestrator.validateAndPreviewDistribution(req.tenantContext!, req.body);
      res.json({ success: true, preview });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to validate recipients and preview messages.');
    }
  }
);

communicationCenterRouter.get(
  '/batches',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const limit = req.query.limit ? Number(req.query.limit) : 30;
      const batches = await communicationOrchestrator.listBatches(req.tenantContext!, limit);
      res.json({ success: true, batches });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to load communication batches.');
    }
  }
);

communicationCenterRouter.post(
  '/batches',
  authenticateToken,
  withSaasTenant('projects:write'),
  rateLimit('comm-center-create', 30, 60_000),
  validateBody(createBatchSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await communicationOrchestrator.createDistributionBatch(req.tenantContext!, req.body);
      res.status(201).json({ success: true, ...result });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to create communication batch.');
    }
  }
);

communicationCenterRouter.get(
  '/whatsapp/provider-status',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const providerStatus = await resolveWhatsAppProviderStatus(req.tenantContext!);
      res.json({ success: true, providerStatus });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to resolve WhatsApp provider status.');
    }
  }
);

communicationCenterRouter.get(
  '/suppressions',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const channelType = typeof req.query.channelType === 'string' ? req.query.channelType : undefined;
      const suppressions = await communicationOrchestrator.listSuppressions(req.tenantContext!, channelType);
      res.json({ success: true, suppressions });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to load suppression list.');
    }
  }
);

communicationCenterRouter.post(
  '/suppressions',
  authenticateToken,
  withSaasTenant('properties:write'),
  validateBody(addSuppressionSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const suppression = await communicationOrchestrator.addSuppression(req.tenantContext!, req.body);
      res.status(201).json({ success: true, suppression });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to add recipient to suppression list.');
    }
  }
);

communicationCenterRouter.delete(
  '/suppressions/:suppressionId',
  authenticateToken,
  withSaasTenant('properties:write'),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await communicationOrchestrator.removeSuppression(
        req.tenantContext!,
        String(req.params.suppressionId)
      );
      res.json({ success: true, ...result });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to remove suppression record.');
    }
  }
);

communicationCenterRouter.get(
  '/batches/:batchId',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const detail = await communicationOrchestrator.getBatchDetail(req.tenantContext!, String(req.params.batchId), {
        limit: req.query.limit ? Number(req.query.limit) : 250,
        offset: req.query.offset ? Number(req.query.offset) : 0,
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
      });
      if (!detail) return res.status(404).json({ error: 'Communication batch not found.' });
      res.json({ success: true, ...detail });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to load communication batch details.');
    }
  }
);

communicationCenterRouter.post(
  '/batches/:batchId/retry-failed',
  authenticateToken,
  withSaasTenant('projects:write'),
  rateLimit('comm-center-retry', 15, 60_000),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await communicationOrchestrator.retryFailedBatchItems(
        req.tenantContext!,
        String(req.params.batchId)
      );
      res.json({ success: true, ...result });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to retry failed recipients.');
    }
  }
);

communicationCenterRouter.get(
  '/batches/:batchId/export.csv',
  authenticateToken,
  withSaasTenant('org:read'),
  rateLimit('comm-center-export', 20, 60_000),
  async (req: AuthRequest, res: Response) => {
    try {
      const exported = await communicationOrchestrator.exportBatchAsSafeCsv(
        req.tenantContext!,
        String(req.params.batchId)
      );
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${exported.filename}"`);
      res.setHeader('Cache-Control', 'no-store, private');
      res.send(exported.csv);
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to export communication batch CSV.');
    }
  }
);

communicationCenterRouter.post(
  '/batches/:batchId/dispatch',
  authenticateToken,
  withSaasTenant('projects:write'),
  rateLimit('comm-center-dispatch', 20, 60_000),
  validateBody(dispatchSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await communicationOrchestrator.dispatchAutomatedBatch(
        req.tenantContext!,
        String(req.params.batchId),
        req.body
      );
      res.json({ success: true, ...result });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to dispatch automated communication batch.');
    }
  }
);

communicationCenterRouter.post(
  '/batches/:batchId/pause',
  authenticateToken,
  withSaasTenant('projects:write'),
  async (req: AuthRequest, res: Response) => {
    try {
      const batch = await communicationOrchestrator.pauseBatch(req.tenantContext!, String(req.params.batchId));
      res.json({ success: true, batch });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to pause communication batch.');
    }
  }
);

communicationCenterRouter.post(
  '/batches/:batchId/resume',
  authenticateToken,
  withSaasTenant('projects:write'),
  async (req: AuthRequest, res: Response) => {
    try {
      const batch = await communicationOrchestrator.resumeBatch(req.tenantContext!, String(req.params.batchId));
      res.json({ success: true, batch });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to resume communication batch.');
    }
  }
);

communicationCenterRouter.post(
  '/batches/:batchId/cancel',
  authenticateToken,
  withSaasTenant('projects:write'),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await communicationOrchestrator.cancelBatch(req.tenantContext!, String(req.params.batchId));
      res.json({ success: true, ...result });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to cancel communication batch.');
    }
  }
);

communicationCenterRouter.post(
  '/items/:itemId/manual-action',
  authenticateToken,
  withSaasTenant('properties:write'),
  validateBody(manualActionSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const item = await communicationOrchestrator.recordManualItemAction(
        req.tenantContext!,
        String(req.params.itemId),
        req.body.action
      );
      res.json({ success: true, item });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to record manual communication state.');
    }
  }
);

communicationCenterRouter.get(
  '/customers/:customerId/history',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const history = await communicationOrchestrator.getCustomerCommunicationHistory(
        req.tenantContext!,
        String(req.params.customerId)
      );
      res.json({ success: true, history });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to load customer communication history.');
    }
  }
);

communicationCenterRouter.post(
  '/customers/:customerId/url-copied',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const resData = await communicationOrchestrator.logRelationshipUrlCopied(
        req.tenantContext!,
        String(req.params.customerId)
      );
      res.json({ success: true, ...resData });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to record URL copy event.');
    }
  }
);

/**
 * VIYAAN CONNECT — Universal Business Update Publishing API (`/api/crm/updates/*`)
 */
import express, { Response } from 'express';
import { z } from 'zod';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { businessUpdateService } from '../services/connect/businessUpdateService.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { withSaasTenant } from './saasApi.ts';

function handleUpdateError(res: Response, err: unknown, fallback = 'Business update request failed.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  console.error('[Business Updates API Error]', { message: err instanceof Error ? err.message : 'unknown error' });
  return res.status(500).json({ error: fallback });
}

const categoryEnum = z.enum([
  'PROJECT_UPDATE',
  'BOOKING_UPDATE',
  'ANNOUNCEMENT',
  'APPOINTMENT_REMINDER',
  'CUSTOMER_UPDATE',
  'DOCUMENT_SHARED',
  'COMPANY_NEWS',
  'PROMOTIONAL_APPROVED',
]);

const audienceEnum = z.enum([
  'INDIVIDUAL',
  'ALL_ELIGIBLE',
  'SELECTED_CUSTOMERS',
  'SEGMENT',
  'RECENTLY_ACTIVE',
  'INACTIVE',
  'EXISTING_BUYERS',
  'REPEAT_BUYERS',
  'ACTIVE_BOOKINGS',
  'PROJECT_INTEREST',
  'LOCATION',
  'OVERDUE_FOLLOWUPS',
  'UPCOMING_APPOINTMENTS',
  'PUSH_SUBSCRIBED',
  'RETENTION_RISK',
]);

const channelEnum = z.enum(['PERSONAL_SPACE', 'WEB_PUSH', 'WHATSAPP', 'EMAIL', 'SMS', 'TELEGRAM']);
const routingModeEnum = z.enum(['EXPLICIT', 'AUTO_LOWEST_COST']);

const createUpdateSchema = z.object({
  title: z.string().trim().min(2).max(200),
  message: z.string().trim().min(2).max(4000),
  category: categoryEnum.optional(),
  imageUrl: z.string().trim().max(500).nullable().optional(),
  attachmentUrl: z.string().trim().max(500).nullable().optional(),
  attachmentName: z.string().trim().max(180).nullable().optional(),
  audienceRule: audienceEnum.optional(),
  targetCustomerId: z.string().trim().max(160).nullable().optional(),
  targetCustomerIds: z.array(z.string().trim().min(1).max(160)).max(2000).optional(),
  targetSegmentId: z.string().trim().max(160).nullable().optional(),
  targetProjectId: z.string().trim().max(160).nullable().optional(),
  targetLocation: z.string().trim().max(160).nullable().optional(),
  routingMode: routingModeEnum.optional(),
  destinationUrl: z.string().trim().max(500).nullable().optional(),
  channels: z.array(channelEnum).min(1).max(6).optional(),
  templateId: z.string().trim().max(160).nullable().optional(),
  status: z.enum(['DRAFT', 'REVIEW', 'SCHEDULED']).optional(),
  scheduledAt: z.string().trim().max(64).nullable().optional(),
  expiresAt: z.string().trim().max(64).nullable().optional(),
}).strict();

const previewSchema = z.object({
  title: z.string().trim().min(1).max(200),
  message: z.string().trim().min(1).max(4000),
  category: categoryEnum.optional(),
  audienceRule: audienceEnum,
  targetCustomerId: z.string().trim().max(160).nullable().optional(),
  targetCustomerIds: z.array(z.string().trim().min(1).max(160)).max(2000).optional(),
  targetSegmentId: z.string().trim().max(160).nullable().optional(),
  targetProjectId: z.string().trim().max(160).nullable().optional(),
  targetLocation: z.string().trim().max(160).nullable().optional(),
  routingMode: routingModeEnum.optional(),
  destinationUrl: z.string().trim().max(500).nullable().optional(),
  channels: z.array(channelEnum).optional(),
}).strict();

const testSendSchema = z.object({
  channel: z.enum(['WEB_PUSH', 'WHATSAPP', 'EMAIL', 'SMS', 'TELEGRAM']),
  recipients: z.array(z.string().trim().min(3).max(320)).min(1).max(3),
  title: z.string().trim().min(2).max(200),
  message: z.string().trim().min(2).max(4000),
  templateId: z.string().trim().max(160).nullable().optional(),
  destinationUrl: z.string().trim().max(500).nullable().optional(),
}).strict();

export const businessUpdateRouter = express.Router();

businessUpdateRouter.get('/', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const updates = await businessUpdateService.listUpdates(req.tenantContext!, {
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ success: true, updates });
  } catch (err) {
    handleUpdateError(res, err, 'Failed to load published updates.');
  }
});

businessUpdateRouter.post('/preview', authenticateToken, withSaasTenant('org:read'), validateBody(previewSchema), async (req: AuthRequest, res: Response) => {
  try {
    const preview = await businessUpdateService.previewAudienceAndContent(req.tenantContext!, req.body);
    res.json({ success: true, preview });
  } catch (err) {
    handleUpdateError(res, err, 'Failed to preview update audience and personalization.');
  }
});

businessUpdateRouter.post('/', authenticateToken, withSaasTenant('projects:write'), rateLimit('business-updates-create', 40, 60_000), validateBody(createUpdateSchema), async (req: AuthRequest, res: Response) => {
  try {
    const update = await businessUpdateService.createUpdate(req.tenantContext!, req.body);
    res.status(201).json({ success: true, update });
  } catch (err) {
    handleUpdateError(res, err, 'Failed to create business update.');
  }
});

businessUpdateRouter.get('/:updateId', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const detail = await businessUpdateService.getUpdateWithDeliveries(req.tenantContext!, String(req.params.updateId));
    if (!detail) return res.status(404).json({ error: 'Business update not found.' });
    res.json({ success: true, ...detail });
  } catch (err) {
    handleUpdateError(res, err, 'Failed to load business update details.');
  }
});

businessUpdateRouter.patch('/:updateId', authenticateToken, withSaasTenant('projects:write'), validateBody(createUpdateSchema.partial()), async (req: AuthRequest, res: Response) => {
  try {
    const update = await businessUpdateService.editDraftUpdate(req.tenantContext!, String(req.params.updateId), req.body);
    res.json({ success: true, update });
  } catch (err) {
    handleUpdateError(res, err, 'Failed to update draft.');
  }
});

businessUpdateRouter.post('/:updateId/publish', authenticateToken, withSaasTenant('projects:write'), rateLimit('business-updates-publish', 20, 60_000), async (req: AuthRequest, res: Response) => {
  try {
    // H1: Return HTTP 202 Accepted promptly; DurableCommunicationWorker materializes recipients in bounded chunks.
    const result = await businessUpdateService.enqueueAsyncPublish(req.tenantContext!, String(req.params.updateId));
    res.status(202).json({ success: true, ...result });
  } catch (err) {
    handleUpdateError(res, err, 'Failed to enqueue campaign for publishing.');
  }
});

businessUpdateRouter.post('/test-send', authenticateToken, withSaasTenant('projects:write'), rateLimit('business-updates-test', 15, 60_000), validateBody(testSendSchema), async (req: AuthRequest, res: Response) => {
  try {
    const result = await businessUpdateService.sendTestCampaign(req.tenantContext!, req.body);
    res.json({ success: true, ...result });
  } catch (err) {
    handleUpdateError(res, err, 'Failed to send test campaign.');
  }
});

businessUpdateRouter.post('/:updateId/pause', authenticateToken, withSaasTenant('projects:write'), async (req: AuthRequest, res: Response) => {
  try {
    const result = await businessUpdateService.pauseUpdate(req.tenantContext!, String(req.params.updateId));
    res.json({ success: true, ...result });
  } catch (err) {
    handleUpdateError(res, err, 'Failed to pause campaign.');
  }
});

businessUpdateRouter.post('/:updateId/resume', authenticateToken, withSaasTenant('projects:write'), async (req: AuthRequest, res: Response) => {
  try {
    const result = await businessUpdateService.resumeUpdate(req.tenantContext!, String(req.params.updateId));
    res.json({ success: true, ...result });
  } catch (err) {
    handleUpdateError(res, err, 'Failed to resume campaign.');
  }
});

businessUpdateRouter.get('/:updateId/analytics', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const analytics = await businessUpdateService.getCampaignAnalytics(req.tenantContext!, String(req.params.updateId));
    res.json({ success: true, analytics });
  } catch (err) {
    handleUpdateError(res, err, 'Failed to load campaign analytics.');
  }
});

businessUpdateRouter.post('/:updateId/cancel-pending', authenticateToken, withSaasTenant('projects:write'), async (req: AuthRequest, res: Response) => {
  try {
    const result = await businessUpdateService.cancelPendingDeliveries(req.tenantContext!, String(req.params.updateId));
    res.json({ success: true, ...result });
  } catch (err) {
    handleUpdateError(res, err, 'Failed to cancel pending update deliveries.');
  }
});

businessUpdateRouter.post('/:updateId/archive', authenticateToken, withSaasTenant('projects:write'), async (req: AuthRequest, res: Response) => {
  try {
    const update = await businessUpdateService.archiveUpdate(req.tenantContext!, String(req.params.updateId));
    res.json({ success: true, update });
  } catch (err) {
    handleUpdateError(res, err, 'Failed to archive business update.');
  }
});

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
  'PROJECT_INTEREST',
  'ACTIVE_BOOKINGS',
  'EXISTING_BUYERS',
  'REPEAT_BUYERS',
  'LOCATION',
  'UPCOMING_APPOINTMENTS',
  'PUSH_SUBSCRIBED',
  'OVERDUE_FOLLOWUPS',
]);

const channelEnum = z.enum(['PERSONAL_SPACE', 'WEB_PUSH', 'WHATSAPP', 'EMAIL', 'SMS']);

const createUpdateSchema = z.object({
  title: z.string().trim().min(2).max(200),
  message: z.string().trim().min(2).max(4000),
  category: categoryEnum.optional(),
  imageUrl: z.string().trim().max(500).nullable().optional(),
  attachmentUrl: z.string().trim().max(500).nullable().optional(),
  attachmentName: z.string().trim().max(180).nullable().optional(),
  audienceRule: audienceEnum.optional(),
  targetCustomerId: z.string().trim().max(160).nullable().optional(),
  targetProjectId: z.string().trim().max(160).nullable().optional(),
  targetLocation: z.string().trim().max(160).nullable().optional(),
  channels: z.array(channelEnum).min(1).max(5).optional(),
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
  targetProjectId: z.string().trim().max(160).nullable().optional(),
  targetLocation: z.string().trim().max(160).nullable().optional(),
  channels: z.array(channelEnum).optional(),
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
    const result = await businessUpdateService.publishUpdate(req.tenantContext!, String(req.params.updateId));
    res.json({ success: true, ...result });
  } catch (err) {
    handleUpdateError(res, err, 'Failed to publish business update.');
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

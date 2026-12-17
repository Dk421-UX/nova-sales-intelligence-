/**
 * Phase 6 — Unified Staff Notification Center API (`/api/v1/notifications/*`)
 */
import express, { Response } from 'express';
import { z } from 'zod';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { validateBody } from '../middleware/security.ts';
import { notificationIntelligenceService } from '../services/notifications/notificationIntelligenceService.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { withSaasTenant } from './saasApi.ts';

function handleNotifError(res: Response, err: unknown, fallback = 'Notification request failed.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: { code: err.code, message: err.message } });
  }
  return res.status(500).json({ error: { code: 'NOTIFICATION_ERROR', message: fallback } });
}

const emitSchema = z.object({
  audienceType: z.enum(['CUSTOMER', 'STAFF']),
  customerId: z.string().trim().max(160).nullable().optional(),
  userId: z.string().trim().max(160).nullable().optional(),
  eventType: z.string().trim().min(2).max(80),
  priority: z.enum(['CRITICAL', 'IMPORTANT', 'RELEVANT', 'INFORMATIONAL']).optional(),
  title: z.string().trim().min(2).max(180),
  body: z.string().trim().min(2).max(1000),
  deepLink: z.string().trim().max(300).nullable().optional(),
  groupKey: z.string().trim().max(120).nullable().optional(),
  dedupeKey: z.string().trim().max(160).nullable().optional(),
}).strict();

export const notificationRouter = express.Router();

notificationRouter.get('/', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const data = await notificationIntelligenceService.listStaffNotifications(req.tenantContext!, {
      unreadOnly: req.query.unreadOnly === 'true',
      priority: typeof req.query.priority === 'string' ? req.query.priority : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ success: true, ...data });
  } catch (err) {
    handleNotifError(res, err, 'Failed to load staff notifications.');
  }
});

notificationRouter.get('/unread-count', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const data = await notificationIntelligenceService.listStaffNotifications(req.tenantContext!, { unreadOnly: true, limit: 1 });
    res.json({ success: true, unreadCount: data.unreadCount });
  } catch (err) {
    handleNotifError(res, err, 'Failed to load unread notification count.');
  }
});

notificationRouter.post('/:id/read', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const ctx = req.tenantContext!;
    const notification = await notificationIntelligenceService.markRead(ctx.organizationId, 'STAFF', String(req.params.id), {
      userId: 'userId' in ctx ? ctx.userId : undefined,
    });
    res.json({ success: true, notification });
  } catch (err) {
    handleNotifError(res, err, 'Failed to mark notification as read.');
  }
});

notificationRouter.post('/read-all', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const ctx = req.tenantContext!;
    const updatedCount = await notificationIntelligenceService.markAllRead(ctx.organizationId, 'STAFF', {
      userId: 'userId' in ctx ? ctx.userId : undefined,
    });
    res.json({ success: true, updatedCount });
  } catch (err) {
    handleNotifError(res, err, 'Failed to mark notifications as read.');
  }
});

notificationRouter.post('/emit', authenticateToken, withSaasTenant('projects:write'), validateBody(emitSchema), async (req: AuthRequest, res: Response) => {
  try {
    const result = await notificationIntelligenceService.emitNotification(req.tenantContext!, req.body);
    res.status(result.deduplicated ? 200 : 201).json({ success: true, ...result });
  } catch (err) {
    handleNotifError(res, err, 'Failed to emit notification.');
  }
});

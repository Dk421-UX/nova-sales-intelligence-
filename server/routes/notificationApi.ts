/**
 * Unified Staff Notification Center + Real RFC 8291 Web Push Subscription API (`/api/v1/notifications/*`)
 */
import express, { Response } from 'express';
import { z } from 'zod';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { getRuntimeVapidKeys, webPushService } from '../services/communications/webPushService.ts';
import { getFcmRuntimeStatus } from '../services/communications/fcmPushService.ts';
import { notificationIntelligenceService } from '../services/notifications/notificationIntelligenceService.ts';
import { normalizeDeliveryLifecycleState } from '../services/notifications/notificationIntelligenceEngine.ts';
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

const staffPushSubscribeSchema = z.object({
  endpoint: z.string().trim().url().max(1000),
  p256dh: z.string().trim().min(20).max(512),
  authSecret: z.string().trim().min(10).max(256),
  deviceLabel: z.string().trim().max(120).nullable().optional(),
  userAgent: z.string().trim().max(300).nullable().optional(),
}).strict();

const staffPushUnsubscribeSchema = z.object({
  endpoint: z.string().trim().url().max(1000).optional(),
}).strict();

const staffPreferencesSchema = z.object({
  inAppEnabled: z.boolean().optional(),
  pushEnabled: z.boolean().optional(),
  soundEnabled: z.boolean().optional(),
  categories: z.object({
    newCustomer: z.boolean().optional(),
    newInquiry: z.boolean().optional(),
    followup: z.boolean().optional(),
    campaignCompleted: z.boolean().optional(),
    campaignFailed: z.boolean().optional(),
    deliveryFailure: z.boolean().optional(),
    integrationDisconnected: z.boolean().optional(),
    importCompleted: z.boolean().optional(),
    importFailed: z.boolean().optional(),
    systemAlert: z.boolean().optional(),
  }).optional(),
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

// Stage 3 Phase 5 — Tenant-scoped, secret-free customer & per-notification push delivery diagnostics
notificationRouter.get(
  '/customers/:customerId/diagnostics',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const diagnostics = await webPushService.getCustomerPushDiagnostics(
        req.tenantContext!,
        String(req.params.customerId || '').trim()
      );
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, diagnostics });
    } catch (err) {
      handleNotifError(res, err, 'Failed to load customer notification delivery diagnostics.');
    }
  }
);

notificationRouter.get(
  '/:id/diagnostics',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const diagnostics = await webPushService.getNotificationDeliveryDiagnostics(
        req.tenantContext!,
        String(req.params.id || '').trim()
      );
      const deliveryLifecycle = Array.isArray((diagnostics as any)?.outboxDeliveries) && (diagnostics as any).outboxDeliveries.length > 0
        ? (diagnostics as any).outboxDeliveries.map((d: any) => ({
            outboxMessageId: d.id || null,
            provider: d.providerName || null,
            ...normalizeDeliveryLifecycleState({
              outboxStatus: d.status,
              errorCode: d.errorCode,
              attemptCount: d.attemptCount,
              maxAttempts: d.maxAttempts,
            }),
          }))
        : [
            {
              outboxMessageId: null,
              provider: null,
              ...normalizeDeliveryLifecycleState({
                outboxStatus: (diagnostics as any)?.latestDeliveryStatus || null,
                errorCode: (diagnostics as any)?.lastErrorCode || null,
              }),
            },
          ];
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, diagnostics: { ...diagnostics, deliveryLifecycle } });
    } catch (err) {
      handleNotifError(res, err, 'Failed to load notification delivery diagnostics.');
    }
  }
);

notificationRouter.get('/fcm/status', authenticateToken, withSaasTenant('org:read'), async (_req: AuthRequest, res: Response) => {
  try {
    const fcm = getFcmRuntimeStatus();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      fcm,
      serviceWorkerPath: '/sw.js',
    });
  } catch (err) {
    handleNotifError(res, err, 'Failed to load Firebase Cloud Messaging status.');
  }
});

notificationRouter.get('/push/status', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const ctx = req.tenantContext!;
    const userId = 'userId' in ctx && ctx.userId ? ctx.userId : null;
    const vapid = getRuntimeVapidKeys();
    const devices = userId ? await webPushService.listActiveStaffSubscriptions(ctx, userId) : [];
    const preferences = await webPushService.getStaffPreferences(ctx, userId || undefined);
    res.json({
      success: true,
      vapidPublicKey: vapid.publicKey || null,
      vapidConfiguredViaEnv: vapid.configuredViaEnv,
      vapidProductionReady: vapid.productionReady,
      vapidDiagnostic: vapid.diagnosticMessage || null,
      serviceWorkerPath: '/sw.js',
      activeDeviceCount: devices.length,
      devices: devices.map(d => ({
        id: d.id,
        deviceLabel: d.deviceLabel || 'Browser Device',
        status: d.status,
        lastDeliveredAt: d.lastDeliveredAt,
        updatedAt: d.updatedAt,
      })),
      preferences,
    });
  } catch (err) {
    handleNotifError(res, err, 'Failed to load Web Push status.');
  }
});

notificationRouter.post(
  '/push/subscribe',
  authenticateToken,
  withSaasTenant('org:read'),
  rateLimit('staff_push_sub', 30, 60_000, { keyStrategy: 'user_or_tenant' }),
  validateBody(staffPushSubscribeSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const subscription = await webPushService.registerStaffSubscription(req.tenantContext!, {
        endpoint: req.body.endpoint,
        p256dh: req.body.p256dh,
        authSecret: req.body.authSecret,
        deviceLabel: req.body.deviceLabel ?? null,
        userAgent: req.body.userAgent ?? String(req.headers['user-agent'] || '').slice(0, 240),
      });
      res.status(201).json({
        success: true,
        subscription: {
          id: subscription.id,
          deviceLabel: subscription.deviceLabel,
          status: subscription.status,
          updatedAt: subscription.updatedAt,
        },
      });
    } catch (err) {
      handleNotifError(res, err, 'Failed to register browser push subscription.');
    }
  }
);

notificationRouter.post(
  '/push/unsubscribe',
  authenticateToken,
  withSaasTenant('org:read'),
  validateBody(staffPushUnsubscribeSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const removed = await webPushService.unsubscribeStaff(req.tenantContext!, req.body.endpoint);
      res.json({ success: true, removed });
    } catch (err) {
      handleNotifError(res, err, 'Failed to unsubscribe browser push device.');
    }
  }
);

notificationRouter.post(
  '/push/test',
  authenticateToken,
  withSaasTenant('org:read'),
  rateLimit('staff_push_test', 10, 60_000, { keyStrategy: 'user_or_tenant' }),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await notificationIntelligenceService.sendTestPushForStaff(req.tenantContext!);
      res.json({ success: true, ...result });
    } catch (err) {
      handleNotifError(res, err, 'Failed to execute encrypted Web Push test.');
    }
  }
);

notificationRouter.get('/preferences', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const preferences = await webPushService.getStaffPreferences(req.tenantContext!);
    res.json({ success: true, preferences });
  } catch (err) {
    handleNotifError(res, err, 'Failed to load notification preferences.');
  }
});

notificationRouter.put(
  '/preferences',
  authenticateToken,
  withSaasTenant('org:read'),
  validateBody(staffPreferencesSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const preferences = await webPushService.updateStaffPreferences(req.tenantContext!, req.body);
      res.json({ success: true, preferences });
    } catch (err) {
      handleNotifError(res, err, 'Failed to update notification preferences.');
    }
  }
);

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

notificationRouter.delete('/clear', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const clearedCount = await notificationIntelligenceService.clearStaffNotifications(req.tenantContext!);
    res.json({ success: true, clearedCount });
  } catch (err) {
    handleNotifError(res, err, 'Failed to clear notifications.');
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

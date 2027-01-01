/**
 * VIYAAN CONNECT — Universal Business Update Publishing API (`/api/crm/updates/*`)
 */
import crypto from 'crypto';
import express, { Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { businessUpdateService } from '../services/connect/businessUpdateService.ts';
import { updateRecallService } from '../services/connect/updateRecallService.ts';
import { MAX_NOTIFICATION_IMAGE_BYTES, putPublicNotificationImage } from '../services/storage/objectStorage.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { withSaasTenant } from './saasApi.ts';

const notificationImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_NOTIFICATION_IMAGE_BYTES, files: 1 },
});

function resolveCorrelationId(req: AuthRequest): string {
  return (
    req.tenantContext?.requestId ||
    String((req as any).requestId || '') ||
    `pub_${crypto.randomUUID().slice(0, 10)}`
  );
}

function handleUpdateError(
  req: AuthRequest,
  res: Response,
  err: unknown,
  fallback = 'Business update request failed.'
) {
  const correlationId = resolveCorrelationId(req);
  if (err instanceof TenantDomainError) {
    const retryable = err.statusCode === 429 || err.statusCode >= 500;
    return res.status(err.statusCode).json({
      success: false,
      error: err.message,
      code: err.code,
      retryable,
      correlationId,
    });
  }
  const pgCode = typeof (err as any)?.code === 'string' ? String((err as any).code) : null;
  const isTransientPg = pgCode === '40001' || pgCode === '40P01' || pgCode === '57P01' || pgCode === '53300';
  const safeCode = pgCode === '42703' ? 'SCHEMA_MIGRATION_PENDING' : isTransientPg ? 'TRANSIENT_DATABASE_ERROR' : 'UPDATE_PUBLISH_ERROR';
  const safeMessage =
    pgCode === '42703'
      ? 'Database schema update required for bulk campaign metadata; please retry or contact your administrator.'
      : isTransientPg
        ? 'Temporary database contention occurred. Please retry publishing.'
        : fallback;
  console.error('[Business Updates API Error]', {
    correlationId,
    organizationId: req.tenantContext?.organizationId || null,
    pgCode,
    message: err instanceof Error ? err.message : 'unknown error',
  });
  return res.status(isTransientPg ? 503 : 500).json({
    success: false,
    error: safeMessage,
    code: safeCode,
    retryable: true,
    correlationId,
  });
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
  'LONG_TERM_BUYERS',
  'IMPORTANT_RELATIONS',
  'ACTIVE_BOOKINGS',
  'PROJECT_INTEREST',
  'LOCATION',
  'OVERDUE_FOLLOWUPS',
  'FOLLOWUPS_DUE',
  'NO_INTERACTION',
  'UPCOMING_APPOINTMENTS',
  'PUSH_SUBSCRIBED',
  'PUSH_NOT_SUBSCRIBED',
  'RETENTION_RISK',
]);

const channelEnum = z.enum(['PERSONAL_SPACE', 'WEB_PUSH', 'WHATSAPP', 'EMAIL', 'SMS', 'TELEGRAM']);
const routingModeEnum = z.enum(['EXPLICIT', 'AUTO_LOWEST_COST']);

const recallChannelEnum = z.enum(['WEB_PUSH', 'EMAIL', 'WHATSAPP', 'SMS']);
const recallPolicySchema = z.object({
  enabled: z.boolean().default(false),
  stopOn: z.enum(['OPENED', 'VIEWED', 'ACKNOWLEDGED']).optional(),
  channels: z.array(recallChannelEnum).min(1).max(4).optional(),
  steps: z
    .array(
      z.object({
        delayHours: z.number().min(0.01).max(336),
        channels: z.array(recallChannelEnum).min(1).max(4).optional(),
      }).strict()
    )
    .max(3)
    .optional(),
  whatsappTemplateName: z.string().trim().max(120).nullable().optional(),
  dltTemplateId: z.string().trim().max(80).nullable().optional(),
}).strict();

const createUpdateSchema = z.object({
  campaignName: z.string().trim().max(160).nullable().optional(),
  title: z.string().trim().min(1, 'Notification title is required.').max(200),
  message: z.string().trim().min(1, 'Notification message is required.').max(4000),
  category: categoryEnum.optional(),
  priority: z.enum(['NORMAL', 'HIGH', 'URGENT']).optional(),
  actionLabel: z.string().trim().max(48).nullable().optional(),
  iconUrl: z
    .string()
    .trim()
    .max(500)
    .transform(v => (v === '' ? null : v))
    .nullable()
    .optional(),
  imageUrl: z
    .string()
    .trim()
    .max(1000)
    .transform(v => (v === '' ? null : v))
    .nullable()
    .optional(),
  attachmentUrl: z.string().trim().max(500).nullable().optional(),
  attachmentName: z.string().trim().max(180).nullable().optional(),
  audienceRule: audienceEnum.optional(),
  targetCustomerId: z.string().trim().max(160).nullable().optional(),
  targetCustomerIds: z.array(z.string().trim().min(1).max(160)).max(10000).optional(),
  excludeCustomerIds: z.array(z.string().trim().min(1).max(160)).max(2000).optional(),
  targetSegmentId: z.string().trim().max(160).nullable().optional(),
  targetProjectId: z.string().trim().max(160).nullable().optional(),
  targetBookingId: z.string().trim().max(160).nullable().optional(),
  targetLocation: z.string().trim().max(160).nullable().optional(),
  routingMode: routingModeEnum.optional(),
  destinationUrl: z.string().trim().max(500).nullable().optional(),
  channels: z.array(channelEnum).min(1).max(6).optional(),
  templateId: z.string().trim().max(160).nullable().optional(),
  status: z.enum(['DRAFT', 'REVIEW', 'SCHEDULED']).optional(),
  scheduledAt: z.string().trim().max(64).nullable().optional(),
  expiresAt: z.string().trim().max(64).nullable().optional(),
  idempotencyKey: z.string().trim().min(4).max(160).nullable().optional(),
  recallPolicy: recallPolicySchema.nullable().optional(),
  batchSize: z.number().int().min(25).max(250).optional(),
  concurrency: z.number().int().min(1).max(10).optional(),
}).strict();

const previewSchema = z.object({
  title: z.string().trim().min(1, 'Notification title is required.').max(200),
  message: z.string().trim().min(1, 'Notification message is required.').max(4000),
  category: categoryEnum.optional(),
  imageUrl: z
    .string()
    .trim()
    .max(1000)
    .transform(v => (v === '' ? null : v))
    .nullable()
    .optional(),
  audienceRule: audienceEnum,
  targetCustomerId: z.string().trim().max(160).nullable().optional(),
  targetCustomerIds: z.array(z.string().trim().min(1).max(160)).max(10000).optional(),
  excludeCustomerIds: z.array(z.string().trim().min(1).max(160)).max(2000).optional(),
  targetSegmentId: z.string().trim().max(160).nullable().optional(),
  targetProjectId: z.string().trim().max(160).nullable().optional(),
  targetBookingId: z.string().trim().max(160).nullable().optional(),
  targetLocation: z.string().trim().max(160).nullable().optional(),
  routingMode: routingModeEnum.optional(),
  destinationUrl: z.string().trim().max(500).nullable().optional(),
  channels: z.array(channelEnum).optional(),
}).strict();

const testSendSchema = z.object({
  channel: z.enum(['WEB_PUSH', 'WHATSAPP', 'EMAIL', 'SMS', 'TELEGRAM']),
  recipients: z.array(z.string().trim().min(3).max(320)).min(1).max(3),
  title: z.string().trim().min(1, 'Notification title is required.').max(200),
  message: z.string().trim().min(1, 'Notification message is required.').max(4000),
  templateId: z.string().trim().max(160).nullable().optional(),
  destinationUrl: z.string().trim().max(500).nullable().optional(),
}).strict();

const instantSendSchema = z
  .object({
    title: z.string().trim().min(1, 'Update title is required.').max(200),
    message: z.string().trim().min(1, 'Update message is required.').max(4000),
    category: categoryEnum.optional(),
    priority: z.enum(['NORMAL', 'HIGH', 'URGENT']).optional(),
    imageUrl: z
      .string()
      .trim()
      .max(1000)
      .transform(v => (v === '' ? null : v))
      .nullable()
      .optional(),
    destinationUrl: z.string().trim().max(500).nullable().optional(),
    audienceRule: audienceEnum,
    targetCustomerId: z.string().trim().max(160).nullable().optional(),
    targetCustomerIds: z.array(z.string().trim().min(1).max(160)).max(10000).optional(),
    targetSegmentId: z.string().trim().max(160).nullable().optional(),
    targetProjectId: z.string().trim().max(160).nullable().optional(),
    targetLocation: z.string().trim().max(160).nullable().optional(),
    channels: z.array(channelEnum).min(1).max(6).optional(),
    idempotencyKey: z.string().trim().min(4).max(160).nullable().optional(),
    batchSize: z.number().int().min(25).max(250).optional(),
    concurrency: z.number().int().min(1).max(10).optional(),
  })
  .strict();

export const businessUpdateRouter = express.Router();

businessUpdateRouter.get('/instant-history', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const limit = req.query.limit ? Number(req.query.limit) : 25;
    const updates = await businessUpdateService.listInstantUpdates(req.tenantContext!, limit);
    res.json({ success: true, updates });
  } catch (err) {
    handleUpdateError(req, res, err, 'Failed to load recent sent updates.');
  }
});

businessUpdateRouter.post('/instant-preview', authenticateToken, withSaasTenant('org:read'), validateBody(previewSchema), async (req: AuthRequest, res: Response) => {
  try {
    const preview = await businessUpdateService.previewAudienceAndContent(req.tenantContext!, {
      ...req.body,
      channels: req.body.channels && req.body.channels.length > 0 ? req.body.channels : ['PERSONAL_SPACE', 'WEB_PUSH'],
    });
    const pushReady = Number(preview.pushEligibleCount || 0);
    const withoutActivePush = Math.max(0, Number(preview.totalMatched || 0) - pushReady);
    res.json({
      success: true,
      preview: {
        ...preview,
        pushReadyCount: pushReady,
        withoutActivePushCount: withoutActivePush,
      },
    });
  } catch (err) {
    handleUpdateError(req, res, err, 'Failed to preview instant update recipients.');
  }
});

businessUpdateRouter.post(
  '/instant-send',
  authenticateToken,
  withSaasTenant('projects:write'),
  rateLimit('business-updates-instant-send', 30, 60_000),
  validateBody(instantSendSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const headerIdem = typeof req.headers['x-idempotency-key'] === 'string' ? req.headers['x-idempotency-key'] : null;
      const result = await businessUpdateService.sendInstantUpdate(req.tenantContext!, {
        ...req.body,
        idempotencyKey: req.body.idempotencyKey || headerIdem || undefined,
      });
      res.status(202).json({ success: true, ...result });
    } catch (err) {
      handleUpdateError(req, res, err, 'Failed to send instant update.');
    }
  }
);

businessUpdateRouter.get('/', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const updates = await businessUpdateService.listUpdates(req.tenantContext!, {
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ success: true, updates });
  } catch (err) {
    handleUpdateError(req, res, err, 'Failed to load published updates.');
  }
});

businessUpdateRouter.post('/preview', authenticateToken, withSaasTenant('org:read'), validateBody(previewSchema), async (req: AuthRequest, res: Response) => {
  try {
    const preview = await businessUpdateService.previewAudienceAndContent(req.tenantContext!, req.body);
    res.json({ success: true, preview });
  } catch (err) {
    handleUpdateError(req, res, err, 'Failed to preview update audience and personalization.');
  }
});

businessUpdateRouter.post(
  '/resolve-csv-audience',
  authenticateToken,
  withSaasTenant('org:read'),
  rateLimit('business-updates-csv-resolve', 20, 60_000),
  validateBody(z.object({ identifiers: z.array(z.string().trim().min(1).max(200)).min(1).max(10000) }).strict()),
  async (req: AuthRequest, res: Response) => {
    try {
      const resolution = await businessUpdateService.resolveCsvCustomerAudience(req.tenantContext!, req.body);
      res.json({ success: true, ...resolution });
    } catch (err) {
      handleUpdateError(req, res, err, 'Failed to resolve CSV customer audience.');
    }
  }
);

businessUpdateRouter.post(
  '/preview-recipient',
  authenticateToken,
  withSaasTenant('org:read'),
  validateBody(
    z
      .object({
        customerId: z.string().trim().min(1).max(160),
        title: z.string().trim().min(1).max(200),
        message: z.string().trim().min(1).max(4000),
        category: categoryEnum.optional(),
        priority: z.enum(['NORMAL', 'HIGH', 'URGENT']).optional(),
        actionLabel: z.string().trim().max(48).nullable().optional(),
        iconUrl: z.string().trim().max(500).nullable().optional(),
        imageUrl: z.string().trim().max(1000).nullable().optional(),
        destinationUrl: z.string().trim().max(500).nullable().optional(),
        targetProjectId: z.string().trim().max(160).nullable().optional(),
      })
      .strict()
  ),
  async (req: AuthRequest, res: Response) => {
    try {
      const preview = await businessUpdateService.previewRecipientNotification(req.tenantContext!, req.body);
      res.json({ success: true, preview });
    } catch (err) {
      handleUpdateError(req, res, err, 'Failed to preview recipient notification.');
    }
  }
);

businessUpdateRouter.post(
  '/notification-image',
  authenticateToken,
  withSaasTenant('projects:write'),
  rateLimit('business-updates-image-upload', 20, 60_000),
  (req, res, next) => {
    notificationImageUpload.single('file')(req, res, (err: any) => {
      if (err) {
        const isTooLarge = err?.code === 'LIMIT_FILE_SIZE';
        return res.status(isTooLarge ? 413 : 400).json({
          success: false,
          code: isTooLarge ? 'IMAGE_TOO_LARGE' : 'IMAGE_UPLOAD_ERROR',
          error: isTooLarge
            ? 'Notification image must be 1 MB or smaller (recommended: 1200x600 JPEG/PNG/WebP).'
            : err?.message || 'Unable to process uploaded notification image.',
        });
      }
      return next();
    });
  },
  async (req: AuthRequest, res: Response) => {
    try {
      const file = (req as any).file as Express.Multer.File | undefined;
      if (!file || !file.buffer) {
        return res.status(400).json({
          success: false,
          code: 'IMAGE_REQUIRED',
          error: 'Please select a PNG, JPEG, or WebP banner image to upload.',
        });
      }
      const stored = await putPublicNotificationImage({
        organizationId: req.tenantContext!.organizationId,
        buffer: file.buffer,
      });
      return res.status(201).json({
        success: true,
        imageUrl: stored.imageUrl,
        mimeType: stored.mimeType,
        sizeBytes: stored.sizeBytes,
        provider: stored.provider,
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_NOTIFICATION_IMAGE',
        error: err?.message || 'Unable to store notification image.',
      });
    }
  }
);

businessUpdateRouter.post('/', authenticateToken, withSaasTenant('projects:write'), rateLimit('business-updates-create', 40, 60_000), validateBody(createUpdateSchema), async (req: AuthRequest, res: Response) => {
  try {
    const headerIdem = typeof req.headers['x-idempotency-key'] === 'string' ? req.headers['x-idempotency-key'].trim() : null;
    const update = await businessUpdateService.createUpdate(req.tenantContext!, {
      ...req.body,
      idempotencyKey: req.body.idempotencyKey || headerIdem || null,
    });
    res.status(201).json({ success: true, update, correlationId: resolveCorrelationId(req) });
  } catch (err) {
    handleUpdateError(req, res, err, 'Failed to create business update.');
  }
});

businessUpdateRouter.get('/channel-readiness', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const readiness = await updateRecallService.getTenantChannelReadiness(req.tenantContext!.organizationId);
    res.json({ success: true, readiness });
  } catch (err) {
    handleUpdateError(req, res, err, 'Failed to check channel readiness.');
  }
});

businessUpdateRouter.get('/capabilities', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const matrix = await businessUpdateService.getCapabilityMatrix(req.tenantContext!);
    res.json({ success: true, ...matrix });
  } catch (err) {
    handleUpdateError(req, res, err, 'Failed to load bulk update capability matrix.');
  }
});

businessUpdateRouter.get('/:updateId', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const detail = await businessUpdateService.getUpdateWithDeliveries(req.tenantContext!, String(req.params.updateId));
    if (!detail) return res.status(404).json({ error: 'Business update not found.' });
    res.json({ success: true, ...detail });
  } catch (err) {
    handleUpdateError(req, res, err, 'Failed to load business update details.');
  }
});

businessUpdateRouter.patch('/:updateId', authenticateToken, withSaasTenant('projects:write'), validateBody(createUpdateSchema.partial()), async (req: AuthRequest, res: Response) => {
  try {
    const update = await businessUpdateService.editDraftUpdate(req.tenantContext!, String(req.params.updateId), req.body);
    res.json({ success: true, update });
  } catch (err) {
    handleUpdateError(req, res, err, 'Failed to update draft.');
  }
});

businessUpdateRouter.post('/:updateId/publish', authenticateToken, withSaasTenant('projects:write'), rateLimit('business-updates-publish', 20, 60_000), async (req: AuthRequest, res: Response) => {
  try {
    // Individual customer updates publish & emit live notifications immediately;
    // multi-recipient campaigns enqueue O(1) async materialization (HTTP 202) with pre-0042 schema fallback.
    const result = await businessUpdateService.enqueueAsyncPublish(req.tenantContext!, String(req.params.updateId));
    res.status(202).json({ success: true, ...result });
  } catch (err) {
    handleUpdateError(req, res, err, 'Failed to enqueue campaign for publishing.');
  }
});

businessUpdateRouter.post('/test-send', authenticateToken, withSaasTenant('projects:write'), rateLimit('business-updates-test', 15, 60_000), validateBody(testSendSchema), async (req: AuthRequest, res: Response) => {
  try {
    const result = await businessUpdateService.sendTestCampaign(req.tenantContext!, req.body);
    res.json({ success: true, ...result });
  } catch (err) {
    handleUpdateError(req, res, err, 'Failed to send test campaign.');
  }
});

businessUpdateRouter.post('/:updateId/pause', authenticateToken, withSaasTenant('projects:write'), async (req: AuthRequest, res: Response) => {
  try {
    const updateId = String(req.params.updateId);
    const result = await businessUpdateService.pauseUpdate(req.tenantContext!, updateId);
    await updateRecallService.cancelPendingRecallsForUpdate(req.tenantContext!.organizationId, updateId, 'UPDATE_PAUSED').catch(() => {});
    res.json({ success: true, ...result });
  } catch (err) {
    handleUpdateError(req, res, err, 'Failed to pause campaign.');
  }
});

businessUpdateRouter.post('/:updateId/resume', authenticateToken, withSaasTenant('projects:write'), async (req: AuthRequest, res: Response) => {
  try {
    const result = await businessUpdateService.resumeUpdate(req.tenantContext!, String(req.params.updateId));
    res.json({ success: true, ...result });
  } catch (err) {
    handleUpdateError(req, res, err, 'Failed to resume campaign.');
  }
});

businessUpdateRouter.post('/:updateId/retry-failed', authenticateToken, withSaasTenant('projects:write'), rateLimit('business-updates-retry', 15, 60_000), async (req: AuthRequest, res: Response) => {
  try {
    const result = await businessUpdateService.retryFailedDeliveries(req.tenantContext!, String(req.params.updateId));
    res.json({ success: true, ...result });
  } catch (err) {
    handleUpdateError(req, res, err, 'Failed to requeue failed campaign deliveries.');
  }
});

businessUpdateRouter.get('/:updateId/delivery-status', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const perms = req.tenantContext?.permissions || [];
    const roles = req.tenantContext?.roleKeys || [];
    const includeAdminDiagnostics =
      perms.includes('org:manage') || roles.some(r => ['OWNER', 'ADMIN', 'SYSTEM'].includes(String(r).toUpperCase()));
    const deliveryStatus = await businessUpdateService.getSimpleDeliveryStatus(
      req.tenantContext!,
      String(req.params.updateId),
      { includeAdminDiagnostics }
    );
    res.json({ success: true, deliveryStatus });
  } catch (err) {
    handleUpdateError(req, res, err, 'Failed to load update delivery status.');
  }
});

businessUpdateRouter.get('/:updateId/analytics', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const analytics = await businessUpdateService.getCampaignAnalytics(req.tenantContext!, String(req.params.updateId));
    res.json({ success: true, analytics });
  } catch (err) {
    handleUpdateError(req, res, err, 'Failed to load campaign analytics.');
  }
});

businessUpdateRouter.get('/:updateId/engagement-funnel', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const funnel = await updateRecallService.getUpdateEngagementFunnel(req.tenantContext!, String(req.params.updateId));
    res.json({ success: true, funnel });
  } catch (err) {
    handleUpdateError(req, res, err, 'Failed to load update engagement funnel.');
  }
});

businessUpdateRouter.post('/:updateId/cancel-pending', authenticateToken, withSaasTenant('projects:write'), async (req: AuthRequest, res: Response) => {
  try {
    const updateId = String(req.params.updateId);
    const result = await businessUpdateService.cancelPendingDeliveries(req.tenantContext!, updateId);
    await updateRecallService.cancelPendingRecallsForUpdate(req.tenantContext!.organizationId, updateId, 'UPDATE_CANCELLED').catch(() => {});
    res.json({ success: true, ...result });
  } catch (err) {
    handleUpdateError(req, res, err, 'Failed to cancel pending update deliveries.');
  }
});

businessUpdateRouter.post('/:updateId/archive', authenticateToken, withSaasTenant('projects:write'), async (req: AuthRequest, res: Response) => {
  try {
    const updateId = String(req.params.updateId);
    const update = await businessUpdateService.archiveUpdate(req.tenantContext!, updateId);
    await updateRecallService.cancelPendingRecallsForUpdate(req.tenantContext!.organizationId, updateId, 'UPDATE_ARCHIVED').catch(() => {});
    res.json({ success: true, update });
  } catch (err) {
    handleUpdateError(req, res, err, 'Failed to archive business update.');
  }
});

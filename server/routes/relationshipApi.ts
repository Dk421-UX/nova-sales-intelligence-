import crypto from 'crypto';
import express, { Request, Response } from 'express';
import { z } from 'zod';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import { withPostgresTransaction } from '../db/postgres/transaction.ts';
import { config } from '../config.ts';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { customerAiCompanionService } from '../services/ai/customerAiCompanionService.ts';
import { universalCommEngine } from '../services/communications/universalCommEngine.ts';
import { getRuntimeVapidKeys, webPushService } from '../services/communications/webPushService.ts';
import { fcmPushService, getFcmRuntimeStatus } from '../services/communications/fcmPushService.ts';
import { issueWsTicket } from '../services/connect/realtimeGateway.ts';
import { updateRecallService } from '../services/connect/updateRecallService.ts';
import { notificationIntelligenceService } from '../services/notifications/notificationIntelligenceService.ts';
import {
  buildRelationshipShareMetadata,
  isBackendServiceOrigin,
  isLocalOrLanOrigin,
} from '../services/relationship/publicUrlPolicy.ts';
import { hashRelationshipToken, relationshipSpaceService } from '../services/relationship/relationshipSpaceService.ts';
import { isValidUuid, TenantContext, TenantDomainError } from '../services/tenant/types.ts';
import { withSaasTenant } from './saasApi.ts';

function handleRelationshipError(res: Response, err: unknown, fallback = 'Relationship space request failed.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  console.error('[Relationship API Error]', { message: err instanceof Error ? err.message : 'unknown error' });
  return res.status(500).json({ error: fallback });
}

function resolveRequestOrigin(req: Request): string | null {
  // Never blindly trust arbitrary Host headers or emit backend service origins for customer links.
  // Only accept local/LAN Origin or Referer headers in non-production development so Vite dev links work cleanly.
  if (process.env.NODE_ENV === 'production' || config.nodeEnv === 'production') {
    return null;
  }
  const originHeader = req.get('origin');
  if (originHeader && /^https?:\/\//i.test(originHeader.trim())) {
    const clean = originHeader.trim().replace(/\/+$/, '');
    if (isLocalOrLanOrigin(clean) && !isBackendServiceOrigin(clean)) {
      return clean;
    }
  }
  const refererHeader = req.get('referer');
  if (refererHeader) {
    try {
      const refUrl = new URL(refererHeader);
      if (refUrl.protocol === 'http:' || refUrl.protocol === 'https:') {
        const clean = `${refUrl.protocol}//${refUrl.host}`;
        if (isLocalOrLanOrigin(clean) && !isBackendServiceOrigin(clean)) {
          return clean;
        }
      }
    } catch {}
  }
  return null;
}

function shareMetadata(path: string | null, req: Request) {
  return buildRelationshipShareMetadata(path, {
    localOrigin: resolveRequestOrigin(req),
  });
}

const reasonSchema = z.object({
  reason: z.string().trim().min(3).max(300).optional(),
}).strict();

const companionAskSchema = z.object({
  question: z.string().trim().min(2).max(1500),
  conversationId: z.string().trim().max(120).nullable().optional(),
}).strict();

const customerPrefSchema = z.object({
  whatsappEnabled: z.boolean().optional(),
  smsEnabled: z.boolean().optional(),
  telegramEnabled: z.boolean().optional(),
  emailEnabled: z.boolean().optional(),
  webPushEnabled: z.boolean().optional(),
  quietHoursStart: z.string().regex(/^\d{1,2}:\d{2}$/).nullable().optional(),
  quietHoursEnd: z.string().regex(/^\d{1,2}:\d{2}$/).nullable().optional(),
  optedOutAll: z.boolean().optional(),
  categoryPreferences: z.object({
    companyUpdates: z.boolean().optional(),
    projectUpdates: z.boolean().optional(),
    bookingUpdates: z.boolean().optional(),
    documentUpdates: z.boolean().optional(),
    appointmentReminders: z.boolean().optional(),
    announcements: z.boolean().optional(),
  }).strict().optional(),
}).strict();

const customerRequestSchema = z.object({
  subject: z.string().trim().min(2).max(160).optional(),
  message: z.string().trim().min(2).max(2000),
}).strict();

const customerPushUnsubSchema = z.object({
  endpoint: z.string().trim().url().max(1000).optional(),
}).strict();

async function lookupActiveRelationshipTokenRow(rawToken: string): Promise<{
  organization_id: string;
  relationship_space_id: string;
  customer_id: string;
  space_status: string;
  customer_name: string;
} | undefined> {
  const tokenHash = hashRelationshipToken(rawToken);
  if (isPostgresEnabled()) {
    return withPostgresTransaction({}, async db => {
      const res = await db.query<any>(
        `SELECT organization_id, relationship_space_id, customer_id, space_status, customer_name
         FROM public.resolve_relationship_token($1)`,
        [tokenHash]
      );
      const row = res.rows[0];
      if (!row) return undefined;
      return {
        organization_id: String(row.organization_id),
        relationship_space_id: String(row.relationship_space_id),
        customer_id: String(row.customer_id),
        space_status: String(row.space_status),
        customer_name: String(row.customer_name || 'Customer'),
      };
    });
  }
  return getDb()
    .prepare(
      `SELECT t.organization_id, t.relationship_space_id, s.customer_id, s.status AS space_status, c.customer_name
       FROM relationship_space_tokens t
       JOIN customer_relationship_spaces s ON s.id = t.relationship_space_id AND s.organization_id = t.organization_id
       JOIN customers c ON c.id = s.customer_id AND c.organization_id = s.organization_id
       WHERE t.token_hash = ? AND t.status = 'ACTIVE'`
    )
    .get(tokenHash) as
    | { organization_id: string; relationship_space_id: string; customer_id: string; space_status: string; customer_name: string }
    | undefined;
}

async function recordCustomerActivity(input: {
  organizationId: string;
  customerId: string;
  activityType: string;
  title: string;
  details: Record<string, unknown>;
  source: string;
  dedupeKey: string;
  performedBy: string;
  occurredAt: string;
}): Promise<void> {
  const activityId = `act_${crypto.randomUUID().slice(0, 12)}`;
  if (isPostgresEnabled()) {
    try {
      const performedByUuid = isValidUuid(input.performedBy) ? input.performedBy : null;
      await withPostgresTransaction(
        { tenantContext: { organizationId: input.organizationId, source: 'system' } },
        async db => {
          await db.query(
            `INSERT INTO customer_activities (
               id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
             ) VALUES ($1, $2::uuid, $3, $4, $5, $6::jsonb, $7, $8, $9::uuid, $10::timestamptz, $10::timestamptz)
             ON CONFLICT (organization_id, dedupe_key) DO NOTHING`,
            [
              activityId,
              input.organizationId,
              input.customerId,
              input.activityType,
              input.title,
              JSON.stringify(input.details),
              input.source,
              input.dedupeKey,
              performedByUuid,
              input.occurredAt,
            ]
          );
        }
      );
    } catch {}
    return;
  }
  try {
    getDb()
      .prepare(
        `INSERT OR IGNORE INTO customer_activities (
           id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        activityId,
        input.organizationId,
        input.customerId,
        input.activityType,
        input.title,
        JSON.stringify(input.details),
        input.source,
        input.dedupeKey,
        input.performedBy,
        input.occurredAt,
        input.occurredAt
      );
  } catch {}
}

/**
 * Resolves customer identity strictly from an active SHA-256 hashed personal Relationship Space token.
 * Enables passwordless customer actions (push subscription, category preferences, reading notifications,
 * submitting company inquiries) while enforcing strict tenant + customer ownership.
 */
async function resolvePublicBearerCustomerIdentity(rawToken: string): Promise<{
  organizationId: string;
  customerId: string;
  relationshipSpaceId: string;
  customerName: string;
  systemCtx: TenantContext;
}> {
  if (!rawToken || rawToken.length < 16 || rawToken.length > 128) {
    throw new TenantDomainError(404, 'RELATIONSHIP_URL_INVALID', 'This relationship link is invalid or no longer active.');
  }
  const tokRow = await lookupActiveRelationshipTokenRow(rawToken);
  if (!tokRow || tokRow.space_status !== 'ACTIVE') {
    throw new TenantDomainError(404, 'RELATIONSHIP_URL_INVALID', 'This relationship link is invalid or no longer active.');
  }
  const uid = crypto.randomUUID();
  return {
    organizationId: String(tokRow.organization_id),
    customerId: String(tokRow.customer_id),
    relationshipSpaceId: String(tokRow.relationship_space_id),
    customerName: String(tokRow.customer_name || 'Customer'),
    systemCtx: {
      source: 'staff',
      organizationId: String(tokRow.organization_id),
      userId: uid,
      membershipId: uid,
      membershipVersion: 1,
      roleKeys: ['CUSTOMER_SELF'],
      permissions: ['org:read'] as any,
      requestId: crypto.randomUUID(),
    },
  };
}

async function resolveBearerOrVerifiedCustomerIdentity(rawToken: string, authHeader: string) {
  if (authHeader && authHeader.startsWith('Bearer ') && authHeader.slice(7).trim()) {
    return resolveVerifiedCustomerIdentity(rawToken, authHeader);
  }
  return resolvePublicBearerCustomerIdentity(rawToken);
}

const customerPushSubSchema = z.object({
  endpoint: z.string().trim().url().max(1000),
  p256dh: z.string().trim().min(10).max(512),
  authSecret: z.string().trim().min(8).max(256),
  deviceLabel: z.string().trim().max(120).nullable().optional(),
}).strict();

const customerFcmTokenSchema = z.object({
  token: z.string().trim().min(60).max(4096),
  deviceLabel: z.string().trim().max(120).nullable().optional(),
  platform: z.enum(['ANDROID_CHROME', 'WINDOWS_CHROME', 'EDGE', 'IOS_PWA', 'WEB']).optional(),
  previousToken: z.string().trim().min(60).max(4096).nullable().optional(),
  replacedVapidEndpoint: z.string().trim().url().max(1000).nullable().optional(),
}).strict();

const customerFcmStatusSchema = z.object({
  token: z.string().trim().min(60).max(4096),
}).strict();

const customerFcmDeleteSchema = z.object({
  token: z.string().trim().min(60).max(4096).optional(),
}).strict();

async function resolveVerifiedCustomerIdentity(rawToken: string, authHeader: string): Promise<{
  organizationId: string;
  customerId: string;
  relationshipSpaceId: string;
  customerName: string;
  systemCtx: TenantContext;
}> {
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const ws = await relationshipSpaceService.resolveVerifiedSpaceByToken(rawToken, bearer);
  const tokRow = await lookupActiveRelationshipTokenRow(rawToken);
  if (!tokRow || tokRow.space_status !== 'ACTIVE') {
    throw new TenantDomainError(404, 'RELATIONSHIP_URL_INVALID', 'This relationship link is invalid or no longer active.');
  }
  const uid = crypto.randomUUID();
  return {
    organizationId: tokRow.organization_id,
    customerId: tokRow.customer_id,
    relationshipSpaceId: tokRow.relationship_space_id,
    customerName: ws.profile.displayName,
    systemCtx: {
      source: 'staff',
      organizationId: tokRow.organization_id,
      userId: uid,
      membershipId: uid,
      membershipVersion: 1,
      roleKeys: ['CUSTOMER_SELF'],
      permissions: ['org:read'] as any,
      requestId: crypto.randomUUID(),
    },
  };
}

// =========================================================================
// Public / Customer-Facing Relationship Space Routes (/api/r/:token/*)
// =========================================================================
export const publicRelationshipRouter = express.Router();

publicRelationshipRouter.get(
  '/:token',
  rateLimit('relationship-public', 90, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const overview = await relationshipSpaceService.resolvePublicSpaceByToken(String(req.params.token || ''), {
        userAgent: req.headers['user-agent'] || null,
        ip: req.ip || null,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, overview });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to load relationship space.');
    }
  }
);

publicRelationshipRouter.get(
  '/:token/workspace',
  rateLimit('relationship-verified', 90, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const authHeader = String(req.headers.authorization || '');
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const workspace = await relationshipSpaceService.resolveVerifiedSpaceByToken(
        String(req.params.token || ''),
        bearer,
        {
          userAgent: req.headers['user-agent'] || null,
          ip: req.ip || null,
        }
      );
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, workspace });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to load verified relationship workspace.');
    }
  }
);

// Phase 6: Customer AI Companion (verified customer only)
publicRelationshipRouter.get(
  '/:token/assistant/history',
  rateLimit('relationship-ai-history', 60, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const authHeader = String(req.headers.authorization || '');
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const history = await customerAiCompanionService.listConversationMessages({
        rawRelationshipToken: String(req.params.token || ''),
        portalAccessToken: bearer,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, ...history });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to load assistant conversation history.');
    }
  }
);

publicRelationshipRouter.post(
  '/:token/assistant/ask',
  rateLimit('relationship-ai-ask', 30, 60_000, { keyStrategy: 'space_session' }),
  validateBody(companionAskSchema),
  async (req: Request, res: Response) => {
    try {
      const authHeader = String(req.headers.authorization || '');
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const result = await customerAiCompanionService.askCompanion({
        rawRelationshipToken: String(req.params.token || ''),
        portalAccessToken: bearer,
        question: req.body.question,
        conversationId: req.body.conversationId ?? null,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, ...result });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to answer customer question.');
    }
  }
);

publicRelationshipRouter.post(
  '/:token/assistant/handoff',
  rateLimit('relationship-ai-handoff', 10, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 400) : 'Customer requested a human representative.';
      await notificationIntelligenceService.emitNotification(ident.systemCtx, {
        audienceType: 'STAFF',
        customerId: ident.customerId,
        eventType: 'HUMAN_HANDOFF_REQUEST',
        title: `Human Support Requested — ${ident.customerName}`,
        body: note,
        deepLink: `/workspaces/${ident.organizationId}/customers`,
        groupKey: `handoff:${ident.customerId}`,
      });
      res.status(201).json({ success: true, message: 'A team representative has been notified and will follow up shortly.' });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to submit human support request.');
    }
  }
);

// Phase 6 + VIYAAN CONNECT: Passwordless Customer Relationship Space Notification Center, Push & Requests
publicRelationshipRouter.post(
  '/:token/ws-ticket',
  rateLimit('relationship-ws-ticket', 30, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const ticketData = issueWsTicket({
        organizationId: ident.organizationId,
        subjectType: 'PORTAL_CUSTOMER',
        subjectId: ident.customerId,
        displayName: ident.customerName || 'Customer',
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, ...ticketData });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to issue realtime connection ticket.');
    }
  }
);

publicRelationshipRouter.get(
  '/:token/notifications',
  rateLimit('relationship-notifs', 60, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const rawLimit = Number(req.query.limit);
      const rawOffset = Number(req.query.offset);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 25;
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.min(10_000, Math.floor(rawOffset)) : 0;
      const unreadOnly = String(req.query.unreadOnly || '').toLowerCase() === 'true';
      const [notifData, prefs, devices, fcmDevices, pushDiagnostics] = await Promise.all([
        notificationIntelligenceService.listCustomerNotifications(ident.organizationId, ident.customerId, {
          limit,
          offset,
          unreadOnly,
        }),
        universalCommEngine.getNotificationPreferences(ident.systemCtx, ident.customerId),
        webPushService.listActiveSubscriptions(ident.systemCtx, ident.customerId),
        fcmPushService.listPublicCustomerDevices(ident.systemCtx, ident.customerId),
        webPushService.getCustomerPushDiagnostics(ident.systemCtx, ident.customerId),
      ]);
      const vapid = getRuntimeVapidKeys();
      const fcmStatus = getFcmRuntimeStatus();
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        success: true,
        ...notifData,
        preferences: prefs,
        activeDeviceCount: devices.length + fcmDevices.length,
        activeVapidDeviceCount: devices.length,
        activeFcmDeviceCount: fcmDevices.length,
        fcmReady: fcmStatus.productionReady,
        fcmDevices,
        vapidPublicKey: vapid.publicKey,
        vapidReady: pushDiagnostics.vapidReady,
        pushDiagnostics,
      });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to load customer notifications.');
    }
  }
);

publicRelationshipRouter.post(
  '/:token/notifications/:id/read',
  rateLimit('relationship-notifs-read', 60, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const notification = await notificationIntelligenceService.markRead(
        ident.organizationId,
        'CUSTOMER',
        String(req.params.id),
        { customerId: ident.customerId }
      );
      res.json({ success: true, notification });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to mark notification as read.');
    }
  }
);

publicRelationshipRouter.post(
  '/:token/notifications/read-all',
  rateLimit('relationship-notifs-read', 30, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const updatedCount = await notificationIntelligenceService.markAllRead(ident.organizationId, 'CUSTOMER', {
        customerId: ident.customerId,
      });
      res.json({ success: true, updatedCount });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to mark all notifications as read.');
    }
  }
);

publicRelationshipRouter.put(
  '/:token/notifications/preferences',
  rateLimit('relationship-prefs', 30, 60_000, { keyStrategy: 'space_session' }),
  validateBody(customerPrefSchema),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const preferences = await universalCommEngine.upsertNotificationPreferences(ident.systemCtx, ident.customerId, req.body);
      res.json({ success: true, preferences });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to save notification preferences.');
    }
  }
);

publicRelationshipRouter.post(
  '/:token/notifications/push-subscribe',
  rateLimit('relationship-push-sub', 20, 60_000, { keyStrategy: 'space_session' }),
  validateBody(customerPushSubSchema),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const subscription = await webPushService.registerSubscription(ident.systemCtx, {
        customerId: ident.customerId,
        ...req.body,
        userAgent: req.headers['user-agent'] || null,
      });
      await universalCommEngine.upsertNotificationPreferences(ident.systemCtx, ident.customerId, {
        webPushEnabled: true,
        optedOutAll: false,
      });
      const now = new Date().toISOString();
      await recordCustomerActivity({
        organizationId: ident.organizationId,
        customerId: ident.customerId,
        activityType: 'NOTIFICATIONS_ENABLED',
        title: 'Customer enabled browser notifications',
        details: { subscriptionId: subscription.id, deviceLabel: subscription.deviceLabel },
        source: 'RELATIONSHIP_SPACE',
        dedupeKey: `push_sub:${subscription.id}:${now.slice(0, 10)}`,
        performedBy: 'customer',
        occurredAt: now,
      });
      res.setHeader('Cache-Control', 'no-store');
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
      handleRelationshipError(res, err, 'Unable to enable browser notifications.');
    }
  }
);

publicRelationshipRouter.delete(
  '/:token/notifications/push-subscribe',
  rateLimit('relationship-push-unsub', 20, 60_000, { keyStrategy: 'space_session' }),
  validateBody(customerPushUnsubSchema),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      await webPushService.unsubscribe(ident.systemCtx, {
        customerId: ident.customerId,
        endpoint: req.body?.endpoint,
      });
      const [remainingVapid, remainingFcm] = await Promise.all([
        webPushService.listActiveSubscriptions(ident.systemCtx, ident.customerId),
        fcmPushService.listActiveCustomerTokens(ident.systemCtx, ident.customerId),
      ]);
      const remainingTotal = remainingVapid.length + remainingFcm.length;
      if (remainingTotal === 0) {
        await universalCommEngine.upsertNotificationPreferences(ident.systemCtx, ident.customerId, { webPushEnabled: false });
      }
      const now = new Date().toISOString();
      await recordCustomerActivity({
        organizationId: ident.organizationId,
        customerId: ident.customerId,
        activityType: 'NOTIFICATIONS_DISABLED',
        title: 'Customer disabled browser notifications',
        details: { remainingDevices: remainingTotal },
        source: 'RELATIONSHIP_SPACE',
        dedupeKey: `push_unsub:${ident.customerId}:${now.slice(0, 13)}`,
        performedBy: 'customer',
        occurredAt: now,
      });
      res.json({ success: true, remainingActiveDevices: remainingTotal });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to disable browser notifications.');
    }
  }
);

// Customer Relationship Space Firebase Cloud Messaging (FCM) Token Registration & Lifecycle
publicRelationshipRouter.post(
  '/:token/notifications/fcm-token',
  rateLimit('relationship-fcm-sub', 20, 60_000, { keyStrategy: 'space_session' }),
  validateBody(customerFcmTokenSchema),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const { device, replacedPrevious } = await fcmPushService.registerCustomerToken(ident.systemCtx, {
        customerId: ident.customerId,
        relationshipSpaceId: ident.relationshipSpaceId,
        token: req.body.token,
        deviceLabel: req.body.deviceLabel ?? null,
        platform: req.body.platform,
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
        previousToken: req.body.previousToken ?? null,
      });

      // Only AFTER FCM token is durably persisted, deactivate any legacy VAPID endpoint that
      // this specific browser's PushManager replaced to avoid duplicate sends to the same browser.
      if (req.body.replacedVapidEndpoint) {
        await webPushService
          .unsubscribe(ident.systemCtx, {
            customerId: ident.customerId,
            endpoint: req.body.replacedVapidEndpoint,
          })
          .catch(() => {});
      }

      await universalCommEngine.upsertNotificationPreferences(ident.systemCtx, ident.customerId, {
        webPushEnabled: true,
        optedOutAll: false,
      });

      const now = new Date().toISOString();
      await recordCustomerActivity({
        organizationId: ident.organizationId,
        customerId: ident.customerId,
        activityType: 'NOTIFICATIONS_ENABLED',
        title: 'Customer enabled Firebase browser notifications',
        details: { deviceId: device.id, deviceLabel: device.deviceLabel, platform: device.platform, provider: 'FCM' },
        source: 'RELATIONSHIP_SPACE',
        dedupeKey: `fcm_sub:${device.id}:${now.slice(0, 10)}`,
        performedBy: 'customer',
        occurredAt: now,
      });

      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json({
        success: true,
        device,
        replacedPrevious,
      });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to register Firebase notification token.');
    }
  }
);

publicRelationshipRouter.post(
  '/:token/notifications/fcm-token/status',
  rateLimit('relationship-fcm-status', 60, 60_000, { keyStrategy: 'space_session' }),
  validateBody(customerFcmStatusSchema),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const statusRes = await fcmPushService.verifyCustomerTokenStatus(ident.systemCtx, {
        customerId: ident.customerId,
        token: req.body.token,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        success: true,
        ...statusRes,
      });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to verify notification registration status.');
    }
  }
);

publicRelationshipRouter.delete(
  '/:token/notifications/fcm-token',
  rateLimit('relationship-fcm-unsub', 20, 60_000, { keyStrategy: 'space_session' }),
  validateBody(customerFcmDeleteSchema),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const revokedCount = await fcmPushService.revokeCustomerToken(ident.systemCtx, {
        customerId: ident.customerId,
        token: req.body?.token,
      });
      const [remainingVapid, remainingFcm] = await Promise.all([
        webPushService.listActiveSubscriptions(ident.systemCtx, ident.customerId),
        fcmPushService.listActiveCustomerTokens(ident.systemCtx, ident.customerId),
      ]);
      const remainingTotal = remainingVapid.length + remainingFcm.length;
      if (remainingTotal === 0) {
        await universalCommEngine.upsertNotificationPreferences(ident.systemCtx, ident.customerId, { webPushEnabled: false });
      }
      const now = new Date().toISOString();
      await recordCustomerActivity({
        organizationId: ident.organizationId,
        customerId: ident.customerId,
        activityType: 'NOTIFICATIONS_DISABLED',
        title: 'Customer disabled Firebase browser notifications',
        details: { revokedCount, remainingDevices: remainingTotal, provider: 'FCM' },
        source: 'RELATIONSHIP_SPACE',
        dedupeKey: `fcm_unsub:${ident.customerId}:${now.slice(0, 13)}`,
        performedBy: 'customer',
        occurredAt: now,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, revokedCount, remainingActiveDevices: remainingTotal });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to disable Firebase browser notifications.');
    }
  }
);

publicRelationshipRouter.post(
  '/:token/requests',
  rateLimit('relationship-cust-request', 15, 60_000, { keyStrategy: 'space_session' }),
  validateBody(customerRequestSchema),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const subject = (req.body.subject || 'Customer Inquiry from Personal Space').trim();
      const message = req.body.message.trim();
      const now = new Date().toISOString();
      const reqId = `creq_${crypto.randomUUID().slice(0, 12)}`;

      await recordCustomerActivity({
        organizationId: ident.organizationId,
        customerId: ident.customerId,
        activityType: 'CUSTOMER_REQUEST',
        title: `Customer submitted a request: ${subject}`,
        details: { requestId: reqId, subject, message },
        source: 'RELATIONSHIP_SPACE',
        dedupeKey: `cust_req:${reqId}`,
        performedBy: 'customer',
        occurredAt: now,
      });

      await notificationIntelligenceService.emitNotification(ident.systemCtx, {
        audienceType: 'STAFF',
        customerId: ident.customerId,
        eventType: 'NEW_INQUIRY',
        priority: 'IMPORTANT',
        title: `New Customer Request — ${ident.customerName}`,
        body: `${subject}: ${message.slice(0, 260)}`,
        deepLink: `/workspaces/${ident.organizationId}/customers`,
        groupKey: `cust-request:${ident.customerId}`,
        dedupeKey: `staff-cust-req:${reqId}`,
      });

      res.status(201).json({
        success: true,
        requestId: reqId,
        message: 'Thank you. Your request has been shared with our team.',
      });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to submit your request right now.');
    }
  }
);

publicRelationshipRouter.post(
  '/:token/updates/:updateId/opened',
  rateLimit('relationship-update-open', 60, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const updateId = String(req.params.updateId || '').trim();
      const result = await updateRecallService.recordUpdateEngagement({
        organizationId: ident.organizationId,
        customerId: ident.customerId,
        updateId,
        action: 'OPENED',
      });
      res.json({ success: true, ...result });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to record update open.');
    }
  }
);

publicRelationshipRouter.post(
  '/:token/updates/:updateId/viewed',
  rateLimit('relationship-update-view', 60, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const updateId = String(req.params.updateId || '').trim();
      const result = await updateRecallService.recordUpdateEngagement({
        organizationId: ident.organizationId,
        customerId: ident.customerId,
        updateId,
        action: 'VIEWED',
      });
      res.json({ success: true, ...result });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to record update view.');
    }
  }
);

publicRelationshipRouter.post(
  '/:token/updates/:updateId/acknowledge',
  rateLimit('relationship-update-ack', 60, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const updateId = String(req.params.updateId || '').trim();
      const result = await updateRecallService.recordUpdateEngagement({
        organizationId: ident.organizationId,
        customerId: ident.customerId,
        updateId,
        action: 'ACKNOWLEDGED',
      });
      res.json({ success: true, ...result });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to record update acknowledgement.');
    }
  }
);

// Customer Private Documents & Personal QR routes on `/api/r/:token`
publicRelationshipRouter.get(
  '/:token/documents',
  rateLimit('relationship-docs-list', 60, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const { customerDocumentService } = await import('../services/relationship/customerDocumentService.ts');
      const documents = await customerDocumentService.listVisibleForCustomer(ident.organizationId, ident.customerId);
      res.setHeader('Cache-Control', 'no-store, private');
      res.json({ success: true, documents });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to load shared documents.');
    }
  }
);

publicRelationshipRouter.get(
  '/:token/documents/:documentId/download',
  rateLimit('relationship-docs-dl', 60, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const { customerDocumentService } = await import('../services/relationship/customerDocumentService.ts');
      const mode = String(req.query.mode || 'download') === 'view' ? 'view' : 'download';
      const dl = await customerDocumentService.authorizeCustomerDownload({
        organizationId: ident.organizationId,
        customerId: ident.customerId,
        documentId: String(req.params.documentId || '').trim(),
        mode,
      });
      res.setHeader('Cache-Control', 'no-store, private');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (req.query.format === 'json') {
        return res.json({
          success: true,
          provider: dl.provider,
          signedUrl: dl.signedUrl,
          expiresInSeconds: dl.expiresInSeconds,
          filename: dl.filename,
          mimeType: dl.mimeType,
          document: dl.document,
        });
      }
      if (dl.signedUrl) {
        return res.redirect(302, dl.signedUrl);
      }
      const disp = mode === 'view' ? 'inline' : 'attachment';
      res.setHeader('Content-Type', dl.mimeType);
      res.setHeader('Content-Disposition', `${disp}; filename="${dl.filename.replace(/["\\]/g, '_')}"`);
      return res.status(200).send(dl.buffer);
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to access document.');
    }
  }
);

publicRelationshipRouter.get(
  '/:token/qr/meta',
  rateLimit('relationship-qr-meta', 60, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const { customerQrService } = await import('../services/relationship/customerQrService.ts');
      const qr = await customerQrService.getMetadataForCustomer(ident.organizationId, ident.customerId);
      res.setHeader('Cache-Control', 'no-store, private');
      res.json({ success: true, qr });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to load personal QR details.');
    }
  }
);

publicRelationshipRouter.get(
  '/:token/qr/image.png',
  rateLimit('relationship-qr-img', 40, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const { customerQrService } = await import('../services/relationship/customerQrService.ts');
      const download = req.query.download === '1';
      const artifact = await customerQrService.generateQrArtifactForCustomer({
        organizationId: ident.organizationId,
        customerId: ident.customerId,
        variant: 'qr',
        recordDownload: download,
      });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store, private');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (download) {
        res.setHeader('Content-Disposition', `attachment; filename="${artifact.filename}"`);
      }
      res.status(200).send(artifact.pngBuffer);
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to generate personal QR image.');
    }
  }
);

publicRelationshipRouter.get(
  '/:token/qr/card.png',
  rateLimit('relationship-qr-card', 40, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const { customerQrService } = await import('../services/relationship/customerQrService.ts');
      const download = req.query.download === '1';
      const artifact = await customerQrService.generateQrArtifactForCustomer({
        organizationId: ident.organizationId,
        customerId: ident.customerId,
        variant: 'card',
        recordDownload: download,
      });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store, private');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (download) {
        res.setHeader('Content-Disposition', `attachment; filename="${artifact.filename}"`);
      }
      res.status(200).send(artifact.pngBuffer);
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to generate personal QR card.');
    }
  }
);

// =========================================================================
// Staff / CRM Relationship Space Management Routes (/api/crm/relationships/*)
// =========================================================================
export const crmRelationshipRouter = express.Router();

crmRelationshipRouter.get(
  '/customer/:customerId',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const detail = await relationshipSpaceService.getSpaceForCustomer(req.tenantContext!, String(req.params.customerId));
      const canonicalPath = detail?.canonicalSharePath || null;
      const meta = shareMetadata(canonicalPath, req);
      res.json({
        success: true,
        relationshipSpace: detail,
        canonicalSharePath: canonicalPath,
        ...meta,
      });
    } catch (err) {
      handleRelationshipError(res, err, 'Failed to load customer relationship space.');
    }
  }
);

crmRelationshipRouter.post(
  '/customer/:customerId/whatsapp-review',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const ctx = req.tenantContext!;
      const customerId = String(req.params.customerId);
      const now = new Date().toISOString();
      const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'staff';
      await recordCustomerActivity({
        organizationId: ctx.organizationId,
        customerId,
        activityType: 'WHATSAPP_REVIEW_OPENED',
        title: 'Employee opened WhatsApp message for review',
        details: { includedPersonalLink: Boolean(req.body?.includedPersonalLink) },
        source: 'CRM_WHATSAPP',
        dedupeKey: `wa_review:${customerId}:${now.slice(0, 16)}`,
        performedBy: actor,
        occurredAt: now,
      });
      res.json({ success: true });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to log WhatsApp review event.');
    }
  }
);

crmRelationshipRouter.post(
  '/customer/:customerId/provision',
  authenticateToken,
  withSaasTenant('projects:write'),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await relationshipSpaceService.ensureRelationshipSpace(req.tenantContext!, {
        customerId: String(req.params.customerId),
        source: 'STAFF_PROVISION',
      });
      const meta = shareMetadata(result.relationshipPath, req);
      res.status(result.created ? 201 : 200).json({ success: true, ...result, ...meta });
    } catch (err) {
      handleRelationshipError(res, err, 'Failed to provision customer relationship space.');
    }
  }
);

crmRelationshipRouter.post(
  '/customer/:customerId/rotate',
  authenticateToken,
  withSaasTenant('org:manage'),
  validateBody(reasonSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await relationshipSpaceService.rotateToken(
        req.tenantContext!,
        String(req.params.customerId),
        req.body?.reason
      );
      const meta = shareMetadata(result.relationshipPath, req);
      res.json({ success: true, ...result, ...meta });
    } catch (err) {
      handleRelationshipError(res, err, 'Failed to rotate relationship URL token.');
    }
  }
);

crmRelationshipRouter.post(
  '/customer/:customerId/revoke',
  authenticateToken,
  withSaasTenant('org:manage'),
  validateBody(reasonSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const space = await relationshipSpaceService.revokeToken(
        req.tenantContext!,
        String(req.params.customerId),
        req.body?.reason
      );
      res.json({ success: true, space });
    } catch (err) {
      handleRelationshipError(res, err, 'Failed to revoke relationship URL token.');
    }
  }
);

crmRelationshipRouter.post(
  '/customer/:customerId/short-link',
  authenticateToken,
  withSaasTenant('projects:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await relationshipSpaceService.issueShortShareLink(req.tenantContext!, {
        customerId: String(req.params.customerId),
        rotateIfExists: Boolean(req.body?.rotateIfExists),
      });
      const meta = shareMetadata(result.shortRelationshipPath, req);
      res.status(201).json({ success: true, ...result, ...meta });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to generate short customer relationship link.');
    }
  }
);

crmRelationshipRouter.post(
  '/customer/:customerId/onboard',
  authenticateToken,
  withSaasTenant('projects:write'),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await relationshipSpaceService.onboardHistoricalCustomer(
        req.tenantContext!,
        String(req.params.customerId)
      );
      res.status(result.spaceCreated ? 201 : 200).json({ success: true, ...result });
    } catch (err) {
      handleRelationshipError(res, err, 'Failed to onboard historical customer into relationship space.');
    }
  }
);

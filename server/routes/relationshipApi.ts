import crypto from 'crypto';
import express, { Request, Response } from 'express';
import { z } from 'zod';
import { getDb } from '../db/database.ts';
import { config } from '../config.ts';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { customerAiCompanionService } from '../services/ai/customerAiCompanionService.ts';
import { universalCommEngine } from '../services/communications/universalCommEngine.ts';
import { getRuntimeVapidKeys, webPushService } from '../services/communications/webPushService.ts';
import { notificationIntelligenceService } from '../services/notifications/notificationIntelligenceService.ts';
import { buildRelationshipShareMetadata } from '../services/relationship/publicUrlPolicy.ts';
import { hashRelationshipToken, relationshipSpaceService } from '../services/relationship/relationshipSpaceService.ts';
import { TenantContext, TenantDomainError } from '../services/tenant/types.ts';
import { withSaasTenant } from './saasApi.ts';

function handleRelationshipError(res: Response, err: unknown, fallback = 'Relationship space request failed.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  console.error('[Relationship API Error]', { message: err instanceof Error ? err.message : 'unknown error' });
  return res.status(500).json({ error: fallback });
}

function resolveRequestOrigin(req: Request): string | null {
  // Prefer the browser's actual Origin/Referer (e.g. http://localhost:5173 in Vite dev proxy)
  // over the backend proxy host (http://localhost:3001) so local SPA `/r/:token` links open directly.
  const originHeader = req.get('origin');
  if (originHeader && /^https?:\/\//i.test(originHeader.trim())) {
    return originHeader.trim().replace(/\/+$/, '');
  }
  const refererHeader = req.get('referer');
  if (refererHeader) {
    try {
      const refUrl = new URL(refererHeader);
      if (refUrl.protocol === 'http:' || refUrl.protocol === 'https:') {
        return `${refUrl.protocol}//${refUrl.host}`;
      }
    } catch {}
  }
  const host = req.get('host');
  if (!host) return null;
  const proto = req.protocol || 'http';
  return `${proto}://${host}`;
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
  const db = getDb();
  const tokRow = db
    .prepare(
      `SELECT t.organization_id, t.relationship_space_id, s.customer_id, s.status AS space_status, c.customer_name
       FROM relationship_space_tokens t
       JOIN customer_relationship_spaces s ON s.id = t.relationship_space_id AND s.organization_id = t.organization_id
       JOIN customers c ON c.id = s.customer_id AND c.organization_id = s.organization_id
       WHERE t.token_hash = ? AND t.status = 'ACTIVE'`
    )
    .get(hashRelationshipToken(rawToken)) as
    | { organization_id: string; relationship_space_id: string; customer_id: string; space_status: string; customer_name: string }
    | undefined;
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

async function resolveVerifiedCustomerIdentity(rawToken: string, authHeader: string): Promise<{
  organizationId: string;
  customerId: string;
  relationshipSpaceId: string;
  customerName: string;
  systemCtx: TenantContext;
}> {
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const ws = await relationshipSpaceService.resolveVerifiedSpaceByToken(rawToken, bearer);
  const tokRow = getDb()
    .prepare(
      `SELECT t.organization_id, t.relationship_space_id, s.customer_id
       FROM relationship_space_tokens t
       JOIN customer_relationship_spaces s ON s.id = t.relationship_space_id AND s.organization_id = t.organization_id
       WHERE t.token_hash = ? AND t.status = 'ACTIVE'`
    )
    .get(hashRelationshipToken(rawToken)) as { organization_id: string; relationship_space_id: string; customer_id: string };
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
  rateLimit('relationship-public', 60, 60_000),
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
  rateLimit('relationship-verified', 90, 60_000),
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
  rateLimit('relationship-ai-history', 60, 60_000),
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
  rateLimit('relationship-ai-ask', 30, 60_000),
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
  rateLimit('relationship-ai-handoff', 10, 60_000),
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
publicRelationshipRouter.get(
  '/:token/notifications',
  rateLimit('relationship-notifs', 60, 60_000),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const [notifData, prefs, devices] = await Promise.all([
        notificationIntelligenceService.listCustomerNotifications(ident.organizationId, ident.customerId, { limit: 30 }),
        universalCommEngine.getNotificationPreferences(ident.systemCtx, ident.customerId),
        webPushService.listActiveSubscriptions(ident.systemCtx, ident.customerId),
      ]);
      const vapid = getRuntimeVapidKeys();
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        success: true,
        ...notifData,
        preferences: prefs,
        activeDeviceCount: devices.length,
        vapidPublicKey: vapid.publicKey,
      });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to load customer notifications.');
    }
  }
);

publicRelationshipRouter.post(
  '/:token/notifications/:id/read',
  rateLimit('relationship-notifs-read', 60, 60_000),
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
  rateLimit('relationship-notifs-read', 30, 60_000),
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
  rateLimit('relationship-prefs', 30, 60_000),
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
  rateLimit('relationship-push-sub', 20, 60_000),
  validateBody(customerPushSubSchema),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const subscription = await webPushService.registerSubscription(ident.systemCtx, {
        customerId: ident.customerId,
        ...req.body,
        userAgent: req.headers['user-agent'] || null,
      });
      await universalCommEngine.upsertNotificationPreferences(ident.systemCtx, ident.customerId, { webPushEnabled: true });
      const now = new Date().toISOString();
      try {
        getDb()
          .prepare(
            `INSERT OR IGNORE INTO customer_activities (
               id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
             ) VALUES (?, ?, ?, 'NOTIFICATIONS_ENABLED', 'Customer enabled browser notifications', ?, 'RELATIONSHIP_SPACE', ?, 'customer', ?, ?)`
          )
          .run(
            `act_${crypto.randomUUID().slice(0, 12)}`,
            ident.organizationId,
            ident.customerId,
            JSON.stringify({ subscriptionId: subscription.id, deviceLabel: subscription.deviceLabel }),
            `push_sub:${subscription.id}:${now.slice(0, 10)}`,
            now,
            now
          );
      } catch {}
      res.status(201).json({ success: true, subscription });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to enable browser notifications.');
    }
  }
);

publicRelationshipRouter.delete(
  '/:token/notifications/push-subscribe',
  rateLimit('relationship-push-unsub', 20, 60_000),
  validateBody(customerPushUnsubSchema),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      await webPushService.unsubscribe(ident.systemCtx, {
        customerId: ident.customerId,
        endpoint: req.body?.endpoint,
      });
      const remaining = await webPushService.listActiveSubscriptions(ident.systemCtx, ident.customerId);
      if (remaining.length === 0) {
        await universalCommEngine.upsertNotificationPreferences(ident.systemCtx, ident.customerId, { webPushEnabled: false });
      }
      const now = new Date().toISOString();
      try {
        getDb()
          .prepare(
            `INSERT OR IGNORE INTO customer_activities (
               id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
             ) VALUES (?, ?, ?, 'NOTIFICATIONS_DISABLED', 'Customer disabled browser notifications', ?, 'RELATIONSHIP_SPACE', ?, 'customer', ?, ?)`
          )
          .run(
            `act_${crypto.randomUUID().slice(0, 12)}`,
            ident.organizationId,
            ident.customerId,
            JSON.stringify({ remainingDevices: remaining.length }),
            `push_unsub:${ident.customerId}:${now.slice(0, 13)}`,
            now,
            now
          );
      } catch {}
      res.json({ success: true, remainingActiveDevices: remaining.length });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to disable browser notifications.');
    }
  }
);

publicRelationshipRouter.post(
  '/:token/requests',
  rateLimit('relationship-cust-request', 15, 60_000),
  validateBody(customerRequestSchema),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const subject = (req.body.subject || 'Customer Inquiry from Personal Space').trim();
      const message = req.body.message.trim();
      const now = new Date().toISOString();
      const reqId = `creq_${crypto.randomUUID().slice(0, 12)}`;

      try {
        getDb()
          .prepare(
            `INSERT OR IGNORE INTO customer_activities (
               id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
             ) VALUES (?, ?, ?, 'CUSTOMER_REQUEST', ?, ?, 'RELATIONSHIP_SPACE', ?, 'customer', ?, ?)`
          )
          .run(
            `act_${crypto.randomUUID().slice(0, 12)}`,
            ident.organizationId,
            ident.customerId,
            `Customer submitted a request: ${subject}`,
            JSON.stringify({ requestId: reqId, subject, message }),
            `cust_req:${reqId}`,
            now,
            now
          );
      } catch {}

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
  '/:token/updates/:updateId/viewed',
  rateLimit('relationship-update-view', 60, 60_000),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveBearerOrVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const updateId = String(req.params.updateId || '').trim();
      const now = new Date().toISOString();
      const db = getDb();
      const info = db
        .prepare(
          `UPDATE business_update_deliveries
           SET viewed_at = COALESCE(viewed_at, ?), updated_at = ?
           WHERE organization_id = ? AND update_id = ? AND customer_id = ? AND channel = 'PERSONAL_SPACE'`
        )
        .run(now, now, ident.organizationId, updateId, ident.customerId);
      if (info.changes > 0) {
        try {
          db.prepare(
            `INSERT OR IGNORE INTO customer_activities (
               id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
             ) VALUES (?, ?, ?, 'UPDATE_VIEWED', 'Customer viewed a published update', ?, 'RELATIONSHIP_SPACE', ?, 'customer', ?, ?)`
          ).run(
            `act_${crypto.randomUUID().slice(0, 12)}`,
            ident.organizationId,
            ident.customerId,
            JSON.stringify({ updateId }),
            `upd_view:${updateId}:${ident.customerId}`,
            now,
            now
          );
        } catch {}
      }
      res.json({ success: true, recorded: info.changes > 0 });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to record update view.');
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
      try {
        getDb()
          .prepare(
            `INSERT OR IGNORE INTO customer_activities (
               id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
             ) VALUES (?, ?, ?, 'WHATSAPP_REVIEW_OPENED', 'Employee opened WhatsApp message for review', ?, 'CRM_WHATSAPP', ?, ?, ?, ?)`
          )
          .run(
            `act_${crypto.randomUUID().slice(0, 12)}`,
            ctx.organizationId,
            customerId,
            JSON.stringify({ includedPersonalLink: Boolean(req.body?.includedPersonalLink) }),
            `wa_review:${customerId}:${now.slice(0, 16)}`,
            actor,
            now,
            now
          );
      } catch {}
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

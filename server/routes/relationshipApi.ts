import crypto from 'crypto';
import express, { Request, Response } from 'express';
import { z } from 'zod';
import { getDb } from '../db/database.ts';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { customerAiCompanionService } from '../services/ai/customerAiCompanionService.ts';
import { universalCommEngine } from '../services/communications/universalCommEngine.ts';
import { getRuntimeVapidKeys, webPushService } from '../services/communications/webPushService.ts';
import { notificationIntelligenceService } from '../services/notifications/notificationIntelligenceService.ts';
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
}).strict();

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

// Phase 6: Customer Relationship Space Notification Center & Browser Push Opt-In
publicRelationshipRouter.get(
  '/:token/notifications',
  rateLimit('relationship-notifs', 60, 60_000),
  async (req: Request, res: Response) => {
    try {
      const ident = await resolveVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const [notifData, prefs] = await Promise.all([
        notificationIntelligenceService.listCustomerNotifications(ident.organizationId, ident.customerId, { limit: 30 }),
        universalCommEngine.getNotificationPreferences(ident.systemCtx, ident.customerId),
      ]);
      const vapid = getRuntimeVapidKeys();
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, ...notifData, preferences: prefs, vapidPublicKey: vapid.publicKey });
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
      const ident = await resolveVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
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
      const ident = await resolveVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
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
      const ident = await resolveVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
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
      const ident = await resolveVerifiedCustomerIdentity(String(req.params.token || ''), String(req.headers.authorization || ''));
      const subscription = await webPushService.registerSubscription(ident.systemCtx, {
        customerId: ident.customerId,
        ...req.body,
        userAgent: req.headers['user-agent'] || null,
      });
      await universalCommEngine.upsertNotificationPreferences(ident.systemCtx, ident.customerId, { webPushEnabled: true });
      res.status(201).json({ success: true, subscription });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to enable browser notifications.');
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
      res.json({ success: true, relationshipSpace: detail });
    } catch (err) {
      handleRelationshipError(res, err, 'Failed to load customer relationship space.');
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
      res.status(result.created ? 201 : 200).json({ success: true, ...result });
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
      res.json({ success: true, ...result });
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
      res.status(201).json({ success: true, ...result });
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

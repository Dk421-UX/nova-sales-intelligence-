// VIYAAN CONNECT Phase 3 — Customer Portal REST API (/api/portal/:orgSlug/*)
// Strict security boundary:
// 1. Only accepts PORTAL_CUSTOMER scoped JWTs matching the resolved organizationId.
// 2. Customers can ONLY access their own conversations, PUBLIC messages, and PUBLIC attachments.
// 3. INTERNAL_NOTE messages & staff metadata are NEVER returned on any portal endpoint.

import express, { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { config } from '../config.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { connectRepository } from '../repositories/connectRepository.ts';
import { attachmentService, MAX_CONNECT_ATTACHMENT_BYTES } from '../services/connect/attachmentService.ts';
import {
  portalAuthService,
  PortalJwtPayload,
  resolvePortalOrganizationBySlug,
  verifyPortalJwt,
} from '../services/connect/portalAuthService.ts';
import { issueWsTicket } from '../services/connect/realtimeGateway.ts';
import { notificationIntelligenceService } from '../services/notifications/notificationIntelligenceService.ts';
import { TenantDomainError } from '../services/tenant/types.ts';

export const portalRouter = express.Router();

interface PortalRequest extends Request {
  portalOrg?: { id: string; slug: string; displayName: string; branding: Record<string, any> };
  portalCustomer?: PortalJwtPayload;
  portalAccessToken?: string;
}

const attachmentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_CONNECT_ATTACHMENT_BYTES, files: 1 },
});

function handlePortalError(res: Response, err: any, fallback: string) {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: { code: err.code, message: err.message } });
  }
  const status = err?.code === 'LIMIT_FILE_SIZE' ? 413 : 500;
  return res.status(status).json({
    error: {
      code: err?.code || 'PORTAL_ERROR',
      message: status === 413 ? 'Attachment exceeds the 5 MB size limit.' : fallback,
    },
  });
}

async function resolveOrgMiddleware(req: PortalRequest, res: Response, next: NextFunction) {
  try {
    req.portalOrg = await resolvePortalOrganizationBySlug(String(req.params.orgSlug || ''));
    next();
  } catch (err) {
    handlePortalError(res, err, 'Unable to resolve organization portal.');
  }
}

async function authenticatePortalCustomer(req: PortalRequest, res: Response, next: NextFunction) {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const payload = await verifyPortalJwt(token, req.portalOrg?.id);
    req.portalCustomer = payload;
    req.portalAccessToken = token;
    next();
  } catch (err) {
    handlePortalError(res, err, 'Customer portal authentication failed.');
  }
}

const registerSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(8).max(256),
  displayName: z.string().trim().min(1).max(140),
  phone: z.string().trim().max(32).optional(),
}).strict();

const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(256),
}).strict();

const refreshSchema = z.object({
  refreshToken: z.string().min(20).max(512),
}).strict();

const logoutSchema = z.object({
  refreshToken: z.string().max(512).optional(),
}).strict();

const resetRequestSchema = z.object({
  email: z.string().trim().email().max(254),
}).strict();

const resetConfirmSchema = z.object({
  token: z.string().min(10).max(256),
  newPassword: z.string().min(8).max(256),
}).strict();

const profileUpdateSchema = z.object({
  displayName: z.string().trim().min(1).max(140).optional(),
  notificationPrefs: z.object({
    emailReplies: z.boolean().optional(),
    portalAlerts: z.boolean().optional(),
    campaignUpdates: z.boolean().optional(),
  }).strict().optional(),
}).strict();

const createConvSchema = z.object({
  subject: z.string().trim().min(1).max(180),
  initialMessage: z.string().trim().min(1).max(4000),
  clientMessageId: z.string().trim().max(120).optional(),
}).strict();

const postMsgSchema = z.object({
  bodyText: z.string().trim().min(1).max(4000),
  clientMessageId: z.string().trim().max(120).optional(),
}).strict();

// 1. Public Portal Branding (Safe organization display info only — zero private data)
portalRouter.get('/:orgSlug/branding', rateLimit('portal-branding', 120, 60_000), resolveOrgMiddleware, (req: PortalRequest, res: Response) => {
  res.json({
    success: true,
    organization: {
      slug: req.portalOrg!.slug,
      displayName: req.portalOrg!.displayName,
      branding: req.portalOrg!.branding,
    },
  });
});

// 2. Customer Auth: Register, Login, Refresh, Logout, Password Reset
portalRouter.post(
  '/:orgSlug/auth/register',
  rateLimit('portal-register', 20, 15 * 60_000),
  resolveOrgMiddleware,
  validateBody(registerSchema),
  async (req: PortalRequest, res: Response) => {
    try {
      const result = await portalAuthService.registerCustomer(req.portalOrg!.slug, req.body, {
        userAgent: String(req.headers['user-agent'] || ''),
        ip: req.ip,
      });
      res.status(201).json({ success: true, ...result, accessTokenExpiresIn: config.accessTokenExpiresIn });
    } catch (err) {
      handlePortalError(res, err, 'Customer portal registration failed.');
    }
  }
);

portalRouter.post(
  '/:orgSlug/auth/login',
  rateLimit('portal-login', 25, 15 * 60_000),
  resolveOrgMiddleware,
  validateBody(loginSchema),
  async (req: PortalRequest, res: Response) => {
    try {
      const result = await portalAuthService.loginCustomer(req.portalOrg!.slug, req.body, {
        userAgent: String(req.headers['user-agent'] || ''),
        ip: req.ip,
      });
      res.json({ success: true, ...result, accessTokenExpiresIn: config.accessTokenExpiresIn });
    } catch (err) {
      handlePortalError(res, err, 'Customer portal sign-in failed.');
    }
  }
);

portalRouter.post(
  '/:orgSlug/auth/refresh',
  rateLimit('portal-refresh', 60, 15 * 60_000),
  resolveOrgMiddleware,
  validateBody(refreshSchema),
  async (req: PortalRequest, res: Response) => {
    try {
      const result = await portalAuthService.refreshPortalSession(req.portalOrg!.slug, req.body.refreshToken, {
        userAgent: String(req.headers['user-agent'] || ''),
        ip: req.ip,
      });
      res.json({ success: true, ...result, accessTokenExpiresIn: config.accessTokenExpiresIn });
    } catch (err) {
      handlePortalError(res, err, 'Unable to refresh customer portal session.');
    }
  }
);

portalRouter.post(
  '/:orgSlug/auth/logout',
  resolveOrgMiddleware,
  authenticatePortalCustomer,
  validateBody(logoutSchema),
  async (req: PortalRequest, res: Response) => {
    try {
      await portalAuthService.logoutPortal(
        req.portalOrg!.id,
        req.portalAccessToken,
        req.body.refreshToken,
        req.portalCustomer!.portalAccountId
      );
      res.json({ success: true, message: 'Signed out of customer portal.' });
    } catch (err) {
      handlePortalError(res, err, 'Failed to sign out.');
    }
  }
);

portalRouter.post(
  '/:orgSlug/auth/request-reset',
  rateLimit('portal-reset-req', 10, 15 * 60_000),
  resolveOrgMiddleware,
  validateBody(resetRequestSchema),
  async (req: PortalRequest, res: Response) => {
    try {
      const result = await portalAuthService.requestPasswordReset(req.portalOrg!.slug, req.body.email);
      res.json({
        success: true,
        message: 'If an account matches that email, password reset instructions have been issued.',
        ...(config.nodeEnv === 'test' && result.resetToken ? { resetToken: result.resetToken } : {}),
      });
    } catch (err) {
      handlePortalError(res, err, 'Unable to process password reset request.');
    }
  }
);

portalRouter.post(
  '/:orgSlug/auth/confirm-reset',
  rateLimit('portal-reset-confirm', 15, 15 * 60_000),
  resolveOrgMiddleware,
  validateBody(resetConfirmSchema),
  async (req: PortalRequest, res: Response) => {
    try {
      await portalAuthService.confirmPasswordReset(req.portalOrg!.slug, req.body.token, req.body.newPassword);
      res.json({ success: true, message: 'Password updated. Please sign in with your new password.' });
    } catch (err) {
      handlePortalError(res, err, 'Unable to reset password.');
    }
  }
);

// 3. Profile & Notification Preferences
portalRouter.get('/:orgSlug/me', resolveOrgMiddleware, authenticatePortalCustomer, async (req: PortalRequest, res: Response) => {
  try {
    const account = await portalAuthService.getAccountById(req.portalOrg!.id, req.portalCustomer!.portalAccountId);
    if (!account) return res.status(404).json({ error: { code: 'PORTAL_ACCOUNT_NOT_FOUND', message: 'Account not found.' } });
    res.json({ success: true, account });
  } catch (err) {
    handlePortalError(res, err, 'Failed to load profile.');
  }
});

portalRouter.patch(
  '/:orgSlug/me',
  resolveOrgMiddleware,
  authenticatePortalCustomer,
  validateBody(profileUpdateSchema),
  async (req: PortalRequest, res: Response) => {
    try {
      const account = await portalAuthService.updateProfileAndPrefs(
        req.portalOrg!.id,
        req.portalCustomer!.portalAccountId,
        req.body
      );
      res.json({ success: true, account });
    } catch (err) {
      handlePortalError(res, err, 'Failed to update profile.');
    }
  }
);

// 4. Single-Use WebSocket Handshake Ticket (PORTAL_CUSTOMER scope bound strictly to org + customerId)
portalRouter.post(
  '/:orgSlug/ws-ticket',
  rateLimit('portal-ws-ticket', 60, 60_000),
  resolveOrgMiddleware,
  authenticatePortalCustomer,
  (req: PortalRequest, res: Response) => {
    const issued = issueWsTicket({
      organizationId: req.portalOrg!.id,
      subjectType: 'PORTAL_CUSTOMER',
      subjectId: req.portalCustomer!.customerId,
      displayName: req.portalCustomer!.displayName,
    });
    res.json({ success: true, ...issued, wsPath: '/ws/connect' });
  }
);

// 4b. Customer Persistent Notifications (Strictly scoped to req.portalOrg.id + req.portalCustomer.customerId)
portalRouter.get(
  '/:orgSlug/notifications',
  rateLimit('portal-notifs', 60, 60_000),
  resolveOrgMiddleware,
  authenticatePortalCustomer,
  async (req: PortalRequest, res: Response) => {
    try {
      const rawLimit = Number(req.query.limit);
      const rawOffset = Number(req.query.offset);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 25;
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.min(10_000, Math.floor(rawOffset)) : 0;
      const unreadOnly = String(req.query.unreadOnly || '').toLowerCase() === 'true';
      const data = await notificationIntelligenceService.listCustomerNotifications(
        req.portalOrg!.id,
        req.portalCustomer!.customerId,
        { limit, offset, unreadOnly }
      );
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, ...data });
    } catch (err) {
      handlePortalError(res, err, 'Failed to load notifications.');
    }
  }
);

portalRouter.post(
  '/:orgSlug/notifications/:id/read',
  rateLimit('portal-notifs-read', 60, 60_000),
  resolveOrgMiddleware,
  authenticatePortalCustomer,
  async (req: PortalRequest, res: Response) => {
    try {
      const notification = await notificationIntelligenceService.markRead(
        req.portalOrg!.id,
        'CUSTOMER',
        String(req.params.id),
        { customerId: req.portalCustomer!.customerId }
      );
      res.json({ success: true, notification });
    } catch (err) {
      handlePortalError(res, err, 'Failed to mark notification as read.');
    }
  }
);

portalRouter.post(
  '/:orgSlug/notifications/read-all',
  rateLimit('portal-notifs-read', 30, 60_000),
  resolveOrgMiddleware,
  authenticatePortalCustomer,
  async (req: PortalRequest, res: Response) => {
    try {
      const updatedCount = await notificationIntelligenceService.markAllRead(
        req.portalOrg!.id,
        'CUSTOMER',
        { customerId: req.portalCustomer!.customerId }
      );
      res.json({ success: true, updatedCount });
    } catch (err) {
      handlePortalError(res, err, 'Failed to mark all notifications as read.');
    }
  }
);

// 5. Conversations & Messages (Strictly scoped to req.portalCustomer.customerId + PUBLIC messages only)
portalRouter.get(
  '/:orgSlug/conversations',
  resolveOrgMiddleware,
  authenticatePortalCustomer,
  async (req: PortalRequest, res: Response) => {
    try {
      const conversations = await connectRepository.listCustomerPortalConversations(
        req.portalOrg!.id,
        req.portalCustomer!.customerId
      );
      res.json({ success: true, conversations });
    } catch (err) {
      handlePortalError(res, err, 'Failed to load conversations.');
    }
  }
);

portalRouter.post(
  '/:orgSlug/conversations',
  rateLimit('portal-create-conv', 20, 60_000),
  resolveOrgMiddleware,
  authenticatePortalCustomer,
  validateBody(createConvSchema),
  async (req: PortalRequest, res: Response) => {
    try {
      const created = await connectRepository.createCustomerPortalConversation({
        organizationId: req.portalOrg!.id,
        customerId: req.portalCustomer!.customerId,
        customerName: req.portalCustomer!.displayName,
        subject: req.body.subject,
        initialMessage: req.body.initialMessage,
        clientMessageId: req.body.clientMessageId,
      });
      res.status(201).json({ success: true, ...created });
    } catch (err) {
      handlePortalError(res, err, 'Failed to create conversation.');
    }
  }
);

portalRouter.get(
  '/:orgSlug/conversations/:conversationId',
  resolveOrgMiddleware,
  authenticatePortalCustomer,
  async (req: PortalRequest, res: Response) => {
    try {
      const convId = String(req.params.conversationId || '');
      const detail = await connectRepository.getCustomerPortalMessages(
        req.portalOrg!.id,
        req.portalCustomer!.customerId,
        convId
      );
      if (!detail) {
        return res.status(404).json({ error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found.' } });
      }
      const attachments = await attachmentService.listConversationAttachments({
        organizationId: req.portalOrg!.id,
        conversationId: convId,
        customerOnly: true,
        customerId: req.portalCustomer!.customerId,
      });
      res.json({ success: true, ...detail, attachments });
    } catch (err) {
      handlePortalError(res, err, 'Failed to load conversation messages.');
    }
  }
);

portalRouter.post(
  '/:orgSlug/conversations/:conversationId/messages',
  rateLimit('portal-post-msg', 60, 60_000),
  resolveOrgMiddleware,
  authenticatePortalCustomer,
  validateBody(postMsgSchema),
  async (req: PortalRequest, res: Response) => {
    try {
      const message = await connectRepository.postCustomerPortalMessage({
        organizationId: req.portalOrg!.id,
        customerId: req.portalCustomer!.customerId,
        customerName: req.portalCustomer!.displayName,
        conversationId: String(req.params.conversationId || ''),
        bodyText: req.body.bodyText,
        clientMessageId: req.body.clientMessageId,
      });
      res.status(201).json({ success: true, message });
    } catch (err) {
      handlePortalError(res, err, 'Failed to send message.');
    }
  }
);

// 6. Customer Attachment Upload & Authorized Private Download
portalRouter.post(
  '/:orgSlug/conversations/:conversationId/attachments',
  rateLimit('portal-upload', 20, 60_000),
  resolveOrgMiddleware,
  authenticatePortalCustomer,
  attachmentUpload.single('file'),
  async (req: PortalRequest, res: Response) => {
    try {
      const file = (req as any).file as Express.Multer.File | undefined;
      if (!file) {
        return res.status(400).json({ error: { code: 'FILE_REQUIRED', message: 'Please attach a file.' } });
      }
      const convId = String(req.params.conversationId || '');
      const caption = String(req.body?.caption || '').trim().slice(0, 500) || `Attached file: ${file.originalname}`;

      // Validate file BEFORE creating message so rejected uploads never create stray messages!
      attachmentService.validateFileBuffer(file.originalname, file.buffer);

      const message = await connectRepository.postCustomerPortalMessage({
        organizationId: req.portalOrg!.id,
        customerId: req.portalCustomer!.customerId,
        customerName: req.portalCustomer!.displayName,
        conversationId: convId,
        bodyText: caption,
      });

      const saved = await attachmentService.saveAttachment({
        organizationId: req.portalOrg!.id,
        conversationId: convId,
        messageId: message.id,
        uploadedByType: 'CUSTOMER',
        uploadedById: req.portalCustomer!.customerId,
        originalFilename: file.originalname,
        buffer: file.buffer,
      });

      res.status(201).json({
        success: true,
        message,
        attachment: {
          id: saved.id,
          conversationId: convId,
          messageId: saved.message_id,
          originalFilename: saved.original_filename,
          mimeType: saved.mime_type,
          sizeBytes: saved.byte_size,
          uploadedByType: saved.uploaded_by_type,
          createdAt: saved.created_at,
        },
      });
    } catch (err) {
      handlePortalError(res, err, 'Failed to upload attachment.');
    }
  }
);

portalRouter.get(
  '/:orgSlug/attachments/:attachmentId/download',
  resolveOrgMiddleware,
  authenticatePortalCustomer,
  async (req: PortalRequest, res: Response) => {
    try {
      const result = await attachmentService.readAuthorizedAttachment({
        organizationId: req.portalOrg!.id,
        attachmentId: String(req.params.attachmentId || ''),
        customerId: req.portalCustomer!.customerId,
      });
      if (!result) {
        return res.status(404).json({ error: { code: 'ATTACHMENT_NOT_FOUND', message: 'Attachment not found.' } });
      }
      res.setHeader('Content-Type', result.record.mime_type);
      res.setHeader('Content-Disposition', `attachment; filename="${result.record.original_filename.replace(/"/g, '')}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(result.buffer);
    } catch (err) {
      handlePortalError(res, err, 'Failed to download attachment.');
    }
  }
);

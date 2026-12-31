// VIYAAN CONNECT Phase 2 — Unified Shared Business Inbox & Realtime Ticket Router
// Enforces server-derived TenantContext, RBAC permissions, and strict Zod body validation.

import { Response, Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { connectRepository } from '../repositories/connectRepository.ts';
import { teamAndNotificationRepository } from '../repositories/teamAndNotificationRepository.ts';
import { attachmentService, MAX_CONNECT_ATTACHMENT_BYTES } from '../services/connect/attachmentService.ts';
import { connectIntelligenceService } from '../services/connect/connectIntelligenceService.ts';
import {
  ALLOWED_WORKFLOW_ACTIONS,
  ALLOWED_WORKFLOW_TRIGGERS,
  connectWorkflowAndAnalyticsService,
} from '../services/connect/connectWorkflowAndAnalyticsService.ts';
import { transactionalEmailService } from '../services/connect/transactionalEmailService.ts';
import { getConnectRealtimeStats, issueWsTicket } from '../services/connect/realtimeGateway.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { withSaasTenant } from './saasApi.ts';

const staffAttachmentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_CONNECT_ATTACHMENT_BYTES, files: 1 },
});

function handleConnectError(res: Response, err: unknown, fallback = 'Connect request failed.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  console.error('[VIYAAN CONNECT API Error]', { message: err instanceof Error ? err.message : 'unknown error' });
  return res.status(500).json({ error: fallback });
}

const channelEnum = z.enum(['PORTAL_CHAT', 'EMAIL_SMTP', 'WHATSAPP_OFFICIAL', 'SMS_DLT', 'TELEGRAM_BOT']);
const statusEnum = z.enum(['OPEN', 'PENDING_CUSTOMER', 'SNOOZED', 'RESOLVED']);
const priorityEnum = z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']);

const createTeamSchema = z.object({
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(400).nullable().optional(),
  slaFirstResponseMinutes: z.number().int().min(1).max(10080).nullable().optional(),
  slaResolutionMinutes: z.number().int().min(1).max(43200).nullable().optional(),
  memberUserIds: z.array(z.string().trim().min(1).max(160)).max(100).optional(),
}).strict();

const createConversationSchema = z.object({
  customerId: z.string().trim().min(1).max(160),
  channelType: channelEnum.optional(),
  subject: z.string().trim().max(240).nullable().optional(),
  priority: priorityEnum.optional(),
  assignedTeamId: z.string().trim().max(160).nullable().optional(),
  assignedUserId: z.string().trim().max(160).nullable().optional(),
  linkedCampaignId: z.string().trim().max(160).nullable().optional(),
  linkedProjectId: z.string().trim().max(160).nullable().optional(),
  initialMessage: z.string().trim().max(8000).nullable().optional(),
}).strict();

const messageBodySchema = z.object({
  bodyText: z.string().trim().min(1).max(8000),
  clientMessageId: z.string().trim().min(2).max(160).nullable().optional(),
}).strict();

const assignSchema = z.object({
  assignedUserId: z.string().trim().max(160).nullable().optional(),
  assignedTeamId: z.string().trim().max(160).nullable().optional(),
  expectedUpdatedAt: z.string().trim().max(64).nullable().optional(),
}).strict();

const updateStatusSchema = z.object({
  status: statusEnum,
  priority: priorityEnum.optional(),
}).strict();

export const connectRouter = Router();

// Single-use 30-second WebSocket handshake ticket (prevents JWT exposure in WS URL query strings)
connectRouter.post(
  '/ws-ticket',
  authenticateToken,
  withSaasTenant('org:read'),
  rateLimit('connect_ws_ticket', 60, 60_000, { keyStrategy: 'user_or_tenant' }),
  (req: AuthRequest, res: Response) => {
    try {
      const ctx = req.tenantContext!;
      const issued = issueWsTicket({
        organizationId: ctx.organizationId,
        subjectType: 'STAFF',
        subjectId: ctx.userId || req.user!.id,
        displayName: req.user?.fullName || req.user?.username || 'Staff',
      });
      res.json({ success: true, ...issued, wsPath: '/ws/connect' });
    } catch (err) {
      handleConnectError(res, err, 'Failed to issue WebSocket ticket.');
    }
  }
);

// Hub Summary & Realtime Status
connectRouter.get('/hub/summary', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const summary = await connectRepository.getHubSummary(req.tenantContext!);
    res.json({ success: true, summary, realtime: getConnectRealtimeStats() });
  } catch (err) {
    handleConnectError(res, err, 'Failed to load Communication Hub summary.');
  }
});

// Team Queues
connectRouter.get('/teams', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const teams = await connectRepository.listTeams(req.tenantContext!);
    res.json({ success: true, teams });
  } catch (err) {
    handleConnectError(res, err, 'Failed to load teams.');
  }
});

connectRouter.post('/teams', authenticateToken, withSaasTenant('org:manage'), validateBody(createTeamSchema), async (req: AuthRequest, res: Response) => {
  try {
    const team = await connectRepository.createTeam(req.tenantContext!, req.body);
    res.status(201).json({ success: true, team });
  } catch (err) {
    handleConnectError(res, err, 'Failed to create team.');
  }
});

// Unified Shared Business Inbox Listing
connectRouter.get('/inbox', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const conversations = await connectRepository.listConversations(req.tenantContext!, {
      status: req.query.status ? String(req.query.status) : undefined,
      channelType: req.query.channelType ? String(req.query.channelType) : undefined,
      assignedTo: req.query.assignedTo ? String(req.query.assignedTo) : undefined,
      teamId: req.query.teamId ? String(req.query.teamId) : undefined,
      priority: req.query.priority ? String(req.query.priority) : undefined,
      q: req.query.q ? String(req.query.q) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : 50,
      offset: req.query.offset ? Number(req.query.offset) : 0,
    });
    res.json({ success: true, conversations });
  } catch (err) {
    handleConnectError(res, err, 'Failed to load Shared Business Inbox.');
  }
});

// Create New Conversation
connectRouter.post('/conversations', authenticateToken, withSaasTenant('properties:write'), validateBody(createConversationSchema), async (req: AuthRequest, res: Response) => {
  try {
    const created = await connectRepository.createConversation(req.tenantContext!, {
      ...req.body,
      senderName: req.user?.fullName || req.user?.username || 'Staff',
    });
    res.status(201).json({ success: true, ...created });
  } catch (err) {
    handleConnectError(res, err, 'Failed to create conversation.');
  }
});

// Get Conversation Detail (includes PUBLIC messages & staff-only INTERNAL_NOTE messages)
connectRouter.get('/conversations/:id', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const detail = await connectRepository.getConversationDetail(req.tenantContext!, String(req.params.id));
    if (!detail) return res.status(404).json({ error: 'Conversation not found in this organization.', code: 'CONVERSATION_NOT_FOUND' });
    res.json({ success: true, ...detail });
  } catch (err) {
    handleConnectError(res, err, 'Failed to load conversation.');
  }
});

// Send Customer-Facing PUBLIC Reply (requires properties:write — VIEWER denied!)
connectRouter.post(
  '/conversations/:id/reply',
  authenticateToken,
  withSaasTenant('properties:write'),
  rateLimit('connect_reply', 60, 60_000, { keyStrategy: 'user_or_tenant' }),
  validateBody(messageBodySchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const message = await connectRepository.postMessage(req.tenantContext!, String(req.params.id), {
        bodyText: req.body.bodyText,
        visibility: 'PUBLIC',
        senderName: req.user?.fullName || req.user?.username || 'Staff',
        clientMessageId: req.body.clientMessageId || null,
      });
      res.status(201).json({ success: true, message });
    } catch (err) {
      handleConnectError(res, err, 'Failed to send reply.');
    }
  }
);

// Add Staff-Only INTERNAL_NOTE (NEVER exposed to customer portal!)
connectRouter.post(
  '/conversations/:id/internal-notes',
  authenticateToken,
  withSaasTenant('properties:write'),
  rateLimit('connect_note', 60, 60_000, { keyStrategy: 'user_or_tenant' }),
  validateBody(messageBodySchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const message = await connectRepository.postMessage(req.tenantContext!, String(req.params.id), {
        bodyText: req.body.bodyText,
        visibility: 'INTERNAL_NOTE',
        senderName: req.user?.fullName || req.user?.username || 'Staff',
        clientMessageId: req.body.clientMessageId || null,
      });
      res.status(201).json({ success: true, message });
    } catch (err) {
      handleConnectError(res, err, 'Failed to save internal note.');
    }
  }
);

// Assign Conversation to Agent or Team (Optimistic concurrency supported via expectedUpdatedAt)
connectRouter.patch(
  '/conversations/:id/assign',
  authenticateToken,
  withSaasTenant('properties:write'),
  validateBody(assignSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const conversation = await connectRepository.assignConversation(req.tenantContext!, String(req.params.id), req.body);
      res.json({ success: true, conversation });
    } catch (err) {
      handleConnectError(res, err, 'Failed to assign conversation.');
    }
  }
);

// Update Conversation Status / Priority
connectRouter.patch(
  '/conversations/:id/status',
  authenticateToken,
  withSaasTenant('properties:write'),
  validateBody(updateStatusSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const conversation = await connectRepository.updateConversationStatus(req.tenantContext!, String(req.params.id), req.body);
      res.json({ success: true, conversation });
    } catch (err) {
      handleConnectError(res, err, 'Failed to update conversation status.');
    }
  }
);

// List Attachments on a Conversation (Staff)
connectRouter.get(
  '/conversations/:id/attachments',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const attachments = await attachmentService.listConversationAttachments({
        organizationId: req.tenantContext!.organizationId,
        conversationId: String(req.params.id),
        tenantTxContext: req.tenantContext,
      });
      res.json({ success: true, attachments });
    } catch (err) {
      handleConnectError(res, err, 'Failed to load attachments.');
    }
  }
);

// Upload Staff Attachment to Conversation (PUBLIC or INTERNAL_NOTE visibility)
connectRouter.post(
  '/conversations/:id/attachments',
  authenticateToken,
  withSaasTenant('properties:write'),
  rateLimit('connect_upload', 30, 60_000, { keyStrategy: 'user_or_tenant' }),
  staffAttachmentUpload.single('file'),
  async (req: AuthRequest, res: Response) => {
    try {
      const file = (req as any).file as Express.Multer.File | undefined;
      if (!file) return res.status(400).json({ error: 'Attachment file is required.', code: 'FILE_REQUIRED' });
      const convId = String(req.params.id);
      const visibility = req.body?.visibility === 'INTERNAL_NOTE' ? 'INTERNAL_NOTE' : 'PUBLIC';
      const caption = String(req.body?.caption || '').trim().slice(0, 500) || `Attached file: ${file.originalname}`;

      attachmentService.validateFileBuffer(file.originalname, file.buffer);
      const message = await connectRepository.postMessage(req.tenantContext!, convId, {
        bodyText: caption,
        visibility,
        senderName: req.user?.fullName || req.user?.username || 'Staff',
      });
      const saved = await attachmentService.saveAttachment({
        organizationId: req.tenantContext!.organizationId,
        conversationId: convId,
        messageId: message.id,
        uploadedByType: 'STAFF',
        uploadedById: req.tenantContext!.userId,
        originalFilename: file.originalname,
        buffer: file.buffer,
        tenantTxContext: req.tenantContext,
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
      handleConnectError(res, err, 'Failed to upload attachment.');
    }
  }
);

// Download Authorized Private Attachment (Staff)
connectRouter.get(
  '/attachments/:attachmentId/download',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await attachmentService.readAuthorizedAttachment({
        organizationId: req.tenantContext!.organizationId,
        attachmentId: String(req.params.attachmentId),
        tenantTxContext: req.tenantContext,
      });
      if (!result) return res.status(404).json({ error: 'Attachment not found.', code: 'ATTACHMENT_NOT_FOUND' });
      res.setHeader('Content-Type', result.record.mime_type);
      res.setHeader('Content-Disposition', `attachment; filename="${result.record.original_filename.replace(/"/g, '')}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(result.buffer);
    } catch (err) {
      handleConnectError(res, err, 'Failed to download attachment.');
    }
  }
);

// ==========================================================================
// PHASE 4: INTERNAL TEAM CHANNELS, NOTIFICATIONS & TRANSACTIONAL EMAIL
// ==========================================================================

const createTeamChannelSchema = z.object({
  name: z.string().trim().min(1).max(120),
  channelType: z.enum(['TEAM_CHANNEL', 'DIRECT_MESSAGE']).optional(),
  teamId: z.string().trim().max(120).nullable().optional(),
  memberUserIds: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
}).strict();

const teamMsgSchema = z.object({
  bodyText: z.string().trim().min(1).max(4000),
}).strict();

const notifPrefsSchema = z.object({
  inAppEnabled: z.boolean().optional(),
  emailEnabled: z.boolean().optional(),
  pushEnabled: z.boolean().optional(),
  mutedCategories: z.array(z.string().trim().min(1).max(60)).max(25).optional(),
}).strict();

connectRouter.get('/team-channels', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const channels = await teamAndNotificationRepository.listTeamChannels(req.tenantContext!);
    res.json({ success: true, channels });
  } catch (err) {
    handleConnectError(res, err, 'Failed to list team channels.');
  }
});

connectRouter.post('/team-channels', authenticateToken, withSaasTenant('properties:write'), validateBody(createTeamChannelSchema), async (req: AuthRequest, res: Response) => {
  try {
    const channel = await teamAndNotificationRepository.createTeamChannel(req.tenantContext!, req.body);
    res.status(201).json({ success: true, channel });
  } catch (err) {
    handleConnectError(res, err, 'Failed to create team channel.');
  }
});

connectRouter.get('/team-channels/:channelId/messages', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const data = await teamAndNotificationRepository.listTeamMessages(req.tenantContext!, String(req.params.channelId));
    res.json({ success: true, ...data });
  } catch (err) {
    handleConnectError(res, err, 'Failed to load team messages.');
  }
});

connectRouter.post('/team-channels/:channelId/messages', authenticateToken, withSaasTenant('properties:write'), rateLimit('team_msg', 60, 60_000, { keyStrategy: 'user_or_tenant' }), validateBody(teamMsgSchema), async (req: AuthRequest, res: Response) => {
  try {
    const message = await teamAndNotificationRepository.postTeamMessage(
      req.tenantContext!,
      String(req.params.channelId),
      req.body.bodyText,
      req.user?.fullName || req.user?.username || 'Staff'
    );
    res.status(201).json({ success: true, message });
  } catch (err) {
    handleConnectError(res, err, 'Failed to post team message.');
  }
});

connectRouter.patch('/team-messages/:messageId', authenticateToken, withSaasTenant('properties:write'), validateBody(teamMsgSchema), async (req: AuthRequest, res: Response) => {
  try {
    const message = await teamAndNotificationRepository.editOrDeleteTeamMessage(req.tenantContext!, String(req.params.messageId), { mode: 'EDIT', bodyText: req.body.bodyText });
    res.json({ success: true, message });
  } catch (err) {
    handleConnectError(res, err, 'Failed to edit team message.');
  }
});

connectRouter.delete('/team-messages/:messageId', authenticateToken, withSaasTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const message = await teamAndNotificationRepository.editOrDeleteTeamMessage(req.tenantContext!, String(req.params.messageId), { mode: 'DELETE' });
    res.json({ success: true, message });
  } catch (err) {
    handleConnectError(res, err, 'Failed to delete team message.');
  }
});

connectRouter.get('/notifications', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const notifications = await teamAndNotificationRepository.listStaffNotifications(req.tenantContext!);
    res.json({ success: true, notifications });
  } catch (err) {
    handleConnectError(res, err, 'Failed to load notifications.');
  }
});

connectRouter.patch('/notifications/:id/read', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    await teamAndNotificationRepository.markNotificationRead(req.tenantContext!, String(req.params.id), Boolean(req.body?.dismiss));
    res.json({ success: true });
  } catch (err) {
    handleConnectError(res, err, 'Failed to update notification.');
  }
});

connectRouter.get('/notification-preferences', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const preferences = await teamAndNotificationRepository.getNotificationPreferences(req.tenantContext!);
    res.json({ success: true, preferences });
  } catch (err) {
    handleConnectError(res, err, 'Failed to load notification preferences.');
  }
});

connectRouter.patch('/notification-preferences', authenticateToken, withSaasTenant('org:read'), validateBody(notifPrefsSchema), async (req: AuthRequest, res: Response) => {
  try {
    const preferences = await teamAndNotificationRepository.updateNotificationPreferences(req.tenantContext!, req.body);
    res.json({ success: true, preferences });
  } catch (err) {
    handleConnectError(res, err, 'Failed to save notification preferences.');
  }
});

connectRouter.post('/email/test-connection', authenticateToken, withSaasTenant('org:manage'), rateLimit('smtp_test', 10, 60_000, { keyStrategy: 'user_or_tenant' }), async (req: AuthRequest, res: Response) => {
  try {
    const result = await transactionalEmailService.testSmtpConnection(req.tenantContext!.organizationId);
    res.json({ success: true, ...result });
  } catch (err) {
    handleConnectError(res, err, 'Failed to test SMTP connection.');
  }
});

connectRouter.get('/email/logs', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const logs = await transactionalEmailService.listEmailLogs(req.tenantContext!.organizationId);
    res.json({ success: true, logs });
  } catch (err) {
    handleConnectError(res, err, 'Failed to load transactional email logs.');
  }
});

// ==========================================================================
// PHASE 5: AI CONVERSATION INTELLIGENCE (HUMAN-APPROVED), WORKFLOWS, ANALYTICS & PRIVACY
// ==========================================================================

const approveDraftSchema = z.object({
  editedReplyText: z.string().trim().min(1).max(4000).optional(),
}).strict();

const createWorkflowSchema = z.object({
  name: z.string().trim().min(1).max(140),
  description: z.string().trim().max(500).optional(),
  triggerEvent: z.enum(ALLOWED_WORKFLOW_TRIGGERS),
  conditions: z.record(z.string(), z.any()).optional(),
  actions: z.array(z.object({
    type: z.enum(ALLOWED_WORKFLOW_ACTIONS),
    params: z.record(z.string(), z.any()).optional(),
  }).strict()).min(1).max(5),
  maxExecutionsPerConversation: z.number().int().min(1).max(20).optional(),
}).strict();

const executeWorkflowSchema = z.object({
  conversationId: z.string().trim().max(120).nullable().optional(),
  triggerEvent: z.enum(ALLOWED_WORKFLOW_TRIGGERS),
  idempotencyKey: z.string().trim().min(4).max(160),
}).strict();

const privacyAnonymizeSchema = z.object({
  reason: z.string().trim().min(5).max(300),
  confirmed: z.boolean(),
}).strict();

connectRouter.post('/conversations/:id/ai-analyze', authenticateToken, withSaasTenant('org:read'), rateLimit('connect_ai', 30, 60_000, { keyStrategy: 'user_or_tenant' }), async (req: AuthRequest, res: Response) => {
  try {
    const suggestion = await connectIntelligenceService.analyzeConversationAndDraft(req.tenantContext!, String(req.params.id));
    res.status(201).json({ success: true, suggestion });
  } catch (err) {
    handleConnectError(res, err, 'Failed to analyze conversation.');
  }
});

connectRouter.get('/conversations/:id/ai-suggestions', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const suggestions = await connectIntelligenceService.listConversationSuggestions(req.tenantContext!, String(req.params.id));
    res.json({ success: true, suggestions });
  } catch (err) {
    handleConnectError(res, err, 'Failed to load AI suggestions.');
  }
});

connectRouter.post('/ai-suggestions/:id/approve-send', authenticateToken, withSaasTenant('properties:write'), validateBody(approveDraftSchema), async (req: AuthRequest, res: Response) => {
  try {
    const result = await connectIntelligenceService.approveAndSendAiDraft(req.tenantContext!, String(req.params.id), {
      editedReplyText: req.body.editedReplyText,
      senderName: req.user?.fullName || req.user?.username || 'Staff',
    });
    res.json({ success: true, ...result });
  } catch (err) {
    handleConnectError(res, err, 'Failed to approve and send AI draft.');
  }
});

connectRouter.post('/ai-suggestions/:id/dismiss', authenticateToken, withSaasTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    await connectIntelligenceService.dismissAiSuggestion(req.tenantContext!, String(req.params.id));
    res.json({ success: true });
  } catch (err) {
    handleConnectError(res, err, 'Failed to dismiss AI suggestion.');
  }
});

connectRouter.get('/workflows', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const workflows = await connectWorkflowAndAnalyticsService.listWorkflows(req.tenantContext!);
    res.json({ success: true, workflows });
  } catch (err) {
    handleConnectError(res, err, 'Failed to load workflows.');
  }
});

connectRouter.post('/workflows', authenticateToken, withSaasTenant('org:manage'), validateBody(createWorkflowSchema), async (req: AuthRequest, res: Response) => {
  try {
    const workflow = await connectWorkflowAndAnalyticsService.createWorkflow(req.tenantContext!, req.body);
    res.status(201).json({ success: true, workflow });
  } catch (err) {
    handleConnectError(res, err, 'Failed to create workflow.');
  }
});

connectRouter.patch('/workflows/:id', authenticateToken, withSaasTenant('org:manage'), async (req: AuthRequest, res: Response) => {
  try {
    await connectWorkflowAndAnalyticsService.toggleWorkflow(req.tenantContext!, String(req.params.id), Boolean(req.body?.isEnabled));
    res.json({ success: true });
  } catch (err) {
    handleConnectError(res, err, 'Failed to update workflow.');
  }
});

connectRouter.post('/workflows/:id/execute', authenticateToken, withSaasTenant('properties:write'), validateBody(executeWorkflowSchema), async (req: AuthRequest, res: Response) => {
  try {
    const result = await connectWorkflowAndAnalyticsService.executeWorkflowForEvent(req.tenantContext!, {
      workflowId: String(req.params.id),
      conversationId: req.body.conversationId || null,
      triggerEvent: req.body.triggerEvent,
      idempotencyKey: req.body.idempotencyKey,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    handleConnectError(res, err, 'Failed to execute workflow.');
  }
});

connectRouter.get('/workflow-runs', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const runs = await connectWorkflowAndAnalyticsService.listWorkflowRuns(req.tenantContext!);
    res.json({ success: true, runs });
  } catch (err) {
    handleConnectError(res, err, 'Failed to load workflow audit runs.');
  }
});

connectRouter.get('/analytics', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const analytics = await connectWorkflowAndAnalyticsService.getCommunicationAnalytics(req.tenantContext!);
    res.json({ success: true, analytics });
  } catch (err) {
    handleConnectError(res, err, 'Failed to calculate communication analytics.');
  }
});

connectRouter.post('/privacy/customers/:customerId/export', authenticateToken, withSaasTenant('org:manage'), async (req: AuthRequest, res: Response) => {
  try {
    const data = await connectWorkflowAndAnalyticsService.exportCustomerConnectData(
      req.tenantContext!,
      String(req.params.customerId),
      String(req.body?.reason || 'Authorized customer data export')
    );
    res.json({ success: true, exportData: data });
  } catch (err) {
    handleConnectError(res, err, 'Failed to export customer data.');
  }
});

connectRouter.post('/privacy/customers/:customerId/anonymize', authenticateToken, withSaasTenant('org:manage'), validateBody(privacyAnonymizeSchema), async (req: AuthRequest, res: Response) => {
  try {
    const result = await connectWorkflowAndAnalyticsService.anonymizeCustomerConnectData(
      req.tenantContext!,
      String(req.params.customerId),
      req.body.reason,
      req.body.confirmed
    );
    res.json({ success: true, ...result });
  } catch (err) {
    handleConnectError(res, err, 'Failed to anonymize customer record.');
  }
});

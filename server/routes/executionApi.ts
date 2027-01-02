/**
 * Communication Execution & Provider Governance API (`/api/crm/execution/*`).
 *
 * Architectural Execution Boundary (Stage 3B vs Stage 5.6):
 * - Provider Credential Management, Webhook Verification, Inbound Replies & Suppressions live here
 *   and serve the entire platform uniformly.
 * - `comm_executions` / `comm_execution_items` (POST /executions + POST /worker/tick) is the legacy
 *   Stage 5.6 explicit-tick Campaign Studio execution path preserved for backward compatibility.
 * - ALL unified bulk retention campaigns (`businessUpdateService`), high-volume chunked executions
 *   (`POST /campaigns/:campaignId/execute-chunked`), and Stage 3E automated retention rules route
 *   strictly through the single durable outbox (`comm_outbox_messages` + `DurableCommunicationWorker`).
 */
import { Response, Router } from 'express';
import { z } from 'zod';
import { config } from '../config.ts';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { executionRepository } from '../repositories/executionRepository.ts';
import { campaignLifecycleService } from '../services/campaigns/campaignLifecycleService.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { validateOpenWAGatewayUrl } from '../services/communications/providers/openwaGatewayService.ts';
import { validateOutboundUrlSyntax } from '../utils/ssrfGuard.ts';
import { withSaasTenant } from './saasApi.ts';

function handleExecError(res: Response, err: unknown, fallback = 'Communication execution request failed.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  console.error('[Execution API Error]', { message: err instanceof Error ? err.message : 'unknown error' });
  return res.status(500).json({ error: fallback });
}

const channelEnum = z.enum(['WHATSAPP_OFFICIAL', 'WHATSAPP_OPENWA', 'EMAIL_SMTP', 'SMS_DLT', 'TELEGRAM_BOT']);
const providerEnum = z.enum([
  'meta_whatsapp',
  'openwa_gateway',
  'configurable_email',
  'india_dlt_sms',
  'telegram_bot',
  'mock_whatsapp',
  'mock_email',
  'mock_sms',
  'mock_telegram',
]);

const upsertProviderSchema = z.object({
  channelType: channelEnum,
  providerName: providerEnum,
  displayLabel: z.string().trim().min(2).max(140).optional(),
  isEnabled: z.boolean().optional(),
  senderIdentifier: z.string().trim().max(180).nullable().optional(),
  senderVerified: z.boolean().optional(),
  businessAccountId: z.string().trim().max(180).nullable().optional(),
  apiVersion: z.string().trim().max(40).nullable().optional(),
  endpointUrl: z.string().trim().max(400).nullable().optional(),
  secretValue: z.string().max(1000).nullable().optional(),
  webhookSecret: z.string().max(500).nullable().optional(),
  rateLimitPerMinute: z.number().int().min(1).max(10000).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
}).strict();

const preflightSchema = z.object({
  campaignId: z.string().trim().min(1).max(160),
  providerTemplateName: z.string().trim().max(180).nullable().optional(),
  dltTemplateId: z.string().trim().max(180).nullable().optional(),
}).strict();

const createExecutionSchema = z.object({
  campaignId: z.string().trim().min(1).max(160),
  idempotencyKey: z.string().trim().min(4).max(160).optional(),
  maxAttempts: z.number().int().min(1).max(10).optional(),
  rateLimitPerMinute: z.number().int().min(1).max(10000).optional(),
  providerTemplateName: z.string().trim().max(180).nullable().optional(),
  dltTemplateId: z.string().trim().max(180).nullable().optional(),
}).strict();

const controlExecutionSchema = z.object({
  action: z.enum(['START', 'PAUSE', 'RESUME', 'CANCEL']),
  reason: z.string().trim().max(500).nullable().optional(),
}).strict();

const workerTickSchema = z.object({
  executionId: z.string().trim().max(160).optional(),
  batchSize: z.number().int().min(1).max(50).optional(),
}).strict();

const reconcileSchema = z.object({
  resolution: z.enum(['MARK_DELIVERED', 'MARK_FAILED', 'ALLOW_RESEND', 'CANCEL']),
  providerMessageId: z.string().trim().max(200).nullable().optional(),
  reason: z.string().trim().min(3).max(500),
}).strict();

const linkInboundSchema = z.object({
  customerId: z.string().trim().min(1).max(160),
}).strict();

export const executionRouter = Router();

// Provider Administration (Credentials encrypted server-side; ONLY masked hints returned)
executionRouter.get('/providers', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const data = await executionRepository.listProviderConfigs(req.tenantContext!);
    res.json({ success: true, ...data });
  } catch (err) {
    handleExecError(res, err, 'Failed to load provider configurations.');
  }
});

executionRouter.put('/providers', authenticateToken, withSaasTenant('org:manage'), validateBody(upsertProviderSchema), async (req: AuthRequest, res: Response) => {
  try {
    if (config.nodeEnv === 'production' && String(req.body.providerName || '').startsWith('mock_')) {
      return res.status(400).json({ error: 'Mock communication providers cannot be enabled in production.', code: 'MOCK_PROVIDER_DISABLED' });
    }
    if (req.body.endpointUrl) {
      if (req.body.providerName === 'openwa_gateway') {
        try {
          req.body.endpointUrl = validateOpenWAGatewayUrl(req.body.endpointUrl);
        } catch (urlErr: any) {
          return res.status(400).json({ error: urlErr?.message || 'Invalid OpenWA Gateway URL.', code: 'INVALID_PROVIDER_ENDPOINT' });
        }
      } else {
        req.body.endpointUrl = validateOutboundUrlSyntax(req.body.endpointUrl, {
          label: 'Provider endpoint URL',
          errorCode: 'INVALID_PROVIDER_ENDPOINT',
        });
      }
    }
    const data = await executionRepository.upsertProviderConfig(req.tenantContext!, req.body);
    res.json({ success: true, ...data });
  } catch (err) {
    handleExecError(res, err, 'Failed to save provider configuration.');
  }
});

executionRouter.post('/providers/:channelType/validate', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const parsed = channelEnum.safeParse(req.params.channelType);
    if (!parsed.success) return res.status(400).json({ error: 'Unsupported communication channel.' });
    const data = await executionRepository.validateProviderConfig(req.tenantContext!, parsed.data);
    res.json({ success: true, ...data });
  } catch (err) {
    handleExecError(res, err, 'Failed to validate provider configuration.');
  }
});

executionRouter.post(
  '/providers/:channelType/test-connection',
  rateLimit('comm_provider_test', 20, 60_000),
  authenticateToken,
  withSaasTenant('org:manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const parsed = channelEnum.safeParse(req.params.channelType);
      if (!parsed.success) return res.status(400).json({ error: 'Unsupported communication channel.' });
      const data = await executionRepository.testProviderConnection(req.tenantContext!, parsed.data);
      res.json({ success: true, ...data });
    } catch (err) {
      handleExecError(res, err, 'Failed to test provider connection.');
    }
  }
);

const testMessageSchema = z.object({
  recipientAddress: z.string().trim().min(3).max(240),
  subject: z.string().trim().max(240).nullable().optional(),
  bodyText: z.string().trim().min(1).max(4000),
  htmlBody: z.string().max(20000).nullable().optional(),
  providerTemplateName: z.string().trim().max(180).nullable().optional(),
  dltTemplateId: z.string().trim().max(180).nullable().optional(),
}).strict();

executionRouter.post(
  '/providers/:channelType/test-message',
  rateLimit('comm_provider_test_msg', 15, 60_000),
  authenticateToken,
  withSaasTenant('org:manage'),
  validateBody(testMessageSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const parsed = channelEnum.safeParse(req.params.channelType);
      if (!parsed.success) return res.status(400).json({ error: 'Unsupported communication channel.' });
      const data = await executionRepository.sendProviderTestMessage(req.tenantContext!, parsed.data, req.body);
      res.json({ success: true, ...data });
    } catch (err) {
      handleExecError(res, err, 'Failed to send test message.');
    }
  }
);

executionRouter.get('/providers/WHATSAPP_OFFICIAL/templates', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const data = await executionRepository.syncWhatsAppTemplates(req.tenantContext!);
    res.json({ success: true, ...data });
  } catch (err) {
    handleExecError(res, err, 'Failed to synchronize WhatsApp templates.');
  }
});

executionRouter.delete('/providers/:channelType', authenticateToken, withSaasTenant('org:manage'), async (req: AuthRequest, res: Response) => {
  try {
    const parsed = channelEnum.safeParse(req.params.channelType);
    if (!parsed.success) return res.status(400).json({ error: 'Unsupported communication channel.' });
    const data = await executionRepository.disconnectProviderConfig(req.tenantContext!, parsed.data);
    res.json({ success: true, ...data });
  } catch (err) {
    handleExecError(res, err, 'Failed to disconnect provider.');
  }
});

// Preflight & Execution Lifecycle
executionRouter.post('/preflight', authenticateToken, withSaasTenant('properties:read'), validateBody(preflightSchema), async (req: AuthRequest, res: Response) => {
  try {
    const preflight = await executionRepository.preflightCampaignExecution(req.tenantContext!, req.body.campaignId, {
      providerTemplateName: req.body.providerTemplateName,
      dltTemplateId: req.body.dltTemplateId,
    });
    res.json({ success: true, preflight });
  } catch (err) {
    handleExecError(res, err, 'Execution preflight check failed.');
  }
});

executionRouter.get('/executions', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const executions = await executionRepository.listExecutions(req.tenantContext!, {
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ success: true, executions });
  } catch (err) {
    handleExecError(res, err, 'Failed to list executions.');
  }
});

executionRouter.post(
  '/executions',
  rateLimit('comm_execution_create', Number(process.env.COMM_EXEC_RATE_LIMIT || 30), 60_000),
  authenticateToken,
  withSaasTenant('properties:write'),
  validateBody(createExecutionSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const data = await executionRepository.createExecution(req.tenantContext!, req.body);
      res.status(data.deduplicated ? 200 : 201).json({ success: true, ...data });
    } catch (err) {
      handleExecError(res, err, 'Failed to create campaign execution.');
    }
  }
);

executionRouter.get('/executions/:executionId', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const data = await executionRepository.getExecutionDetail(req.tenantContext!, String(req.params.executionId));
    res.json({ success: true, ...data });
  } catch (err) {
    handleExecError(res, err, 'Failed to load execution detail.');
  }
});

executionRouter.post('/executions/:executionId/control', authenticateToken, withSaasTenant('org:manage'), validateBody(controlExecutionSchema), async (req: AuthRequest, res: Response) => {
  try {
    const data = await executionRepository.controlExecution(
      req.tenantContext!,
      String(req.params.executionId),
      req.body.action,
      req.body.reason
    );
    res.json({ success: true, ...data });
  } catch (err) {
    handleExecError(res, err, 'Failed to control execution.');
  }
});

// Durable Worker Tick (bounded server-side processing & stale lease recovery)
executionRouter.post('/worker/tick', authenticateToken, withSaasTenant('org:manage'), validateBody(workerTickSchema), async (req: AuthRequest, res: Response) => {
  try {
    const summary = await executionRepository.processExecutionTick(req.tenantContext!, {
      executionId: req.body.executionId,
      batchSize: req.body.batchSize,
    });
    res.json({ success: true, summary });
  } catch (err) {
    handleExecError(res, err, 'Worker tick execution failed.');
  }
});

// Dead-Letter Retry & Uncertain Item Reconciliation
executionRouter.post('/items/:itemId/retry', authenticateToken, withSaasTenant('org:manage'), async (req: AuthRequest, res: Response) => {
  try {
    const data = await executionRepository.retryDeadLetterItem(req.tenantContext!, String(req.params.itemId));
    res.json({ success: true, ...data });
  } catch (err) {
    handleExecError(res, err, 'Failed to queue item retry.');
  }
});

executionRouter.post('/items/:itemId/reconcile', authenticateToken, withSaasTenant('org:manage'), validateBody(reconcileSchema), async (req: AuthRequest, res: Response) => {
  try {
    const data = await executionRepository.reconcileUnknownItem(req.tenantContext!, String(req.params.itemId), req.body);
    res.json({ success: true, ...data });
  } catch (err) {
    handleExecError(res, err, 'Failed to reconcile unknown item.');
  }
});

// Inbound Replies, Opt-Outs & Suppressions
executionRouter.get('/inbound', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const messages = await executionRepository.listInboundMessages(req.tenantContext!, {
      resolutionStatus: typeof req.query.resolutionStatus === 'string' ? req.query.resolutionStatus : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ success: true, messages });
  } catch (err) {
    handleExecError(res, err, 'Failed to load inbound messages.');
  }
});

executionRouter.post('/inbound/:inboundId/link', authenticateToken, withSaasTenant('properties:write'), validateBody(linkInboundSchema), async (req: AuthRequest, res: Response) => {
  try {
    const data = await executionRepository.linkInboundMessageToCustomer(
      req.tenantContext!,
      String(req.params.inboundId),
      req.body.customerId
    );
    res.json({ success: true, ...data });
  } catch (err) {
    handleExecError(res, err, 'Failed to link inbound message to customer.');
  }
});

executionRouter.get('/suppressions', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const suppressions = await executionRepository.listSuppressions(req.tenantContext!);
    res.json({ success: true, suppressions });
  } catch (err) {
    handleExecError(res, err, 'Failed to load suppression list.');
  }
});

// Operational Analytics & Health
executionRouter.get('/analytics', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const data = await executionRepository.getExecutionAnalytics(req.tenantContext!);
    res.json({ success: true, ...data });
  } catch (err) {
    handleExecError(res, err, 'Failed to load communication execution analytics.');
  }
});

// High-Volume Chunked Campaign Execution (strictly inside Execution Router, preserving Stage 5.5 planning boundary)
executionRouter.post(
  '/campaigns/:campaignId/execute-chunked',
  authenticateToken,
  withSaasTenant('org:manage'),
  rateLimit('campaign-chunked-exec', 20, 60_000),
  validateBody(
    z.object({
      channel: z.enum(['WHATSAPP', 'EMAIL', 'SMS', 'TELEGRAM', 'WEB_PUSH']),
      providerName: z.string().trim().max(80).optional(),
      subject: z.string().trim().max(240).nullable().optional(),
      bodyTemplate: z.string().trim().min(2).max(4000),
      chunkSize: z.number().int().min(25).max(1000).optional(),
      requireVerified: z.boolean().optional(),
      cityFilter: z.string().trim().max(120).nullable().optional(),
      lifecycleFilter: z.string().trim().max(80).nullable().optional(),
    }).strict()
  ),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await campaignLifecycleService.executeHighVolumeCampaign(req.tenantContext!, {
        campaignId: String(req.params.campaignId),
        ...req.body,
      });
      if (req.tenantContext?.organizationId) {
        import('../services/intelligence/universalBusinessInsightsService.ts')
          .then(m => m.invalidateBusinessPulseCache(req.tenantContext!.organizationId))
          .catch(() => {});
        import('../services/notifications/notificationIntelligenceService.ts')
          .then(m =>
            m.notificationIntelligenceService.emitNotification(req.tenantContext!, {
              audienceType: 'STAFF',
              eventType: 'CAMPAIGN_COMPLETED',
              priority: 'IMPORTANT',
              title: `Campaign Queued (${req.body.channel})`,
              body: `Enqueued ${(result as any)?.enqueuedCount ?? 0} recipient(s) (${(result as any)?.skippedOptOut ?? 0} opted-out skipped) via ${req.body.channel}.`,
              deepLink: `/workspaces/${req.tenantContext!.organizationId}/campaigns`,
            })
          )
          .catch(() => {});
      }
      res.status(202).json({ success: true, execution: result });
    } catch (err: any) {
      if (req.tenantContext?.organizationId) {
        import('../services/notifications/notificationIntelligenceService.ts')
          .then(m =>
            m.notificationIntelligenceService.emitNotification(req.tenantContext!, {
              audienceType: 'STAFF',
              eventType: 'CAMPAIGN_FAILED',
              priority: 'CRITICAL',
              title: `Campaign Launch Failed (${req.body?.channel || 'Channel'})`,
              body: err?.message || 'Unable to enqueue campaign messages.',
              deepLink: `/workspaces/${req.tenantContext!.organizationId}/campaigns`,
            })
          )
          .catch(() => {});
      }
      handleExecError(res, err, 'Unable to enqueue chunked campaign execution.');
    }
  }
);

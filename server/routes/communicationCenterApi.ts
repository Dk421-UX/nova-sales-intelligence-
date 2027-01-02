/**
 * VIYAAN CONNECT — Universal Communication Center API (`/api/crm/comm-center/*`)
 * Unified endpoints for Individual & Bulk Relationship URL Distribution across
 * WhatsApp Messenger (manual assisted), WhatsApp Cloud API, SMS, and Email.
 */
import express, { Response } from 'express';
import { z } from 'zod';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { communicationOrchestrator } from '../services/communications/communicationOrchestrator.ts';
import { executionRepository } from '../repositories/executionRepository.ts';
import crypto from 'crypto';
import { resolveWhatsAppProviderStatus, setPreferredWhatsAppProvider } from '../services/communications/providers/whatsappProviders.ts';
import {
  checkOpenWAGatewayHealth,
  connectOpenWASession,
  disconnectOpenWASession,
  getOpenWACircuitState,
  getOpenWASessionQr,
  getOpenWASessionStatus,
  OPENWA_DEFAULT_RATE_LIMIT_PER_MIN,
  OPENWA_EXPERIMENTAL_DISCLAIMER,
  OPENWA_LICENSE,
  OPENWA_MAX_SAFE_RATE_LIMIT_PER_MIN,
  OPENWA_PINNED_IMAGE,
  OPENWA_PINNED_VERSION,
  OpenWAGatewayCommunicationAdapter,
  reconnectOpenWASession,
  validateOpenWAGatewayUrl,
} from '../services/communications/providers/openwaGatewayService.ts';
import { loadTenantProviderConfig } from '../services/communications/universalCommEngine.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { withSaasTenant } from './saasApi.ts';

function handleCommCenterError(res: Response, err: unknown, fallback = 'Communication Center operation failed.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  console.error('[Comm Center API Error]', { message: err instanceof Error ? err.message : 'unknown error' });
  return res.status(500).json({ error: fallback });
}

const channelEnum = z.enum(['WHATSAPP_MESSENGER', 'WHATSAPP_CLOUD_API', 'WHATSAPP_OPENWA', 'SMS', 'EMAIL']);
const modeEnum = z.enum(['MANUAL_ASSISTED', 'AUTOMATED_PROVIDER']);
const purposeEnum = z.enum(['RELATIONSHIP_URL_SHARE', 'PROJECT_UPDATE', 'FOLLOWUP', 'GENERAL', 'CAMPAIGN']);
const campaignTypeEnum = z.enum(['PROJECT_UPDATE', 'BOOKING_UPDATE', 'CUSTOMER_NOTIFICATION', 'TRANSACTIONAL', 'APPROVED_MARKETING']);

const previewSchema = z.object({
  channel: channelEnum,
  deliveryMode: modeEnum.optional(),
  purpose: purposeEnum.optional(),
  campaignType: campaignTypeEnum.nullable().optional(),
  scheduledFor: z.string().trim().max(64).nullable().optional(),
  subjectTemplate: z.string().trim().max(200).nullable().optional(),
  bodyTemplate: z.string().trim().min(2).max(4000),
  templateId: z.string().trim().max(160).nullable().optional(),
  customerIds: z.array(z.string().trim().min(1).max(160)).max(10000).optional(),
  excludeCustomerIds: z.array(z.string().trim().min(1).max(160)).max(2000).optional(),
  segmentId: z.string().trim().max(160).nullable().optional(),
  audienceRule: z.string().trim().max(80).nullable().optional(),
  targetProjectId: z.string().trim().max(160).nullable().optional(),
  targetBookingId: z.string().trim().max(160).nullable().optional(),
  targetLocation: z.string().trim().max(160).nullable().optional(),
  requirePublicUrl: z.boolean().optional(),
  previewLimit: z.number().int().min(5).max(500).optional(),
}).strict();

const createBatchSchema = previewSchema.extend({
  name: z.string().trim().min(2).max(180),
  batchSize: z.number().int().min(10).max(250).optional(),
  concurrency: z.number().int().min(1).max(10).optional(),
}).strict();

const launchCampaignSchema = createBatchSchema.extend({
  channel: z.enum(['WHATSAPP_CLOUD_API', 'WHATSAPP_OPENWA']),
  confirmed: z.boolean(),
}).strict();

const openwaConfigSchema = z.object({
  endpointUrl: z.string().trim().min(8).max(400),
  sessionId: z.string().trim().min(1).max(160),
  apiKey: z.string().trim().min(8).max(1000).optional(),
  webhookSecret: z.string().trim().min(8).max(500).optional(),
  rateLimitPerMinute: z.number().int().min(1).max(OPENWA_MAX_SAFE_RATE_LIMIT_PER_MIN).optional(),
  isEnabled: z.boolean().optional(),
  displayLabel: z.string().trim().min(2).max(140).optional(),
}).strict();

const openwaDisconnectSchema = z.object({
  mode: z.enum(['stop', 'logout']).optional(),
}).strict();

const openwaTestMessageSchema = z.object({
  phone: z.string().trim().min(10).max(24),
  message: z.string().trim().min(1).max(1000),
}).strict();

const preferredWhatsAppProviderSchema = z.object({
  preferredProviderId: z.enum(['meta_whatsapp_cloud', 'openwa_gateway', 'manual_delivery']),
}).strict();

const addSuppressionSchema = z.object({
  channelType: z.enum(['WHATSAPP_OFFICIAL', 'EMAIL_SMTP', 'SMS_DLT']),
  contact: z.string().trim().min(3).max(200),
  customerId: z.string().trim().max(160).nullable().optional(),
  reason: z.string().trim().min(2).max(120),
  notes: z.string().trim().max(400).nullable().optional(),
}).strict();

const dispatchSchema = z.object({
  confirmed: z.boolean(),
  resumeOnly: z.boolean().optional(),
}).strict();

const manualActionSchema = z.object({
  action: z.enum(['OPEN_COMPOSER', 'CONFIRM_SENT', 'SKIP', 'CANCEL']),
}).strict();

export const communicationCenterRouter = express.Router();

communicationCenterRouter.post(
  '/preview',
  authenticateToken,
  withSaasTenant('org:read'),
  rateLimit('comm-center-preview', 60, 60_000),
  validateBody(previewSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const preview = await communicationOrchestrator.validateAndPreviewDistribution(req.tenantContext!, req.body);
      res.json({ success: true, preview });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to validate recipients and preview messages.');
    }
  }
);

communicationCenterRouter.get(
  '/batches',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const limit = req.query.limit ? Number(req.query.limit) : 30;
      const batches = await communicationOrchestrator.listBatches(req.tenantContext!, limit);
      res.json({ success: true, batches });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to load communication batches.');
    }
  }
);

communicationCenterRouter.post(
  '/batches',
  authenticateToken,
  withSaasTenant('projects:write'),
  rateLimit('comm-center-create', 30, 60_000),
  validateBody(createBatchSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await communicationOrchestrator.createDistributionBatch(req.tenantContext!, req.body);
      res.status(201).json({ success: true, ...result });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to create communication batch.');
    }
  }
);

communicationCenterRouter.get(
  '/whatsapp/provider-status',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const verifyLive =
        process.env.NODE_ENV === 'test'
          ? req.query.verify === 'true'
          : req.query.verify !== 'false';
      const providerStatus = await resolveWhatsAppProviderStatus(req.tenantContext!, { verifyLive });
      res.json({ success: true, providerStatus });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to resolve WhatsApp provider status.');
    }
  }
);

communicationCenterRouter.put(
  '/whatsapp/preferred-provider',
  authenticateToken,
  withSaasTenant('org:manage'),
  rateLimit('wa-preferred-provider', 30, 60_000),
  validateBody(preferredWhatsAppProviderSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const saved = await setPreferredWhatsAppProvider(req.tenantContext!, req.body.preferredProviderId);
      const providerStatus = await resolveWhatsAppProviderStatus(req.tenantContext!, {
        verifyLive: process.env.NODE_ENV !== 'test',
      });
      res.json({ success: true, ...saved, providerStatus });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to update preferred WhatsApp connection.');
    }
  }
);

communicationCenterRouter.get(
  '/dashboard-summary',
  authenticateToken,
  withSaasTenant('org:read'),
  rateLimit('comm-center-dashboard', 60, 60_000),
  async (req: AuthRequest, res: Response) => {
    try {
      const providerRaw = String(req.query.provider || 'ALL').toUpperCase();
      const provider = ['ALL', 'OPENWA', 'META', 'MANUAL'].includes(providerRaw)
        ? (providerRaw as 'ALL' | 'OPENWA' | 'META' | 'MANUAL')
        : 'ALL';
      const dashboard = await communicationOrchestrator.getUnifiedCommunicationDashboard(req.tenantContext!, {
        provider,
        status: typeof req.query.status === 'string' ? req.query.status : null,
        projectId: typeof req.query.projectId === 'string' ? req.query.projectId : null,
        dateFrom: typeof req.query.dateFrom === 'string' ? req.query.dateFrom : null,
        dateTo: typeof req.query.dateTo === 'string' ? req.query.dateTo : null,
        batchId: typeof req.query.batchId === 'string' ? req.query.batchId : null,
      });
      res.json({ success: true, dashboard });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to load unified communication dashboard.');
    }
  }
);

communicationCenterRouter.post(
  '/campaigns/launch',
  authenticateToken,
  withSaasTenant('projects:write'),
  rateLimit('comm-center-launch', 15, 60_000),
  validateBody(launchCampaignSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await communicationOrchestrator.launchCampaignOneClick(req.tenantContext!, req.body);
      res.status(201).json({ success: true, ...result });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to launch automated WhatsApp campaign.');
    }
  }
);

// ============================================================================
// Admin-Only (`org:manage`) OpenWA Self-Hosted Gateway Management Endpoints
// Never exposes API keys, webhook secrets, or QR codes to non-admin users.
// ============================================================================

communicationCenterRouter.get(
  '/openwa/status',
  authenticateToken,
  withSaasTenant('org:manage'),
  rateLimit('openwa-admin-status', 60, 60_000),
  async (req: AuthRequest, res: Response) => {
    try {
      const ctx = req.tenantContext!;
      const cfg = await loadTenantProviderConfig(ctx.organizationId, 'WHATSAPP', 'openwa_gateway');
      const circuit = getOpenWACircuitState(ctx.organizationId);
      if (!cfg) {
        return res.json({
          success: true,
          openwa: {
            configured: false,
            isEnabled: false,
            pinnedVersion: OPENWA_PINNED_VERSION,
            pinnedImage: OPENWA_PINNED_IMAGE,
            license: OPENWA_LICENSE,
            disclaimer: OPENWA_EXPERIMENTAL_DISCLAIMER,
            endpointUrl: null,
            sessionId: null,
            rateLimitPerMinute: OPENWA_DEFAULT_RATE_LIMIT_PER_MIN,
            circuit,
            health: null,
            session: null,
          },
        });
      }
      const health = await checkOpenWAGatewayHealth(cfg);
      const session = health.reachable ? await getOpenWASessionStatus(cfg).catch(() => null) : null;
      res.setHeader('Cache-Control', 'no-store, private');
      res.json({
        success: true,
        openwa: {
          configured: true,
          isEnabled: cfg.isEnabled,
          pinnedVersion: OPENWA_PINNED_VERSION,
          pinnedImage: OPENWA_PINNED_IMAGE,
          license: OPENWA_LICENSE,
          disclaimer: OPENWA_EXPERIMENTAL_DISCLAIMER,
          endpointUrl: cfg.endpointUrl,
          sessionId: cfg.senderIdentifier,
          rateLimitPerMinute: Math.min(cfg.rateLimitPerMinute || OPENWA_DEFAULT_RATE_LIMIT_PER_MIN, OPENWA_MAX_SAFE_RATE_LIMIT_PER_MIN),
          circuit: getOpenWACircuitState(ctx.organizationId),
          health,
          session,
        },
      });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to read OpenWA Gateway status.');
    }
  }
);

communicationCenterRouter.put(
  '/openwa/config',
  authenticateToken,
  withSaasTenant('org:manage'),
  rateLimit('openwa-admin-config', 20, 60_000),
  validateBody(openwaConfigSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      let safeEndpoint: string;
      try {
        safeEndpoint = validateOpenWAGatewayUrl(req.body.endpointUrl);
      } catch (urlErr: any) {
        return res.status(400).json({ error: urlErr?.message || 'Invalid OpenWA Gateway URL.', code: 'INVALID_OPENWA_URL' });
      }
      const safeRateLimit = Math.max(
        1,
        Math.min(OPENWA_MAX_SAFE_RATE_LIMIT_PER_MIN, Number(req.body.rateLimitPerMinute || OPENWA_DEFAULT_RATE_LIMIT_PER_MIN))
      );
      const saved = await executionRepository.upsertProviderConfig(req.tenantContext!, {
        channelType: 'WHATSAPP_OPENWA',
        providerName: 'openwa_gateway',
        displayLabel: req.body.displayLabel || 'OpenWA Self-Hosted Gateway (Experimental)',
        isEnabled: req.body.isEnabled ?? true,
        senderIdentifier: req.body.sessionId,
        senderVerified: true,
        endpointUrl: safeEndpoint,
        secretValue: req.body.apiKey,
        webhookSecret: req.body.webhookSecret,
        rateLimitPerMinute: safeRateLimit,
        metadata: {
          endpointUrl: safeEndpoint,
          pinnedVersion: OPENWA_PINNED_VERSION,
          experimentalUnofficial: true,
        },
      });
      res.setHeader('Cache-Control', 'no-store, private');
      res.json({ success: true, config: saved, disclaimer: OPENWA_EXPERIMENTAL_DISCLAIMER });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to save OpenWA Gateway configuration.');
    }
  }
);

communicationCenterRouter.post(
  '/openwa/session/connect',
  authenticateToken,
  withSaasTenant('org:manage'),
  rateLimit('openwa-admin-session', 15, 60_000),
  async (req: AuthRequest, res: Response) => {
    try {
      const cfg = await loadTenantProviderConfig(req.tenantContext!.organizationId, 'WHATSAPP', 'openwa_gateway');
      if (!cfg) return res.status(400).json({ error: 'Configure OpenWA Gateway URL, Session ID, and API key first.', code: 'OPENWA_NOT_CONFIGURED' });
      const result = await connectOpenWASession(cfg);
      res.setHeader('Cache-Control', 'no-store, private');
      res.json({ success: result.ok, ...result });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to start OpenWA session.');
    }
  }
);

communicationCenterRouter.get(
  '/openwa/session/qr',
  authenticateToken,
  withSaasTenant('org:manage'),
  rateLimit('openwa-admin-qr', 30, 60_000),
  async (req: AuthRequest, res: Response) => {
    try {
      const cfg = await loadTenantProviderConfig(req.tenantContext!.organizationId, 'WHATSAPP', 'openwa_gateway');
      if (!cfg) return res.status(400).json({ error: 'Configure OpenWA Gateway first.', code: 'OPENWA_NOT_CONFIGURED' });
      const qrResult = await getOpenWASessionQr(cfg);
      res.setHeader('Cache-Control', 'no-store, private');
      res.json({ success: qrResult.ok, ...qrResult });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to fetch OpenWA session QR code.');
    }
  }
);

communicationCenterRouter.post(
  '/openwa/session/disconnect',
  authenticateToken,
  withSaasTenant('org:manage'),
  rateLimit('openwa-admin-session', 15, 60_000),
  validateBody(openwaDisconnectSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const cfg = await loadTenantProviderConfig(req.tenantContext!.organizationId, 'WHATSAPP', 'openwa_gateway');
      if (!cfg) return res.status(400).json({ error: 'Configure OpenWA Gateway first.', code: 'OPENWA_NOT_CONFIGURED' });
      const mode = req.body?.mode === 'logout' ? 'logout' : 'stop';
      const result = await disconnectOpenWASession(cfg, mode);
      res.setHeader('Cache-Control', 'no-store, private');
      res.json({ success: result.ok, ...result });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to disconnect OpenWA session.');
    }
  }
);

communicationCenterRouter.post(
  '/openwa/session/reconnect',
  authenticateToken,
  withSaasTenant('org:manage'),
  rateLimit('openwa-admin-session', 15, 60_000),
  async (req: AuthRequest, res: Response) => {
    try {
      const cfg = await loadTenantProviderConfig(req.tenantContext!.organizationId, 'WHATSAPP', 'openwa_gateway');
      if (!cfg) return res.status(400).json({ error: 'Configure OpenWA Gateway first.', code: 'OPENWA_NOT_CONFIGURED' });
      const result = await reconnectOpenWASession(cfg);
      res.setHeader('Cache-Control', 'no-store, private');
      res.json({ success: result.ok, ...result });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to reconnect OpenWA session.');
    }
  }
);

communicationCenterRouter.post(
  '/openwa/test-message',
  authenticateToken,
  withSaasTenant('org:manage'),
  rateLimit('openwa-admin-test-msg', 10, 60_000),
  validateBody(openwaTestMessageSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const ctx = req.tenantContext!;
      const cfg = await loadTenantProviderConfig(ctx.organizationId, 'WHATSAPP', 'openwa_gateway');
      if (!cfg) {
        return res.status(400).json({
          success: false,
          error: 'Save your OpenWA Gateway connection first.',
          code: 'OPENWA_NOT_CONFIGURED',
        });
      }
      const health = await checkOpenWAGatewayHealth(cfg);
      if (!health.healthy) {
        return res.status(503).json({
          success: false,
          gatewayConnected: false,
          accountConnected: false,
          error: health.detail || 'OpenWA Gateway is not reachable.',
          code: 'OPENWA_GATEWAY_UNREACHABLE',
        });
      }
      const session = await getOpenWASessionStatus(cfg).catch(() => null);
      if (!session || session.state !== 'ready') {
        return res.status(409).json({
          success: false,
          gatewayConnected: true,
          accountConnected: false,
          sessionState: session?.state || 'unknown',
          error: 'Gateway is online, but the WhatsApp account is not linked yet. Scan the QR code first.',
          code: 'OPENWA_ACCOUNT_NOT_LINKED',
        });
      }
      const adapter = new OpenWAGatewayCommunicationAdapter();
      const testExecId = `openwa_test_${crypto.randomUUID().slice(0, 12)}`;
      const sendRes = await adapter.submitMessage({
        executionId: testExecId,
        executionItemId: testExecId,
        idempotencyKey: `openwa_test:${ctx.organizationId}:${Date.now()}`,
        recipientAddress: req.body.phone,
        bodyText: req.body.message,
        isMarketing: false,
        config: cfg,
      });
      res.setHeader('Cache-Control', 'no-store, private');
      res.json({
        success: sendRes.outcome === 'ACCEPTED',
        gatewayConnected: true,
        accountConnected: true,
        outcome: sendRes.outcome,
        statusLabel:
          sendRes.outcome === 'ACCEPTED'
            ? 'Message accepted by OpenWA (delivery confirmed separately via webhook)'
            : sendRes.outcome === 'UNCERTAIN'
              ? 'Gateway timed out — check WhatsApp before retrying'
              : 'Message failed',
        providerMessageId: sendRes.providerMessageId,
        errorMessage: sendRes.errorMessage || null,
        latencyMs: sendRes.latencyMs,
      });
    } catch (err) {
      handleCommCenterError(res, err, 'Unable to send OpenWA test message.');
    }
  }
);

communicationCenterRouter.get(
  '/suppressions',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const channelType = typeof req.query.channelType === 'string' ? req.query.channelType : undefined;
      const suppressions = await communicationOrchestrator.listSuppressions(req.tenantContext!, channelType);
      res.json({ success: true, suppressions });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to load suppression list.');
    }
  }
);

communicationCenterRouter.post(
  '/suppressions',
  authenticateToken,
  withSaasTenant('properties:write'),
  validateBody(addSuppressionSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const suppression = await communicationOrchestrator.addSuppression(req.tenantContext!, req.body);
      res.status(201).json({ success: true, suppression });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to add recipient to suppression list.');
    }
  }
);

communicationCenterRouter.delete(
  '/suppressions/:suppressionId',
  authenticateToken,
  withSaasTenant('properties:write'),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await communicationOrchestrator.removeSuppression(
        req.tenantContext!,
        String(req.params.suppressionId)
      );
      res.json({ success: true, ...result });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to remove suppression record.');
    }
  }
);

communicationCenterRouter.get(
  '/batches/:batchId',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const detail = await communicationOrchestrator.getBatchDetail(req.tenantContext!, String(req.params.batchId), {
        limit: req.query.limit ? Number(req.query.limit) : 250,
        offset: req.query.offset ? Number(req.query.offset) : 0,
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
      });
      if (!detail) return res.status(404).json({ error: 'Communication batch not found.' });
      res.json({ success: true, ...detail });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to load communication batch details.');
    }
  }
);

communicationCenterRouter.post(
  '/batches/:batchId/retry-failed',
  authenticateToken,
  withSaasTenant('projects:write'),
  rateLimit('comm-center-retry', 15, 60_000),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await communicationOrchestrator.retryFailedBatchItems(
        req.tenantContext!,
        String(req.params.batchId)
      );
      res.json({ success: true, ...result });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to retry failed recipients.');
    }
  }
);

communicationCenterRouter.get(
  '/batches/:batchId/export.csv',
  authenticateToken,
  withSaasTenant('org:read'),
  rateLimit('comm-center-export', 20, 60_000),
  async (req: AuthRequest, res: Response) => {
    try {
      const exported = await communicationOrchestrator.exportBatchAsSafeCsv(
        req.tenantContext!,
        String(req.params.batchId)
      );
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${exported.filename}"`);
      res.setHeader('Cache-Control', 'no-store, private');
      res.send(exported.csv);
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to export communication batch CSV.');
    }
  }
);

communicationCenterRouter.post(
  '/batches/:batchId/dispatch',
  authenticateToken,
  withSaasTenant('projects:write'),
  rateLimit('comm-center-dispatch', 20, 60_000),
  validateBody(dispatchSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await communicationOrchestrator.dispatchAutomatedBatch(
        req.tenantContext!,
        String(req.params.batchId),
        req.body
      );
      res.json({ success: true, ...result });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to dispatch automated communication batch.');
    }
  }
);

communicationCenterRouter.post(
  '/batches/:batchId/pause',
  authenticateToken,
  withSaasTenant('projects:write'),
  async (req: AuthRequest, res: Response) => {
    try {
      const batch = await communicationOrchestrator.pauseBatch(req.tenantContext!, String(req.params.batchId));
      res.json({ success: true, batch });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to pause communication batch.');
    }
  }
);

communicationCenterRouter.post(
  '/batches/:batchId/resume',
  authenticateToken,
  withSaasTenant('projects:write'),
  async (req: AuthRequest, res: Response) => {
    try {
      const batch = await communicationOrchestrator.resumeBatch(req.tenantContext!, String(req.params.batchId));
      res.json({ success: true, batch });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to resume communication batch.');
    }
  }
);

communicationCenterRouter.post(
  '/batches/:batchId/cancel',
  authenticateToken,
  withSaasTenant('projects:write'),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await communicationOrchestrator.cancelBatch(req.tenantContext!, String(req.params.batchId));
      res.json({ success: true, ...result });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to cancel communication batch.');
    }
  }
);

communicationCenterRouter.post(
  '/items/:itemId/manual-action',
  authenticateToken,
  withSaasTenant('properties:write'),
  validateBody(manualActionSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const item = await communicationOrchestrator.recordManualItemAction(
        req.tenantContext!,
        String(req.params.itemId),
        req.body.action
      );
      res.json({ success: true, item });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to record manual communication state.');
    }
  }
);

communicationCenterRouter.get(
  '/customers/:customerId/history',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const history = await communicationOrchestrator.getCustomerCommunicationHistory(
        req.tenantContext!,
        String(req.params.customerId)
      );
      res.json({ success: true, history });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to load customer communication history.');
    }
  }
);

communicationCenterRouter.post(
  '/customers/:customerId/url-copied',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const resData = await communicationOrchestrator.logRelationshipUrlCopied(
        req.tenantContext!,
        String(req.params.customerId)
      );
      res.json({ success: true, ...resData });
    } catch (err) {
      handleCommCenterError(res, err, 'Failed to record URL copy event.');
    }
  }
);

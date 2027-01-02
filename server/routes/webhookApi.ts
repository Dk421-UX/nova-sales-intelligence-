import crypto from 'crypto';
import express, { Request, Response, Router } from 'express';
import { config } from '../config.ts';
import { rateLimit } from '../middleware/security.ts';
import { executionRepository } from '../repositories/executionRepository.ts';
import { getProviderAdapter } from '../services/communications/providers/providerRegistry.ts';
import {
  parseOpenWASessionStatusEvent,
  recordOpenWAFailure,
  recordOpenWASuccess,
} from '../services/communications/providers/openwaGatewayService.ts';
import { ProviderName } from '../services/communications/providers/types.ts';
import { ScopeContext } from '../repositories/types.ts';

export const webhookRouter = Router();

// Capture exact raw request bytes (capped at 256 KB) BEFORE any JSON parser modifies whitespace,
// required for Meta X-Hub-Signature-256 and HMAC-SHA256 verification.
webhookRouter.use(express.raw({ type: 'application/json', limit: '256kb' }));
webhookRouter.use(rateLimit('comm_webhooks', Number(process.env.COMM_WEBHOOK_RATE_LIMIT || 240), 60_000));

const WEBHOOK_PROVIDER_ALIASES: Record<string, ProviderName> = {
  whatsapp: 'meta_whatsapp',
  meta_whatsapp: 'meta_whatsapp',
  openwa: 'openwa_gateway',
  openwa_gateway: 'openwa_gateway',
  email: 'configurable_email',
  resend: 'configurable_email',
  brevo: 'configurable_email',
  sendgrid: 'configurable_email',
  ses: 'configurable_email',
  configurable_email: 'configurable_email',
  sms: 'india_dlt_sms',
  twilio: 'india_dlt_sms',
  msg91: 'india_dlt_sms',
  india_dlt_sms: 'india_dlt_sms',
  telegram: 'telegram_bot',
  telegram_bot: 'telegram_bot',
};

function resolveWebhookProviderParam(raw: string): ProviderName {
  const key = raw.trim().toLowerCase();
  return WEBHOOK_PROVIDER_ALIASES[key] || (raw.trim() as ProviderName);
}

/**
 * Meta WhatsApp Cloud API GET Verification Handshake:
 * Validates hub.mode=subscribe & hub.verify_token and returns raw hub.challenge.
 */
webhookRouter.get('/:provider', (req: Request, res: Response) => {
  const provider = resolveWebhookProviderParam(String(req.params.provider || ''));
  if (provider !== 'meta_whatsapp') {
    return res.status(404).json({ error: 'Verification handshake only supported for meta_whatsapp.' });
  }
  const mode = String(req.query['hub.mode'] || '');
  const token = String(req.query['hub.verify_token'] || '');
  const challenge = String(req.query['hub.challenge'] || '');
  const expected = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '';

  const tokenBuf = Buffer.from(token, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const tokenMatches =
    expectedBuf.length > 0 &&
    tokenBuf.length === expectedBuf.length &&
    crypto.timingSafeEqual(tokenBuf, expectedBuf);

  if (mode !== 'subscribe' || !tokenMatches) {
    return res.status(403).send('Forbidden');
  }
  return res.status(200).type('text/plain').send(challenge);
});

/**
 * Provider Webhook Ingestion Endpoint (POST /api/webhooks/communications/:provider).
 * - Validates raw JSON payload and size cap (256 KB).
 * - Resolves tenant strictly from verified DB provider configuration / provider_message_id (NEVER trusts client organizationId).
 * - Verifies cryptographic webhook signature over exact raw body bytes.
 * - Normalizes & processes delivery events, inbound replies, and automatic opt-out/suppression updates idempotently.
 */
webhookRouter.post('/:provider', async (req: Request, res: Response) => {
  const rawProvider = String(req.params.provider || '').trim();
  const providerParam = resolveWebhookProviderParam(rawProvider);
  if (config.nodeEnv === 'production' && providerParam.startsWith('mock_')) {
    return res.status(404).json({ error: 'Mock communication provider webhooks are disabled in production.' });
  }
  let adapter;
  try {
    adapter = getProviderAdapter(providerParam);
  } catch {
    return res.status(404).json({ error: 'Unknown communication provider webhook.' });
  }

  const rawBody: Buffer = Buffer.isBuffer(req.body)
    ? req.body
    : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}), 'utf8');

  if (rawBody.length === 0) {
    return res.status(400).json({ error: 'Empty webhook payload.' });
  }

  let parsedPayload: unknown;
  try {
    parsedPayload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'Malformed JSON webhook payload.' });
  }

  // Handle OpenWA session.status lifecycle events (e.g. disconnected / action_required -> pause OpenWA batches safely)
  if (providerParam === 'openwa_gateway') {
    const sessionEvt = parseOpenWASessionStatusEvent(parsedPayload);
    if (sessionEvt) {
      const tenantProvConfig = await executionRepository.resolveWebhookTenantConfig('openwa_gateway', {
        senderIdentifier: sessionEvt.sessionId,
      });
      if (!tenantProvConfig) {
        return res.status(401).json({ error: 'Webhook could not be matched to an active OpenWA configuration.' });
      }
      const sigCheck = adapter.verifyWebhookSignature({
        rawBody,
        headers: req.headers,
        webhookSecret: tenantProvConfig.webhookSecret,
      });
      if (!sigCheck.valid) {
        return res.status(401).json({ error: 'Invalid OpenWA webhook signature.', code: sigCheck.reason || 'INVALID_SIGNATURE' });
      }
      let pausedBatches = 0;
      if (sessionEvt.status === 'ready') {
        recordOpenWASuccess(tenantProvConfig.organizationId);
      } else if (sessionEvt.status === 'disconnected' || sessionEvt.status === 'action_required' || sessionEvt.status === 'failed') {
        recordOpenWAFailure(tenantProvConfig.organizationId, `Webhook session.status=${sessionEvt.status}`, true);
        const sysCtx: ScopeContext = Object.freeze({
          organizationId: tenantProvConfig.organizationId,
          membershipId: '',
          userId: '',
          roleKeys: Object.freeze([]),
          permissions: Object.freeze([]),
          membershipVersion: 1,
          source: 'system' as const,
          requestId: crypto.randomUUID(),
        });
        try {
          const { communicationOrchestrator } = await import('../services/communications/communicationOrchestrator.ts');
          const resPause = await communicationOrchestrator.pauseActiveOpenWABatches(
            sysCtx,
            `OpenWA session reported ${sessionEvt.status}`
          );
          pausedBatches = resPause.pausedCount;
        } catch {}
      }
      return res.status(200).json({ success: true, sessionStatus: sessionEvt.status, pausedBatches });
    }
  }

  // Parse events first ONLY to extract verified routing hints (senderIdentifier / providerMessageId)
  // before trusting or writing anything to the database.
  const events = adapter.parseWebhookPayload(parsedPayload);
  if (events.length === 0) {
    return res.status(400).json({ error: 'No recognizable provider events in webhook payload.' });
  }

  const first = events[0];
  const senderHint = first.senderIdentifierHint || null;
  const msgIdHint = first.providerMessageId || null;

  // Independently resolve tenant + decrypted webhookSecret from database
  const tenantProvConfig = await executionRepository.resolveWebhookTenantConfig(providerParam, {
    senderIdentifier: senderHint,
    providerMessageId: msgIdHint,
  });

  if (!tenantProvConfig) {
    return res.status(401).json({ error: 'Webhook could not be matched to an active verified provider configuration.' });
  }

  // Verify cryptographic signature over exact raw bytes against that tenant's configured webhookSecret
  const sigCheck = adapter.verifyWebhookSignature({
    rawBody,
    headers: req.headers,
    webhookSecret: tenantProvConfig.webhookSecret,
  });
  if (!sigCheck.valid) {
    return res.status(401).json({ error: 'Invalid webhook signature.', code: sigCheck.reason || 'INVALID_SIGNATURE' });
  }

  // Process strictly within verified system-scoped tenant context
  const systemCtx: ScopeContext = Object.freeze({
    organizationId: tenantProvConfig.organizationId,
    membershipId: '',
    userId: '',
    roleKeys: Object.freeze([]),
    permissions: Object.freeze([]),
    membershipVersion: 1,
    source: 'system' as const,
    requestId: crypto.randomUUID(),
  });

  try {
    const result = await executionRepository.processNormalizedWebhookEvents(systemCtx, events);
    return res.status(200).json({ success: true, ...result });
  } catch (err) {
    console.error('[Webhook Processing Error]', { provider: providerParam, message: err instanceof Error ? err.message : 'unknown' });
    return res.status(500).json({ error: 'Failed to process provider webhook.' });
  }
});

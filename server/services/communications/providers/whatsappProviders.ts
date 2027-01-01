/**
 * Phase 6 — Provider-Independent WhatsApp Communication Architecture
 *
 * Implements the `WhatsAppProvider` abstraction without hard-coding a single vendor:
 * 1. `MetaWhatsAppCloudProvider` — Official Meta WhatsApp Business Platform Cloud API (Graph API v25+).
 * 2. `ApprovedThirdPartyWhatsAppProvider` — SSRF-guarded HTTPS adapter for approved WhatsApp BSPs.
 * 3. `ManualDeliveryWhatsAppProvider` — Honest no-API preparation & export fallback (NEVER uses
 *    unofficial WhatsApp Web scraping/automation and NEVER marks prepared items as sent).
 */
import crypto from 'crypto';
import { getDb } from '../../../db/database.ts';
import { isPostgresEnabled } from '../../../db/postgres/pool.ts';
import { assertStaffContext, runScopedRead, ScopeContext } from '../../../repositories/types.ts';
import { assertSsrfSafeOutboundUrl, validateOutboundUrlSyntax } from '../../../utils/ssrfGuard.ts';
import { MetaWhatsAppProvider } from './adapters.ts';
import { DecryptedProviderRuntimeConfig, NormalizedWebhookEvent, SubmitMessageResponse } from './types.ts';

export type WhatsAppProviderId = 'meta_whatsapp_cloud' | 'approved_third_party_bsp' | 'manual_delivery';
export type WhatsAppDeliveryMode = 'AUTOMATED_PROVIDER' | 'MANUAL_ASSISTED';
export type WhatsAppOperationalMode = 'OFFICIAL_CLOUD_API' | 'APPROVED_BSP' | 'MANUAL_DELIVERY';

export interface WhatsAppSendRequest {
  organizationId: string;
  recipientPhone: string;
  bodyText: string;
  providerTemplateName?: string | null;
  languageCode?: string;
  templateVariables?: string[];
  isCampaign: boolean;
  idempotencyKey: string;
  config: DecryptedProviderRuntimeConfig & { endpointUrl?: string | null };
  fetchImpl?: typeof fetch;
}

export interface WhatsAppSendResult {
  providerId: WhatsAppProviderId;
  deliveryMode: WhatsAppDeliveryMode;
  outcome: 'PROVIDER_ACCEPTED' | 'MANUAL_PREPARED' | 'FAILED' | 'UNCERTAIN';
  sent: boolean;
  manualDeliveryOnly: boolean;
  providerMessageId: string | null;
  normalizedStatus: 'PROVIDER_ACCEPTED' | 'ELIGIBLE' | 'FAILED' | 'REJECTED';
  failureClass?: 'RETRYABLE' | 'NON_RETRYABLE' | 'UNCERTAIN';
  errorCode?: string | null;
  errorMessage?: string | null;
  composerUrl?: string | null;
  latencyMs: number;
}

export interface WhatsAppProviderCapabilities {
  supportsAutomatedBulk: boolean;
  supportsTemplates: boolean;
  requiresApprovedTemplateForCampaigns: boolean;
  supportsDeliveryWebhooks: boolean;
  supportsReadReceipts: boolean;
  supportsManualExportFallback: boolean;
  maxBodyChars: number;
  notes: string;
}

export interface WhatsAppProvider {
  readonly providerId: WhatsAppProviderId;
  readonly displayName: string;
  readonly deliveryMode: WhatsAppDeliveryMode;
  getCapabilities(): WhatsAppProviderCapabilities;
  validateConfiguration(cfg: DecryptedProviderRuntimeConfig & { endpointUrl?: string | null }): {
    valid: boolean;
    liveReady: boolean;
    errors: string[];
    warnings: string[];
  };
  validateRecipient(phone: string): { valid: boolean; normalized: string | null; error?: string };
  sendMessage(req: WhatsAppSendRequest): Promise<WhatsAppSendResult>;
  verifyWebhookSignature(args: {
    rawBody: Buffer;
    headers: Record<string, string | string[] | undefined>;
    webhookSecret: string | null;
  }): { valid: boolean; reason?: string };
  parseWebhookPayload(payload: unknown): NormalizedWebhookEvent[];
}

function normalizeWhatsAppPhone(raw: string): { valid: boolean; normalized: string | null; digits: string | null; error?: string } {
  const digits = String(raw || '').replace(/[^0-9]/g, '');
  if (digits.length < 10 || digits.length > 15 || /^0+$/.test(digits)) {
    return { valid: false, normalized: null, digits: null, error: 'Recipient phone number must contain 10 to 15 digits (E.164 format).' };
  }
  const intl = digits.length === 10 ? `91${digits}` : digits;
  return { valid: true, normalized: `+${intl}`, digits: intl };
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// ============================================================================
// 1. Official Meta WhatsApp Business Platform Cloud API Provider
// ============================================================================

export class MetaWhatsAppCloudProvider implements WhatsAppProvider {
  readonly providerId: WhatsAppProviderId = 'meta_whatsapp_cloud';
  readonly displayName = 'Meta WhatsApp Business Platform (Official Cloud API)';
  readonly deliveryMode: WhatsAppDeliveryMode = 'AUTOMATED_PROVIDER';
  private readonly adapter = new MetaWhatsAppProvider();

  getCapabilities(): WhatsAppProviderCapabilities {
    const caps = this.adapter.getCapabilities();
    return {
      supportsAutomatedBulk: true,
      supportsTemplates: caps.supportsTemplates,
      requiresApprovedTemplateForCampaigns: true,
      supportsDeliveryWebhooks: caps.supportsDeliveryWebhooks,
      supportsReadReceipts: caps.supportsReadReceipts,
      supportsManualExportFallback: false,
      maxBodyChars: caps.maxBodyChars,
      notes: caps.notes,
    };
  }

  validateConfiguration(cfg: DecryptedProviderRuntimeConfig) {
    return this.adapter.validateConfig(cfg);
  }

  validateRecipient(phone: string) {
    return this.adapter.validateRecipient(phone);
  }

  async sendMessage(req: WhatsAppSendRequest): Promise<WhatsAppSendResult> {
    const res: SubmitMessageResponse = await this.adapter.submitMessage({
      executionId: req.idempotencyKey,
      executionItemId: req.idempotencyKey,
      idempotencyKey: req.idempotencyKey,
      recipientAddress: req.recipientPhone,
      bodyText: req.bodyText,
      providerTemplateName: req.providerTemplateName || null,
      languageCode: req.languageCode || 'en',
      templateVariables: req.templateVariables,
      isMarketing: req.isCampaign,
      config: req.config,
      fetchImpl: req.fetchImpl,
    });

    if (res.outcome === 'ACCEPTED') {
      return {
        providerId: this.providerId,
        deliveryMode: this.deliveryMode,
        outcome: 'PROVIDER_ACCEPTED',
        sent: true,
        manualDeliveryOnly: false,
        providerMessageId: res.providerMessageId,
        normalizedStatus: 'PROVIDER_ACCEPTED',
        latencyMs: res.latencyMs,
      };
    }

    return {
      providerId: this.providerId,
      deliveryMode: this.deliveryMode,
      outcome: res.outcome === 'UNCERTAIN' ? 'UNCERTAIN' : 'FAILED',
      sent: false,
      manualDeliveryOnly: false,
      providerMessageId: res.providerMessageId,
      normalizedStatus: res.normalizedStatus === 'REJECTED' ? 'REJECTED' : 'FAILED',
      failureClass: res.failureClass,
      errorCode: res.errorCode || 'WHATSAPP_CLOUD_SEND_FAILED',
      errorMessage: res.errorMessage || 'Meta WhatsApp Cloud API rejected the request.',
      latencyMs: res.latencyMs,
    };
  }

  verifyWebhookSignature(args: {
    rawBody: Buffer;
    headers: Record<string, string | string[] | undefined>;
    webhookSecret: string | null;
  }) {
    return this.adapter.verifyWebhookSignature(args);
  }

  parseWebhookPayload(payload: unknown): NormalizedWebhookEvent[] {
    return this.adapter.parseWebhookPayload(payload);
  }
}

// ============================================================================
// 2. Approved Third-Party WhatsApp Business Service Provider (BSP) Adapter
// ============================================================================

export class ApprovedThirdPartyWhatsAppProvider implements WhatsAppProvider {
  readonly providerId: WhatsAppProviderId = 'approved_third_party_bsp';
  readonly displayName = 'Approved WhatsApp Business Provider (HTTPS BSP API)';
  readonly deliveryMode: WhatsAppDeliveryMode = 'AUTOMATED_PROVIDER';

  getCapabilities(): WhatsAppProviderCapabilities {
    return {
      supportsAutomatedBulk: true,
      supportsTemplates: true,
      requiresApprovedTemplateForCampaigns: true,
      supportsDeliveryWebhooks: true,
      supportsReadReceipts: true,
      supportsManualExportFallback: false,
      maxBodyChars: 1024,
      notes: 'Connects to an approved WhatsApp Business Service Provider (BSP) over verified public HTTPS with SSRF protection and approved template enforcement.',
    };
  }

  validateConfiguration(cfg: DecryptedProviderRuntimeConfig & { endpointUrl?: string | null }) {
    const errors: string[] = [];
    const warnings: string[] = [];
    const endpoint = String(cfg.endpointUrl || cfg.metadata?.endpointUrl || '').trim();
    const apiKey = String(cfg.secretValue || '').trim();

    if (!endpoint) errors.push('Approved BSP HTTPS endpoint URL is required.');
    else if (!/^https:\/\//i.test(endpoint)) errors.push('Approved BSP endpoint URL must use HTTPS.');
    if (!apiKey) errors.push('Approved BSP API token/secret is required.');
    if (!cfg.senderIdentifier?.trim()) warnings.push('Sender phone/account identifier is recommended for audit clarity.');
    if (!cfg.webhookSecret?.trim()) warnings.push('Webhook HMAC secret is recommended for delivery/read status verification.');

    return {
      valid: errors.length === 0,
      liveReady: errors.length === 0 && Boolean(cfg.isEnabled),
      errors,
      warnings,
    };
  }

  validateRecipient(phone: string) {
    const res = normalizeWhatsAppPhone(phone);
    return { valid: res.valid, normalized: res.normalized, error: res.error };
  }

  async sendMessage(req: WhatsAppSendRequest): Promise<WhatsAppSendResult> {
    const started = Date.now();
    const doFetch = req.fetchImpl || fetch;
    const endpoint = String(req.config.endpointUrl || req.config.metadata?.endpointUrl || '').trim();
    const apiKey = String(req.config.secretValue || '').trim();

    if (!endpoint || !apiKey) {
      return {
        providerId: this.providerId,
        deliveryMode: this.deliveryMode,
        outcome: 'FAILED',
        sent: false,
        manualDeliveryOnly: false,
        providerMessageId: null,
        normalizedStatus: 'FAILED',
        failureClass: 'NON_RETRYABLE',
        errorCode: 'BSP_NOT_CONFIGURED',
        errorMessage: 'Approved WhatsApp BSP endpoint URL or API credential is missing.',
        latencyMs: Date.now() - started,
      };
    }

    // Fast synchronous SSRF syntax/private-IP guard before any outbound call
    try {
      validateOutboundUrlSyntax(endpoint, { requireHttpsAlways: true });
    } catch (err: any) {
      return {
        providerId: this.providerId,
        deliveryMode: this.deliveryMode,
        outcome: 'FAILED',
        sent: false,
        manualDeliveryOnly: false,
        providerMessageId: null,
        normalizedStatus: 'REJECTED',
        failureClass: 'NON_RETRYABLE',
        errorCode: 'SSRF_BLOCKED_ENDPOINT',
        errorMessage: err?.message || 'BSP endpoint URL failed SSRF security validation.',
        latencyMs: Date.now() - started,
      };
    }

    const recip = normalizeWhatsAppPhone(req.recipientPhone);
    if (!recip.valid || !recip.normalized) {
      return {
        providerId: this.providerId,
        deliveryMode: this.deliveryMode,
        outcome: 'FAILED',
        sent: false,
        manualDeliveryOnly: false,
        providerMessageId: null,
        normalizedStatus: 'REJECTED',
        failureClass: 'NON_RETRYABLE',
        errorCode: 'INVALID_RECIPIENT',
        errorMessage: recip.error || 'Invalid WhatsApp phone number.',
        latencyMs: Date.now() - started,
      };
    }

    if (req.isCampaign && !req.providerTemplateName?.trim()) {
      return {
        providerId: this.providerId,
        deliveryMode: this.deliveryMode,
        outcome: 'FAILED',
        sent: false,
        manualDeliveryOnly: false,
        providerMessageId: null,
        normalizedStatus: 'REJECTED',
        failureClass: 'NON_RETRYABLE',
        errorCode: 'TEMPLATE_APPROVAL_REQUIRED',
        errorMessage: 'Outbound WhatsApp campaigns require a provider-approved template name.',
        latencyMs: Date.now() - started,
      };
    }

    // Full async DNS SSRF check immediately before outbound HTTPS fetch
    try {
      await assertSsrfSafeOutboundUrl(endpoint, { requireHttpsAlways: true, skipDnsLookup: Boolean(req.fetchImpl) });
    } catch (err: any) {
      return {
        providerId: this.providerId,
        deliveryMode: this.deliveryMode,
        outcome: 'FAILED',
        sent: false,
        manualDeliveryOnly: false,
        providerMessageId: null,
        normalizedStatus: 'REJECTED',
        failureClass: 'NON_RETRYABLE',
        errorCode: 'SSRF_BLOCKED_ENDPOINT',
        errorMessage: err?.message || 'BSP endpoint URL failed SSRF security validation.',
        latencyMs: Date.now() - started,
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await doFetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'Idempotency-Key': req.idempotencyKey,
        },
        body: JSON.stringify({
          to: recip.normalized,
          sender: req.config.senderIdentifier || undefined,
          type: req.providerTemplateName ? 'template' : 'text',
          template: req.providerTemplateName
            ? {
                name: req.providerTemplateName,
                language: req.languageCode || 'en',
                variables: req.templateVariables || [],
              }
            : undefined,
          text: req.bodyText,
          idempotencyKey: req.idempotencyKey,
        }),
        signal: controller.signal,
      });

      const body = await response.json().catch(() => ({} as any));
      if (response.ok) {
        const providerMsgId = String(body?.messageId || body?.id || body?.messages?.[0]?.id || '').trim() || null;
        return {
          providerId: this.providerId,
          deliveryMode: this.deliveryMode,
          outcome: 'PROVIDER_ACCEPTED',
          sent: true,
          manualDeliveryOnly: false,
          providerMessageId: providerMsgId,
          normalizedStatus: 'PROVIDER_ACCEPTED',
          latencyMs: Date.now() - started,
        };
      }

      const retryable = response.status === 429 || response.status >= 500;
      return {
        providerId: this.providerId,
        deliveryMode: this.deliveryMode,
        outcome: 'FAILED',
        sent: false,
        manualDeliveryOnly: false,
        providerMessageId: null,
        normalizedStatus: retryable ? 'FAILED' : 'REJECTED',
        failureClass: retryable ? 'RETRYABLE' : 'NON_RETRYABLE',
        errorCode: `BSP_HTTP_${response.status}`,
        errorMessage: String(body?.error?.message || body?.message || `BSP rejected message with HTTP ${response.status}.`).slice(0, 300),
        latencyMs: Date.now() - started,
      };
    } catch (err: any) {
      const isTimeout = err?.name === 'AbortError';
      return {
        providerId: this.providerId,
        deliveryMode: this.deliveryMode,
        outcome: isTimeout ? 'UNCERTAIN' : 'FAILED',
        sent: false,
        manualDeliveryOnly: false,
        providerMessageId: null,
        normalizedStatus: 'FAILED',
        failureClass: isTimeout ? 'UNCERTAIN' : 'RETRYABLE',
        errorCode: isTimeout ? 'BSP_TIMEOUT_UNCERTAIN' : 'BSP_NETWORK_ERROR',
        errorMessage: isTimeout
          ? 'BSP request timed out after submission; delivery outcome is uncertain (avoiding blind duplicate retry).'
          : 'Network error communicating with approved WhatsApp BSP.',
        latencyMs: Date.now() - started,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  verifyWebhookSignature(args: {
    rawBody: Buffer;
    headers: Record<string, string | string[] | undefined>;
    webhookSecret: string | null;
  }) {
    if (!args.webhookSecret) return { valid: false, reason: 'WEBHOOK_SECRET_NOT_CONFIGURED' };
    const sigRaw =
      (typeof args.headers['x-bsp-signature-256'] === 'string' ? args.headers['x-bsp-signature-256'] : '') ||
      (typeof args.headers['x-hub-signature-256'] === 'string' ? args.headers['x-hub-signature-256'] : '');
    if (!sigRaw) return { valid: false, reason: 'MISSING_WEBHOOK_SIGNATURE' };
    const expected = `sha256=${crypto.createHmac('sha256', args.webhookSecret).update(args.rawBody).digest('hex')}`;
    return timingSafeEqualStr(sigRaw.trim(), expected)
      ? { valid: true }
      : { valid: false, reason: 'INVALID_WEBHOOK_SIGNATURE' };
  }

  parseWebhookPayload(payload: unknown): NormalizedWebhookEvent[] {
    if (!payload || typeof payload !== 'object') return [];
    const data = payload as any;
    const list = Array.isArray(data.events) ? data.events : [data];
    const events: NormalizedWebhookEvent[] = [];
    for (const ev of list) {
      const msgId = String(ev?.messageId || ev?.providerMessageId || '').trim();
      const rawStatus = String(ev?.status || '').toUpperCase();
      if (!msgId || !rawStatus) continue;
      const mapped =
        rawStatus === 'DELIVERED'
          ? 'DELIVERED'
          : rawStatus === 'READ'
            ? 'READ'
            : rawStatus === 'FAILED' || rawStatus === 'REJECTED'
              ? 'FAILED'
              : 'ACCEPTED';
      events.push({
        kind: 'DELIVERY_EVENT',
        providerName: 'meta_whatsapp',
        channelType: 'WHATSAPP_OFFICIAL',
        providerEventId: String(ev?.eventId || `bsp:${msgId}:${rawStatus}:${ev?.timestamp || Date.now()}`),
        providerMessageId: msgId,
        normalizedStatus: mapped,
        rawStatus,
        errorCode: ev?.errorCode ? String(ev.errorCode) : null,
        errorMessage: ev?.errorMessage ? String(ev.errorMessage) : null,
        eventTimestamp: ev?.timestamp ? String(ev.timestamp) : new Date().toISOString(),
        senderIdentifierHint: ev?.sender ? String(ev.sender) : null,
        recipientHint: ev?.recipient ? String(ev.recipient) : null,
        suppressRecipient: Boolean(ev?.optedOut),
        suppressionReason: ev?.optedOut ? 'OPT_OUT' : null,
        safeMetadata: { source: 'approved_bsp' },
      });
    }
    return events;
  }
}

// ============================================================================
// 3. Honest No-API Manual Delivery Fallback Provider (Zero Fake Sends)
// ============================================================================

export class ManualDeliveryWhatsAppProvider implements WhatsAppProvider {
  readonly providerId: WhatsAppProviderId = 'manual_delivery';
  readonly displayName = 'Manual Delivery Mode (Preparation, Copy & Formula-Safe CSV Export)';
  readonly deliveryMode: WhatsAppDeliveryMode = 'MANUAL_ASSISTED';

  getCapabilities(): WhatsAppProviderCapabilities {
    return {
      supportsAutomatedBulk: false,
      supportsTemplates: true,
      requiresApprovedTemplateForCampaigns: false,
      supportsDeliveryWebhooks: false,
      supportsReadReceipts: false,
      supportsManualExportFallback: true,
      maxBodyChars: 4000,
      notes: 'MANUAL DELIVERY ONLY: Prepares personalized messages with customer portal URLs (/r/<token>), copy buttons, and CSV exports for operator-led delivery. Never automates WhatsApp Web and never marks prepared messages as sent.',
    };
  }

  validateConfiguration() {
    return {
      valid: true,
      liveReady: true,
      errors: [],
      warnings: [
        'No external WhatsApp Business API provider is configured. Operating in MANUAL DELIVERY mode (messages are prepared for operator review/export and are never auto-sent).',
      ],
    };
  }

  validateRecipient(phone: string) {
    const res = normalizeWhatsAppPhone(phone);
    return { valid: res.valid, normalized: res.normalized, error: res.error };
  }

  async sendMessage(req: WhatsAppSendRequest): Promise<WhatsAppSendResult> {
    const started = Date.now();
    const recip = normalizeWhatsAppPhone(req.recipientPhone);
    if (!recip.valid || !recip.digits) {
      return {
        providerId: this.providerId,
        deliveryMode: this.deliveryMode,
        outcome: 'FAILED',
        sent: false,
        manualDeliveryOnly: true,
        providerMessageId: null,
        normalizedStatus: 'REJECTED',
        failureClass: 'NON_RETRYABLE',
        errorCode: 'INVALID_RECIPIENT',
        errorMessage: recip.error || 'Invalid phone number.',
        latencyMs: Date.now() - started,
      };
    }

    // Never sends automatically and NEVER claims sent — returns operator click-to-chat URL for human review
    const composerUrl = `https://wa.me/${recip.digits}?text=${encodeURIComponent(req.bodyText)}`;
    return {
      providerId: this.providerId,
      deliveryMode: this.deliveryMode,
      outcome: 'MANUAL_PREPARED',
      sent: false,
      manualDeliveryOnly: true,
      providerMessageId: null,
      normalizedStatus: 'ELIGIBLE',
      composerUrl,
      latencyMs: Date.now() - started,
    };
  }

  verifyWebhookSignature() {
    return { valid: false, reason: 'MANUAL_DELIVERY_HAS_NO_WEBHOOKS' };
  }

  parseWebhookPayload(): NormalizedWebhookEvent[] {
    return [];
  }
}

const providerInstances: Record<WhatsAppProviderId, WhatsAppProvider> = {
  meta_whatsapp_cloud: new MetaWhatsAppCloudProvider(),
  approved_third_party_bsp: new ApprovedThirdPartyWhatsAppProvider(),
  manual_delivery: new ManualDeliveryWhatsAppProvider(),
};

export function getWhatsAppProvider(providerId: WhatsAppProviderId): WhatsAppProvider {
  return providerInstances[providerId];
}

export interface TenantWhatsAppProviderStatus {
  activeProviderId: WhatsAppProviderId;
  providerMode: WhatsAppOperationalMode;
  displayName: string;
  automatedDeliveryAvailable: boolean;
  manualFallbackAvailable: true;
  label: string;
  capabilities: WhatsAppProviderCapabilities;
  missingRequirements: string[];
  availableProviders: Array<{
    providerId: WhatsAppProviderId;
    displayName: string;
    deliveryMode: WhatsAppDeliveryMode;
    configured: boolean;
  }>;
}

/**
 * Resolves the tenant's true WhatsApp delivery posture without exposing credentials or secrets.
 */
export async function resolveWhatsAppProviderStatus(ctx: ScopeContext): Promise<TenantWhatsAppProviderStatus> {
  assertStaffContext(ctx);
  let dbProviderRow: any = null;
  let orgChannelRow: any = null;

  if (isPostgresEnabled()) {
    await runScopedRead(ctx, async pg => {
      try {
        const pRes = await pg.query<any>(
          `SELECT provider_name, is_enabled, sender_identifier, sender_verified, encrypted_secret, metadata_json
             FROM comm_provider_configs
            WHERE organization_id = $1::uuid AND channel_type IN ('WHATSAPP_OFFICIAL', 'WHATSAPP')
            ORDER BY is_enabled DESC, updated_at DESC LIMIT 1`,
          [ctx.organizationId]
        );
        dbProviderRow = pRes.rows[0] || null;
      } catch {}
      try {
        const cRes = await pg.query<any>(
          `SELECT provider_name, is_enabled, sender_identifier, business_account_id
             FROM organization_comm_channels
            WHERE organization_id = $1::uuid AND channel_type = 'WHATSAPP_OFFICIAL'
            LIMIT 1`,
          [ctx.organizationId]
        );
        orgChannelRow = cRes.rows[0] || null;
      } catch {}
    });
  } else {
    const db = getDb();
    try {
      dbProviderRow = db
        .prepare(
          `SELECT provider_name, is_enabled, sender_identifier, sender_verified, encrypted_secret, metadata_json
             FROM comm_provider_configs
            WHERE organization_id = ? AND channel_type IN ('WHATSAPP_OFFICIAL', 'WHATSAPP')
            ORDER BY is_enabled DESC, updated_at DESC LIMIT 1`
        )
        .get(ctx.organizationId);
    } catch {}
    try {
      orgChannelRow = db
        .prepare(
          `SELECT provider_name, is_enabled, sender_identifier, business_account_id
             FROM organization_comm_channels
            WHERE organization_id = ? AND channel_type = 'WHATSAPP_OFFICIAL'
            LIMIT 1`
        )
        .get(ctx.organizationId);
    } catch {}
  }

  let metadata: Record<string, any> = {};
  if (dbProviderRow?.metadata_json) {
    try {
      metadata =
        typeof dbProviderRow.metadata_json === 'string'
          ? JSON.parse(dbProviderRow.metadata_json)
          : dbProviderRow.metadata_json;
    } catch {}
  }

  const hasEnvMeta = Boolean(
    String(process.env.WHATSAPP_ACCESS_TOKEN || '').trim() &&
      String(process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim()
  );
  const hasDbMeta = Boolean(
    dbProviderRow &&
      Boolean(dbProviderRow.is_enabled) &&
      (String(dbProviderRow.provider_name || '').includes('meta') || String(dbProviderRow.provider_name || '') === 'whatsapp') &&
      (Boolean(dbProviderRow.encrypted_secret) || hasEnvMeta) &&
      Boolean(dbProviderRow.sender_identifier || process.env.WHATSAPP_PHONE_NUMBER_ID)
  );
  const hasChannelMeta = Boolean(
    orgChannelRow && Boolean(orgChannelRow.is_enabled) && Boolean(orgChannelRow.sender_identifier) && hasEnvMeta
  );
  const metaConfigured = hasDbMeta || hasChannelMeta;

  const bspEndpoint = String(metadata?.endpointUrl || '').trim();
  const bspConfigured = Boolean(
    dbProviderRow &&
      Boolean(dbProviderRow.is_enabled) &&
      /^https:\/\//i.test(bspEndpoint) &&
      Boolean(dbProviderRow.encrypted_secret) &&
      !String(dbProviderRow.provider_name || '').includes('meta')
  );

  if (metaConfigured) {
    const provider = getWhatsAppProvider('meta_whatsapp_cloud');
    return {
      activeProviderId: 'meta_whatsapp_cloud',
      providerMode: 'OFFICIAL_CLOUD_API',
      displayName: provider.displayName,
      automatedDeliveryAvailable: true,
      manualFallbackAvailable: true,
      label: 'Official WhatsApp Cloud API Ready',
      capabilities: provider.getCapabilities(),
      missingRequirements: [],
      availableProviders: [
        { providerId: 'meta_whatsapp_cloud', displayName: provider.displayName, deliveryMode: 'AUTOMATED_PROVIDER', configured: true },
        { providerId: 'approved_third_party_bsp', displayName: getWhatsAppProvider('approved_third_party_bsp').displayName, deliveryMode: 'AUTOMATED_PROVIDER', configured: bspConfigured },
        { providerId: 'manual_delivery', displayName: getWhatsAppProvider('manual_delivery').displayName, deliveryMode: 'MANUAL_ASSISTED', configured: true },
      ],
    };
  }

  if (bspConfigured) {
    const provider = getWhatsAppProvider('approved_third_party_bsp');
    return {
      activeProviderId: 'approved_third_party_bsp',
      providerMode: 'APPROVED_BSP',
      displayName: provider.displayName,
      automatedDeliveryAvailable: true,
      manualFallbackAvailable: true,
      label: 'Approved WhatsApp BSP Ready',
      capabilities: provider.getCapabilities(),
      missingRequirements: [],
      availableProviders: [
        { providerId: 'meta_whatsapp_cloud', displayName: getWhatsAppProvider('meta_whatsapp_cloud').displayName, deliveryMode: 'AUTOMATED_PROVIDER', configured: false },
        { providerId: 'approved_third_party_bsp', displayName: provider.displayName, deliveryMode: 'AUTOMATED_PROVIDER', configured: true },
        { providerId: 'manual_delivery', displayName: getWhatsAppProvider('manual_delivery').displayName, deliveryMode: 'MANUAL_ASSISTED', configured: true },
      ],
    };
  }

  const manual = getWhatsAppProvider('manual_delivery');
  const missingRequirements: string[] = [];
  if (!String(process.env.WHATSAPP_ACCESS_TOKEN || '').trim() && !dbProviderRow?.encrypted_secret) {
    missingRequirements.push('WhatsApp Cloud API access token or approved BSP API credential');
  }
  if (!String(process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim() && !dbProviderRow?.sender_identifier && !orgChannelRow?.sender_identifier) {
    missingRequirements.push('Verified WhatsApp Phone Number ID / sender identifier');
  }
  missingRequirements.push('Meta-approved provider message template for outbound campaigns');

  return {
    activeProviderId: 'manual_delivery',
    providerMode: 'MANUAL_DELIVERY',
    displayName: manual.displayName,
    automatedDeliveryAvailable: false,
    manualFallbackAvailable: true,
    label: 'MANUAL DELIVERY (No Automated WhatsApp API Configured)',
    capabilities: manual.getCapabilities(),
    missingRequirements,
    availableProviders: [
      { providerId: 'meta_whatsapp_cloud', displayName: getWhatsAppProvider('meta_whatsapp_cloud').displayName, deliveryMode: 'AUTOMATED_PROVIDER', configured: false },
      { providerId: 'approved_third_party_bsp', displayName: getWhatsAppProvider('approved_third_party_bsp').displayName, deliveryMode: 'AUTOMATED_PROVIDER', configured: false },
      { providerId: 'manual_delivery', displayName: manual.displayName, deliveryMode: 'MANUAL_ASSISTED', configured: true },
    ],
  };
}

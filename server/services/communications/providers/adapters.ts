import crypto from 'crypto';
import {
  CommunicationProvider,
  DecryptedProviderRuntimeConfig,
  ExecutionChannelType,
  NormalizedDeliveryStatus,
  NormalizedWebhookEvent,
  ProviderCapabilities,
  ProviderConfigValidationResult,
  ProviderName,
  SubmitMessageRequest,
  SubmitMessageResponse,
} from './types.ts';

const OPT_OUT_KEYWORDS = ['STOP', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'OPTOUT', 'OPT OUT', 'OPT-OUT', 'நிறுத்த', 'நிறுத்து'];

export function detectInboundOptOut(text: string): { isOptOut: boolean; keyword: string | null } {
  const clean = String(text || '').trim().toUpperCase();
  if (!clean) return { isOptOut: false, keyword: null };
  for (const kw of OPT_OUT_KEYWORDS) {
    if (clean === kw || clean.startsWith(`${kw} `) || clean.endsWith(` ${kw}`) || clean === `${kw}.`) {
      return { isOptOut: true, keyword: kw };
    }
  }
  return { isOptOut: false, keyword: null };
}

function constantTimeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getHeader(headers: Record<string, string | string[] | undefined>, name: string): string | null {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? String(v[0] || '') : v ? String(v) : null;
    }
  }
  return null;
}

function normalizeE164Phone(raw: string): { valid: boolean; normalized: string | null; error?: string } {
  const digits = String(raw || '').replace(/[^0-9]/g, '');
  if (digits.length < 10 || digits.length > 15) {
    return { valid: false, normalized: null, error: 'Phone number must contain 10 to 15 digits (E.164 format recommended).' };
  }
  const normalized = digits.length === 10 ? `91${digits}` : digits;
  return { valid: true, normalized: `+${normalized}` };
}

function normalizeEmailAddress(raw: string): { valid: boolean; normalized: string | null; error?: string } {
  const email = String(raw || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return { valid: false, normalized: null, error: 'Recipient email address is invalid.' };
  }
  return { valid: true, normalized: email };
}

// ============================================================================
// 1. META WHATSAPP BUSINESS PLATFORM CLOUD API ADAPTER (Graph API v25+/v27)
// ============================================================================

export class MetaWhatsAppProvider implements CommunicationProvider {
  readonly providerName: ProviderName = 'meta_whatsapp';
  readonly channelType: ExecutionChannelType = 'WHATSAPP_OFFICIAL';
  readonly isMock = false;

  getCapabilities(): ProviderCapabilities {
    return {
      supportsTemplates: true,
      requiresApprovedTemplateForMarketing: true,
      supportsDeliveryWebhooks: true,
      supportsReadReceipts: true,
      supportsInboundReplies: true,
      supportsIdempotencyKey: false, // Meta Cloud API does not guarantee client idempotency keys
      requiresExplicitChatAssociation: false,
      requiresDltForIndia: false,
      maxBodyChars: 1024,
      notes: 'Official Meta WhatsApp Cloud API. Outbound marketing requires a Meta-approved provider template; free-form text is restricted to active 24h customer-service windows.',
    };
  }

  validateConfig(cfg: DecryptedProviderRuntimeConfig): ProviderConfigValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    const token = cfg.secretValue || process.env.WHATSAPP_ACCESS_TOKEN || '';
    const phoneNumberId = cfg.senderIdentifier || process.env.WHATSAPP_PHONE_NUMBER_ID || '';
    const wabaId = cfg.businessAccountId || process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || '';

    if (!phoneNumberId.trim()) errors.push('WhatsApp Phone Number ID (senderIdentifier) is required.');
    if (!wabaId.trim()) warnings.push('WhatsApp Business Account ID (WABA ID) is recommended for full template sync.');
    if (!token.trim()) errors.push('WhatsApp Cloud API Access Token is not configured.');
    if (!cfg.webhookSecret && !process.env.META_APP_SECRET) {
      warnings.push('Meta App Secret (webhookSecret / META_APP_SECRET) is required before enabling live webhook signature verification.');
    }

    return {
      valid: errors.length === 0,
      liveReady: errors.length === 0 && cfg.isEnabled && cfg.senderVerified,
      errors,
      warnings,
    };
  }

  validateRecipient(recipientAddress: string) {
    return normalizeE164Phone(recipientAddress);
  }

  validateMessage(req: Pick<SubmitMessageRequest, 'subject' | 'bodyText' | 'providerTemplateName' | 'isMarketing' | 'config'>) {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (!req.bodyText || req.bodyText.trim().length < 2) {
      errors.push('Message body cannot be empty.');
    }
    if (req.bodyText.length > 1024) {
      errors.push('WhatsApp message body exceeds 1024-character limit.');
    }
    if (req.isMarketing && !req.providerTemplateName) {
      errors.push('Marketing WhatsApp messages require a Meta-approved providerTemplateName (cannot bypass WhatsApp template approval rules).');
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  async submitMessage(req: SubmitMessageRequest): Promise<SubmitMessageResponse> {
    const started = Date.now();
    const doFetch = req.fetchImpl || fetch;
    const token = req.config.secretValue || process.env.WHATSAPP_ACCESS_TOKEN || '';
    const phoneNumberId = (req.config.senderIdentifier || process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
    const graphVersion = (req.config.apiVersion || process.env.WHATSAPP_GRAPH_API_VERSION || 'v25.0').trim();

    if (!token || !phoneNumberId) {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'FAILED',
        providerMessageId: null,
        providerRawStatus: null,
        failureClass: 'NON_RETRYABLE',
        errorCode: 'WHATSAPP_NOT_CONFIGURED',
        errorMessage: 'Official WhatsApp Cloud API credentials or Phone Number ID are missing.',
        latencyMs: Date.now() - started,
      };
    }

    const recip = this.validateRecipient(req.recipientAddress);
    if (!recip.valid || !recip.normalized) {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'REJECTED',
        providerMessageId: null,
        providerRawStatus: null,
        failureClass: 'NON_RETRYABLE',
        errorCode: 'INVALID_RECIPIENT',
        errorMessage: recip.error || 'Invalid WhatsApp recipient.',
        latencyMs: Date.now() - started,
      };
    }

    const msgCheck = this.validateMessage(req);
    if (!msgCheck.valid) {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'REJECTED',
        providerMessageId: null,
        providerRawStatus: null,
        failureClass: 'NON_RETRYABLE',
        errorCode: 'INVALID_WHATSAPP_MESSAGE',
        errorMessage: msgCheck.errors.join(' '),
        latencyMs: Date.now() - started,
      };
    }

    const endpoint = `https://graph.facebook.com/${encodeURIComponent(graphVersion)}/${encodeURIComponent(phoneNumberId)}/messages`;
    const payload = req.providerTemplateName
      ? {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: recip.normalized.replace(/[^0-9]/g, ''),
          type: 'template',
          template: {
            name: req.providerTemplateName,
            language: { code: req.languageCode || 'en' },
            ...(req.templateVariables && req.templateVariables.length > 0
              ? {
                  components: [
                    {
                      type: 'body',
                      parameters: req.templateVariables.map(v => ({ type: 'text', text: String(v) })),
                    },
                  ],
                }
              : {}),
          },
        }
      : {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: recip.normalized.replace(/[^0-9]/g, ''),
          type: 'text',
          text: { body: req.bodyText.slice(0, 1024) },
        };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const res = await doFetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (res.status === 429 || res.status >= 500) {
        const retryHdr = Number(res.headers.get('retry-after') || 0);
        return {
          outcome: 'FAILED',
          normalizedStatus: 'FAILED',
          providerMessageId: null,
          providerRawStatus: `HTTP_${res.status}`,
          failureClass: 'RETRYABLE',
          errorCode: res.status === 429 ? 'PROVIDER_RATE_LIMITED' : `WHATSAPP_HTTP_${res.status}`,
          errorMessage: `WhatsApp Cloud API temporary error (HTTP ${res.status}).`,
          retryAfterSeconds: retryHdr > 0 ? retryHdr : undefined,
          latencyMs: Date.now() - started,
        };
      }

      if (!res.ok) {
        return {
          outcome: 'FAILED',
          normalizedStatus: 'REJECTED',
          providerMessageId: null,
          providerRawStatus: `HTTP_${res.status}`,
          failureClass: 'NON_RETRYABLE',
          errorCode: `WHATSAPP_HTTP_${res.status}`,
          errorMessage: `WhatsApp Cloud API permanently rejected message (HTTP ${res.status}).`,
          latencyMs: Date.now() - started,
        };
      }

      const data = (await res.json()) as any;
      const msgId = data?.messages?.[0]?.id ? String(data.messages[0].id) : null;
      if (!msgId) {
        return {
          outcome: 'UNCERTAIN',
          normalizedStatus: 'UNKNOWN',
          providerMessageId: null,
          providerRawStatus: 'MISSING_MESSAGE_ID',
          failureClass: 'UNCERTAIN',
          errorCode: 'WHATSAPP_MISSING_MESSAGE_ID',
          errorMessage: 'WhatsApp returned HTTP 200 without a message ID; manual reconciliation required before any retry.',
          latencyMs: Date.now() - started,
        };
      }

      return {
        outcome: 'ACCEPTED',
        normalizedStatus: 'ACCEPTED',
        providerMessageId: msgId,
        providerRawStatus: data?.messages?.[0]?.message_status || 'accepted',
        latencyMs: Date.now() - started,
      };
    } catch (err: any) {
      clearTimeout(timer);
      // Timeout or network drop AFTER HTTP request transmission on a non-idempotent API => UNCERTAIN (never blindly resend!)
      return {
        outcome: 'UNCERTAIN',
        normalizedStatus: 'UNKNOWN',
        providerMessageId: null,
        providerRawStatus: err?.name || 'NETWORK_ERROR',
        failureClass: 'UNCERTAIN',
        errorCode: err?.name === 'AbortError' ? 'PROVIDER_TIMEOUT_UNCERTAIN' : 'PROVIDER_NETWORK_UNCERTAIN',
        errorMessage: 'Connection timed out or dropped while awaiting WhatsApp acceptance; marked UNKNOWN for reconciliation to prevent duplicate sends.',
        latencyMs: Date.now() - started,
      };
    }
  }

  verifyWebhookSignature(input: {
    rawBody: Buffer | string;
    headers: Record<string, string | string[] | undefined>;
    webhookSecret: string | null;
  }) {
    const secret = input.webhookSecret || process.env.META_APP_SECRET || '';
    if (!secret) return { valid: false, reason: 'META_APP_SECRET_NOT_CONFIGURED' };
    const sigHeader = getHeader(input.headers, 'x-hub-signature-256');
    if (!sigHeader || !sigHeader.startsWith('sha256=')) {
      return { valid: false, reason: 'MISSING_OR_MALFORMED_X_HUB_SIGNATURE_256' };
    }
    const rawBuf = Buffer.isBuffer(input.rawBody) ? input.rawBody : Buffer.from(input.rawBody, 'utf8');
    const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawBuf).digest('hex')}`;
    if (!constantTimeCompare(sigHeader, expected)) {
      return { valid: false, reason: 'INVALID_HMAC_SIGNATURE' };
    }
    return { valid: true };
  }

  parseWebhookPayload(payload: unknown): NormalizedWebhookEvent[] {
    const events: NormalizedWebhookEvent[] = [];
    const root = payload as any;
    const entries = Array.isArray(root?.entry) ? root.entry : [];
    for (const entry of entries) {
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];
      for (const ch of changes) {
        const val = ch?.value || {};
        const phoneNumberId = val?.metadata?.phone_number_id ? String(val.metadata.phone_number_id) : null;

        // 1. Delivery statuses
        const statuses = Array.isArray(val?.statuses) ? val.statuses : [];
        for (const st of statuses) {
          const msgId = String(st?.id || '').trim();
          const rawSt = String(st?.status || 'unknown').toLowerCase();
          if (!msgId) continue;
          const tsSec = Number(st?.timestamp || 0);
          const isoTs = tsSec > 0 ? new Date(tsSec * 1000).toISOString() : new Date().toISOString();
          const map: Record<string, NormalizedDeliveryStatus> = {
            sent: 'SENT',
            delivered: 'DELIVERED',
            read: 'READ',
            failed: 'FAILED',
          };
          events.push({
            kind: 'DELIVERY_EVENT',
            providerName: this.providerName,
            channelType: this.channelType,
            providerEventId: `wa_st_${msgId}_${rawSt}_${tsSec || '0'}`,
            providerMessageId: msgId,
            normalizedStatus: map[rawSt] || 'UNKNOWN',
            rawStatus: rawSt,
            eventTimestamp: isoTs,
            senderIdentifierHint: phoneNumberId,
            recipientHint: st?.recipient_id ? String(st.recipient_id) : null,
            errorCode: st?.errors?.[0]?.code ? String(st.errors[0].code) : null,
            errorMessage: st?.errors?.[0]?.title ? String(st.errors[0].title) : null,
            safeMetadata: { conversationId: st?.conversation?.id || null },
          });
        }

        // 2. Inbound messages & STOP opt-outs
        const messages = Array.isArray(val?.messages) ? val.messages : [];
        for (const msg of messages) {
          const msgId = String(msg?.id || '').trim();
          const from = String(msg?.from || '').trim();
          if (!msgId || !from) continue;
          const textBody = String(msg?.text?.body || msg?.button?.text || msg?.interactive?.button_reply?.title || '').trim();
          const opt = detectInboundOptOut(textBody);
          const tsSec = Number(msg?.timestamp || 0);
          const isoTs = tsSec > 0 ? new Date(tsSec * 1000).toISOString() : new Date().toISOString();
          events.push({
            kind: 'INBOUND_MESSAGE',
            providerName: this.providerName,
            channelType: this.channelType,
            providerEventId: `wa_in_${msgId}`,
            providerMessageId: msgId,
            senderContact: `+${from.replace(/[^0-9]/g, '')}`,
            senderIdentifierHint: phoneNumberId,
            messageType: opt.isOptOut ? 'OPT_OUT' : msg?.type === 'button' ? 'BUTTON' : 'TEXT',
            textBody,
            isOptOutCommand: opt.isOptOut,
            optOutKeyword: opt.keyword,
            receivedAt: isoTs,
            safeMetadata: { waMessageType: msg?.type || 'text' },
          });
        }
      }
    }
    return events;
  }
}

// ============================================================================
// 2. CONFIGURABLE EMAIL PROVIDER ADAPTER
// ============================================================================

export class ConfigurableEmailProvider implements CommunicationProvider {
  readonly providerName: ProviderName = 'configurable_email';
  readonly channelType: ExecutionChannelType = 'EMAIL_SMTP';
  readonly isMock = false;

  getCapabilities(): ProviderCapabilities {
    return {
      supportsTemplates: true,
      requiresApprovedTemplateForMarketing: false,
      supportsDeliveryWebhooks: true,
      supportsReadReceipts: false, // Never fabricate open/click tracking when unconfigured
      supportsInboundReplies: true,
      supportsIdempotencyKey: true,
      requiresExplicitChatAssociation: false,
      requiresDltForIndia: false,
      maxBodyChars: 50000,
      notes: 'Provider-independent HTTPS/SMTP email relay supporting transactional, operational, and consented marketing email with bounce/complaint/unsubscribe handling.',
    };
  }

  validateConfig(cfg: DecryptedProviderRuntimeConfig): ProviderConfigValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    const relayUrl = cfg.endpointUrl || process.env.EMAIL_RELAY_URL || '';
    const sender = cfg.senderIdentifier || process.env.EMAIL_FROM_ADDRESS || '';
    if (!sender.trim() || !normalizeEmailAddress(sender).valid) {
      errors.push('Valid sender email address (senderIdentifier) is required.');
    }
    if (!relayUrl.trim()) {
      errors.push('Email provider endpoint URL (endpointUrl / EMAIL_RELAY_URL) is required.');
    }
    if (!cfg.senderVerified) {
      warnings.push('Sender domain SPF/DKIM verification is not marked verified yet.');
    }
    return { valid: errors.length === 0, liveReady: errors.length === 0 && cfg.isEnabled && cfg.senderVerified, errors, warnings };
  }

  validateRecipient(recipientAddress: string) {
    return normalizeEmailAddress(recipientAddress);
  }

  validateMessage(req: Pick<SubmitMessageRequest, 'subject' | 'bodyText' | 'isMarketing'>) {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (!req.subject || req.subject.trim().length < 3) errors.push('Email subject line (min 3 characters) is required.');
    if (!req.bodyText || req.bodyText.trim().length < 5) errors.push('Email body is required.');
    if (req.isMarketing && !/\b(unsubscribe|opt[\s-]?out|stop)\b/i.test(req.bodyText || '')) {
      warnings.push('Marketing email should include an unsubscribe instruction.');
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  async submitMessage(req: SubmitMessageRequest): Promise<SubmitMessageResponse> {
    const started = Date.now();
    const doFetch = req.fetchImpl || fetch;
    const relayUrl = (req.config.endpointUrl || process.env.EMAIL_RELAY_URL || '').trim();
    const fromAddr = (req.config.senderIdentifier || process.env.EMAIL_FROM_ADDRESS || '').trim();
    const apiKey = req.config.secretValue || process.env.EMAIL_RELAY_API_KEY || '';

    if (!relayUrl || !fromAddr) {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'FAILED',
        providerMessageId: null,
        providerRawStatus: null,
        failureClass: 'NON_RETRYABLE',
        errorCode: 'EMAIL_NOT_CONFIGURED',
        errorMessage: 'Email relay endpoint or sender address is not configured.',
        latencyMs: Date.now() - started,
      };
    }

    const recip = this.validateRecipient(req.recipientAddress);
    if (!recip.valid || !recip.normalized) {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'REJECTED',
        providerMessageId: null,
        providerRawStatus: null,
        failureClass: 'NON_RETRYABLE',
        errorCode: 'INVALID_RECIPIENT',
        errorMessage: recip.error || 'Invalid email recipient.',
        latencyMs: Date.now() - started,
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Idempotency-Key': req.idempotencyKey,
      };
      if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

      const res = await doFetch(relayUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          from: fromAddr,
          to: recip.normalized,
          subject: req.subject || 'Update',
          text: req.bodyText,
          ...(req.htmlBody ? { html: req.htmlBody } : {}),
          category: req.emailCategory || (req.isMarketing ? 'MARKETING' : 'OPERATIONAL'),
          idempotencyKey: req.idempotencyKey,
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (res.status === 429 || res.status >= 500) {
        return {
          outcome: 'FAILED',
          normalizedStatus: 'FAILED',
          providerMessageId: null,
          providerRawStatus: `HTTP_${res.status}`,
          failureClass: 'RETRYABLE',
          errorCode: res.status === 429 ? 'PROVIDER_RATE_LIMITED' : `EMAIL_HTTP_${res.status}`,
          errorMessage: `Email relay temporary failure (HTTP ${res.status}).`,
          latencyMs: Date.now() - started,
        };
      }
      if (!res.ok) {
        return {
          outcome: 'FAILED',
          normalizedStatus: 'REJECTED',
          providerMessageId: null,
          providerRawStatus: `HTTP_${res.status}`,
          failureClass: 'NON_RETRYABLE',
          errorCode: `EMAIL_HTTP_${res.status}`,
          errorMessage: `Email relay permanently rejected message (HTTP ${res.status}).`,
          latencyMs: Date.now() - started,
        };
      }

      const data = (await res.json().catch(() => ({}))) as any;
      const msgId = String(data?.messageId || data?.id || `email_${req.idempotencyKey}`);
      return {
        outcome: 'ACCEPTED',
        normalizedStatus: 'ACCEPTED',
        providerMessageId: msgId,
        providerRawStatus: 'accepted',
        latencyMs: Date.now() - started,
      };
    } catch (err: any) {
      clearTimeout(timer);
      return {
        outcome: 'FAILED',
        normalizedStatus: 'FAILED',
        providerMessageId: null,
        providerRawStatus: err?.name || 'NETWORK_ERROR',
        // Email adapter sends explicit Idempotency-Key header, so retry is safe on network error
        failureClass: 'RETRYABLE',
        errorCode: err?.name === 'AbortError' ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK_ERROR',
        errorMessage: 'Email relay request timed out or failed transiently.',
        latencyMs: Date.now() - started,
      };
    }
  }

  verifyWebhookSignature(input: {
    rawBody: Buffer | string;
    headers: Record<string, string | string[] | undefined>;
    webhookSecret: string | null;
  }) {
    const secret = input.webhookSecret || process.env.EMAIL_WEBHOOK_SECRET || '';
    if (!secret) return { valid: false, reason: 'EMAIL_WEBHOOK_SECRET_NOT_CONFIGURED' };
    const sig = getHeader(input.headers, 'x-comm-signature-256');
    if (!sig || !sig.startsWith('sha256=')) return { valid: false, reason: 'MISSING_EMAIL_WEBHOOK_SIGNATURE' };
    const rawBuf = Buffer.isBuffer(input.rawBody) ? input.rawBody : Buffer.from(input.rawBody, 'utf8');
    const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawBuf).digest('hex')}`;
    return constantTimeCompare(sig, expected) ? { valid: true } : { valid: false, reason: 'INVALID_EMAIL_WEBHOOK_SIGNATURE' };
  }

  parseWebhookPayload(payload: unknown): NormalizedWebhookEvent[] {
    const root = payload as any;
    const rawEvents = Array.isArray(root?.events) ? root.events : root?.event ? [root] : [];
    const out: NormalizedWebhookEvent[] = [];

    for (const ev of rawEvents) {
      const evType = String(ev?.event || ev?.type || '').toUpperCase();
      const msgId = String(ev?.providerMessageId || ev?.messageId || '').trim();
      const eventId = String(ev?.eventId || `${evType}_${msgId}_${ev?.timestamp || ''}`).trim();
      if (!msgId || !eventId) continue;

      if (evType === 'INBOUND_REPLY' || evType === 'REPLY') {
        const body = String(ev?.text || ev?.body || '').trim();
        const opt = detectInboundOptOut(body);
        out.push({
          kind: 'INBOUND_MESSAGE',
          providerName: this.providerName,
          channelType: this.channelType,
          providerEventId: eventId,
          providerMessageId: msgId,
          senderContact: String(ev?.from || ev?.recipient || '').trim().toLowerCase(),
          senderIdentifierHint: ev?.to ? String(ev.to).toLowerCase() : null,
          messageType: opt.isOptOut ? 'OPT_OUT' : 'TEXT',
          textBody: body,
          isOptOutCommand: opt.isOptOut,
          optOutKeyword: opt.keyword,
          receivedAt: ev?.timestamp || new Date().toISOString(),
          safeMetadata: {},
        });
        continue;
      }

      const map: Record<string, NormalizedDeliveryStatus> = {
        ACCEPTED: 'ACCEPTED',
        SENT: 'SENT',
        DELIVERED: 'DELIVERED',
        BOUNCE: 'BOUNCED',
        BOUNCED: 'BOUNCED',
        COMPLAINT: 'COMPLAINED',
        COMPLAINED: 'COMPLAINED',
        REJECTED: 'REJECTED',
        UNSUBSCRIBE: 'UNSUBSCRIBED',
        UNSUBSCRIBED: 'UNSUBSCRIBED',
        FAILED: 'FAILED',
      };
      const norm = map[evType] || 'UNKNOWN';
      const suppress = norm === 'BOUNCED' || norm === 'COMPLAINED' || norm === 'UNSUBSCRIBED';
      const suppReason =
        norm === 'BOUNCED' ? 'HARD_BOUNCE' : norm === 'COMPLAINED' ? 'SPAM_COMPLAINT' : norm === 'UNSUBSCRIBED' ? 'UNSUBSCRIBE' : null;
      out.push({
        kind: 'DELIVERY_EVENT',
        providerName: this.providerName,
        channelType: this.channelType,
        providerEventId: eventId,
        providerMessageId: msgId,
        normalizedStatus: norm,
        rawStatus: evType,
        eventTimestamp: ev?.timestamp || new Date().toISOString(),
        senderIdentifierHint: ev?.from ? String(ev.from).toLowerCase() : null,
        recipientHint: ev?.recipient ? String(ev.recipient).toLowerCase() : null,
        errorCode: ev?.errorCode || null,
        errorMessage: ev?.reason || ev?.errorMessage || null,
        suppressRecipient: suppress,
        suppressionReason: suppReason,
        safeMetadata: {},
      });
    }
    return out;
  }
}

// ============================================================================
// 3. INDIA DLT-READY SMS PROVIDER ADAPTER
// ============================================================================

export class IndiaDltSmsProvider implements CommunicationProvider {
  readonly providerName: ProviderName = 'india_dlt_sms';
  readonly channelType: ExecutionChannelType = 'SMS_DLT';
  readonly isMock = false;

  getCapabilities(): ProviderCapabilities {
    return {
      supportsTemplates: true,
      requiresApprovedTemplateForMarketing: true,
      supportsDeliveryWebhooks: true,
      supportsReadReceipts: false,
      supportsInboundReplies: false,
      supportsIdempotencyKey: true,
      requiresExplicitChatAssociation: false,
      requiresDltForIndia: true,
      maxBodyChars: 612, // up to 4 concatenated GSM-7 segments
      notes: 'India TRAI TCCCPR DLT-aware SMS adapter. Commercial SMS to +91 numbers requires registered Principal Entity ID (PE ID), 6-char Header ID, approved DLT Template ID, and PE-TM binding.',
    };
  }

  validateConfig(cfg: DecryptedProviderRuntimeConfig): ProviderConfigValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    const endpoint = cfg.endpointUrl || process.env.SMS_PROVIDER_ENDPOINT || '';
    const apiKey = cfg.secretValue || process.env.SMS_PROVIDER_API_KEY || '';
    const headerId = (cfg.senderIdentifier || '').trim();
    const peId = String(cfg.metadata?.peId || '').trim();
    const peTmBound = Boolean(cfg.metadata?.peTmBound);

    if (!endpoint.trim()) errors.push('SMS gateway endpoint URL is required.');
    if (!apiKey.trim()) errors.push('SMS provider API key is not configured.');
    if (!/^[A-Za-z0-9]{6}$/.test(headerId)) {
      errors.push('SMS Header / Sender ID must be a 6-character alphanumeric DLT header.');
    }
    if (!peId) {
      errors.push('India TRAI DLT Principal Entity ID (peId) is required for commercial Indian SMS.');
    }
    if (!peTmBound) {
      warnings.push('PE-TM telemarketer binding is not confirmed; Indian carriers will scrub unbound messages.');
    }

    return {
      valid: errors.length === 0,
      liveReady: errors.length === 0 && cfg.isEnabled && peTmBound,
      errors,
      warnings,
      regulatoryNotice:
        'Configuring DLT fields provides technical readiness only; actual regulatory compliance requires active TRAI DLT portal approval and PE-TM chain binding.',
    };
  }

  validateRecipient(recipientAddress: string) {
    return normalizeE164Phone(recipientAddress);
  }

  validateMessage(req: Pick<SubmitMessageRequest, 'bodyText' | 'isMarketing' | 'dltTemplateId'>) {
    const errors: string[] = [];
    const warnings: string[] = [];
    const body = String(req.bodyText || '').trim();
    if (!body) errors.push('SMS body cannot be empty.');
    const isUnicode = /[^\u0000-\u007F]/.test(body); // e.g. Tamil script uses UCS-2 (70 chars/segment)
    const maxLen = isUnicode ? 268 : 612;
    if (body.length > maxLen) {
      errors.push(`SMS body (${body.length} chars) exceeds ${isUnicode ? 'UCS-2 Unicode' : 'GSM-7'} maximum (${maxLen} chars).`);
    }
    if (isUnicode) {
      warnings.push('Unicode (e.g. Tamil) SMS uses UCS-2 encoding (70 chars/single segment, 67 chars/concatenated segment).');
    }
    if (!req.dltTemplateId) {
      errors.push('Approved TRAI DLT Template ID is required for India commercial SMS.');
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  async submitMessage(req: SubmitMessageRequest): Promise<SubmitMessageResponse> {
    const started = Date.now();
    const doFetch = req.fetchImpl || fetch;
    const endpoint = (req.config.endpointUrl || process.env.SMS_PROVIDER_ENDPOINT || '').trim();
    const apiKey = req.config.secretValue || process.env.SMS_PROVIDER_API_KEY || '';
    const peId = String(req.config.metadata?.peId || '').trim();

    const cfgCheck = this.validateConfig(req.config);
    const msgCheck = this.validateMessage(req);
    const recip = this.validateRecipient(req.recipientAddress);
    if (!cfgCheck.valid || !msgCheck.valid || !recip.valid || !recip.normalized) {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'REJECTED',
        providerMessageId: null,
        providerRawStatus: null,
        failureClass: 'NON_RETRYABLE',
        errorCode: 'SMS_VALIDATION_FAILED',
        errorMessage: [...cfgCheck.errors, ...msgCheck.errors, ...(recip.error ? [recip.error] : [])].join(' '),
        latencyMs: Date.now() - started,
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const res = await doFetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'Idempotency-Key': req.idempotencyKey,
        },
        body: JSON.stringify({
          to: recip.normalized,
          senderId: req.config.senderIdentifier,
          peId,
          dltTemplateId: req.dltTemplateId,
          message: req.bodyText,
          unicode: /[^\u0000-\u007F]/.test(req.bodyText),
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (res.status === 429 || res.status >= 500) {
        return {
          outcome: 'FAILED',
          normalizedStatus: 'FAILED',
          providerMessageId: null,
          providerRawStatus: `HTTP_${res.status}`,
          failureClass: 'RETRYABLE',
          errorCode: res.status === 429 ? 'PROVIDER_RATE_LIMITED' : `SMS_HTTP_${res.status}`,
          errorMessage: `SMS gateway temporary error (HTTP ${res.status}).`,
          latencyMs: Date.now() - started,
        };
      }
      if (!res.ok) {
        return {
          outcome: 'FAILED',
          normalizedStatus: 'REJECTED',
          providerMessageId: null,
          providerRawStatus: `HTTP_${res.status}`,
          failureClass: 'NON_RETRYABLE',
          errorCode: `SMS_HTTP_${res.status}`,
          errorMessage: `SMS gateway rejected message (HTTP ${res.status}).`,
          latencyMs: Date.now() - started,
        };
      }

      const data = (await res.json().catch(() => ({}))) as any;
      return {
        outcome: 'ACCEPTED',
        normalizedStatus: 'ACCEPTED',
        providerMessageId: String(data?.messageId || data?.request_id || `sms_${req.idempotencyKey}`),
        providerRawStatus: 'accepted',
        latencyMs: Date.now() - started,
      };
    } catch (err: any) {
      clearTimeout(timer);
      return {
        outcome: 'FAILED',
        normalizedStatus: 'FAILED',
        providerMessageId: null,
        providerRawStatus: err?.name || 'NETWORK_ERROR',
        failureClass: 'RETRYABLE',
        errorCode: err?.name === 'AbortError' ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK_ERROR',
        errorMessage: 'SMS gateway transient timeout/network failure.',
        latencyMs: Date.now() - started,
      };
    }
  }

  verifyWebhookSignature(input: {
    rawBody: Buffer | string;
    headers: Record<string, string | string[] | undefined>;
    webhookSecret: string | null;
  }) {
    const secret = input.webhookSecret || process.env.SMS_WEBHOOK_SECRET || '';
    if (!secret) return { valid: false, reason: 'SMS_WEBHOOK_SECRET_NOT_CONFIGURED' };
    const sig = getHeader(input.headers, 'x-comm-signature-256');
    if (!sig || !sig.startsWith('sha256=')) return { valid: false, reason: 'MISSING_SMS_WEBHOOK_SIGNATURE' };
    const rawBuf = Buffer.isBuffer(input.rawBody) ? input.rawBody : Buffer.from(input.rawBody, 'utf8');
    const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawBuf).digest('hex')}`;
    return constantTimeCompare(sig, expected) ? { valid: true } : { valid: false, reason: 'INVALID_SMS_WEBHOOK_SIGNATURE' };
  }

  parseWebhookPayload(payload: unknown): NormalizedWebhookEvent[] {
    const root = payload as any;
    const rows = Array.isArray(root?.reports) ? root.reports : root?.providerMessageId ? [root] : [];
    return rows
      .filter((r: any) => r?.providerMessageId)
      .map((r: any) => {
        const rawSt = String(r.status || 'UNKNOWN').toUpperCase();
        const map: Record<string, NormalizedDeliveryStatus> = {
          SENT: 'SENT',
          DELIVERED: 'DELIVERED',
          FAILED: 'FAILED',
          REJECTED: 'REJECTED',
          DLT_SCRUBBED: 'REJECTED',
        };
        return {
          kind: 'DELIVERY_EVENT' as const,
          providerName: this.providerName,
          channelType: this.channelType,
          providerEventId: String(r.eventId || `sms_${r.providerMessageId}_${rawSt}`),
          providerMessageId: String(r.providerMessageId),
          normalizedStatus: map[rawSt] || 'UNKNOWN',
          rawStatus: rawSt,
          eventTimestamp: r.timestamp || new Date().toISOString(),
          senderIdentifierHint: r.senderId || null,
          errorCode: r.errorCode || null,
          errorMessage: r.errorMessage || null,
          safeMetadata: {},
        };
      });
  }
}

// ============================================================================
// 4. OFFICIAL TELEGRAM BOT API ADAPTER (Explicit Chat ID Required!)
// ============================================================================

export class TelegramBotProvider implements CommunicationProvider {
  readonly providerName: ProviderName = 'telegram_bot';
  readonly channelType: ExecutionChannelType = 'TELEGRAM_BOT';
  readonly isMock = false;

  getCapabilities(): ProviderCapabilities {
    return {
      supportsTemplates: false,
      requiresApprovedTemplateForMarketing: false,
      supportsDeliveryWebhooks: false,
      supportsReadReceipts: false,
      supportsInboundReplies: true,
      supportsIdempotencyKey: false,
      requiresExplicitChatAssociation: true,
      requiresDltForIndia: false,
      maxBodyChars: 4096,
      notes: 'Official Telegram Bot API. Bots can ONLY message users who explicitly started a chat with the bot and have a recorded numeric chat_id. Arbitrary phone numbers are never messaged.',
    };
  }

  validateConfig(cfg: DecryptedProviderRuntimeConfig): ProviderConfigValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    const botToken = cfg.secretValue || process.env.TELEGRAM_BOT_TOKEN || '';
    if (!botToken.trim()) errors.push('Telegram Bot Token is not configured.');
    if (!cfg.senderIdentifier) warnings.push('Telegram bot username (senderIdentifier) is recommended.');
    return { valid: errors.length === 0, liveReady: errors.length === 0 && cfg.isEnabled, errors, warnings };
  }

  validateRecipient(recipientAddress: string) {
    const clean = String(recipientAddress || '').trim();
    // Telegram chat_id is numeric (e.g. "123456789" or "-100123456") or explicit "tg:123456789".
    // Never accept phone numbers starting with "+"!
    const stripped = clean.replace(/^tg:/i, '');
    if (!/^-?\d{5,20}$/.test(stripped)) {
      return {
        valid: false,
        normalized: null,
        error: 'Telegram requires an explicit verified numeric chat_id (bots cannot initiate unsolicited messages to phone numbers).',
      };
    }
    return { valid: true, normalized: stripped };
  }

  validateMessage(req: Pick<SubmitMessageRequest, 'bodyText'>) {
    const errors: string[] = [];
    if (!req.bodyText || req.bodyText.trim().length < 1) errors.push('Telegram message text is required.');
    if ((req.bodyText || '').length > 4096) errors.push('Telegram message exceeds 4096-character limit.');
    return { valid: errors.length === 0, errors, warnings: [] };
  }

  async submitMessage(req: SubmitMessageRequest): Promise<SubmitMessageResponse> {
    const started = Date.now();
    const doFetch = req.fetchImpl || fetch;
    const botToken = req.config.secretValue || process.env.TELEGRAM_BOT_TOKEN || '';
    const recip = this.validateRecipient(req.recipientAddress);

    if (!botToken || !recip.valid || !recip.normalized) {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'REJECTED',
        providerMessageId: null,
        providerRawStatus: null,
        failureClass: 'NON_RETRYABLE',
        errorCode: !botToken ? 'TELEGRAM_NOT_CONFIGURED' : 'TELEGRAM_MISSING_CHAT_ID',
        errorMessage: !botToken ? 'Telegram Bot Token is not configured.' : recip.error,
        latencyMs: Date.now() - started,
      };
    }

    const endpoint = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const res = await doFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: recip.normalized, text: req.bodyText.slice(0, 4096) }),
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (res.status === 429 || res.status >= 500) {
        return {
          outcome: 'FAILED',
          normalizedStatus: 'FAILED',
          providerMessageId: null,
          providerRawStatus: `HTTP_${res.status}`,
          failureClass: 'RETRYABLE',
          errorCode: res.status === 429 ? 'PROVIDER_RATE_LIMITED' : `TELEGRAM_HTTP_${res.status}`,
          errorMessage: `Telegram Bot API temporary failure (HTTP ${res.status}).`,
          latencyMs: Date.now() - started,
        };
      }
      if (!res.ok) {
        return {
          outcome: 'FAILED',
          normalizedStatus: 'REJECTED',
          providerMessageId: null,
          providerRawStatus: `HTTP_${res.status}`,
          failureClass: 'NON_RETRYABLE',
          errorCode: `TELEGRAM_HTTP_${res.status}`,
          errorMessage: `Telegram Bot API rejected message (HTTP ${res.status}).`,
          latencyMs: Date.now() - started,
        };
      }

      const data = (await res.json()) as any;
      const msgId = data?.result?.message_id ? String(data.result.message_id) : null;
      return {
        outcome: msgId ? 'ACCEPTED' : 'UNCERTAIN',
        normalizedStatus: msgId ? 'SENT' : 'UNKNOWN',
        providerMessageId: msgId,
        providerRawStatus: data?.ok ? 'ok' : 'unknown',
        failureClass: msgId ? undefined : 'UNCERTAIN',
        latencyMs: Date.now() - started,
      };
    } catch (err: any) {
      clearTimeout(timer);
      return {
        outcome: 'UNCERTAIN',
        normalizedStatus: 'UNKNOWN',
        providerMessageId: null,
        providerRawStatus: err?.name || 'NETWORK_ERROR',
        failureClass: 'UNCERTAIN',
        errorCode: 'TELEGRAM_TIMEOUT_UNCERTAIN',
        errorMessage: 'Telegram request timed out; marked UNKNOWN for reconciliation.',
        latencyMs: Date.now() - started,
      };
    }
  }

  verifyWebhookSignature(input: {
    rawBody: Buffer | string;
    headers: Record<string, string | string[] | undefined>;
    webhookSecret: string | null;
  }) {
    const secret = input.webhookSecret || process.env.TELEGRAM_WEBHOOK_SECRET || '';
    if (!secret) return { valid: false, reason: 'TELEGRAM_WEBHOOK_SECRET_NOT_CONFIGURED' };
    const hdr = getHeader(input.headers, 'x-telegram-bot-api-secret-token');
    if (!hdr) return { valid: false, reason: 'MISSING_TELEGRAM_SECRET_HEADER' };
    return constantTimeCompare(hdr, secret) ? { valid: true } : { valid: false, reason: 'INVALID_TELEGRAM_SECRET_HEADER' };
  }

  parseWebhookPayload(payload: unknown): NormalizedWebhookEvent[] {
    const root = payload as any;
    const msg = root?.message;
    if (!msg?.message_id || !msg?.chat?.id) return [];
    const text = String(msg.text || '').trim();
    const opt = detectInboundOptOut(text);
    const ts = msg.date ? new Date(Number(msg.date) * 1000).toISOString() : new Date().toISOString();
    return [
      {
        kind: 'INBOUND_MESSAGE',
        providerName: this.providerName,
        channelType: this.channelType,
        providerEventId: `tg_upd_${root.update_id || msg.message_id}`,
        providerMessageId: String(msg.message_id),
        senderContact: `tg:${msg.chat.id}`,
        messageType: opt.isOptOut ? 'OPT_OUT' : 'TEXT',
        textBody: text,
        isOptOutCommand: opt.isOptOut,
        optOutKeyword: opt.keyword,
        receivedAt: ts,
        safeMetadata: { chatId: String(msg.chat.id) },
      },
    ];
  }
}

// ============================================================================
// 5. ZERO-COST REALISTIC MOCK PROVIDER SUITE (All 4 Channels — Never Sends Live!)
// ============================================================================

export type MockSimulationMode =
  | 'SUCCESS'
  | 'TRANSIENT_FAIL'
  | 'PERMANENT_FAIL'
  | 'RATE_LIMIT'
  | 'TIMEOUT_UNCERTAIN'
  | 'INVALID_RECIPIENT'
  | 'OUTAGE';

export class MockCommunicationProvider implements CommunicationProvider {
  readonly providerName: ProviderName;
  readonly channelType: ExecutionChannelType;
  readonly isMock = true;

  constructor(providerName: 'mock_whatsapp' | 'mock_email' | 'mock_sms' | 'mock_telegram', channelType: ExecutionChannelType) {
    this.providerName = providerName;
    this.channelType = channelType;
  }

  getCapabilities(): ProviderCapabilities {
    return {
      supportsTemplates: true,
      requiresApprovedTemplateForMarketing: false,
      supportsDeliveryWebhooks: true,
      supportsReadReceipts: this.channelType === 'WHATSAPP_OFFICIAL',
      supportsInboundReplies: this.channelType !== 'SMS_DLT',
      supportsIdempotencyKey: true,
      requiresExplicitChatAssociation: this.channelType === 'TELEGRAM_BOT',
      requiresDltForIndia: this.channelType === 'SMS_DLT',
      maxBodyChars: this.channelType === 'SMS_DLT' ? 612 : 4096,
      notes: 'Zero-cost deterministic mock provider for local development and automated testing. Never sends real external messages.',
    };
  }

  validateConfig(cfg: DecryptedProviderRuntimeConfig): ProviderConfigValidationResult {
    return {
      valid: true,
      liveReady: false, // Mock provider is NEVER reported as production live-ready!
      errors: [],
      warnings: [
        `Using mock provider (${this.providerName}). Messages are simulated locally and NOT delivered to external recipients.`,
      ],
    };
  }

  validateRecipient(recipientAddress: string) {
    if (this.channelType === 'EMAIL_SMTP') return normalizeEmailAddress(recipientAddress);
    if (this.channelType === 'TELEGRAM_BOT') {
      const stripped = String(recipientAddress || '').trim().replace(/^tg:/i, '');
      return /^-?\d{5,20}$/.test(stripped)
        ? { valid: true, normalized: stripped }
        : { valid: false, normalized: null, error: 'Telegram requires numeric chat_id.' };
    }
    return normalizeE164Phone(recipientAddress);
  }

  validateMessage(req: Pick<SubmitMessageRequest, 'subject' | 'bodyText'>) {
    const errors: string[] = [];
    if (!req.bodyText || req.bodyText.trim().length < 2) errors.push('Message body required.');
    if (this.channelType === 'EMAIL_SMTP' && (!req.subject || req.subject.trim().length < 2)) {
      errors.push('Email subject required.');
    }
    return { valid: errors.length === 0, errors, warnings: [] };
  }

  async submitMessage(req: SubmitMessageRequest): Promise<SubmitMessageResponse> {
    const started = Date.now();
    const mode = String(req.config.metadata?.simulateMode || 'SUCCESS').toUpperCase() as MockSimulationMode;
    const recip = this.validateRecipient(req.recipientAddress);
    if (!recip.valid || mode === 'INVALID_RECIPIENT') {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'REJECTED',
        providerMessageId: null,
        providerRawStatus: 'mock_invalid_recipient',
        failureClass: 'NON_RETRYABLE',
        errorCode: 'INVALID_RECIPIENT',
        errorMessage: recip.error || 'Mock simulated invalid recipient.',
        latencyMs: Date.now() - started,
      };
    }

    if (mode === 'TRANSIENT_FAIL' || mode === 'OUTAGE') {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'FAILED',
        providerMessageId: null,
        providerRawStatus: 'mock_503',
        failureClass: 'RETRYABLE',
        errorCode: mode === 'OUTAGE' ? 'PROVIDER_OUTAGE' : 'PROVIDER_TRANSIENT_ERROR',
        errorMessage: `Mock simulated ${mode.toLowerCase()}.`,
        latencyMs: Date.now() - started,
      };
    }

    if (mode === 'RATE_LIMIT') {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'FAILED',
        providerMessageId: null,
        providerRawStatus: 'mock_429',
        failureClass: 'RETRYABLE',
        errorCode: 'PROVIDER_RATE_LIMITED',
        errorMessage: 'Mock simulated provider rate limit (HTTP 429).',
        retryAfterSeconds: 2,
        latencyMs: Date.now() - started,
      };
    }

    if (mode === 'PERMANENT_FAIL') {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'REJECTED',
        providerMessageId: null,
        providerRawStatus: 'mock_400_rejected',
        failureClass: 'NON_RETRYABLE',
        errorCode: 'PROVIDER_PERMANENT_REJECTION',
        errorMessage: 'Mock simulated permanent provider rejection.',
        latencyMs: Date.now() - started,
      };
    }

    if (mode === 'TIMEOUT_UNCERTAIN') {
      return {
        outcome: 'UNCERTAIN',
        normalizedStatus: 'UNKNOWN',
        providerMessageId: null,
        providerRawStatus: 'mock_timeout_after_send',
        failureClass: 'UNCERTAIN',
        errorCode: 'PROVIDER_TIMEOUT_UNCERTAIN',
        errorMessage: 'Mock simulated ambiguous provider timeout; requires reconciliation instead of blind resend.',
        latencyMs: Date.now() - started,
      };
    }

    return {
      outcome: 'ACCEPTED',
      normalizedStatus: 'ACCEPTED',
      providerMessageId: `mock_${this.channelType.toLowerCase()}_${crypto.randomBytes(6).toString('hex')}`,
      providerRawStatus: 'mock_accepted',
      latencyMs: Date.now() - started,
    };
  }

  verifyWebhookSignature(input: {
    rawBody: Buffer | string;
    headers: Record<string, string | string[] | undefined>;
    webhookSecret: string | null;
  }) {
    const secret = input.webhookSecret || 'mock-webhook-secret';
    const sig = getHeader(input.headers, 'x-comm-signature-256');
    if (!sig || !sig.startsWith('sha256=')) return { valid: false, reason: 'MISSING_MOCK_SIGNATURE' };
    const rawBuf = Buffer.isBuffer(input.rawBody) ? input.rawBody : Buffer.from(input.rawBody, 'utf8');
    const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawBuf).digest('hex')}`;
    return constantTimeCompare(sig, expected) ? { valid: true } : { valid: false, reason: 'INVALID_MOCK_SIGNATURE' };
  }

  parseWebhookPayload(payload: unknown): NormalizedWebhookEvent[] {
    const ev = payload as any;
    if (!ev?.providerMessageId) return [];
    if (ev.kind === 'INBOUND_MESSAGE') {
      const text = String(ev.textBody || '').trim();
      const opt = detectInboundOptOut(text);
      return [
        {
          kind: 'INBOUND_MESSAGE',
          providerName: this.providerName,
          channelType: this.channelType,
          providerEventId: String(ev.providerEventId || `mock_in_${ev.providerMessageId}`),
          providerMessageId: String(ev.providerMessageId),
          senderContact: String(ev.senderContact || ''),
          senderIdentifierHint: ev.senderIdentifierHint || null,
          messageType: opt.isOptOut ? 'OPT_OUT' : 'TEXT',
          textBody: text,
          isOptOutCommand: opt.isOptOut,
          optOutKeyword: opt.keyword,
          receivedAt: ev.receivedAt || new Date().toISOString(),
          safeMetadata: {},
        },
      ];
    }
    const status = String(ev.status || 'DELIVERED').toUpperCase() as NormalizedDeliveryStatus;
    return [
      {
        kind: 'DELIVERY_EVENT',
        providerName: this.providerName,
        channelType: this.channelType,
        providerEventId: String(ev.providerEventId || `mock_ev_${ev.providerMessageId}_${status}`),
        providerMessageId: String(ev.providerMessageId),
        normalizedStatus: status,
        rawStatus: status.toLowerCase(),
        eventTimestamp: ev.eventTimestamp || new Date().toISOString(),
        senderIdentifierHint: ev.senderIdentifierHint || null,
        recipientHint: ev.recipientHint || null,
        errorCode: ev.errorCode || null,
        errorMessage: ev.errorMessage || null,
        suppressRecipient: status === 'BOUNCED' || status === 'COMPLAINED' || status === 'UNSUBSCRIBED',
        suppressionReason:
          status === 'BOUNCED' ? 'HARD_BOUNCE' : status === 'COMPLAINED' ? 'SPAM_COMPLAINT' : status === 'UNSUBSCRIBED' ? 'UNSUBSCRIBE' : null,
        safeMetadata: {},
      },
    ];
  }
}

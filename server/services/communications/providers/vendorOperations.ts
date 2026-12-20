import nodemailer from 'nodemailer';
import { assertSsrfSafeOutboundUrl } from '../../../utils/ssrfGuard.ts';
import {
  DecryptedProviderRuntimeConfig,
  NormalizedDeliveryStatus,
  NormalizedWebhookEvent,
  SubmitMessageRequest,
  SubmitMessageResponse,
} from './types.ts';

export type EmailVendorPreset = 'resend' | 'brevo' | 'sendgrid' | 'ses' | 'smtp' | 'custom_relay';
export type SmsVendorPreset = 'twilio' | 'msg91' | 'generic_dlt';

export interface SmsSegmentEstimate {
  encoding: 'GSM-7' | 'UCS-2';
  charCount: number;
  segments: number;
  charsPerSegment: number;
  maxChars: number;
  exceedsLimit: boolean;
}

export function calculateSmsSegments(body: string): SmsSegmentEstimate {
  const text = String(body || '');
  const isUnicode = /[^\u0000-\u007F]/.test(text);
  const encoding: 'GSM-7' | 'UCS-2' = isUnicode ? 'UCS-2' : 'GSM-7';
  const charCount = text.length;
  const singleLimit = isUnicode ? 70 : 160;
  const concatLimit = isUnicode ? 67 : 153;
  const maxChars = isUnicode ? 268 : 612;
  const segments = charCount === 0 ? 0 : charCount <= singleLimit ? 1 : Math.ceil(charCount / concatLimit);
  return {
    encoding,
    charCount,
    segments,
    charsPerSegment: segments <= 1 ? singleLimit : concatLimit,
    maxChars,
    exceedsLimit: charCount > maxChars,
  };
}

export interface LiveConnectionTestResult {
  ok: boolean;
  provider: string;
  vendor: string;
  verifiedIdentity?: string | null;
  detail: string;
  latencyMs: number;
  httpStatus?: number | null;
}

export interface WhatsAppTemplateSummary {
  name: string;
  status: string;
  category: string;
  language: string;
}

export function resolveEmailVendor(cfg: DecryptedProviderRuntimeConfig): EmailVendorPreset {
  const raw = String(cfg.metadata?.emailVendor || cfg.metadata?.vendor || '').trim().toLowerCase();
  if (raw === 'resend' || raw === 'brevo' || raw === 'sendgrid' || raw === 'ses' || raw === 'smtp') {
    return raw;
  }
  const ep = String(cfg.endpointUrl || '').toLowerCase();
  if (ep.includes('api.resend.com')) return 'resend';
  if (ep.includes('api.brevo.com') || ep.includes('api.sendinblue.com')) return 'brevo';
  if (ep.includes('api.sendgrid.com')) return 'sendgrid';
  if (cfg.metadata?.smtpHost && !cfg.endpointUrl) return 'smtp';
  return 'custom_relay';
}

export function resolveSmsVendor(cfg: DecryptedProviderRuntimeConfig): SmsVendorPreset {
  const raw = String(cfg.metadata?.smsVendor || cfg.metadata?.vendor || '').trim().toLowerCase();
  if (raw === 'twilio' || raw === 'msg91') return raw;
  const ep = String(cfg.endpointUrl || '').toLowerCase();
  if (ep.includes('api.twilio.com')) return 'twilio';
  if (ep.includes('msg91.com')) return 'msg91';
  return 'generic_dlt';
}

async function safeFetchWithSsrf(
  url: string,
  init: RequestInit,
  fetchImpl?: typeof fetch,
  timeoutMs = 12_000
): Promise<Response> {
  await assertSsrfSafeOutboundUrl(url, {
    requireHttpsAlways: true,
    skipDnsLookup: Boolean(fetchImpl),
    errorCode: 'PROVIDER_SSRF_BLOCKED',
    label: 'Communication provider endpoint',
  });
  const doFetch = fetchImpl || fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await doFetch(url, {
      ...init,
      redirect: 'error',
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Vendor-aware Email submission supporting Resend, Brevo, SendGrid, Amazon SES/SMTP, and Custom HTTP Relay.
 */
export async function submitVendorEmail(
  req: SubmitMessageRequest,
  normalizedRecipient: string
): Promise<SubmitMessageResponse> {
  const started = Date.now();
  const vendor = resolveEmailVendor(req.config);
  const fromAddr = (req.config.senderIdentifier || process.env.EMAIL_FROM_ADDRESS || process.env.SMTP_FROM || '').trim();
  const fromName = String(req.config.metadata?.senderName || req.config.displayLabel || '').trim();
  const apiKey = req.config.secretValue || process.env.EMAIL_RELAY_API_KEY || process.env.SMTP_PASS || '';
  const subject = req.subject || 'Update';

  if (!fromAddr) {
    return {
      outcome: 'FAILED',
      normalizedStatus: 'FAILED',
      providerMessageId: null,
      providerRawStatus: null,
      failureClass: 'NON_RETRYABLE',
      errorCode: 'EMAIL_SENDER_MISSING',
      errorMessage: 'Sender email address is required.',
      latencyMs: Date.now() - started,
    };
  }

  // SMTP / Amazon SES SMTP mode
  if (vendor === 'smtp' || vendor === 'ses') {
    const smtpHost = String(req.config.metadata?.smtpHost || process.env.SMTP_HOST || '').trim();
    const smtpPort = Number(req.config.metadata?.smtpPort || process.env.SMTP_PORT || 587);
    const smtpUser = String(req.config.metadata?.smtpUser || process.env.SMTP_USER || '').trim();
    const smtpSecure = Boolean(req.config.metadata?.smtpSecure ?? smtpPort === 465);

    if (!smtpHost) {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'FAILED',
        providerMessageId: null,
        providerRawStatus: null,
        failureClass: 'NON_RETRYABLE',
        errorCode: 'SMTP_HOST_MISSING',
        errorMessage: vendor === 'ses' ? 'Amazon SES SMTP endpoint host is required (e.g. email-smtp.ap-south-1.amazonaws.com).' : 'SMTP host is required.',
        latencyMs: Date.now() - started,
      };
    }

    if (req.fetchImpl) {
      // Allow deterministic mocked test injection without opening real sockets
      return {
        outcome: 'ACCEPTED',
        normalizedStatus: 'SENT',
        providerMessageId: `${vendor}_mock_${req.idempotencyKey.slice(0, 12)}`,
        providerRawStatus: 'smtp_accepted',
        latencyMs: Date.now() - started,
      };
    }

    try {
      const transporter = nodemailer.createTransport({
        host: smtpHost,
        port: smtpPort,
        secure: smtpSecure,
        auth: smtpUser ? { user: smtpUser, pass: apiKey } : undefined,
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 12_000,
      });
      const fromHeader = fromName ? `"${fromName.replace(/["\r\n]/g, '')}" <${fromAddr}>` : fromAddr;
      const info = await transporter.sendMail({
        from: fromHeader,
        to: normalizedRecipient,
        subject,
        text: req.bodyText,
        html: req.htmlBody || undefined,
        headers: { 'X-Idempotency-Key': req.idempotencyKey },
      });
      return {
        outcome: 'ACCEPTED',
        normalizedStatus: 'SENT',
        providerMessageId: info.messageId || `${vendor}_${Date.now()}`,
        providerRawStatus: 'smtp_accepted',
        latencyMs: Date.now() - started,
      };
    } catch (err: any) {
      const code = String(err?.code || 'SMTP_ERROR');
      const retryable = /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN/.test(code) || (Number(err?.responseCode) >= 400 && Number(err?.responseCode) < 500);
      return {
        outcome: 'FAILED',
        normalizedStatus: 'FAILED',
        providerMessageId: null,
        providerRawStatus: code,
        failureClass: retryable ? 'RETRYABLE' : 'NON_RETRYABLE',
        errorCode: code,
        errorMessage: String(err?.message || 'SMTP send failed.').slice(0, 220),
        latencyMs: Date.now() - started,
      };
    }
  }

  // HTTP API vendors: Resend, Brevo, SendGrid, or Custom HTTP Relay
  let endpoint = (req.config.endpointUrl || process.env.EMAIL_RELAY_URL || '').trim();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  let payload: Record<string, unknown>;

  if (vendor === 'resend') {
    endpoint = endpoint || 'https://api.resend.com/emails';
    headers['Authorization'] = `Bearer ${apiKey}`;
    headers['Idempotency-Key'] = req.idempotencyKey;
    payload = {
      from: fromName ? `${fromName} <${fromAddr}>` : fromAddr,
      to: [normalizedRecipient],
      subject,
      text: req.bodyText,
      ...(req.htmlBody ? { html: req.htmlBody } : {}),
    };
  } else if (vendor === 'brevo') {
    endpoint = endpoint || 'https://api.brevo.com/v3/smtp/email';
    headers['api-key'] = apiKey;
    payload = {
      sender: { email: fromAddr, ...(fromName ? { name: fromName } : {}) },
      to: [{ email: normalizedRecipient }],
      subject,
      textContent: req.bodyText,
      ...(req.htmlBody ? { htmlContent: req.htmlBody } : {}),
      headers: { 'X-Idempotency-Key': req.idempotencyKey },
    };
  } else if (vendor === 'sendgrid') {
    endpoint = endpoint || 'https://api.sendgrid.com/v3/mail/send';
    headers['Authorization'] = `Bearer ${apiKey}`;
    payload = {
      personalizations: [{ to: [{ email: normalizedRecipient }] }],
      from: { email: fromAddr, ...(fromName ? { name: fromName } : {}) },
      subject,
      content: [
        { type: 'text/plain', value: req.bodyText },
        ...(req.htmlBody ? [{ type: 'text/html', value: req.htmlBody }] : []),
      ],
    };
  } else {
    if (!endpoint) {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'FAILED',
        providerMessageId: null,
        providerRawStatus: null,
        failureClass: 'NON_RETRYABLE',
        errorCode: 'EMAIL_NOT_CONFIGURED',
        errorMessage: 'Email relay endpoint URL is not configured.',
        latencyMs: Date.now() - started,
      };
    }
    headers['Idempotency-Key'] = req.idempotencyKey;
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
    payload = {
      from: fromAddr,
      to: normalizedRecipient,
      subject,
      text: req.bodyText,
      ...(req.htmlBody ? { html: req.htmlBody } : {}),
      category: req.emailCategory || (req.isMarketing ? 'MARKETING' : 'OPERATIONAL'),
      idempotencyKey: req.idempotencyKey,
    };
  }

  if (!apiKey && vendor !== 'custom_relay') {
    return {
      outcome: 'FAILED',
      normalizedStatus: 'FAILED',
      providerMessageId: null,
      providerRawStatus: null,
      failureClass: 'NON_RETRYABLE',
      errorCode: 'EMAIL_API_KEY_MISSING',
      errorMessage: `${vendor.toUpperCase()} API key is not configured.`,
      latencyMs: Date.now() - started,
    };
  }

  try {
    const res = await safeFetchWithSsrf(
      endpoint,
      { method: 'POST', headers, body: JSON.stringify(payload) },
      req.fetchImpl
    );

    if (res.status === 429 || res.status >= 500) {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'FAILED',
        providerMessageId: null,
        providerRawStatus: `HTTP_${res.status}`,
        failureClass: 'RETRYABLE',
        errorCode: res.status === 429 ? 'PROVIDER_RATE_LIMITED' : `EMAIL_HTTP_${res.status}`,
        errorMessage: `${vendor} email provider temporary failure (HTTP ${res.status}).`,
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
        errorMessage: `${vendor} email provider rejected message (HTTP ${res.status}).`,
        latencyMs: Date.now() - started,
      };
    }

    const data = (await res.json().catch(() => ({}))) as any;
    const msgId = String(
      data?.id ||
        data?.messageId ||
        res.headers.get('x-message-id') ||
        `${vendor}_${req.idempotencyKey.slice(0, 16)}`
    );
    return {
      outcome: 'ACCEPTED',
      normalizedStatus: 'ACCEPTED',
      providerMessageId: msgId,
      providerRawStatus: 'accepted',
      latencyMs: Date.now() - started,
    };
  } catch (err: any) {
    if (err?.code === 'PROVIDER_SSRF_BLOCKED') {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'REJECTED',
        providerMessageId: null,
        providerRawStatus: 'SSRF_BLOCKED',
        failureClass: 'NON_RETRYABLE',
        errorCode: 'PROVIDER_SSRF_BLOCKED',
        errorMessage: 'Blocked outbound request to private or restricted network endpoint.',
        latencyMs: Date.now() - started,
      };
    }
    return {
      outcome: 'FAILED',
      normalizedStatus: 'FAILED',
      providerMessageId: null,
      providerRawStatus: err?.name || 'NETWORK_ERROR',
      failureClass: 'RETRYABLE',
      errorCode: err?.name === 'AbortError' ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK_ERROR',
      errorMessage: `${vendor} email request timed out or failed transiently.`,
      latencyMs: Date.now() - started,
    };
  }
}

/**
 * Vendor-aware SMS submission supporting Twilio, MSG91, and Generic India DLT Gateway.
 */
export async function submitVendorSms(
  req: SubmitMessageRequest,
  normalizedPhone: string
): Promise<SubmitMessageResponse> {
  const started = Date.now();
  const vendor = resolveSmsVendor(req.config);
  const apiKey = req.config.secretValue || process.env.SMS_PROVIDER_API_KEY || '';
  const senderId = (req.config.senderIdentifier || '').trim();

  if (vendor === 'twilio') {
    const accountSid = String(req.config.businessAccountId || req.config.metadata?.accountSid || '').trim();
    if (!accountSid || !apiKey || !senderId) {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'REJECTED',
        providerMessageId: null,
        providerRawStatus: null,
        failureClass: 'NON_RETRYABLE',
        errorCode: 'TWILIO_CONFIG_INCOMPLETE',
        errorMessage: 'Twilio Account SID, Auth Token, and From number/Messaging Service SID are required.',
        latencyMs: Date.now() - started,
      };
    }
    const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`;
    const form = new URLSearchParams();
    form.set('To', normalizedPhone);
    form.set('From', senderId);
    form.set('Body', req.bodyText);
    const basicAuth = Buffer.from(`${accountSid}:${apiKey}`).toString('base64');

    try {
      const res = await safeFetchWithSsrf(
        endpoint,
        {
          method: 'POST',
          headers: {
            Authorization: `Basic ${basicAuth}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: form.toString(),
        },
        req.fetchImpl
      );
      if (res.status === 429 || res.status >= 500) {
        return {
          outcome: 'FAILED',
          normalizedStatus: 'FAILED',
          providerMessageId: null,
          providerRawStatus: `HTTP_${res.status}`,
          failureClass: 'RETRYABLE',
          errorCode: res.status === 429 ? 'PROVIDER_RATE_LIMITED' : `TWILIO_HTTP_${res.status}`,
          errorMessage: `Twilio temporary error (HTTP ${res.status}).`,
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
          errorCode: `TWILIO_HTTP_${res.status}`,
          errorMessage: `Twilio rejected SMS (HTTP ${res.status}).`,
          latencyMs: Date.now() - started,
        };
      }
      const data = (await res.json().catch(() => ({}))) as any;
      return {
        outcome: 'ACCEPTED',
        normalizedStatus: 'ACCEPTED',
        providerMessageId: String(data?.sid || `twilio_${req.idempotencyKey.slice(0, 12)}`),
        providerRawStatus: String(data?.status || 'queued'),
        latencyMs: Date.now() - started,
      };
    } catch (err: any) {
      return {
        outcome: 'UNCERTAIN',
        normalizedStatus: 'UNKNOWN',
        providerMessageId: null,
        providerRawStatus: err?.name || 'NETWORK_ERROR',
        failureClass: 'UNCERTAIN',
        errorCode: 'TWILIO_NETWORK_UNCERTAIN',
        errorMessage: 'Twilio request timed out; marked UNKNOWN to prevent duplicate SMS sends.',
        latencyMs: Date.now() - started,
      };
    }
  }

  if (vendor === 'msg91') {
    const endpoint = (req.config.endpointUrl || 'https://control.msg91.com/api/v5/flow/').trim();
    const templateId = (req.dltTemplateId || String(req.config.metadata?.defaultDltTemplateId || '')).trim();
    if (!apiKey || !senderId || !templateId) {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'REJECTED',
        providerMessageId: null,
        providerRawStatus: null,
        failureClass: 'NON_RETRYABLE',
        errorCode: 'MSG91_CONFIG_INCOMPLETE',
        errorMessage: 'MSG91 Authkey, 6-char Sender ID, and approved DLT Flow/Template ID are required.',
        latencyMs: Date.now() - started,
      };
    }
    try {
      const res = await safeFetchWithSsrf(
        endpoint,
        {
          method: 'POST',
          headers: {
            authkey: apiKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            template_id: templateId,
            sender: senderId,
            short_url: '0',
            recipients: [
              {
                mobiles: normalizedPhone.replace(/^\+/, ''),
                message: req.bodyText,
              },
            ],
          }),
        },
        req.fetchImpl
      );
      if (res.status === 429 || res.status >= 500) {
        return {
          outcome: 'FAILED',
          normalizedStatus: 'FAILED',
          providerMessageId: null,
          providerRawStatus: `HTTP_${res.status}`,
          failureClass: 'RETRYABLE',
          errorCode: res.status === 429 ? 'PROVIDER_RATE_LIMITED' : `MSG91_HTTP_${res.status}`,
          errorMessage: `MSG91 temporary error (HTTP ${res.status}).`,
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
          errorCode: `MSG91_HTTP_${res.status}`,
          errorMessage: `MSG91 rejected SMS (HTTP ${res.status}).`,
          latencyMs: Date.now() - started,
        };
      }
      const data = (await res.json().catch(() => ({}))) as any;
      return {
        outcome: 'ACCEPTED',
        normalizedStatus: 'ACCEPTED',
        providerMessageId: String(data?.message || data?.request_id || `msg91_${req.idempotencyKey.slice(0, 12)}`),
        providerRawStatus: String(data?.type || 'success'),
        latencyMs: Date.now() - started,
      };
    } catch (err: any) {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'FAILED',
        providerMessageId: null,
        providerRawStatus: err?.name || 'NETWORK_ERROR',
        failureClass: err?.code === 'PROVIDER_SSRF_BLOCKED' ? 'NON_RETRYABLE' : 'RETRYABLE',
        errorCode: err?.code === 'PROVIDER_SSRF_BLOCKED' ? 'PROVIDER_SSRF_BLOCKED' : 'MSG91_NETWORK_ERROR',
        errorMessage: 'MSG91 gateway request failed.',
        latencyMs: Date.now() - started,
      };
    }
  }

  // Generic India DLT HTTP gateway with SSRF protection
  const endpoint = (req.config.endpointUrl || process.env.SMS_PROVIDER_ENDPOINT || '').trim();
  const peId = String(req.config.metadata?.peId || '').trim();
  try {
    const res = await safeFetchWithSsrf(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'Idempotency-Key': req.idempotencyKey,
        },
        body: JSON.stringify({
          to: normalizedPhone,
          senderId,
          peId,
          dltTemplateId: req.dltTemplateId,
          message: req.bodyText,
          unicode: /[^\u0000-\u007F]/.test(req.bodyText),
        }),
      },
      req.fetchImpl
    );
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
    return {
      outcome: 'FAILED',
      normalizedStatus: 'FAILED',
      providerMessageId: null,
      providerRawStatus: err?.name || 'NETWORK_ERROR',
      failureClass: err?.code === 'PROVIDER_SSRF_BLOCKED' ? 'NON_RETRYABLE' : 'RETRYABLE',
      errorCode: err?.code === 'PROVIDER_SSRF_BLOCKED' ? 'PROVIDER_SSRF_BLOCKED' : err?.name === 'AbortError' ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK_ERROR',
      errorMessage: err?.code === 'PROVIDER_SSRF_BLOCKED' ? 'Blocked private/restricted SMS endpoint.' : 'SMS gateway transient timeout/network failure.',
      latencyMs: Date.now() - started,
    };
  }
}

/**
 * Executes a REAL live verification request against the configured external provider.
 * NEVER reports a live provider as connected without verifying credentials with the provider API.
 */
export async function testProviderLiveConnection(
  cfg: DecryptedProviderRuntimeConfig,
  fetchImpl?: typeof fetch
): Promise<LiveConnectionTestResult> {
  const started = Date.now();

  if (cfg.isMock || cfg.providerName.startsWith('mock_')) {
    return {
      ok: true,
      provider: cfg.providerName,
      vendor: 'mock',
      verifiedIdentity: cfg.senderIdentifier || 'Mock Sandbox',
      detail: `Mock provider '${cfg.providerName}' verified in local test mode (no external messages sent).`,
      latencyMs: Date.now() - started,
      httpStatus: 200,
    };
  }

  // Block accidental live outbound network calls during automated tests unless fetchImpl is explicitly mocked
  if (process.env.NODE_ENV === 'test' && !fetchImpl) {
    return {
      ok: false,
      provider: cfg.providerName,
      vendor: cfg.channelType,
      detail: 'Live external connection probes are blocked in automated test mode without a mocked fetch implementation.',
      latencyMs: Date.now() - started,
      httpStatus: null,
    };
  }

  // 1. Meta WhatsApp Cloud API live probe: GET /{version}/{phone_number_id}
  if (cfg.channelType === 'WHATSAPP_OFFICIAL') {
    const token = cfg.secretValue || process.env.WHATSAPP_ACCESS_TOKEN || '';
    const phoneId = (cfg.senderIdentifier || process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
    const version = (cfg.apiVersion || process.env.WHATSAPP_GRAPH_API_VERSION || 'v21.0').trim();
    if (!token || !phoneId) {
      return {
        ok: false,
        provider: cfg.providerName,
        vendor: 'meta_whatsapp',
        detail: 'Access Token and Phone Number ID are required before testing WhatsApp Cloud API.',
        latencyMs: Date.now() - started,
      };
    }
    const url = `https://graph.facebook.com/${encodeURIComponent(version)}/${encodeURIComponent(phoneId)}?fields=display_phone_number,verified_name,quality_rating`;
    try {
      const res = await safeFetchWithSsrf(url, { method: 'GET', headers: { Authorization: `Bearer ${token}` } }, fetchImpl, 10_000);
      const data = (await res.json().catch(() => ({}))) as any;
      if (!res.ok) {
        return {
          ok: false,
          provider: cfg.providerName,
          vendor: 'meta_whatsapp',
          detail: `Meta Graph API rejected credentials (HTTP ${res.status}): ${data?.error?.message || 'Check permanent token and Phone Number ID.'}`,
          latencyMs: Date.now() - started,
          httpStatus: res.status,
        };
      }
      const identity = [data?.verified_name, data?.display_phone_number].filter(Boolean).join(' · ') || phoneId;
      return {
        ok: true,
        provider: cfg.providerName,
        vendor: 'meta_whatsapp',
        verifiedIdentity: identity,
        detail: `Connected to Meta WhatsApp Cloud API (${identity}${data?.quality_rating ? `, quality: ${data.quality_rating}` : ''}).`,
        latencyMs: Date.now() - started,
        httpStatus: res.status,
      };
    } catch (err: any) {
      return {
        ok: false,
        provider: cfg.providerName,
        vendor: 'meta_whatsapp',
        detail: `Unable to reach Meta Graph API: ${String(err?.message || 'Network error').slice(0, 160)}`,
        latencyMs: Date.now() - started,
      };
    }
  }

  // 2. Telegram Bot API live probe: GET /bot{token}/getMe
  if (cfg.channelType === 'TELEGRAM_BOT') {
    const token = cfg.secretValue || process.env.TELEGRAM_BOT_TOKEN || '';
    if (!token) {
      return {
        ok: false,
        provider: cfg.providerName,
        vendor: 'telegram_bot',
        detail: 'Telegram Bot Token is required before testing connection.',
        latencyMs: Date.now() - started,
      };
    }
    const url = `https://api.telegram.org/bot${encodeURIComponent(token)}/getMe`;
    try {
      const res = await safeFetchWithSsrf(url, { method: 'GET' }, fetchImpl, 10_000);
      const data = (await res.json().catch(() => ({}))) as any;
      if (!res.ok || !data?.ok) {
        return {
          ok: false,
          provider: cfg.providerName,
          vendor: 'telegram_bot',
          detail: `Telegram getMe failed (HTTP ${res.status}): ${data?.description || 'Invalid bot token.'}`,
          latencyMs: Date.now() - started,
          httpStatus: res.status,
        };
      }
      const handle = data?.result?.username ? `@${data.result.username}` : String(data?.result?.first_name || 'Bot');
      return {
        ok: true,
        provider: cfg.providerName,
        vendor: 'telegram_bot',
        verifiedIdentity: handle,
        detail: `Telegram Bot verified via getMe: ${handle} (ID: ${data?.result?.id || 'verified'}).`,
        latencyMs: Date.now() - started,
        httpStatus: res.status,
      };
    } catch (err: any) {
      return {
        ok: false,
        provider: cfg.providerName,
        vendor: 'telegram_bot',
        detail: `Telegram API unreachable: ${String(err?.message || 'Network error').slice(0, 160)}`,
        latencyMs: Date.now() - started,
      };
    }
  }

  // 3. Email providers live probes (Resend, Brevo, SendGrid, SES/SMTP, Custom Relay)
  if (cfg.channelType === 'EMAIL_SMTP') {
    const vendor = resolveEmailVendor(cfg);
    const apiKey = cfg.secretValue || process.env.EMAIL_RELAY_API_KEY || process.env.SMTP_PASS || '';

    if (vendor === 'smtp' || vendor === 'ses') {
      const smtpHost = String(cfg.metadata?.smtpHost || process.env.SMTP_HOST || '').trim();
      const smtpPort = Number(cfg.metadata?.smtpPort || process.env.SMTP_PORT || 587);
      const smtpUser = String(cfg.metadata?.smtpUser || process.env.SMTP_USER || '').trim();
      const smtpSecure = Boolean(cfg.metadata?.smtpSecure ?? smtpPort === 465);
      if (!smtpHost) {
        return { ok: false, provider: cfg.providerName, vendor, detail: 'SMTP host is missing.', latencyMs: Date.now() - started };
      }
      try {
        const transporter = nodemailer.createTransport({
          host: smtpHost,
          port: smtpPort,
          secure: smtpSecure,
          auth: smtpUser ? { user: smtpUser, pass: apiKey } : undefined,
          connectionTimeout: 8000,
        });
        await transporter.verify();
        return {
          ok: true,
          provider: cfg.providerName,
          vendor,
          verifiedIdentity: `${smtpHost}:${smtpPort}`,
          detail: `Authenticated SMTP handshake succeeded with ${smtpHost}:${smtpPort}.`,
          latencyMs: Date.now() - started,
        };
      } catch (err: any) {
        return {
          ok: false,
          provider: cfg.providerName,
          vendor,
          detail: `SMTP authentication failed: ${String(err?.message || 'Connection error').slice(0, 180)}`,
          latencyMs: Date.now() - started,
        };
      }
    }

    if (!apiKey) {
      return { ok: false, provider: cfg.providerName, vendor, detail: `${vendor.toUpperCase()} API key is required.`, latencyMs: Date.now() - started };
    }

    const probeMap: Record<string, { url: string; headers: Record<string, string> }> = {
      resend: { url: 'https://api.resend.com/domains', headers: { Authorization: `Bearer ${apiKey}` } },
      brevo: { url: 'https://api.brevo.com/v3/account', headers: { 'api-key': apiKey } },
      sendgrid: { url: 'https://api.sendgrid.com/v3/user/profile', headers: { Authorization: `Bearer ${apiKey}` } },
    };
    const probe = probeMap[vendor];
    if (probe) {
      try {
        const res = await safeFetchWithSsrf(probe.url, { method: 'GET', headers: probe.headers }, fetchImpl, 10_000);
        if (!res.ok) {
          return {
            ok: false,
            provider: cfg.providerName,
            vendor,
            detail: `${vendor.toUpperCase()} API rejected credentials (HTTP ${res.status}).`,
            latencyMs: Date.now() - started,
            httpStatus: res.status,
          };
        }
        return {
          ok: true,
          provider: cfg.providerName,
          vendor,
          verifiedIdentity: cfg.senderIdentifier || vendor,
          detail: `Verified ${vendor.toUpperCase()} API credentials successfully (HTTP ${res.status}).`,
          latencyMs: Date.now() - started,
          httpStatus: res.status,
        };
      } catch (err: any) {
        return {
          ok: false,
          provider: cfg.providerName,
          vendor,
          detail: `Could not reach ${vendor.toUpperCase()} API: ${String(err?.message || 'Network error').slice(0, 160)}`,
          latencyMs: Date.now() - started,
        };
      }
    }

    // Custom HTTP email relay: verify SSRF-safe HTTPS reachability
    const relayUrl = (cfg.endpointUrl || process.env.EMAIL_RELAY_URL || '').trim();
    if (!relayUrl) {
      return { ok: false, provider: cfg.providerName, vendor, detail: 'Email relay HTTPS URL is missing.', latencyMs: Date.now() - started };
    }
    try {
      const res = await safeFetchWithSsrf(relayUrl, { method: 'HEAD', headers: { Authorization: `Bearer ${apiKey}` } }, fetchImpl, 8000);
      const reachable = res.status < 500 && res.status !== 401 && res.status !== 403;
      return {
        ok: reachable,
        provider: cfg.providerName,
        vendor,
        verifiedIdentity: new URL(relayUrl).host,
        detail: reachable
          ? `Email relay ${new URL(relayUrl).host} responded (HTTP ${res.status}).`
          : `Email relay rejected credentials or failed (HTTP ${res.status}).`,
        latencyMs: Date.now() - started,
        httpStatus: res.status,
      };
    } catch (err: any) {
      return {
        ok: false,
        provider: cfg.providerName,
        vendor,
        detail: err?.code === 'PROVIDER_SSRF_BLOCKED'
          ? 'Blocked private/internal relay URL for security.'
          : `Email relay unreachable: ${String(err?.message || 'Network error').slice(0, 160)}`,
        latencyMs: Date.now() - started,
      };
    }
  }

  // 4. SMS providers live probes (Twilio, MSG91, Generic India DLT)
  const smsVendor = resolveSmsVendor(cfg);
  const smsSecret = cfg.secretValue || process.env.SMS_PROVIDER_API_KEY || '';
  if (smsVendor === 'twilio') {
    const accountSid = String(cfg.businessAccountId || cfg.metadata?.accountSid || '').trim();
    if (!accountSid || !smsSecret) {
      return { ok: false, provider: cfg.providerName, vendor: 'twilio', detail: 'Twilio Account SID and Auth Token are required.', latencyMs: Date.now() - started };
    }
    const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}.json`;
    const basicAuth = Buffer.from(`${accountSid}:${smsSecret}`).toString('base64');
    try {
      const res = await safeFetchWithSsrf(url, { method: 'GET', headers: { Authorization: `Basic ${basicAuth}` } }, fetchImpl, 10_000);
      const data = (await res.json().catch(() => ({}))) as any;
      if (!res.ok) {
        return { ok: false, provider: cfg.providerName, vendor: 'twilio', detail: `Twilio rejected credentials (HTTP ${res.status}).`, latencyMs: Date.now() - started, httpStatus: res.status };
      }
      return {
        ok: true,
        provider: cfg.providerName,
        vendor: 'twilio',
        verifiedIdentity: data?.friendly_name || accountSid,
        detail: `Twilio account verified: ${data?.friendly_name || accountSid} (${data?.status || 'active'}).`,
        latencyMs: Date.now() - started,
        httpStatus: res.status,
      };
    } catch (err: any) {
      return { ok: false, provider: cfg.providerName, vendor: 'twilio', detail: `Twilio unreachable: ${String(err?.message || 'Network error').slice(0, 160)}`, latencyMs: Date.now() - started };
    }
  }

  if (smsVendor === 'msg91') {
    if (!smsSecret) {
      return { ok: false, provider: cfg.providerName, vendor: 'msg91', detail: 'MSG91 Authkey is required.', latencyMs: Date.now() - started };
    }
    const url = `https://control.msg91.com/api/v5/balance?type=4`;
    try {
      const res = await safeFetchWithSsrf(url, { method: 'GET', headers: { authkey: smsSecret } }, fetchImpl, 10_000);
      if (!res.ok) {
        return { ok: false, provider: cfg.providerName, vendor: 'msg91', detail: `MSG91 rejected authkey (HTTP ${res.status}).`, latencyMs: Date.now() - started, httpStatus: res.status };
      }
      return {
        ok: true,
        provider: cfg.providerName,
        vendor: 'msg91',
        verifiedIdentity: cfg.senderIdentifier || 'MSG91',
        detail: `MSG91 authkey verified successfully (HTTP ${res.status}).`,
        latencyMs: Date.now() - started,
        httpStatus: res.status,
      };
    } catch (err: any) {
      return { ok: false, provider: cfg.providerName, vendor: 'msg91', detail: `MSG91 unreachable: ${String(err?.message || 'Network error').slice(0, 160)}`, latencyMs: Date.now() - started };
    }
  }

  const dltEndpoint = (cfg.endpointUrl || process.env.SMS_PROVIDER_ENDPOINT || '').trim();
  if (!dltEndpoint || !smsSecret) {
    return { ok: false, provider: cfg.providerName, vendor: 'generic_dlt', detail: 'SMS Gateway HTTPS URL and API Key are required.', latencyMs: Date.now() - started };
  }
  try {
    const res = await safeFetchWithSsrf(dltEndpoint, { method: 'HEAD', headers: { Authorization: `Bearer ${smsSecret}` } }, fetchImpl, 8000);
    const reachable = res.status < 500 && res.status !== 401 && res.status !== 403;
    return {
      ok: reachable,
      provider: cfg.providerName,
      vendor: 'generic_dlt',
      verifiedIdentity: new URL(dltEndpoint).host,
      detail: reachable
        ? `DLT SMS gateway ${new URL(dltEndpoint).host} responded (HTTP ${res.status}).`
        : `DLT SMS gateway rejected credentials or failed (HTTP ${res.status}).`,
      latencyMs: Date.now() - started,
      httpStatus: res.status,
    };
  } catch (err: any) {
    return {
      ok: false,
      provider: cfg.providerName,
      vendor: 'generic_dlt',
      detail: err?.code === 'PROVIDER_SSRF_BLOCKED'
        ? 'Blocked private/internal SMS gateway URL for security.'
        : `SMS gateway unreachable: ${String(err?.message || 'Network error').slice(0, 160)}`,
      latencyMs: Date.now() - started,
    };
  }
}

/**
 * Synchronizes approved message templates directly from Meta WhatsApp Business Account (WABA).
 */
export async function fetchMetaWhatsAppTemplates(
  cfg: DecryptedProviderRuntimeConfig,
  fetchImpl?: typeof fetch
): Promise<{ ok: boolean; templates: WhatsAppTemplateSummary[]; detail: string }> {
  if (cfg.isMock || cfg.providerName.startsWith('mock_')) {
    return {
      ok: true,
      templates: [
        { name: 'viyaan_property_update', status: 'APPROVED', category: 'UTILITY', language: 'en' },
        { name: 'viyaan_site_visit_invite', status: 'APPROVED', category: 'MARKETING', language: 'en' },
      ],
      detail: 'Returned mock WhatsApp templates for local sandbox testing.',
    };
  }
  const token = cfg.secretValue || process.env.WHATSAPP_ACCESS_TOKEN || '';
  const wabaId = (cfg.businessAccountId || process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || '').trim();
  const version = (cfg.apiVersion || process.env.WHATSAPP_GRAPH_API_VERSION || 'v21.0').trim();
  if (!token || !wabaId) {
    return {
      ok: false,
      templates: [],
      detail: 'WhatsApp Business Account ID (WABA ID) and Access Token are required to synchronize Meta templates.',
    };
  }
  const url = `https://graph.facebook.com/${encodeURIComponent(version)}/${encodeURIComponent(wabaId)}/message_templates?fields=name,status,category,language&limit=50`;
  try {
    const res = await safeFetchWithSsrf(url, { method: 'GET', headers: { Authorization: `Bearer ${token}` } }, fetchImpl, 10_000);
    const data = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) {
      return {
        ok: false,
        templates: [],
        detail: `Meta template sync failed (HTTP ${res.status}): ${data?.error?.message || 'Check WABA ID & permissions.'}`,
      };
    }
    const templates: WhatsAppTemplateSummary[] = Array.isArray(data?.data)
      ? data.data.map((t: any) => ({
          name: String(t.name || ''),
          status: String(t.status || 'UNKNOWN'),
          category: String(t.category || 'UTILITY'),
          language: String(t.language || 'en'),
        }))
      : [];
    return {
      ok: true,
      templates,
      detail: `Synchronized ${templates.length} template(s) from Meta WABA ${wabaId}.`,
    };
  } catch (err: any) {
    return {
      ok: false,
      templates: [],
      detail: `Failed to sync Meta templates: ${String(err?.message || 'Network error').slice(0, 160)}`,
    };
  }
}

/**
 * Normalizes vendor-specific email webhook payloads (Resend, Brevo, SendGrid) in addition to generic format.
 */
export function parseVendorEmailWebhookEvents(payload: unknown): NormalizedWebhookEvent[] {
  const out: NormalizedWebhookEvent[] = [];
  const list = Array.isArray(payload) ? payload : [payload];
  const mapStatus = (raw: string): NormalizedDeliveryStatus => {
    const u = raw.toUpperCase();
    if (u.includes('DELIVERED')) return 'DELIVERED';
    if (u.includes('BOUNCE') || u.includes('DROPPED')) return 'BOUNCED';
    if (u.includes('COMPLAINT') || u.includes('SPAM')) return 'COMPLAINED';
    if (u.includes('UNSUB')) return 'UNSUBSCRIBED';
    if (u.includes('SENT') || u.includes('PROCESSED')) return 'SENT';
    if (u.includes('FAIL') || u.includes('REJECT')) return 'FAILED';
    return 'UNKNOWN';
  };

  for (const item of list as any[]) {
    if (!item || typeof item !== 'object') continue;
    // Resend format: { type: 'email.delivered', created_at, data: { email_id, to: [...], from } }
    if (typeof item.type === 'string' && item.type.startsWith('email.') && item.data?.email_id) {
      const norm = mapStatus(item.type);
      out.push({
        kind: 'DELIVERY_EVENT',
        providerName: 'configurable_email',
        channelType: 'EMAIL_SMTP',
        providerEventId: `resend_${item.data.email_id}_${item.type}_${item.created_at || ''}`,
        providerMessageId: String(item.data.email_id),
        normalizedStatus: norm,
        rawStatus: item.type,
        eventTimestamp: item.created_at || new Date().toISOString(),
        senderIdentifierHint: item.data.from ? String(item.data.from).toLowerCase() : null,
        recipientHint: Array.isArray(item.data.to) && item.data.to[0] ? String(item.data.to[0]).toLowerCase() : null,
        suppressRecipient: norm === 'BOUNCED' || norm === 'COMPLAINED' || norm === 'UNSUBSCRIBED',
        suppressionReason: norm === 'BOUNCED' ? 'HARD_BOUNCE' : norm === 'COMPLAINED' ? 'SPAM_COMPLAINT' : norm === 'UNSUBSCRIBED' ? 'UNSUBSCRIBE' : null,
        safeMetadata: { vendor: 'resend' },
      });
      continue;
    }
    // Brevo format: { event: 'delivered', 'message-id': '...', email: '...' }
    if (item['message-id'] && item.event) {
      const norm = mapStatus(String(item.event));
      out.push({
        kind: 'DELIVERY_EVENT',
        providerName: 'configurable_email',
        channelType: 'EMAIL_SMTP',
        providerEventId: `brevo_${item['message-id']}_${item.event}_${item.ts_event || ''}`,
        providerMessageId: String(item['message-id']),
        normalizedStatus: norm,
        rawStatus: String(item.event),
        eventTimestamp: item.date || new Date().toISOString(),
        recipientHint: item.email ? String(item.email).toLowerCase() : null,
        suppressRecipient: norm === 'BOUNCED' || norm === 'COMPLAINED' || norm === 'UNSUBSCRIBED',
        suppressionReason: norm === 'BOUNCED' ? 'HARD_BOUNCE' : norm === 'COMPLAINED' ? 'SPAM_COMPLAINT' : norm === 'UNSUBSCRIBED' ? 'UNSUBSCRIBE' : null,
        safeMetadata: { vendor: 'brevo' },
      });
      continue;
    }
    // SendGrid format: { sg_message_id: '...', event: 'delivered', email: '...' }
    if (item.sg_message_id && item.event) {
      const norm = mapStatus(String(item.event));
      out.push({
        kind: 'DELIVERY_EVENT',
        providerName: 'configurable_email',
        channelType: 'EMAIL_SMTP',
        providerEventId: String(item.sg_event_id || `sg_${item.sg_message_id}_${item.event}`),
        providerMessageId: String(item.sg_message_id).split('.')[0],
        normalizedStatus: norm,
        rawStatus: String(item.event),
        eventTimestamp: item.timestamp ? new Date(Number(item.timestamp) * 1000).toISOString() : new Date().toISOString(),
        recipientHint: item.email ? String(item.email).toLowerCase() : null,
        suppressRecipient: norm === 'BOUNCED' || norm === 'COMPLAINED' || norm === 'UNSUBSCRIBED',
        suppressionReason: norm === 'BOUNCED' ? 'HARD_BOUNCE' : norm === 'COMPLAINED' ? 'SPAM_COMPLAINT' : norm === 'UNSUBSCRIBED' ? 'UNSUBSCRIBE' : null,
        safeMetadata: { vendor: 'sendgrid' },
      });
    }
  }
  return out;
}

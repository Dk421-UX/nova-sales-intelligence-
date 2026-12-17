/**
 * Unified Email Adapter — Consolidates SMTP (Nodemailer, MIT-0) and HTTP Email Relay
 * behind one provider-independent interface.
 *
 * Security & Deliverability guarantees:
 * - Strict header injection blocking (CR/LF/NUL rejected).
 * - Never assumes SMTP acceptance guarantees inbox placement (returns SENT, not DELIVERED).
 * - Never logs passwords or API keys.
 */
import nodemailer from 'nodemailer';
import { sanitizeEmailHeader } from '../connect/transactionalEmailService.ts';

export type UnifiedEmailMode = 'smtp' | 'http_relay' | 'mock';

export interface UnifiedEmailConfig {
  mode: UnifiedEmailMode;
  fromName?: string | null;
  fromAddress: string;
  // SMTP mode
  smtpHost?: string | null;
  smtpPort?: number | null;
  smtpSecure?: boolean;
  smtpUser?: string | null;
  smtpPass?: string | null;
  // HTTP Relay mode
  relayUrl?: string | null;
  relayApiKey?: string | null;
}

export interface UnifiedEmailSendInput {
  to: string;
  subject: string;
  text: string;
  html?: string | null;
  idempotencyKey: string;
  fetchImpl?: typeof fetch;
}

export interface UnifiedEmailSendResult {
  accepted: boolean;
  status: 'SENT' | 'FAILED';
  providerMessageId: string | null;
  failureClass?: 'RETRYABLE' | 'NON_RETRYABLE';
  errorCode?: string;
  errorMessage?: string;
  deliverabilityNotice: string;
}

export const EMAIL_DNS_SETUP_GUIDANCE = {
  spf: 'Add a TXT record at your domain root authorizing your SMTP/relay provider (e.g. v=spf1 include:_spf.yourprovider.com ~all).',
  dkim: 'Publish the 2048-bit DKIM public key TXT record provided by your email provider and verify signing before enabling campaigns.',
  dmarc: 'Start with v=DMARC1; p=none; rua=mailto:dmarc@yourdomain.com and tighten to p=quarantine or p=reject once SPF/DKIM pass.',
  disclaimer: 'SMTP or HTTP relay submission confirms acceptance by the mail server (SENT), not guaranteed customer inbox placement.',
};

export async function sendUnifiedEmail(
  cfg: UnifiedEmailConfig,
  input: UnifiedEmailSendInput
): Promise<UnifiedEmailSendResult> {
  const to = sanitizeEmailHeader(input.to, 'recipient');
  const subject = sanitizeEmailHeader(input.subject || 'Notification', 'subject');
  const fromAddress = sanitizeEmailHeader(cfg.fromAddress, 'fromAddress');
  const fromHeader = cfg.fromName ? `"${sanitizeEmailHeader(cfg.fromName, 'fromName')}" <${fromAddress}>` : fromAddress;

  if (cfg.mode === 'mock') {
    return {
      accepted: true,
      status: 'SENT',
      providerMessageId: `mock_email_${input.idempotencyKey.slice(0, 16)}`,
      deliverabilityNotice: EMAIL_DNS_SETUP_GUIDANCE.disclaimer,
    };
  }

  if (cfg.mode === 'smtp') {
    if (!cfg.smtpHost || !cfg.fromAddress) {
      return {
        accepted: false,
        status: 'FAILED',
        providerMessageId: null,
        failureClass: 'NON_RETRYABLE',
        errorCode: 'SMTP_NOT_CONFIGURED',
        errorMessage: 'SMTP host and sender address are required.',
        deliverabilityNotice: EMAIL_DNS_SETUP_GUIDANCE.disclaimer,
      };
    }

    try {
      const transporter = nodemailer.createTransport({
        host: cfg.smtpHost,
        port: Number(cfg.smtpPort || 587),
        secure: Boolean(cfg.smtpSecure ?? Number(cfg.smtpPort || 587) === 465),
        auth: cfg.smtpUser ? { user: cfg.smtpUser, pass: cfg.smtpPass || '' } : undefined,
        connectionTimeout: 10000,
        greetingTimeout: 10000,
        socketTimeout: 12000,
      });

      const info = await transporter.sendMail({
        from: fromHeader,
        to,
        subject,
        text: input.text,
        html: input.html || undefined,
        headers: { 'X-Idempotency-Key': input.idempotencyKey },
      });

      return {
        accepted: true,
        status: 'SENT',
        providerMessageId: info.messageId || `smtp_${Date.now()}`,
        deliverabilityNotice: EMAIL_DNS_SETUP_GUIDANCE.disclaimer,
      };
    } catch (err: any) {
      const code = String(err?.code || 'SMTP_ERROR');
      const retryable = /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|4\d\d/.test(code) || Number(err?.responseCode) >= 400 && Number(err?.responseCode) < 500;
      return {
        accepted: false,
        status: 'FAILED',
        providerMessageId: null,
        failureClass: retryable ? 'RETRYABLE' : 'NON_RETRYABLE',
        errorCode: code,
        errorMessage: String(err?.message || 'SMTP submission failed.').slice(0, 240),
        deliverabilityNotice: EMAIL_DNS_SETUP_GUIDANCE.disclaimer,
      };
    }
  }

  // HTTP Email Relay mode
  if (!cfg.relayUrl) {
    return {
      accepted: false,
      status: 'FAILED',
      providerMessageId: null,
      failureClass: 'NON_RETRYABLE',
      errorCode: 'EMAIL_RELAY_NOT_CONFIGURED',
      errorMessage: 'HTTP email relay URL is required.',
      deliverabilityNotice: EMAIL_DNS_SETUP_GUIDANCE.disclaimer,
    };
  }

  const doFetch = input.fetchImpl || fetch;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Idempotency-Key': input.idempotencyKey,
    };
    if (cfg.relayApiKey) headers['Authorization'] = `Bearer ${cfg.relayApiKey}`;
    const res = await doFetch(cfg.relayUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        from: fromHeader,
        to,
        subject,
        text: input.text,
        html: input.html || undefined,
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) {
      const retryable = res.status === 429 || res.status >= 500;
      const errText = await res.text().catch(() => '');
      return {
        accepted: false,
        status: 'FAILED',
        providerMessageId: null,
        failureClass: retryable ? 'RETRYABLE' : 'NON_RETRYABLE',
        errorCode: `EMAIL_RELAY_HTTP_${res.status}`,
        errorMessage: `HTTP relay rejected message (${res.status}): ${errText.slice(0, 180)}`,
        deliverabilityNotice: EMAIL_DNS_SETUP_GUIDANCE.disclaimer,
      };
    }

    const data = (await res.json().catch(() => ({}))) as any;
    return {
      accepted: true,
      status: 'SENT',
      providerMessageId: String(data?.messageId || data?.id || `relay_${Date.now()}`),
      deliverabilityNotice: EMAIL_DNS_SETUP_GUIDANCE.disclaimer,
    };
  } catch (err: any) {
    return {
      accepted: false,
      status: 'FAILED',
      providerMessageId: null,
      failureClass: 'RETRYABLE',
      errorCode: err?.name === 'AbortError' ? 'EMAIL_RELAY_TIMEOUT' : 'EMAIL_RELAY_NETWORK_ERROR',
      errorMessage: String(err?.message || 'HTTP email relay request failed.').slice(0, 240),
      deliverabilityNotice: EMAIL_DNS_SETUP_GUIDANCE.disclaimer,
    };
  }
}

export async function testUnifiedEmailConnection(cfg: UnifiedEmailConfig): Promise<{ ok: boolean; detail: string }> {
  if (cfg.mode === 'mock') return { ok: true, detail: 'Mock email provider ready for automated testing.' };
  if (cfg.mode === 'smtp') {
    if (!cfg.smtpHost) return { ok: false, detail: 'Missing SMTP host.' };
    try {
      const transporter = nodemailer.createTransport({
        host: cfg.smtpHost,
        port: Number(cfg.smtpPort || 587),
        secure: Boolean(cfg.smtpSecure ?? Number(cfg.smtpPort || 587) === 465),
        auth: cfg.smtpUser ? { user: cfg.smtpUser, pass: cfg.smtpPass || '' } : undefined,
        connectionTimeout: 8000,
      });
      await transporter.verify();
      return { ok: true, detail: `SMTP handshake verified with ${cfg.smtpHost}:${cfg.smtpPort || 587}.` };
    } catch (err: any) {
      return { ok: false, detail: `SMTP verification failed: ${String(err?.message || 'Connection error').slice(0, 180)}` };
    }
  }
  if (!cfg.relayUrl || !/^https?:\/\//i.test(cfg.relayUrl)) {
    return { ok: false, detail: 'Valid HTTPS email relay URL is required.' };
  }
  return { ok: true, detail: `HTTP email relay configuration validated (${new URL(cfg.relayUrl).host}).` };
}

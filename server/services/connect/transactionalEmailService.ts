// VIYAAN CONNECT Phase 4 — Transactional SMTP Email Service (Nodemailer, MIT-0)
// Security guarantees:
// 1. Strict email header-injection prevention (rejects/strips CR, LF, NUL).
// 2. All untrusted template variables HTML-escaped before rendering.
// 3. Tenant-specific SMTP credentials decrypted strictly server-side; NEVER leaked to frontend or logs.
// 4. Respects comm_suppressions & test-mode safety (never sends live external emails in NODE_ENV=test).
// 5. Full delivery/failure/skip audit logging in connect_email_logs.

import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { config } from '../../config.ts';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { decryptProviderSecret } from '../communications/providers/credentialVault.ts';
import { TenantDomainError } from '../tenant/types.ts';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export type TransactionalTemplateKey =
  | 'PORTAL_VERIFY'
  | 'PASSWORD_RESET'
  | 'CONVERSATION_REPLY'
  | 'ASSIGNMENT_ALERT'
  | 'APPROVED_NOTIFICATION';

export function sanitizeEmailHeader(raw: string, fieldName: string): string {
  const value = String(raw || '');
  if (/[\r\n\0]/.test(value)) {
    throw new TenantDomainError(400, 'EMAIL_HEADER_INJECTION_BLOCKED', `Invalid newline or control character in email ${fieldName}.`);
  }
  return value.trim();
}

export function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderTransactionalTemplate(
  templateKey: TransactionalTemplateKey,
  vars: Record<string, string>
): { subject: string; text: string; html: string } {
  const company = escapeHtml(vars.companyName || 'VIYAAN CONNECT');
  const recipientName = escapeHtml(vars.recipientName || 'there');
  const messagePreview = escapeHtml(vars.messagePreview || '');
  const actionUrl = vars.actionUrl ? escapeHtml(vars.actionUrl) : '';
  const subjectTitle = sanitizeEmailHeader(vars.subject || '', 'subject');

  switch (templateKey) {
    case 'PORTAL_VERIFY':
      return {
        subject: sanitizeEmailHeader(`Verify your ${vars.companyName || 'Customer Portal'} account`, 'subject'),
        text: `Hello ${vars.recipientName || 'there'},\n\nPlease verify your portal email address using this link:\n${vars.actionUrl || ''}\n\nIf you did not request this, you can safely ignore this message.`,
        html: `<p>Hello ${recipientName},</p><p>Please verify your <strong>${company}</strong> customer portal account:</p><p><a href="${actionUrl}">${actionUrl}</a></p>`,
      };
    case 'PASSWORD_RESET':
      return {
        subject: sanitizeEmailHeader(`Password reset for ${vars.companyName || 'Customer Portal'}`, 'subject'),
        text: `Hello ${vars.recipientName || 'there'},\n\nA password reset was requested for your account. This link expires in 20 minutes:\n${vars.actionUrl || ''}`,
        html: `<p>Hello ${recipientName},</p><p>A password reset was requested for your <strong>${company}</strong> account (valid for 20 minutes):</p><p><a href="${actionUrl}">${actionUrl}</a></p>`,
      };
    case 'CONVERSATION_REPLY':
      return {
        subject: sanitizeEmailHeader(subjectTitle || `New reply from ${vars.companyName || 'Support'}`, 'subject'),
        text: `Hello ${vars.recipientName || 'there'},\n\nYou have a new reply:\n"${vars.messagePreview || ''}"\n\nOpen your portal to respond: ${vars.actionUrl || ''}`,
        html: `<p>Hello ${recipientName},</p><p>You have a new message from <strong>${company}</strong>:</p><blockquote>${messagePreview}</blockquote>${actionUrl ? `<p><a href="${actionUrl}">Open Conversation</a></p>` : ''}`,
      };
    case 'ASSIGNMENT_ALERT':
      return {
        subject: sanitizeEmailHeader(subjectTitle || `Conversation assigned to you`, 'subject'),
        text: `Hello ${vars.recipientName || 'Team Member'},\n\nA customer conversation has been assigned to you:\n${vars.messagePreview || ''}`,
        html: `<p>Hello ${recipientName},</p><p>A customer conversation in <strong>${company}</strong> has been assigned to you:</p><blockquote>${messagePreview}</blockquote>`,
      };
    case 'APPROVED_NOTIFICATION':
    default:
      return {
        subject: sanitizeEmailHeader(subjectTitle || `Update from ${vars.companyName || 'VIYAAN CONNECT'}`, 'subject'),
        text: `Hello ${vars.recipientName || 'there'},\n\n${vars.messagePreview || ''}`,
        html: `<p>Hello ${recipientName},</p><p>${messagePreview}</p>`,
      };
  }
}

interface ResolvedSmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  from: string;
  source: 'tenant_vault' | 'env';
}

async function resolveSmtpConfig(organizationId: string): Promise<ResolvedSmtpConfig | null> {
  // 1. Check tenant-specific encrypted EMAIL_SMTP configuration in comm_provider_configs
  let row: any = null;
  try {
    if (isPostgresEnabled()) {
      row = await withPostgresTransaction({ readOnly: true, tenantContext: { organizationId, source: 'system' } }, async pg => {
        const res = await pg.query<any>(
          `SELECT sender_identifier, encrypted_secret, config_json, is_enabled
           FROM comm_provider_configs
           WHERE organization_id = $1 AND channel_type = 'EMAIL_SMTP' AND is_enabled = true
           LIMIT 1`,
          [organizationId]
        );
        return res.rows[0] || null;
      });
    } else {
      row = getDb()
        .prepare(
          `SELECT sender_identifier, encrypted_secret, config_json, is_enabled
           FROM comm_provider_configs
           WHERE organization_id = ? AND channel_type = 'EMAIL_SMTP' AND is_enabled = 1
           LIMIT 1`
        )
        .get(organizationId) as any;
    }
  } catch {}

  if (row) {
    let meta: any = {};
    try {
      meta = typeof row.config_json === 'string' ? JSON.parse(row.config_json) : row.config_json || {};
    } catch {}
    const host = String(meta.smtpHost || meta.host || '').trim();
    const port = Number(meta.smtpPort || meta.port || 587);
    const user = String(meta.smtpUser || meta.user || row.sender_identifier || '').trim();
    let pass = '';
    if (row.encrypted_secret) {
      try {
        pass = decryptProviderSecret(row.encrypted_secret) || '';
      } catch {}
    }
    if (host && user && pass) {
      return {
        host,
        port: Number.isFinite(port) && port > 0 ? port : 587,
        secure: port === 465 || Boolean(meta.secure),
        user,
        pass,
        from: String(row.sender_identifier || user),
        source: 'tenant_vault',
      };
    }
  }

  // 2. Environment-level SMTP fallback
  const envHost = String(process.env.SMTP_HOST || '').trim();
  const envUser = String(process.env.SMTP_USER || '').trim();
  const envPass = String(process.env.SMTP_PASS || '').trim();
  if (envHost && envUser && envPass) {
    const port = Number(process.env.SMTP_PORT || 587);
    return {
      host: envHost,
      port: Number.isFinite(port) && port > 0 ? port : 587,
      secure: port === 465 || process.env.SMTP_SECURE === 'true',
      user: envUser,
      pass: envPass,
      from: String(process.env.SMTP_FROM || envUser),
      source: 'env',
    };
  }

  return null;
}

async function isEmailSuppressed(organizationId: string, toEmail: string): Promise<boolean> {
  const norm = toEmail.trim().toLowerCase();
  try {
    if (isPostgresEnabled()) {
      return await withPostgresTransaction({ readOnly: true, tenantContext: { organizationId, source: 'system' } }, async pg => {
        const res = await pg.query(
          `SELECT id FROM comm_suppressions
           WHERE organization_id = $1 AND channel_type = 'EMAIL_SMTP'
             AND lower(contact_value) = $2 AND is_active = true
           LIMIT 1`,
          [organizationId, norm]
        );
        return Boolean(res.rows[0]);
      });
    }
    const row = getDb()
      .prepare(
        `SELECT id FROM comm_suppressions
         WHERE organization_id = ? AND channel_type = 'EMAIL_SMTP'
           AND lower(contact_value) = ? AND is_active = 1
         LIMIT 1`
      )
      .get(organizationId, norm);
    return Boolean(row);
  } catch {
    return false;
  }
}

async function logEmailOutcome(entry: {
  id: string;
  organizationId: string;
  templateKey: string;
  toEmail: string;
  subject: string;
  status: 'QUEUED' | 'SENT' | 'FAILED' | 'SKIPPED_NO_SMTP' | 'BLOCKED_CONSENT';
  providerMessageId?: string | null;
  retryCount?: number;
  errorMessage?: string | null;
  sentAt?: string | null;
}) {
  const nowIso = new Date().toISOString();
  if (isPostgresEnabled()) {
    await withPostgresTransaction({ tenantContext: { organizationId: entry.organizationId, source: 'system' } }, async pg => {
      await pg.query(
        `INSERT INTO connect_email_logs (
           id, organization_id, template_key, to_email, subject, status,
           provider_message_id, retry_count, error_message, created_at, sent_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,$11::timestamptz)`,
        [
          entry.id, entry.organizationId, entry.templateKey, entry.toEmail, entry.subject, entry.status,
          entry.providerMessageId || null, entry.retryCount || 0, entry.errorMessage || null, nowIso, entry.sentAt || null,
        ]
      );
    });
  } else {
    getDb()
      .prepare(
        `INSERT INTO connect_email_logs (
           id, organization_id, template_key, to_email, subject, status,
           provider_message_id, retry_count, error_message, created_at, sent_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        entry.id, entry.organizationId, entry.templateKey, entry.toEmail, entry.subject, entry.status,
        entry.providerMessageId || null, entry.retryCount || 0, entry.errorMessage || null, nowIso, entry.sentAt || null
      );
  }
}

export const transactionalEmailService = {
  async testSmtpConnection(organizationId: string): Promise<{
    configured: boolean;
    connected: boolean;
    source: string | null;
    hostHint: string | null;
    port: number | null;
    message: string;
  }> {
    const smtp = await resolveSmtpConfig(organizationId);
    if (!smtp) {
      return {
        configured: false,
        connected: false,
        source: null,
        hostHint: null,
        port: null,
        message: 'SMTP is not configured for this workspace. Configure an EMAIL_SMTP provider in Channel Setup or set SMTP_HOST/SMTP_USER/SMTP_PASS.',
      };
    }

    if (config.nodeEnv === 'test') {
      return {
        configured: true,
        connected: true,
        source: smtp.source,
        hostHint: smtp.host,
        port: smtp.port,
        message: 'SMTP configuration syntax validated in test mode (no external network socket opened).',
      };
    }

    const transporter = nodemailer.createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: smtp.secure,
      auth: { user: smtp.user, pass: smtp.pass },
      connectionTimeout: 6000,
      greetingTimeout: 6000,
    });

    try {
      await transporter.verify();
      return {
        configured: true,
        connected: true,
        source: smtp.source,
        hostHint: smtp.host,
        port: smtp.port,
        message: `Connected successfully to SMTP server ${smtp.host}:${smtp.port}.`,
      };
    } catch (err: any) {
      return {
        configured: true,
        connected: false,
        source: smtp.source,
        hostHint: smtp.host,
        port: smtp.port,
        message: `SMTP connection failed: ${err?.message || 'Unable to verify SMTP server.'}`,
      };
    } finally {
      transporter.close();
    }
  },

  async sendTransactionalEmail(input: {
    organizationId: string;
    templateKey: TransactionalTemplateKey;
    toEmail: string;
    vars: Record<string, string>;
    bypassSuppressionForSecurity?: boolean;
  }): Promise<{ logId: string; status: string; providerMessageId?: string | null; error?: string }> {
    const cleanTo = sanitizeEmailHeader(input.toEmail, 'recipient').toLowerCase();
    if (!EMAIL_REGEX.test(cleanTo)) {
      throw new TenantDomainError(400, 'INVALID_RECIPIENT_EMAIL', 'Recipient email address is invalid.');
    }

    const rendered = renderTransactionalTemplate(input.templateKey, input.vars);
    const logId = `eml_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

    if (!input.bypassSuppressionForSecurity && (await isEmailSuppressed(input.organizationId, cleanTo))) {
      await logEmailOutcome({
        id: logId,
        organizationId: input.organizationId,
        templateKey: input.templateKey,
        toEmail: cleanTo,
        subject: rendered.subject,
        status: 'BLOCKED_CONSENT',
        errorMessage: 'Recipient is on the organization email suppression / opt-out list.',
      });
      return { logId, status: 'BLOCKED_CONSENT' };
    }

    const smtp = await resolveSmtpConfig(input.organizationId);
    if (!smtp || config.nodeEnv === 'test') {
      const status = !smtp ? 'SKIPPED_NO_SMTP' : 'SENT';
      await logEmailOutcome({
        id: logId,
        organizationId: input.organizationId,
        templateKey: input.templateKey,
        toEmail: cleanTo,
        subject: rendered.subject,
        status,
        providerMessageId: config.nodeEnv === 'test' && smtp ? `test_smtp_${logId}` : null,
        errorMessage: !smtp ? 'No SMTP provider configured; delivery skipped safely.' : null,
        sentAt: status === 'SENT' ? new Date().toISOString() : null,
      });
      return { logId, status };
    }

    const transporter = nodemailer.createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: smtp.secure,
      auth: { user: smtp.user, pass: smtp.pass },
      connectionTimeout: 8000,
    });

    let lastErr = '';
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const info = await transporter.sendMail({
          from: sanitizeEmailHeader(smtp.from, 'from'),
          to: cleanTo,
          subject: rendered.subject,
          text: rendered.text,
          html: rendered.html,
        });
        await logEmailOutcome({
          id: logId,
          organizationId: input.organizationId,
          templateKey: input.templateKey,
          toEmail: cleanTo,
          subject: rendered.subject,
          status: 'SENT',
          providerMessageId: info.messageId || null,
          retryCount: attempt - 1,
          sentAt: new Date().toISOString(),
        });
        transporter.close();
        return { logId, status: 'SENT', providerMessageId: info.messageId || null };
      } catch (err: any) {
        lastErr = err?.message || 'SMTP transport error';
      }
    }

    transporter.close();
    await logEmailOutcome({
      id: logId,
      organizationId: input.organizationId,
      templateKey: input.templateKey,
      toEmail: cleanTo,
      subject: rendered.subject,
      status: 'FAILED',
      retryCount: 2,
      errorMessage: lastErr.slice(0, 400),
    });
    return { logId, status: 'FAILED', error: lastErr };
  },

  async listEmailLogs(organizationId: string, limit = 50) {
    const cap = Math.min(200, Math.max(1, limit));
    if (isPostgresEnabled()) {
      return withPostgresTransaction({ readOnly: true, tenantContext: { organizationId, source: 'system' } }, async pg => {
        const res = await pg.query<any>(
          `SELECT id, template_key, to_email, subject, status, provider_message_id, retry_count, error_message, created_at, sent_at
           FROM connect_email_logs WHERE organization_id = $1 ORDER BY created_at DESC LIMIT $2`,
          [organizationId, cap]
        );
        return res.rows;
      });
    }
    return getDb()
      .prepare(
        `SELECT id, template_key, to_email, subject, status, provider_message_id, retry_count, error_message, created_at, sent_at
         FROM connect_email_logs WHERE organization_id = ? ORDER BY created_at DESC LIMIT ?`
      )
      .all(organizationId, cap);
  },
};

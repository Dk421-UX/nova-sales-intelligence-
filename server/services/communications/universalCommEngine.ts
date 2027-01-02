/**
 * Phase 5 — Universal Communication & Notification Engine (VIYAAN AI Core)
 * Provider-independent, multi-tenant, durable outbox + delivery state machine.
 * Zero tenant-specific business assumptions.
 */
import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import type { DbExecutor } from '../../db/postgres/types.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from '../../repositories/types.ts';
import { TenantDomainError } from '../tenant/types.ts';
import { decryptProviderSecret } from './providers/credentialVault.ts';
import { getProviderAdapter, resolveProviderForDispatch } from './providers/providerRegistry.ts';
import { DecryptedProviderRuntimeConfig, ExecutionChannelType, ProviderName } from './providers/types.ts';
import {
  buildSignedCustomerPushLaunchPath,
  extractSafeRelationshipSection,
  issuePushTelemetryToken,
  sanitizePublicNotificationImageUrl,
  webPushService,
} from './webPushService.ts';
import {
  extractSafeUpdateId,
  validateNotificationDestination,
} from './notificationDestinationPolicy.ts';
import { classifySmartNotificationPriority } from '../notifications/notificationIntelligenceEngine.ts';
import { fcmPushService } from './fcmPushService.ts';

export type UniversalCommChannel = 'WHATSAPP' | 'SMS' | 'TELEGRAM' | 'EMAIL' | 'WEB_PUSH';
export type OutboxMessageStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'SENT'
  | 'DELIVERED'
  | 'FAILED'
  | 'RETRY_WAIT'
  | 'CANCELLED'
  | 'SUPPRESSED'
  | 'PAUSED';

export type OutboxMessageCategory =
  | 'TRANSACTIONAL'
  | 'NOTIFICATION'
  | 'CAMPAIGN'
  | 'STAFF_NOTIFICATION'
  | 'RELATIONSHIP_UPDATE'
  | 'AI_DRAFT';

export interface OutboxMessageRecord {
  id: string;
  organizationId: string;
  customerId: string | null;
  campaignId?: string | null;
  scheduledFor?: string | null;
  priority?: number;
  channel: UniversalCommChannel;
  providerName: string;
  messageCategory: OutboxMessageCategory;
  recipientAddress: string;
  templateId: string | null;
  subject: string | null;
  bodyText: string;
  payload: Record<string, unknown>;
  idempotencyKey: string;
  status: OutboxMessageStatus;
  attemptCount: number;
  maxAttempts: number;
  nextRetryAt: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  providerMessageId: string | null;
  errorClass: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  deadLetteredAt: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface DeliveryEventRecord {
  id: string;
  organizationId: string;
  messageId: string;
  previousStatus: string | null;
  newStatus: string;
  eventSource: string;
  providerEventId: string | null;
  detail: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface NotificationCategoryPreferences {
  companyUpdates: boolean;
  projectUpdates: boolean;
  bookingUpdates: boolean;
  documentUpdates?: boolean;
  appointmentReminders: boolean;
  announcements: boolean;
}

export const DEFAULT_CATEGORY_PREFS: NotificationCategoryPreferences = {
  companyUpdates: true,
  projectUpdates: true,
  bookingUpdates: true,
  documentUpdates: true,
  appointmentReminders: true,
  announcements: true,
};

export interface CustomerNotificationPreferences {
  organizationId: string;
  customerId: string;
  whatsappEnabled: boolean;
  smsEnabled: boolean;
  telegramEnabled: boolean;
  emailEnabled: boolean;
  webPushEnabled: boolean;
  quietHoursStart: string | null; // "22:00"
  quietHoursEnd: string | null;   // "08:00"
  timezone: string;
  maxMessagesPerDay: number;
  optedOutAll: boolean;
  categoryPreferences: NotificationCategoryPreferences;
  updatedAt: string | null;
}

function parseJsonSafe<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try { return JSON.parse(val) as T; } catch { return fallback; }
  }
  return fallback;
}

function defaultPriorityForCategory(category: OutboxMessageCategory): number {
  switch (category) {
    case 'TRANSACTIONAL':
    case 'NOTIFICATION':
    case 'STAFF_NOTIFICATION':
      return 100;
    case 'RELATIONSHIP_UPDATE':
      return 75;
    case 'CAMPAIGN':
    case 'AI_DRAFT':
    default:
      return 25;
  }
}

function mapOutboxRow(r: any): OutboxMessageRecord {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    customerId: r.customer_id ? String(r.customer_id) : null,
    campaignId: r.campaign_id ? String(r.campaign_id) : null,
    scheduledFor: r.scheduled_for ? String(r.scheduled_for) : null,
    priority: r.priority !== undefined && r.priority !== null ? Number(r.priority) : 50,
    channel: r.channel as UniversalCommChannel,
    providerName: String(r.provider_name),
    messageCategory: r.message_category as OutboxMessageCategory,
    recipientAddress: String(r.recipient_address),
    templateId: r.template_id ? String(r.template_id) : null,
    subject: r.subject ?? null,
    bodyText: String(r.body_text),
    payload: parseJsonSafe<Record<string, unknown>>(r.payload_json, {}),
    idempotencyKey: String(r.idempotency_key),
    status: r.status as OutboxMessageStatus,
    attemptCount: Number(r.attempt_count || 0),
    maxAttempts: Number(r.max_attempts || 5),
    nextRetryAt: r.next_retry_at ? String(r.next_retry_at) : null,
    leaseOwner: r.lease_owner ?? null,
    leaseExpiresAt: r.lease_expires_at ? String(r.lease_expires_at) : null,
    providerMessageId: r.provider_message_id ?? null,
    errorClass: r.error_class ?? null,
    errorCode: r.error_code ?? null,
    errorMessage: r.error_message ?? null,
    deadLetteredAt: r.dead_lettered_at ? String(r.dead_lettered_at) : null,
    sentAt: r.sent_at ? String(r.sent_at) : null,
    deliveredAt: r.delivered_at ? String(r.delivered_at) : null,
    createdBy: String(r.created_by || 'system'),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapEventRow(r: any): DeliveryEventRecord {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    messageId: String(r.message_id),
    previousStatus: r.previous_status ?? null,
    newStatus: String(r.new_status),
    eventSource: String(r.event_source),
    providerEventId: r.provider_event_id ?? null,
    detail: r.detail ?? null,
    metadata: parseJsonSafe<Record<string, unknown>>(r.metadata_json, {}),
    createdAt: String(r.created_at),
  };
}

export function isWithinQuietHours(
  startHHMM: string | null | undefined,
  endHHMM: string | null | undefined,
  nowDate: Date = new Date()
): boolean {
  if (!startHHMM || !endHHMM) return false;
  const parse = (hhmm: string) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return h * 60 + min;
  };
  const s = parse(startHHMM);
  const e = parse(endHHMM);
  if (s === null || e === null || s === e) return false;
  const cur = nowDate.getHours() * 60 + nowDate.getMinutes();
  if (s < e) return cur >= s && cur < e;
  // Overnight quiet window (e.g., 22:00 to 08:00)
  return cur >= s || cur < e;
}

export function computeExponentialBackoffMs(attemptCount: number, baseMs = 5000, maxMs = 3600_000): number {
  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attemptCount - 1)));
  const jitter = Math.floor(Math.random() * Math.min(2000, exp * 0.25));
  return Math.min(maxMs, exp + jitter);
}

/**
 * Computes the next retry delay in milliseconds, honoring an upstream HTTP `Retry-After`
 * header (delta-seconds or HTTP-date parsed by the provider) when present and bounded to `[1s, 1h]`,
 * with bounded exponential backoff + jitter otherwise.
 */
export function computeRetryDelayMs(
  attemptCount: number,
  retryAfterSeconds?: number | null,
  baseMs = 5000,
  maxMs = 3600_000
): number {
  if (typeof retryAfterSeconds === 'number' && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
    const baseDelayMs = Math.min(maxMs, Math.max(1000, Math.round(retryAfterSeconds * 1000)));
    const smallJitter = Math.floor(Math.random() * Math.min(1000, baseDelayMs * 0.1));
    return Math.min(maxMs, baseDelayMs + smallJitter);
  }
  return computeExponentialBackoffMs(attemptCount, baseMs, maxMs);
}

function mapNotificationCategoryToPrefKey(categoryRaw?: unknown): keyof NotificationCategoryPreferences {
  const c = String(categoryRaw || '').toUpperCase();
  if (c.includes('DOCUMENT')) return 'documentUpdates';
  if (c.includes('PROJECT')) return 'projectUpdates';
  if (c.includes('BOOKING') || c.includes('PURCHASE')) return 'bookingUpdates';
  if (c.includes('APPOINTMENT') || c.includes('REMINDER') || c.includes('VISIT')) return 'appointmentReminders';
  if (c.includes('ANNOUNCEMENT') || c.includes('PROMOTIONAL') || c.includes('OFFER')) return 'announcements';
  return 'companyUpdates';
}

function channelToExecutionChannel(ch: UniversalCommChannel): ExecutionChannelType | null {
  switch (ch) {
    case 'WHATSAPP': return 'WHATSAPP_OFFICIAL';
    case 'SMS': return 'SMS_DLT';
    case 'TELEGRAM': return 'TELEGRAM_BOT';
    case 'EMAIL': return 'EMAIL_SMTP';
    case 'WEB_PUSH': return null;
  }
}

function defaultProviderForChannel(ch: UniversalCommChannel, isTestEnv: boolean): string {
  if (isTestEnv) {
    switch (ch) {
      case 'WHATSAPP': return 'mock_whatsapp';
      case 'SMS': return 'mock_sms';
      case 'TELEGRAM': return 'mock_telegram';
      case 'EMAIL': return 'mock_email';
      case 'WEB_PUSH': return 'web_push_vapid';
    }
  }
  switch (ch) {
    case 'WHATSAPP': return 'meta_whatsapp';
    case 'SMS': return 'india_dlt_sms';
    case 'TELEGRAM': return 'telegram_bot';
    case 'EMAIL': return 'configurable_email';
    case 'WEB_PUSH': return 'web_push_vapid';
  }
}

export async function evaluateDeterministicSendPolicy(
  ctx: ScopeContext,
  input: {
    organizationId: string;
    customerId?: string | null;
    channel: UniversalCommChannel;
    providerName?: string | null;
    recipientAddress: string;
    messageCategory: OutboxMessageCategory;
    templateId?: string | null;
    nowDate?: Date;
    excludeMessageId?: string | null;
    isMandatory?: boolean;
  },
  tx?: DbExecutor
): Promise<{ allowed: boolean; reasonCode?: string; reason?: string }> {
  if (!input.customerId) {
    return { allowed: true };
  }

  if (isPostgresEnabled()) {
    return runScopedRead(
      ctx,
      async db => {
      // 0. Block soft-deleted or merged customers from receiving any communication
      const custRes = await db.query<{ customer_status: string | null; deleted_at: string | null }>(
        `SELECT customer_status, deleted_at FROM customers WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
        [input.organizationId, input.customerId]
      );
      const cust = custRes.rows[0];
      if (cust && (String(cust.customer_status || '').toUpperCase() === 'DELETED' || Boolean(cust.deleted_at))) {
        return { allowed: false, reasonCode: 'CUSTOMER_DELETED', reason: 'Customer has been deleted and cannot receive communications.' };
      }
      if (cust && String(cust.customer_status || '').toUpperCase() === 'MERGED') {
        return { allowed: false, reasonCode: 'CUSTOMER_MERGED', reason: 'Customer record was merged into another profile.' };
      }

      // 1. Check comm_suppressions
      const supRes = await db.query<{ id: string; reason: string | null }>(
        `SELECT id, reason FROM comm_suppressions
         WHERE organization_id = $1::uuid AND (customer_id = $2 OR LOWER(normalized_contact) = LOWER($3))
         LIMIT 1`,
        [input.organizationId, input.customerId, input.recipientAddress]
      );
      if (supRes.rows[0]) {
        return {
          allowed: false,
          reasonCode: 'SUPPRESSED_RECIPIENT',
          reason: `Recipient is suppressed (${supRes.rows[0].reason || 'policy'}).`,
        };
      }

      // 2. Check channel-specific customer_comm_consents (M3: channel opt-out blocks ONLY that channel)
      const pgChannelAliases =
        input.channel === 'WHATSAPP'
          ? ['WHATSAPP', 'WHATSAPP_OFFICIAL']
          : input.channel === 'SMS'
            ? ['SMS', 'SMS_DLT']
            : input.channel === 'EMAIL'
              ? ['EMAIL', 'EMAIL_SMTP']
              : input.channel === 'TELEGRAM'
                ? ['TELEGRAM', 'TELEGRAM_BOT']
                : ['WEB_PUSH'];
      const consRes = await db.query<{ channel_type: string; consent_status: string }>(
        `SELECT channel_type, consent_status FROM customer_comm_consents
         WHERE organization_id = $1::uuid AND customer_id = $2 AND UPPER(channel_type) = ANY($3::text[])`,
        [input.organizationId, input.customerId, pgChannelAliases]
      );
      if (consRes.rows.some(c => String(c.consent_status).toUpperCase() === 'SUPPRESSED')) {
        return { allowed: false, reasonCode: 'CONSENT_SUPPRESSED', reason: `Customer consent status for ${input.channel} is SUPPRESSED.` };
      }
      if (consRes.rows.some(c => String(c.consent_status).toUpperCase() === 'OPTED_OUT')) {
        return { allowed: false, reasonCode: 'CONSENT_OPTED_OUT', reason: `Customer has opted out of ${input.channel} communications.` };
      }

      // 3. Check customer_notification_preferences
      const prefRes = await db.query<any>(
        `SELECT * FROM customer_notification_preferences
         WHERE organization_id = $1::uuid AND customer_id = $2 LIMIT 1`,
        [input.organizationId, input.customerId]
      );
      const pref = prefRes.rows[0];
      if (pref) {
        if (Boolean(pref.opted_out_all) && !input.isMandatory) {
          return { allowed: false, reasonCode: 'OPTED_OUT_ALL', reason: 'Customer opted out of all notifications.' };
        }
        const chMap: Record<UniversalCommChannel, boolean> = {
          WHATSAPP: Boolean(pref.whatsapp_enabled),
          SMS: Boolean(pref.sms_enabled),
          TELEGRAM: Boolean(pref.telegram_enabled),
          EMAIL: Boolean(pref.email_enabled),
          WEB_PUSH: Boolean(pref.web_push_enabled),
        };
        if (!chMap[input.channel]) {
          return { allowed: false, reasonCode: 'CHANNEL_OPTED_OUT', reason: `Customer disabled ${input.channel} notifications.` };
        }
        if (!input.isMandatory && isWithinQuietHours(pref.quiet_hours_start, pref.quiet_hours_end, input.nowDate || new Date())) {
          return { allowed: false, reasonCode: 'QUIET_HOURS_ACTIVE', reason: `Blocked by customer quiet hours (${pref.quiet_hours_start}–${pref.quiet_hours_end}).` };
        }
        // Direct browser push alerts (NOTIFICATION / TRANSACTIONAL / RELATIONSHIP_UPDATE) can fan out
        // to multiple subscribed devices (e.g. Android Chrome + Windows Edge); do not silently drop them
        // under the strict 5/day cross-channel marketing cap. Keep strict maxPerDay on campaigns & paid channels.
        const isDirectWebPush =
          input.channel === 'WEB_PUSH' && input.messageCategory !== 'CAMPAIGN';
        const maxPerDay = isDirectWebPush
          ? Math.max(Number(pref.max_messages_per_day || 5) * 10, 50)
          : Math.max(1, Number(pref.max_messages_per_day || 5));
        const sinceIso = new Date((input.nowDate || new Date()).getTime() - 86_400_000).toISOString();
        const sentTodayRes = isDirectWebPush
          ? input.excludeMessageId
            ? await db.query<{ c: string }>(
                `SELECT COUNT(*)::text AS c FROM comm_outbox_messages
                 WHERE organization_id = $1::uuid AND customer_id = $2 AND channel = 'WEB_PUSH'
                   AND status IN ('PENDING','PROCESSING','SENT','DELIVERED')
                   AND created_at >= $3::timestamptz AND id != $4`,
                [input.organizationId, input.customerId, sinceIso, input.excludeMessageId]
              )
            : await db.query<{ c: string }>(
                `SELECT COUNT(*)::text AS c FROM comm_outbox_messages
                 WHERE organization_id = $1::uuid AND customer_id = $2 AND channel = 'WEB_PUSH'
                   AND status IN ('PENDING','PROCESSING','SENT','DELIVERED')
                   AND created_at >= $3::timestamptz`,
                [input.organizationId, input.customerId, sinceIso]
              )
          : input.excludeMessageId
            ? await db.query<{ c: string }>(
                `SELECT COUNT(*)::text AS c FROM comm_outbox_messages
                 WHERE organization_id = $1::uuid AND customer_id = $2
                   AND status IN ('PENDING','PROCESSING','SENT','DELIVERED')
                   AND created_at >= $3::timestamptz AND id != $4`,
                [input.organizationId, input.customerId, sinceIso, input.excludeMessageId]
              )
            : await db.query<{ c: string }>(
                `SELECT COUNT(*)::text AS c FROM comm_outbox_messages
                 WHERE organization_id = $1::uuid AND customer_id = $2
                   AND status IN ('PENDING','PROCESSING','SENT','DELIVERED')
                   AND created_at >= $3::timestamptz`,
                [input.organizationId, input.customerId, sinceIso]
              );
        if (Number(sentTodayRes.rows[0]?.c || 0) >= maxPerDay) {
          return { allowed: false, reasonCode: 'FREQUENCY_LIMIT_EXCEEDED', reason: `Daily frequency limit (${maxPerDay}/day) reached for customer.` };
        }
      }

      // 4. WhatsApp marketing/campaign template approval policy (Meta Cloud API only; OpenWA is non-template self-hosted)
      if (input.channel === 'WHATSAPP' && input.providerName !== 'openwa_gateway' && input.messageCategory === 'CAMPAIGN' && input.templateId) {
        const tplRes = await db.query<{ approval_status: string | null }>(
          `SELECT approval_status FROM comm_templates WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
          [input.organizationId, input.templateId]
        );
        const tpl = tplRes.rows[0];
        if (tpl && String(tpl.approval_status || '').toUpperCase() !== 'APPROVED') {
          return {
            allowed: false,
            reasonCode: 'UNAPPROVED_WHATSAPP_TEMPLATE',
            reason: `WhatsApp template '${input.templateId}' is not APPROVED (status: ${tpl.approval_status || 'DRAFT'}).`,
          };
        }
      }

      return { allowed: true };
    }, tx);
  }

  const db = getDb();

  // 0. Block soft-deleted or merged customers from receiving any communication
  try {
    const cust = db
      .prepare(`SELECT customer_status, deleted_at FROM customers WHERE organization_id = ? AND id = ? LIMIT 1`)
      .get(input.organizationId, input.customerId) as { customer_status?: string; deleted_at?: string | null } | undefined;
    if (cust && (String(cust.customer_status || '').toUpperCase() === 'DELETED' || Boolean(cust.deleted_at))) {
      return { allowed: false, reasonCode: 'CUSTOMER_DELETED', reason: 'Customer has been deleted and cannot receive communications.' };
    }
    if (cust && String(cust.customer_status || '').toUpperCase() === 'MERGED') {
      return { allowed: false, reasonCode: 'CUSTOMER_MERGED', reason: 'Customer record was merged into another profile.' };
    }
  } catch {}

  // 1. Check comm_suppressions (global org suppression list using canonical normalized_contact + customer_id)
  try {
    const sup = db
      .prepare(
        `SELECT id, reason FROM comm_suppressions
         WHERE organization_id = ? AND (customer_id = ? OR LOWER(normalized_contact) = LOWER(?))
         LIMIT 1`
      )
      .get(input.organizationId, input.customerId, input.recipientAddress) as any;
    if (sup) {
      return { allowed: false, reasonCode: 'SUPPRESSED_RECIPIENT', reason: `Recipient is suppressed (${sup.reason || 'policy'}).` };
    }
  } catch {}

  // 2. Check channel-specific customer_comm_consents (M3: channel opt-out blocks ONLY that channel)
  try {
    const sqChannelAliases =
      input.channel === 'WHATSAPP'
        ? ['WHATSAPP', 'WHATSAPP_OFFICIAL']
        : input.channel === 'SMS'
          ? ['SMS', 'SMS_DLT']
          : input.channel === 'EMAIL'
            ? ['EMAIL', 'EMAIL_SMTP']
            : input.channel === 'TELEGRAM'
              ? ['TELEGRAM', 'TELEGRAM_BOT']
              : ['WEB_PUSH'];
    const ph = sqChannelAliases.map(() => '?').join(',');
    const consents = db
      .prepare(
        `SELECT channel_type, consent_status FROM customer_comm_consents
         WHERE organization_id = ? AND customer_id = ? AND UPPER(channel_type) IN (${ph})`
      )
      .all(input.organizationId, input.customerId, ...sqChannelAliases) as Array<{ channel_type: string; consent_status: string }>;
    if (consents.some(c => String(c.consent_status).toUpperCase() === 'SUPPRESSED')) {
      return { allowed: false, reasonCode: 'CONSENT_SUPPRESSED', reason: `Customer consent status for ${input.channel} is SUPPRESSED.` };
    }
    if (consents.some(c => String(c.consent_status).toUpperCase() === 'OPTED_OUT')) {
      return { allowed: false, reasonCode: 'CONSENT_OPTED_OUT', reason: `Customer has opted out of ${input.channel} communications.` };
    }
  } catch {}

  // 3. Check customer_notification_preferences (channel toggle, opt-out-all, quiet hours, daily frequency cap)
  try {
    const pref = db
      .prepare(`SELECT * FROM customer_notification_preferences WHERE organization_id = ? AND customer_id = ?`)
      .get(input.organizationId, input.customerId) as any;
    if (pref) {
      if (Boolean(pref.opted_out_all) && !input.isMandatory) {
        return { allowed: false, reasonCode: 'OPTED_OUT_ALL', reason: 'Customer opted out of all notifications.' };
      }
      const chMap: Record<UniversalCommChannel, boolean> = {
        WHATSAPP: Boolean(pref.whatsapp_enabled),
        SMS: Boolean(pref.sms_enabled),
        TELEGRAM: Boolean(pref.telegram_enabled),
        EMAIL: Boolean(pref.email_enabled),
        WEB_PUSH: Boolean(pref.web_push_enabled),
      };
      if (!chMap[input.channel]) {
        return { allowed: false, reasonCode: 'CHANNEL_OPTED_OUT', reason: `Customer disabled ${input.channel} notifications.` };
      }
      if (!input.isMandatory && isWithinQuietHours(pref.quiet_hours_start, pref.quiet_hours_end, input.nowDate || new Date())) {
        return { allowed: false, reasonCode: 'QUIET_HOURS_ACTIVE', reason: `Blocked by customer quiet hours (${pref.quiet_hours_start}–${pref.quiet_hours_end}).` };
      }
      const isDirectWebPush =
        input.channel === 'WEB_PUSH' && input.messageCategory !== 'CAMPAIGN';
      const maxPerDay = isDirectWebPush
        ? Math.max(Number(pref.max_messages_per_day || 5) * 10, 50)
        : Math.max(1, Number(pref.max_messages_per_day || 5));
      const sinceIso = new Date((input.nowDate || new Date()).getTime() - 86_400_000).toISOString();
      const sentToday = (
        isDirectWebPush
          ? input.excludeMessageId
            ? db
                .prepare(
                  `SELECT COUNT(*) AS c FROM comm_outbox_messages
                   WHERE organization_id = ? AND customer_id = ? AND channel = 'WEB_PUSH' AND status IN ('PENDING','PROCESSING','SENT','DELIVERED') AND created_at >= ? AND id != ?`
                )
                .get(input.organizationId, input.customerId, sinceIso, input.excludeMessageId)
            : db
                .prepare(
                  `SELECT COUNT(*) AS c FROM comm_outbox_messages
                   WHERE organization_id = ? AND customer_id = ? AND channel = 'WEB_PUSH' AND status IN ('PENDING','PROCESSING','SENT','DELIVERED') AND created_at >= ?`
                )
                .get(input.organizationId, input.customerId, sinceIso)
          : input.excludeMessageId
            ? db
                .prepare(
                  `SELECT COUNT(*) AS c FROM comm_outbox_messages
                   WHERE organization_id = ? AND customer_id = ? AND status IN ('PENDING','PROCESSING','SENT','DELIVERED') AND created_at >= ? AND id != ?`
                )
                .get(input.organizationId, input.customerId, sinceIso, input.excludeMessageId)
            : db
                .prepare(
                  `SELECT COUNT(*) AS c FROM comm_outbox_messages
                   WHERE organization_id = ? AND customer_id = ? AND status IN ('PENDING','PROCESSING','SENT','DELIVERED') AND created_at >= ?`
                )
                .get(input.organizationId, input.customerId, sinceIso)
      ) as { c: number };
      if (Number(sentToday?.c || 0) >= maxPerDay) {
        return { allowed: false, reasonCode: 'FREQUENCY_LIMIT_EXCEEDED', reason: `Daily frequency limit (${maxPerDay}/day) reached for customer.` };
      }
    }
  } catch {}

  // 4. WhatsApp marketing/campaign template approval policy (Meta Cloud API only; OpenWA is non-template self-hosted)
  if (input.channel === 'WHATSAPP' && input.providerName !== 'openwa_gateway' && input.messageCategory === 'CAMPAIGN' && input.templateId) {
    try {
      const tpl = db
        .prepare(`SELECT approval_status FROM comm_templates WHERE organization_id = ? AND id = ?`)
        .get(input.organizationId, input.templateId) as any;
      if (tpl && String(tpl.approval_status || '').toUpperCase() !== 'APPROVED') {
        return {
          allowed: false,
          reasonCode: 'UNAPPROVED_WHATSAPP_TEMPLATE',
          reason: `WhatsApp template '${input.templateId}' is not APPROVED (status: ${tpl.approval_status || 'DRAFT'}).`,
        };
      }
    } catch {}
  }

  return { allowed: true };
}

function recordEventSqlite(
  db: any,
  input: {
    organizationId: string;
    messageId: string;
    previousStatus: string | null;
    newStatus: string;
    eventSource: string;
    providerEventId?: string | null;
    detail?: string | null;
    metadata?: Record<string, unknown>;
  }
) {
  db.prepare(
    `INSERT OR IGNORE INTO comm_outbox_events (
       id, organization_id, message_id, previous_status, new_status, event_source, provider_event_id, detail, metadata_json, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    `cevt_${crypto.randomUUID().slice(0, 12)}`,
    input.organizationId,
    input.messageId,
    input.previousStatus,
    input.newStatus,
    input.eventSource,
    input.providerEventId ?? null,
    input.detail ?? null,
    JSON.stringify(input.metadata || {}),
    new Date().toISOString()
  );
}

function loadTenantProviderConfigSqlite(
  organizationId: string,
  channel: UniversalCommChannel,
  preferredProviderName?: string | null
): DecryptedProviderRuntimeConfig | null {
  const execCh = preferredProviderName === 'openwa_gateway' ? 'WHATSAPP_OPENWA' : channelToExecutionChannel(channel);
  if (!execCh) return null;
  try {
    const row = (preferredProviderName === 'openwa_gateway' || preferredProviderName === 'meta_whatsapp'
      ? getDb()
          .prepare(
            `SELECT * FROM comm_provider_configs
             WHERE organization_id = ? AND channel_type = ? AND provider_name = ? AND is_enabled = 1
             ORDER BY updated_at DESC LIMIT 1`
          )
          .get(organizationId, execCh, preferredProviderName)
      : getDb()
          .prepare(
            `SELECT * FROM comm_provider_configs
             WHERE organization_id = ? AND channel_type = ? AND is_enabled = 1
             ORDER BY updated_at DESC LIMIT 1`
          )
          .get(organizationId, execCh)) as any;
    if (!row) return null;
    let secretValue: string | null = null;
    let webhookSecret: string | null = null;
    const rawEncSecret = row.encrypted_secret ?? row.secret_encrypted;
    const rawEncWebhook = row.encrypted_webhook_secret ?? row.webhook_secret_encrypted;
    try {
      if (rawEncSecret) secretValue = decryptProviderSecret(rawEncSecret);
    } catch {}
    try {
      if (rawEncWebhook) webhookSecret = decryptProviderSecret(rawEncWebhook);
    } catch {}
    const providerName = String(row.provider_name) as ProviderName;
    return {
      id: String(row.id),
      organizationId: String(row.organization_id),
      channelType: row.channel_type as ExecutionChannelType,
      providerName,
      displayLabel: String(row.display_label || providerName),
      isEnabled: Boolean(row.is_enabled),
      isMock: providerName.startsWith('mock_') || Boolean(row.is_mock),
      senderIdentifier: row.sender_identifier ?? null,
      senderVerified: Boolean(row.sender_verified),
      businessAccountId: row.business_account_id ?? null,
      apiVersion: row.api_version ?? null,
      endpointUrl: row.endpoint_url ?? null,
      rateLimitPerMinute: Number(row.rate_limit_per_minute || 60),
      secretValue,
      webhookSecret,
      metadata: parseJsonSafe<Record<string, unknown>>(row.metadata_json, {}),
    };
  } catch {
    return null;
  }
}

export async function loadTenantProviderConfig(
  organizationId: string,
  channel: UniversalCommChannel,
  preferredProviderName?: string | null
): Promise<DecryptedProviderRuntimeConfig | null> {
  if (!isPostgresEnabled()) {
    return loadTenantProviderConfigSqlite(organizationId, channel, preferredProviderName);
  }
  const execCh = preferredProviderName === 'openwa_gateway' ? 'WHATSAPP_OPENWA' : channelToExecutionChannel(channel);
  if (!execCh) return null;
  try {
    const row = await withPostgresTransaction(
      { readOnly: true, tenantContext: { source: 'system', organizationId } },
      async db => {
        const res =
          preferredProviderName === 'openwa_gateway' || preferredProviderName === 'meta_whatsapp'
            ? await db.query<any>(
                `SELECT * FROM comm_provider_configs
                 WHERE organization_id = $1::uuid AND channel_type = $2 AND provider_name = $3 AND is_enabled = true
                 ORDER BY updated_at DESC LIMIT 1`,
                [organizationId, execCh, preferredProviderName]
              )
            : await db.query<any>(
                `SELECT * FROM comm_provider_configs
                 WHERE organization_id = $1::uuid AND channel_type = $2 AND is_enabled = true
                 ORDER BY updated_at DESC LIMIT 1`,
                [organizationId, execCh]
              );
        return res.rows[0] || null;
      }
    );
    if (!row) return null;
    let secretValue: string | null = null;
    let webhookSecret: string | null = null;
    try {
      if (row.encrypted_secret) secretValue = decryptProviderSecret(row.encrypted_secret);
    } catch {}
    try {
      if (row.encrypted_webhook_secret) webhookSecret = decryptProviderSecret(row.encrypted_webhook_secret);
    } catch {}
    const providerName = String(row.provider_name) as ProviderName;
    return {
      id: String(row.id),
      organizationId: String(row.organization_id),
      channelType: row.channel_type as ExecutionChannelType,
      providerName,
      displayLabel: String(row.display_label || providerName),
      isEnabled: Boolean(row.is_enabled),
      isMock: providerName.startsWith('mock_'),
      senderIdentifier: row.sender_identifier ?? null,
      senderVerified: Boolean(row.sender_verified),
      businessAccountId: row.business_account_id ?? null,
      apiVersion: row.api_version ?? null,
      endpointUrl: row.endpoint_url ?? null,
      rateLimitPerMinute: Number(row.rate_limit_per_minute || 60),
      secretValue,
      webhookSecret,
      metadata: parseJsonSafe<Record<string, unknown>>(row.metadata_json, {}),
    };
  } catch {
    return null;
  }
}

/**
 * H4-B: Concurrency-safe, livelock-free atomic durable rate-limit slot acquisition.
 * Uses per-(organization_id, channel, UTC-minute-bucket) row locks in `comm_rate_limit_buckets`:
 * - Exactly `rateLimitPerMinute` concurrent dispatches acquire slots; all excess defer cleanly.
 * - Survives process restarts and coordinates across multiple worker processes.
 * - Never counts sibling PROCESSING messages as a reason to livelock all concurrent workers.
 */
async function checkDurableProviderRateLimit(
  organizationId: string,
  channel: UniversalCommChannel,
  _excludeMessageId: string,
  rateLimitPerMinute: number
): Promise<{ allowed: boolean; currentCount: number; retryAfterSeconds: number; windowBucket?: string }> {
  const limit = Number(rateLimitPerMinute || 0);
  if (!Number.isFinite(limit) || limit <= 0) {
    return { allowed: true, currentCount: 0, retryAfterSeconds: 0 };
  }
  const nowDate = new Date();
  const windowBucket = nowDate.toISOString().slice(0, 16); // YYYY-MM-DDTHH:MM UTC minute bucket
  const nowIso = nowDate.toISOString();
  const secsRemaining = Math.max(5, 60 - nowDate.getUTCSeconds() + 1);

  if (isPostgresEnabled()) {
    const acquired = await withPostgresTransaction(
      { tenantContext: { source: 'system', organizationId } },
      async db => {
        const res = await db.query<{ used_count: number }>(
          `INSERT INTO comm_rate_limit_buckets (organization_id, channel, window_bucket, used_count, updated_at)
           VALUES ($1::uuid, $2, $3, 1, $4::timestamptz)
           ON CONFLICT (organization_id, channel, window_bucket) DO UPDATE
             SET used_count = comm_rate_limit_buckets.used_count + 1,
                 updated_at = EXCLUDED.updated_at
             WHERE comm_rate_limit_buckets.used_count < $5
           RETURNING used_count`,
          [organizationId, channel, windowBucket, nowIso, limit]
        );
        return res.rows[0] ? Number(res.rows[0].used_count) : null;
      }
    );
    return {
      allowed: acquired !== null,
      currentCount: acquired ?? limit,
      retryAfterSeconds: secsRemaining,
      windowBucket,
    };
  }

  const db = getDb();
  const acquired = db.transaction(() => {
    db.prepare(
      `INSERT OR IGNORE INTO comm_rate_limit_buckets (organization_id, channel, window_bucket, used_count, updated_at)
       VALUES (?, ?, ?, 0, ?)`
    ).run(organizationId, channel, windowBucket, nowIso);
    const upd = db
      .prepare(
        `UPDATE comm_rate_limit_buckets
         SET used_count = used_count + 1, updated_at = ?
         WHERE organization_id = ? AND channel = ? AND window_bucket = ? AND used_count < ?`
      )
      .run(nowIso, organizationId, channel, windowBucket, limit);
    if (upd.changes === 1) {
      const row = db
        .prepare(
          `SELECT used_count FROM comm_rate_limit_buckets WHERE organization_id = ? AND channel = ? AND window_bucket = ?`
        )
        .get(organizationId, channel, windowBucket) as { used_count: number } | undefined;
      return Number(row?.used_count || 1);
    }
    return null;
  })();

  return {
    allowed: acquired !== null,
    currentCount: acquired ?? limit,
    retryAfterSeconds: secsRemaining,
    windowBucket,
  };
}

async function persistDispatchSuppression(
  msg: OutboxMessageRecord,
  reasonCode: string,
  reason: string,
  now: string
): Promise<void> {
  if (isPostgresEnabled()) {
    await withPostgresTransaction(
      { tenantContext: { source: 'system', organizationId: msg.organizationId } },
      async db => {
        await db.query(
          `UPDATE comm_outbox_messages
           SET status = 'SUPPRESSED', lease_owner = NULL, lease_expires_at = NULL, next_retry_at = NULL,
               error_class = 'POLICY_BLOCKED', error_code = $1, error_message = $2, updated_at = $3::timestamptz
           WHERE id = $4 AND organization_id = $5::uuid`,
          [reasonCode, reason, now, msg.id, msg.organizationId]
        );
        await db.query(
          `INSERT INTO comm_outbox_events (id, organization_id, message_id, previous_status, new_status, event_source, detail, metadata_json, created_at)
           VALUES ($1, $2::uuid, $3, 'PROCESSING', 'SUPPRESSED', 'DISPATCH_CONSENT_GUARD', $4, $5::jsonb, $6::timestamptz)`,
          [
            `coev_${crypto.randomUUID().slice(0, 12)}`,
            msg.organizationId,
            msg.id,
            reason,
            JSON.stringify({ reasonCode }),
            now,
          ]
        );
        await db.query(
          `UPDATE business_update_deliveries
           SET delivery_status = 'SUPPRESSED', error_message = $1, updated_at = $2::timestamptz
           WHERE organization_id = $3::uuid AND outbox_message_id = $4`,
          [reason, now, msg.organizationId, msg.id]
        );
      }
    );
    return;
  }

  const db = getDb();
  db.transaction(() => {
    db.prepare(
      `UPDATE comm_outbox_messages
       SET status = 'SUPPRESSED', lease_owner = NULL, lease_expires_at = NULL, next_retry_at = NULL,
           error_class = 'POLICY_BLOCKED', error_code = ?, error_message = ?, updated_at = ?
       WHERE id = ? AND organization_id = ?`
    ).run(reasonCode, reason, now, msg.id, msg.organizationId);
    recordEventSqlite(db, {
      organizationId: msg.organizationId,
      messageId: msg.id,
      previousStatus: 'PROCESSING',
      newStatus: 'SUPPRESSED',
      eventSource: 'DISPATCH_CONSENT_GUARD',
      detail: reason,
      metadata: { reasonCode },
    });
    try {
      db.prepare(
        `UPDATE business_update_deliveries
         SET delivery_status = 'SUPPRESSED', error_message = ?, updated_at = ?
         WHERE organization_id = ? AND outbox_message_id = ?`
      ).run(reason, now, msg.organizationId, msg.id);
    } catch {}
  })();
}

async function persistRateLimitDeferral(
  msg: OutboxMessageRecord,
  retryAfterSeconds: number,
  limitPerMin: number,
  now: string
): Promise<void> {
  const nextRetryAt = new Date(Date.now() + retryAfterSeconds * 1000).toISOString();
  const detail = `Deferred by durable provider rate limit (${limitPerMin}/min for ${msg.channel}); retry scheduled at ${nextRetryAt}.`;

  if (isPostgresEnabled()) {
    await withPostgresTransaction(
      { tenantContext: { source: 'system', organizationId: msg.organizationId } },
      async db => {
        await db.query(
          `UPDATE comm_outbox_messages
           SET status = 'RETRY_WAIT', next_retry_at = $1::timestamptz, lease_owner = NULL, lease_expires_at = NULL,
               error_class = 'RETRYABLE', error_code = 'PROVIDER_RATE_LIMITED', error_message = $2, updated_at = $3::timestamptz
           WHERE id = $4 AND organization_id = $5::uuid`,
          [nextRetryAt, detail, now, msg.id, msg.organizationId]
        );
        await db.query(
          `INSERT INTO comm_outbox_events (id, organization_id, message_id, previous_status, new_status, event_source, detail, metadata_json, created_at)
           VALUES ($1, $2::uuid, $3, 'PROCESSING', 'RETRY_WAIT', 'RATE_LIMIT_GUARD', $4, $5::jsonb, $6::timestamptz)`,
          [
            `coev_${crypto.randomUUID().slice(0, 12)}`,
            msg.organizationId,
            msg.id,
            detail,
            JSON.stringify({ limitPerMin, retryAfterSeconds }),
            now,
          ]
        );
      }
    );
    return;
  }

  const db = getDb();
  db.transaction(() => {
    db.prepare(
      `UPDATE comm_outbox_messages
       SET status = 'RETRY_WAIT', next_retry_at = ?, lease_owner = NULL, lease_expires_at = NULL,
           error_class = 'RETRYABLE', error_code = 'PROVIDER_RATE_LIMITED', error_message = ?, updated_at = ?
       WHERE id = ? AND organization_id = ?`
    ).run(nextRetryAt, detail, now, msg.id, msg.organizationId);
    recordEventSqlite(db, {
      organizationId: msg.organizationId,
      messageId: msg.id,
      previousStatus: 'PROCESSING',
      newStatus: 'RETRY_WAIT',
      eventSource: 'RATE_LIMIT_GUARD',
      detail,
      metadata: { limitPerMin, retryAfterSeconds },
    });
  })();
}

export const universalCommEngine = {
  /**
   * Enqueues a message into the durable transactional outbox.
   * Enforces idempotency, consent, suppression, quiet hours, frequency caps, and WhatsApp template policy.
   */
  async enqueueMessage(
    ctx: ScopeContext,
    input: {
      customerId?: string | null;
      campaignId?: string | null;
      scheduledFor?: string | null;
      priority?: number | null;
      channel: UniversalCommChannel;
      providerName?: string | null;
      messageCategory?: OutboxMessageCategory;
      recipientAddress: string;
      templateId?: string | null;
      subject?: string | null;
      bodyText: string;
      payload?: Record<string, unknown>;
      idempotencyKey?: string | null;
      maxAttempts?: number;
      nowDate?: Date;
      tx?: DbExecutor;
      deferWorkerDrain?: boolean;
    }
  ): Promise<{ message: OutboxMessageRecord; deduplicated: boolean; suppressed: boolean }> {
    assertStaffContext(ctx);
    const idempotencyKey = (input.idempotencyKey || `idem_${crypto.randomUUID()}`).trim();
    const category: OutboxMessageCategory = input.messageCategory || 'TRANSACTIONAL';
    const providerName = input.providerName || defaultProviderForChannel(input.channel, process.env.NODE_ENV === 'test');
    const maxAttempts = Math.max(1, Math.min(10, Number(input.maxAttempts || 5)));
    const priority =
      typeof input.priority === 'number' && Number.isFinite(input.priority)
        ? Math.max(1, Math.min(100, Math.round(input.priority)))
        : defaultPriorityForCategory(category);
    const campaignId =
      (typeof input.campaignId === 'string' && input.campaignId.trim()) ||
      (typeof input.payload?.campaignId === 'string' && input.payload.campaignId.trim()) ||
      (typeof input.payload?.updateId === 'string' && input.payload.updateId.trim()) ||
      null;
    const scheduledFor =
      typeof input.scheduledFor === 'string' && input.scheduledFor.trim() && !Number.isNaN(Date.parse(input.scheduledFor))
        ? new Date(input.scheduledFor).toISOString()
        : null;
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
    const ctxRequestId = 'requestId' in ctx && typeof ctx.requestId === 'string' && ctx.requestId.trim() ? ctx.requestId.trim() : null;
    const enrichedPayload: Record<string, unknown> =
      ctxRequestId && !input.payload?.correlationRequestId
        ? { ...(input.payload || {}), correlationRequestId: ctxRequestId }
        : { ...(input.payload || {}) };

    if (isPostgresEnabled()) {
      const existingCheck = await runScopedRead(
        ctx,
        async db => {
          const existing = await db.query<any>(
            `SELECT * FROM comm_outbox_messages WHERE organization_id = $1::uuid AND idempotency_key = $2 LIMIT 1`,
            [ctx.organizationId, idempotencyKey]
          );
          return existing.rows[0] || null;
        },
        input.tx
      );
      if (existingCheck) {
        return {
          message: mapOutboxRow(existingCheck),
          deduplicated: true,
          suppressed: existingCheck.status === 'SUPPRESSED',
        };
      }

      const policy = await evaluateDeterministicSendPolicy(
        ctx,
        {
          organizationId: ctx.organizationId,
          customerId: input.customerId,
          channel: input.channel,
          providerName,
          recipientAddress: input.recipientAddress,
          messageCategory: category,
          templateId: input.templateId,
          nowDate: input.nowDate,
          isMandatory: Boolean(input.payload?.mandatory),
        },
        input.tx
      );

      const initialStatus: OutboxMessageStatus = policy.allowed ? 'PENDING' : 'SUPPRESSED';
      const id = `cmsg_${crypto.randomUUID().slice(0, 12)}`;
      const pgOut = await runScopedWrite(
        ctx,
        async db => {
          let res: any;
          try {
            await db.query(`SAVEPOINT sp_enqueue_s3b`);
            res = await db.query<any>(
              `INSERT INTO comm_outbox_messages (
                 id, organization_id, customer_id, campaign_id, scheduled_for, priority,
                 channel, provider_name, message_category,
                 recipient_address, template_id, subject, body_text, payload_json,
                 idempotency_key, status, attempt_count, max_attempts,
                 error_class, error_code, error_message, created_by, created_at, updated_at
               ) VALUES (
                 $1, $2::uuid, $3, $4, $5::timestamptz, $6,
                 $7, $8, $9,
                 $10, $11, $12, $13, $14::jsonb,
                 $15, $16, 0, $17,
                 $18, $19, $20, $21, $22::timestamptz, $22::timestamptz
               )
               ON CONFLICT (organization_id, idempotency_key) DO NOTHING
               RETURNING *`,
              [
                id,
                ctx.organizationId,
                input.customerId ?? null,
                campaignId,
                scheduledFor,
                priority,
                input.channel,
                providerName,
                category,
                input.recipientAddress.trim(),
                input.templateId ?? null,
                input.subject ?? null,
                input.bodyText,
                JSON.stringify(enrichedPayload),
                idempotencyKey,
                initialStatus,
                maxAttempts,
                policy.allowed ? null : 'POLICY_BLOCKED',
                policy.allowed ? null : policy.reasonCode || 'POLICY_SUPPRESSED',
                policy.allowed ? null : policy.reason || 'Suppressed by communication policy',
                actor,
                now,
              ]
            );
            await db.query(`RELEASE SAVEPOINT sp_enqueue_s3b`);
          } catch (colErr: any) {
            if (colErr?.code !== '42703') throw colErr;
            await db.query(`ROLLBACK TO SAVEPOINT sp_enqueue_s3b`);
            res = await db.query<any>(
              `INSERT INTO comm_outbox_messages (
                 id, organization_id, customer_id, channel, provider_name, message_category,
                 recipient_address, template_id, subject, body_text, payload_json,
                 idempotency_key, status, attempt_count, max_attempts,
                 error_class, error_code, error_message, created_by, created_at, updated_at
               ) VALUES (
                 $1, $2::uuid, $3, $4, $5, $6,
                 $7, $8, $9, $10, $11::jsonb,
                 $12, $13, 0, $14,
                 $15, $16, $17, $18, $19::timestamptz, $19::timestamptz
               )
               ON CONFLICT (organization_id, idempotency_key) DO NOTHING
               RETURNING *`,
              [
                id,
                ctx.organizationId,
                input.customerId ?? null,
                input.channel,
                providerName,
                category,
                input.recipientAddress.trim(),
                input.templateId ?? null,
                input.subject ?? null,
                input.bodyText,
                JSON.stringify(enrichedPayload),
                idempotencyKey,
                initialStatus,
                maxAttempts,
                policy.allowed ? null : 'POLICY_BLOCKED',
                policy.allowed ? null : policy.reasonCode || 'POLICY_SUPPRESSED',
                policy.allowed ? null : policy.reason || 'Suppressed by communication policy',
                actor,
                now,
              ]
            );
          }

          if (!res.rows[0]) {
            const existingRow = await db.query<any>(
              `SELECT * FROM comm_outbox_messages WHERE organization_id = $1::uuid AND idempotency_key = $2 LIMIT 1`,
              [ctx.organizationId, idempotencyKey]
            );
            if (!existingRow.rows[0]) {
              throw new Error('Outbox insert conflicted on idempotency key but existing row could not be located.');
            }
            return {
              message: mapOutboxRow(existingRow.rows[0]),
              deduplicated: true,
              suppressed: existingRow.rows[0].status === 'SUPPRESSED',
            };
          }

          await db.query(
            `INSERT INTO comm_outbox_events (id, organization_id, message_id, previous_status, new_status, event_source, detail, created_at)
             VALUES ($1, $2::uuid, $3, NULL, $4, $5, $6, $7::timestamptz)`,
            [
              `cevt_${crypto.randomUUID().slice(0, 12)}`,
              ctx.organizationId,
              id,
              initialStatus,
              policy.allowed ? 'API_ENQUEUE' : 'POLICY_GUARD',
              policy.allowed ? 'Message persisted to durable outbox' : (policy.reason || 'Suppressed by communication policy'),
              now,
            ]
          );
          return { message: mapOutboxRow(res.rows[0]), deduplicated: false, suppressed: !policy.allowed };
        },
        input.tx
      );
      if (!input.deferWorkerDrain && !pgOut.suppressed && !pgOut.deduplicated) {
        import('../../workers/commWorker.ts').then(m => m.triggerInProcessCommWorkerDrain()).catch(() => {});
      }
      return pgOut;
    }

    const db = getDb();
    const existing = db
      .prepare(`SELECT * FROM comm_outbox_messages WHERE organization_id = ? AND idempotency_key = ?`)
      .get(ctx.organizationId, idempotencyKey) as any;
    if (existing) {
      return {
        message: mapOutboxRow(existing),
        deduplicated: true,
        suppressed: existing.status === 'SUPPRESSED',
      };
    }

    const policy = await evaluateDeterministicSendPolicy(ctx, {
      organizationId: ctx.organizationId,
      customerId: input.customerId,
      channel: input.channel,
      providerName,
      recipientAddress: input.recipientAddress,
      messageCategory: category,
      templateId: input.templateId,
      nowDate: input.nowDate,
      isMandatory: Boolean(input.payload?.mandatory),
    });

    const sqliteRes = db.transaction(() =>
      this.enqueueMessageInSqliteTx(ctx, { ...input, idempotencyKey }, policy)
    )();

    if (!input.deferWorkerDrain && !sqliteRes.suppressed && !sqliteRes.deduplicated) {
      import('../../workers/commWorker.ts').then(m => m.triggerInProcessCommWorkerDrain()).catch(() => {});
    }
    return sqliteRes;
  },

  /**
   * Synchronous SQLite outbox insertion designed to execute inside a caller's atomic `db.transaction(...)`.
   * Uses targeted `ON CONFLICT(organization_id, idempotency_key) DO NOTHING` so duplicate keys resolve
   * idempotently while all unrelated SQLite errors propagate and roll back the outer transaction.
   */
  enqueueMessageInSqliteTx(
    ctx: ScopeContext,
    input: {
      customerId?: string | null;
      campaignId?: string | null;
      scheduledFor?: string | null;
      priority?: number | null;
      channel: UniversalCommChannel;
      providerName?: string | null;
      messageCategory?: OutboxMessageCategory;
      recipientAddress: string;
      templateId?: string | null;
      subject?: string | null;
      bodyText: string;
      payload?: Record<string, unknown>;
      idempotencyKey?: string | null;
      maxAttempts?: number;
    },
    policy: { allowed: boolean; reasonCode?: string; reason?: string }
  ): { message: OutboxMessageRecord; deduplicated: boolean; suppressed: boolean } {
    assertStaffContext(ctx);
    const db = getDb();
    const idempotencyKey = (input.idempotencyKey || `idem_${crypto.randomUUID()}`).trim();
    const category: OutboxMessageCategory = input.messageCategory || 'TRANSACTIONAL';
    const providerName = input.providerName || defaultProviderForChannel(input.channel, process.env.NODE_ENV === 'test');
    const maxAttempts = Math.max(1, Math.min(10, Number(input.maxAttempts || 5)));
    const priority =
      typeof input.priority === 'number' && Number.isFinite(input.priority)
        ? Math.max(1, Math.min(100, Math.round(input.priority)))
        : defaultPriorityForCategory(category);
    const campaignId =
      (typeof input.campaignId === 'string' && input.campaignId.trim()) ||
      (typeof input.payload?.campaignId === 'string' && input.payload.campaignId.trim()) ||
      (typeof input.payload?.updateId === 'string' && input.payload.updateId.trim()) ||
      null;
    const scheduledFor =
      typeof input.scheduledFor === 'string' && input.scheduledFor.trim() && !Number.isNaN(Date.parse(input.scheduledFor))
        ? new Date(input.scheduledFor).toISOString()
        : null;
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
    const ctxRequestId = 'requestId' in ctx && typeof ctx.requestId === 'string' && ctx.requestId.trim() ? ctx.requestId.trim() : null;
    const enrichedPayload: Record<string, unknown> =
      ctxRequestId && !input.payload?.correlationRequestId
        ? { ...(input.payload || {}), correlationRequestId: ctxRequestId }
        : { ...(input.payload || {}) };
    const id = `cmsg_${crypto.randomUUID().slice(0, 12)}`;
    const initialStatus: OutboxMessageStatus = policy.allowed ? 'PENDING' : 'SUPPRESSED';

    const info = db
      .prepare(
        `INSERT INTO comm_outbox_messages (
           id, organization_id, customer_id, campaign_id, scheduled_for, priority,
           channel, provider_name, message_category,
           recipient_address, template_id, subject, body_text, payload_json,
           idempotency_key, status, attempt_count, max_attempts, error_code, error_message,
           created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(organization_id, idempotency_key) DO NOTHING`
      )
      .run(
        id,
        ctx.organizationId,
        input.customerId ?? null,
        campaignId,
        scheduledFor,
        priority,
        input.channel,
        providerName,
        category,
        input.recipientAddress.trim(),
        input.templateId ?? null,
        input.subject ?? null,
        input.bodyText,
        JSON.stringify(enrichedPayload),
        idempotencyKey,
        initialStatus,
        maxAttempts,
        policy.allowed ? null : policy.reasonCode || 'POLICY_SUPPRESSED',
        policy.allowed ? null : policy.reason || 'Suppressed by policy',
        actor,
        now,
        now
      );

    if (info.changes === 0) {
      const existing = db
        .prepare(`SELECT * FROM comm_outbox_messages WHERE organization_id = ? AND idempotency_key = ?`)
        .get(ctx.organizationId, idempotencyKey) as any;
      if (!existing) {
        throw new Error('SQLite outbox insert conflicted on idempotency key but existing row was not found.');
      }
      return {
        message: mapOutboxRow(existing),
        deduplicated: true,
        suppressed: existing.status === 'SUPPRESSED',
      };
    }

    recordEventSqlite(db, {
      organizationId: ctx.organizationId,
      messageId: id,
      previousStatus: null,
      newStatus: initialStatus,
      eventSource: 'POLICY_ENGINE',
      detail: policy.allowed ? 'Enqueued to durable outbox' : policy.reason || 'Suppressed by communication policy',
    });

    // Log non-PII communication event in Customer 360 timeline when linked to a customer
    if (input.customerId) {
      try {
        db.prepare(
          `INSERT INTO customer_activities (
             id, organization_id, customer_id, activity_type, summary, notes, occurred_at, created_by, created_at
           ) VALUES (?, ?, ?, 'COMMUNICATION_OUTBOX', ?, ?, ?, ?, ?)`
        ).run(
          `act_${crypto.randomUUID().slice(0, 12)}`,
          ctx.organizationId,
          input.customerId,
          `${input.channel} message ${initialStatus === 'SUPPRESSED' ? 'suppressed' : 'queued'} (${category})`,
          initialStatus === 'SUPPRESSED' ? policy.reason || 'Suppressed' : `Outbox ID ${id}`,
          now,
          actor,
          now
        );
      } catch {}
    }

    const row = db.prepare(`SELECT * FROM comm_outbox_messages WHERE id = ?`).get(id);
    return {
      message: mapOutboxRow(row),
      deduplicated: false,
      suppressed: initialStatus === 'SUPPRESSED',
    };
  },

  async pauseCampaignOutbox(ctx: ScopeContext, campaignId: string): Promise<{ pausedCount: number }> {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      const pausedCount = await runScopedWrite(ctx, async db => {
        const res = await db.query(
          `UPDATE comm_outbox_messages
           SET status = 'PAUSED', updated_at = $1::timestamptz
           WHERE organization_id = $2::uuid
             AND status IN ('PENDING', 'RETRY_WAIT')
             AND (campaign_id = $3 OR (campaign_id IS NULL AND payload_json::text LIKE $4))`,
          [now, ctx.organizationId, campaignId, `%${campaignId}%`]
        );
        return res.rowCount || 0;
      });
      return { pausedCount };
    }
    const info = getDb()
      .prepare(
        `UPDATE comm_outbox_messages
         SET status = 'PAUSED', updated_at = ?
         WHERE organization_id = ?
           AND status IN ('PENDING', 'RETRY_WAIT')
           AND (campaign_id = ? OR (campaign_id IS NULL AND payload_json LIKE ?))`
      )
      .run(now, ctx.organizationId, campaignId, `%${campaignId}%`);
    return { pausedCount: info.changes };
  },

  async resumeCampaignOutbox(ctx: ScopeContext, campaignId: string): Promise<{ resumedCount: number }> {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      const resumedCount = await runScopedWrite(ctx, async db => {
        const res = await db.query(
          `UPDATE comm_outbox_messages
           SET status = 'PENDING', updated_at = $1::timestamptz
           WHERE organization_id = $2::uuid
             AND status = 'PAUSED'
             AND (campaign_id = $3 OR (campaign_id IS NULL AND payload_json::text LIKE $4))`,
          [now, ctx.organizationId, campaignId, `%${campaignId}%`]
        );
        return res.rowCount || 0;
      });
      if (resumedCount > 0) {
        import('../../workers/commWorker.ts').then(m => m.triggerInProcessCommWorkerDrain()).catch(() => {});
      }
      return { resumedCount };
    }
    const info = getDb()
      .prepare(
        `UPDATE comm_outbox_messages
         SET status = 'PENDING', updated_at = ?
         WHERE organization_id = ?
           AND status = 'PAUSED'
           AND (campaign_id = ? OR (campaign_id IS NULL AND payload_json LIKE ?))`
      )
      .run(now, ctx.organizationId, campaignId, `%${campaignId}%`);
    if (info.changes > 0) {
      import('../../workers/commWorker.ts').then(m => m.triggerInProcessCommWorkerDrain()).catch(() => {});
    }
    return { resumedCount: info.changes };
  },

  async cancelCampaignOutbox(ctx: ScopeContext, campaignId: string, reason = 'Campaign cancelled by staff'): Promise<{ cancelledCount: number }> {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      const cancelledCount = await runScopedWrite(ctx, async db => {
        const res = await db.query(
          `UPDATE comm_outbox_messages
           SET status = 'CANCELLED', next_retry_at = NULL, error_code = 'CAMPAIGN_CANCELLED', error_message = $1, updated_at = $2::timestamptz
           WHERE organization_id = $3::uuid
             AND status IN ('PENDING', 'RETRY_WAIT', 'PAUSED')
             AND (campaign_id = $4 OR (campaign_id IS NULL AND payload_json::text LIKE $5))`,
          [reason, now, ctx.organizationId, campaignId, `%${campaignId}%`]
        );
        return res.rowCount || 0;
      });
      return { cancelledCount };
    }
    const info = getDb()
      .prepare(
        `UPDATE comm_outbox_messages
         SET status = 'CANCELLED', next_retry_at = NULL, error_code = 'CAMPAIGN_CANCELLED', error_message = ?, updated_at = ?
         WHERE organization_id = ?
           AND status IN ('PENDING', 'RETRY_WAIT', 'PAUSED')
           AND (campaign_id = ? OR (campaign_id IS NULL AND payload_json LIKE ?))`
      )
      .run(reason, now, ctx.organizationId, campaignId, `%${campaignId}%`);
    return { cancelledCount: info.changes };
  },

  /**
   * Executes delivery for a claimed PROCESSING message, updating state to SENT, RETRY_WAIT, or FAILED (dead-lettered).
   * Explicitly distinguishes SENT (provider accepted) from DELIVERED (webhook confirmation).
   */
  async dispatchClaimedMessage(
    msg: OutboxMessageRecord,
    opts?: {
      simulateFailure?: 'RETRYABLE' | 'NON_RETRYABLE' | 'UNCERTAIN' | null;
      fetchImpl?: typeof fetch;
      forceLiveEvaluation?: boolean;
      messagingSendImpl?: (message: any) => Promise<string>;
    }
  ): Promise<{ finalStatus: OutboxMessageStatus; providerMessageId: string | null }> {
    const now = new Date().toISOString();
    const nextAttempt = msg.attemptCount + 1;

    // H4-A: Live dispatch-time consent, opt-out & suppression revalidation right before external transmission
    if (msg.customerId && !msg.payload?.isTestCampaign && !opts?.simulateFailure) {
      const sysCtx: ScopeContext = {
        organizationId: msg.organizationId,
        userId: 'system_dispatch_guard',
        membershipId: 'system_dispatch_guard',
        membershipVersion: 1,
        // Worker-generated transaction IDs are database-local UUIDs. Keep the
        // outbox message ID as the correlation/idempotency identity; it is not
        // valid tenant transaction context and must never be used as requestId.
        requestId: crypto.randomUUID(),
        roleKeys: ['SYSTEM'],
        permissions: ['org:read'],
        source: 'system',
      };
      const livePolicy = await evaluateDeterministicSendPolicy(sysCtx, {
        organizationId: msg.organizationId,
        customerId: msg.customerId,
        channel: msg.channel,
        providerName: msg.providerName,
        recipientAddress: msg.recipientAddress,
        messageCategory: msg.messageCategory,
        templateId: msg.templateId,
        excludeMessageId: msg.id,
        isMandatory: Boolean(msg.payload?.mandatory),
      });
      if (!livePolicy.allowed) {
        await persistDispatchSuppression(
          msg,
          livePolicy.reasonCode || 'DISPATCH_CONSENT_WITHDRAWN',
          livePolicy.reason || 'Suppressed at dispatch time due to updated customer consent or suppression policy.',
          now
        );
        return { finalStatus: 'SUPPRESSED', providerMessageId: null };
      }

      // For promotional/campaign external messaging, enforce explicit OPTED_IN at dispatch time (fail closed if missing)
      if (msg.messageCategory === 'CAMPAIGN' && msg.channel !== 'WEB_PUSH') {
        const chAliases =
          msg.channel === 'WHATSAPP'
            ? ['WHATSAPP', 'WHATSAPP_OFFICIAL']
            : msg.channel === 'SMS'
              ? ['SMS', 'SMS_DLT']
              : msg.channel === 'TELEGRAM'
                ? ['TELEGRAM', 'TELEGRAM_BOT']
                : ['EMAIL', 'EMAIL_SMTP'];
        let hasExplicitOptIn = false;
        if (isPostgresEnabled()) {
          hasExplicitOptIn = await withPostgresTransaction(
            { readOnly: true, tenantContext: { source: 'system', organizationId: msg.organizationId } },
            async db => {
              const r = await db.query<{ consent_status: string }>(
                `SELECT consent_status FROM customer_comm_consents
                 WHERE organization_id = $1::uuid AND customer_id = $2 AND UPPER(channel_type) = ANY($3::text[])
                 ORDER BY updated_at DESC LIMIT 1`,
                [msg.organizationId, msg.customerId, chAliases]
              );
              return String(r.rows[0]?.consent_status || '').toUpperCase() === 'OPTED_IN';
            }
          );
        } else {
          const ph = chAliases.map(() => '?').join(',');
          const r = getDb()
            .prepare(
              `SELECT consent_status FROM customer_comm_consents
               WHERE organization_id = ? AND customer_id = ? AND UPPER(channel_type) IN (${ph})
               ORDER BY updated_at DESC LIMIT 1`
            )
            .get(msg.organizationId, msg.customerId, ...chAliases) as { consent_status?: string } | undefined;
          hasExplicitOptIn = String(r?.consent_status || '').toUpperCase() === 'OPTED_IN';
        }
        if (!hasExplicitOptIn) {
          await persistDispatchSuppression(
            msg,
            'CONSENT_MISSING_OR_WITHDRAWN',
            `Blocked at dispatch time: explicit ${msg.channel} OPTED_IN consent is missing or withdrawn.`,
            now
          );
          return { finalStatus: 'SUPPRESSED', providerMessageId: null };
        }
      }
    }

    let accepted = false;
    let providerMessageId: string | null = null;
    let failureClass: 'RETRYABLE' | 'NON_RETRYABLE' | 'UNCERTAIN' = 'NON_RETRYABLE';
    let retryAfterSeconds: number | null = null;
    let errorCode: string | null = null;
    let errorMessage: string | null = null;

    let pushExpired = false;
    if (opts?.simulateFailure) {
      accepted = false;
      failureClass = opts.simulateFailure;
      errorCode =
        opts.simulateFailure === 'RETRYABLE'
          ? 'SIMULATED_TIMEOUT'
          : opts.simulateFailure === 'UNCERTAIN'
            ? 'SIMULATED_UNCERTAIN'
            : 'SIMULATED_REJECTED';
      errorMessage = `Simulated ${opts.simulateFailure} provider error.`;
    } else if (msg.channel === 'WEB_PUSH') {
      let telemetryToken: string | null = null;
      try {
        telemetryToken = issuePushTelemetryToken({
          organizationId: msg.organizationId,
          messageId: msg.id,
        });
      } catch {}

      const isFcmJob =
        msg.providerName === 'firebase_fcm' ||
        msg.payload?.pushProvider === 'FCM' ||
        typeof msg.payload?.fcmTokenId === 'string' ||
        msg.recipientAddress.startsWith('fcm:');

      const resolvedTag =
        typeof msg.payload?.tag === 'string' && msg.payload.tag.trim()
          ? msg.payload.tag.trim()
          : typeof msg.payload?.updateId === 'string'
            ? `upd:${msg.payload.updateId}`
            : typeof msg.payload?.notificationId === 'string'
              ? `notif:${msg.payload.notificationId}`
              : `msg:${msg.id}`;
      const resolvedRequireInteraction = Boolean(
        msg.payload?.requireInteraction ||
          msg.payload?.priority === 'CRITICAL' ||
          msg.payload?.priority === 'URGENT'
      );
      const resolvedTimestamp =
        typeof msg.payload?.timestamp === 'number' && Number.isFinite(msg.payload.timestamp)
          ? msg.payload.timestamp
          : Date.parse(msg.createdAt) || Date.now();
      const resolvedImage = sanitizePublicNotificationImageUrl(
        typeof msg.payload?.image === 'string'
          ? msg.payload.image
          : typeof msg.payload?.imageUrl === 'string'
            ? msg.payload.imageUrl
            : null
      );
      const isCustomerPush =
        msg.payload?.audienceType === 'CUSTOMER' ||
        (Boolean(msg.customerId) && msg.messageCategory !== 'STAFF_NOTIFICATION');
      const rawDeepLink = typeof msg.payload?.deepLink === 'string' ? msg.payload.deepLink : null;
      const smartEventDecision = classifySmartNotificationPriority(
        typeof msg.payload?.category === 'string' ? msg.payload.category : 'UPDATE',
        msg.payload
      );
      const resolvedSection =
        (typeof msg.payload?.section === 'string' && msg.payload.section.trim()
          ? extractSafeRelationshipSection(`#${msg.payload.section.trim()}`) || extractSafeRelationshipSection(rawDeepLink)
          : extractSafeRelationshipSection(rawDeepLink)) ||
        (isCustomerPush ? smartEventDecision.defaultSection : null);
      const resolvedUpdateId =
        (typeof msg.payload?.updateId === 'string' && msg.payload.updateId.trim() ? msg.payload.updateId.trim() : null) ||
        extractSafeUpdateId(rawDeepLink);
      // Zero-token-leak & destination-validated deep linking:
      // - For Customer Relationship Space notifications: ALWAYS route through the signed opaque
      //   `/api/public/push-open?t=...` launcher (preserving `updateId` and `section` such as
      //   `projects`, `bookings`, `documents`, `updates`, `activity`) unless `rawDeepLink` is
      //   already a validated tenant-scoped customer app path (`/s/:orgSlug...` or `/portal/:orgSlug...`).
      //   This guarantees customer notifications NEVER land on `/`, `/health`, Render backend URLs,
      //   internal `/workspaces/*` CRM routes, or leak raw `/r/<token>` URLs.
      // - For Staff notifications: validate strictly to `/workspaces/:orgId/...` routes.
      let resolvedPushUrl: string | null = null;
      if (isCustomerPush && msg.customerId) {
        const validatedCustomerDirect = validateNotificationDestination({
          rawUrl: rawDeepLink,
          audience: 'CUSTOMER',
          allowRawRelationshipToken: false,
        });
        const isAlreadyApprovedDirectSpaceRoute =
          validatedCustomerDirect.valid &&
          (validatedCustomerDirect.safePath.startsWith('/s/') ||
            validatedCustomerDirect.safePath.startsWith('/portal/') ||
            validatedCustomerDirect.safePath.startsWith('/api/public/push-open?'));
        if (isAlreadyApprovedDirectSpaceRoute) {
          resolvedPushUrl = validatedCustomerDirect.safePath;
        } else {
          try {
            resolvedPushUrl = buildSignedCustomerPushLaunchPath({
              organizationId: msg.organizationId,
              customerId: msg.customerId,
              updateId: resolvedUpdateId,
              notificationId: typeof msg.payload?.notificationId === 'string' ? msg.payload.notificationId : null,
              section: resolvedSection,
            });
          } catch {
            resolvedPushUrl = '/';
          }
        }
      } else if (!isCustomerPush) {
        resolvedPushUrl = validateNotificationDestination({
          rawUrl: rawDeepLink,
          audience: 'STAFF',
          organizationId: msg.organizationId,
        }).safePath;
      } else {
        resolvedPushUrl = validateNotificationDestination({
          rawUrl: rawDeepLink,
          audience: 'CUSTOMER',
          allowRawRelationshipToken: false,
        }).safePath;
      }
      const resolvedActionTitle = isCustomerPush
        ? (typeof msg.payload?.actionLabel === 'string' && msg.payload.actionLabel.trim()
            ? msg.payload.actionLabel.trim().slice(0, 32)
            : 'Open Space')
        : 'View';
      let resolvedIcon = typeof msg.payload?.icon === 'string' && msg.payload.icon.trim() ? msg.payload.icon : null;
      let resolvedBadge = typeof msg.payload?.badge === 'string' && msg.payload.badge.trim() ? msg.payload.badge : null;
      let resolvedCompanyName =
        typeof msg.payload?.companyName === 'string' && msg.payload.companyName.trim()
          ? msg.payload.companyName.trim()
          : null;

      if (isCustomerPush && (!resolvedIcon || !resolvedCompanyName)) {
        try {
          const { resolveTenantBrandingByOrgId } = await import('../branding/tenantBrandingService.ts');
          const tenantBranding = await resolveTenantBrandingByOrgId(msg.organizationId);
          if (tenantBranding) {
            if (!resolvedIcon && tenantBranding.notificationIconUrl) {
              resolvedIcon = tenantBranding.notificationIconUrl;
            }
            if (!resolvedBadge && tenantBranding.badgeUrl) {
              resolvedBadge = tenantBranding.badgeUrl;
            }
            if (!resolvedCompanyName && tenantBranding.displayName) {
              resolvedCompanyName = tenantBranding.displayName;
            }
          }
        } catch {
          // Best-effort branding lookup; never block delivery
        }
      }

      if (isFcmJob) {
        const fcmTokenId =
          (typeof msg.payload?.fcmTokenId === 'string' && msg.payload.fcmTokenId.trim()) ||
          msg.recipientAddress.replace(/^fcm:/, '').trim();
        const res = await fcmPushService.dispatchFcmPush({
          organizationId: msg.organizationId,
          fcmTokenId,
          customerId: msg.customerId || null,
          title: msg.subject || (resolvedCompanyName ? `${resolvedCompanyName} Update` : 'Notification'),
          body: msg.bodyText,
          companyName: resolvedCompanyName,
          url: resolvedPushUrl,
          tag: resolvedTag,
          icon: resolvedIcon,
          badge: resolvedBadge,
          image: resolvedImage,
          actionTitle: resolvedActionTitle,
          category: typeof msg.payload?.category === 'string' ? msg.payload.category : null,
          notificationId: typeof msg.payload?.notificationId === 'string' ? msg.payload.notificationId : null,
          requireInteraction: resolvedRequireInteraction,
          timestamp: resolvedTimestamp,
          telemetryToken,
          isMock:
            (process.env.NODE_ENV === 'test' && !opts?.messagingSendImpl && !opts?.forceLiveEvaluation) ||
            msg.providerName.includes('mock'),
          messagingSendImpl: opts?.messagingSendImpl,
        });
        accepted = res.accepted;
        pushExpired = Boolean(res.invalidToken || res.pushDeliveryStatus === 'EXPIRED');
        providerMessageId = res.providerMessageId;
        failureClass = res.failureClass || 'NON_RETRYABLE';
        retryAfterSeconds = res.retryAfterSeconds ?? null;
        errorCode = res.errorCode || null;
        errorMessage = res.errorMessage || null;
      } else {
        const res = await webPushService.dispatchWebPush({
          organizationId: msg.organizationId,
          endpoint: msg.recipientAddress,
          p256dh: typeof msg.payload?.p256dh === 'string' ? msg.payload.p256dh : null,
          authSecret: typeof msg.payload?.authSecret === 'string' ? msg.payload.authSecret : null,
          subscriptionId: typeof msg.payload?.subscriptionId === 'string' ? msg.payload.subscriptionId : null,
          customerId: msg.customerId || null,
          userId: typeof msg.payload?.userId === 'string' ? msg.payload.userId : null,
          audienceType:
            msg.payload?.audienceType === 'CUSTOMER' || msg.payload?.audienceType === 'STAFF'
              ? msg.payload.audienceType
              : msg.messageCategory === 'STAFF_NOTIFICATION'
                ? 'STAFF'
                : msg.customerId
                  ? 'CUSTOMER'
                  : null,
          subject: process.env.VAPID_SUBJECT || 'mailto:notifications@viyaan.ai',
          title: msg.subject || (resolvedCompanyName ? `${resolvedCompanyName} Update` : 'Notification'),
          body: msg.bodyText,
          url: resolvedPushUrl,
          tag: resolvedTag,
          icon: resolvedIcon,
          badge: resolvedBadge,
          image: resolvedImage,
          actionTitle: resolvedActionTitle,
          category: typeof msg.payload?.category === 'string' ? msg.payload.category : null,
          playSound: Boolean(msg.payload?.playSound),
          requireInteraction: resolvedRequireInteraction,
          timestamp: resolvedTimestamp,
          urgency: 'high',
          telemetryToken,
          isMock: (process.env.NODE_ENV === 'test' && !opts?.fetchImpl) || msg.providerName.includes('mock'),
          fetchImpl: opts?.fetchImpl,
        });
        accepted = res.accepted;
        pushExpired = Boolean(res.invalidSubscription || res.pushDeliveryStatus === 'EXPIRED');
        providerMessageId = res.providerMessageId;
        failureClass = res.failureClass || 'NON_RETRYABLE';
        retryAfterSeconds = res.retryAfterSeconds ?? null;
        errorCode = res.errorCode || null;
        errorMessage = res.errorMessage || null;
      }
    } else if (msg.channel === 'EMAIL') {
      const cfg = await loadTenantProviderConfig(msg.organizationId, 'EMAIL');
      const allowImplicitTestMock =
        !cfg && !opts?.forceLiveEvaluation && (process.env.NODE_ENV === 'test' || msg.providerName === 'mock_email');

      if (!cfg && !allowImplicitTestMock) {
        // Fail closed: never silently fall back to global SMTP credentials when a tenant has no enabled email config.
        accepted = false;
        providerMessageId = null;
        failureClass = 'NON_RETRYABLE';
        errorCode = 'EMAIL_PROVIDER_NOT_CONFIGURED';
        errorMessage =
          'No enabled email provider is configured for this organization. Configure Resend, Brevo, SendGrid, Amazon SES, SMTP, or Custom Relay in Integration Center.';
      } else {
        const runtimeCfg: DecryptedProviderRuntimeConfig = cfg || {
          id: 'default_mock_email',
          organizationId: msg.organizationId,
          channelType: 'EMAIL_SMTP',
          providerName: 'mock_email',
          displayLabel: 'Mock Email Provider',
          isEnabled: true,
          isMock: true,
          senderIdentifier: 'noreply@viyaan.ai',
          senderVerified: true,
          businessAccountId: null,
          apiVersion: null,
          endpointUrl: null,
          rateLimitPerMinute: 60,
          secretValue: null,
          webhookSecret: null,
          metadata: {},
        };

        // H4-B: Concurrency-safe durable DB-backed provider rate limiting
        if (cfg && runtimeCfg.rateLimitPerMinute > 0) {
          const rateCheck = await checkDurableProviderRateLimit(
            msg.organizationId,
            'EMAIL',
            msg.id,
            runtimeCfg.rateLimitPerMinute
          );
          if (!rateCheck.allowed) {
            await persistRateLimitDeferral(msg, rateCheck.retryAfterSeconds, runtimeCfg.rateLimitPerMinute, now);
            return { finalStatus: 'RETRY_WAIT', providerMessageId: null };
          }
        }

        try {
          const adapter = resolveProviderForDispatch(runtimeCfg, Boolean(opts?.fetchImpl));
          const submitRes = await adapter.submitMessage({
            executionId: msg.id,
            executionItemId: msg.id,
            idempotencyKey: msg.idempotencyKey,
            recipientAddress: msg.recipientAddress,
            subject: msg.subject,
            bodyText: msg.bodyText,
            htmlBody:
              typeof msg.payload?.htmlBody === 'string'
                ? msg.payload.htmlBody
                : typeof msg.payload?.html === 'string'
                  ? msg.payload.html
                  : null,
            providerTemplateName: msg.templateId,
            isMarketing: msg.messageCategory === 'CAMPAIGN',
            emailCategory: msg.messageCategory === 'CAMPAIGN' ? 'MARKETING' : 'OPERATIONAL',
            config: runtimeCfg,
            fetchImpl: opts?.fetchImpl,
          });
          accepted = submitRes.outcome === 'ACCEPTED';
          providerMessageId = submitRes.providerMessageId || null;
          if (submitRes.outcome === 'UNCERTAIN' || submitRes.failureClass === 'UNCERTAIN') {
            failureClass = 'UNCERTAIN';
            errorCode = submitRes.errorCode || 'PROVIDER_DELIVERY_UNCERTAIN';
            errorMessage =
              submitRes.errorMessage ||
              'Email provider outcome is uncertain after transmission; marked for manual reconciliation to prevent duplicate sends.';
          } else {
            failureClass = submitRes.failureClass === 'RETRYABLE' ? 'RETRYABLE' : 'NON_RETRYABLE';
            errorCode = submitRes.errorCode || null;
            errorMessage = submitRes.errorMessage || null;
          }
        } catch (err: any) {
          accepted = false;
          providerMessageId = null;
          failureClass = 'NON_RETRYABLE';
          errorCode = err instanceof TenantDomainError ? err.code : 'EMAIL_DISPATCH_ERROR';
          errorMessage = err instanceof Error ? err.message : 'Email provider dispatch failed.';
        }
      }
    } else {
      // WHATSAPP (Meta Cloud API or OpenWA Gateway), SMS, TELEGRAM via existing providerRegistry adapters
      const preferredProvider =
        msg.providerName === 'openwa_gateway' || msg.providerName === 'meta_whatsapp'
          ? (msg.providerName as ProviderName)
          : null;
      const cfg = await loadTenantProviderConfig(msg.organizationId, msg.channel, preferredProvider);
      if (preferredProvider === 'openwa_gateway' && !cfg && !opts?.fetchImpl) {
        accepted = false;
        providerMessageId = null;
        failureClass = 'NON_RETRYABLE';
        errorCode = 'OPENWA_NOT_CONFIGURED';
        errorMessage = 'OpenWA Gateway is not enabled or configured for this organization. Refusing silent provider fallback.';
      } else {
        const providerKey = (
          preferredProvider === 'openwa_gateway'
            ? 'openwa_gateway'
            : preferredProvider === 'meta_whatsapp' && !cfg && process.env.NODE_ENV === 'test' && !opts?.fetchImpl
              ? 'mock_whatsapp'
              : (preferredProvider || cfg?.providerName || msg.providerName || defaultProviderForChannel(msg.channel, process.env.NODE_ENV === 'test'))
        ) as ProviderName;
        const adapter = getProviderAdapter(providerKey);
        const isOpenWA = providerKey === 'openwa_gateway';
        const runtimeCfg: DecryptedProviderRuntimeConfig = cfg || {
          id: `default_${providerKey}`,
          organizationId: msg.organizationId,
          channelType: isOpenWA ? 'WHATSAPP_OPENWA' : channelToExecutionChannel(msg.channel)!,
          providerName: providerKey,
          displayLabel: providerKey,
          isEnabled: true,
          isMock: providerKey.startsWith('mock_') || (!isOpenWA && process.env.NODE_ENV === 'test'),
          senderIdentifier: isOpenWA ? '' : 'viyaan-sender',
          senderVerified: true,
          businessAccountId: null,
          apiVersion: 'v20.0',
          endpointUrl: null,
          rateLimitPerMinute: isOpenWA ? 20 : 60,
          secretValue: null,
          webhookSecret: null,
          metadata: {},
        };

        // H4-B: Concurrency-safe durable DB-backed provider rate limiting (isolated bucket for OpenWA)
        const effectiveRateLimit = isOpenWA
          ? Math.max(1, Math.min(runtimeCfg.rateLimitPerMinute || 20, 60))
          : runtimeCfg.rateLimitPerMinute;
        const rateChannelKey = (isOpenWA ? 'WHATSAPP:openwa_gateway' : msg.channel) as UniversalCommChannel;
        if (cfg && effectiveRateLimit > 0) {
          const rateCheck = await checkDurableProviderRateLimit(
            msg.organizationId,
            rateChannelKey,
            msg.id,
            effectiveRateLimit
          );
          if (!rateCheck.allowed) {
            await persistRateLimitDeferral(msg, rateCheck.retryAfterSeconds, effectiveRateLimit, now);
            return { finalStatus: 'RETRY_WAIT', providerMessageId: null };
          }
        }

        const submitRes = await adapter.submitMessage({
          executionId: msg.id,
          executionItemId: msg.id,
          idempotencyKey: msg.idempotencyKey,
          recipientAddress: msg.recipientAddress,
          subject: msg.subject,
          bodyText: msg.bodyText,
          providerTemplateName: msg.templateId,
          isMarketing: msg.messageCategory === 'CAMPAIGN',
          config: runtimeCfg,
          fetchImpl: opts?.fetchImpl,
        });
        accepted = submitRes.outcome === 'ACCEPTED';
        providerMessageId = submitRes.providerMessageId || null;
        if (submitRes.outcome === 'UNCERTAIN' || submitRes.failureClass === 'UNCERTAIN') {
          failureClass = 'UNCERTAIN';
          errorCode = submitRes.errorCode || 'PROVIDER_DELIVERY_UNCERTAIN';
          errorMessage =
            submitRes.errorMessage ||
            'Provider outcome is uncertain after transmission; marked for manual reconciliation to prevent duplicate sends.';
        } else {
          failureClass = submitRes.failureClass === 'RETRYABLE' ? 'RETRYABLE' : 'NON_RETRYABLE';
          errorCode = submitRes.errorCode || null;
          errorMessage = submitRes.errorMessage || null;
        }
        // Safely pause linked OpenWA campaign batch on disconnection or circuit-breaker open (never switch providers!)
        if (isOpenWA && (errorCode === 'OPENWA_SESSION_DISCONNECTED' || errorCode === 'OPENWA_CIRCUIT_OPEN')) {
          const linkedBatchId = typeof msg.payload?.distributionBatchId === 'string' ? msg.payload.distributionBatchId : null;
          try {
            if (linkedBatchId) {
              if (isPostgresEnabled()) {
                await withPostgresTransaction(
                  { tenantContext: { source: 'system', organizationId: msg.organizationId } },
                  async db => {
                    await db.query(
                      `UPDATE comm_distribution_batches SET status = 'PAUSED', paused_at = $1::timestamptz, updated_at = $1::timestamptz
                       WHERE organization_id = $2::uuid AND id = $3 AND channel = 'WHATSAPP_OPENWA' AND status IN ('READY', 'IN_PROGRESS')`,
                      [now, msg.organizationId, linkedBatchId]
                    );
                  }
                );
              } else {
                getDb()
                  .prepare(
                    `UPDATE comm_distribution_batches SET status = 'PAUSED', paused_at = ?, updated_at = ?
                     WHERE organization_id = ? AND id = ? AND channel = 'WHATSAPP_OPENWA' AND status IN ('READY', 'IN_PROGRESS')`
                  )
                  .run(now, now, msg.organizationId, linkedBatchId);
              }
            }
          } catch {}
        }
      }
    }

    if (isPostgresEnabled()) {
      if (accepted) {
        await withPostgresTransaction(
          { tenantContext: { source: 'system', organizationId: msg.organizationId } },
          async db => {
            await db.query(
              `UPDATE comm_outbox_messages
               SET status = 'SENT', attempt_count = $1, provider_message_id = $2, sent_at = $3::timestamptz,
                   lease_owner = NULL, lease_expires_at = NULL, error_class = NULL, error_code = NULL, error_message = NULL, updated_at = $3::timestamptz
               WHERE id = $4 AND organization_id = $5::uuid`,
              [nextAttempt, providerMessageId, now, msg.id, msg.organizationId]
            );
            const acceptedMeta =
              msg.channel === 'WEB_PUSH'
                ? JSON.stringify({ telemetryEvent: 'PUSH_PROVIDER_ACCEPTED', providerMessageId })
                : '{}';
            await db.query(
              `INSERT INTO comm_outbox_events (id, organization_id, message_id, previous_status, new_status, event_source, detail, metadata_json, created_at)
               VALUES ($1, $2::uuid, $3, 'PROCESSING', 'SENT', 'WORKER_DISPATCH', $4, $5::jsonb, $6::timestamptz)`,
              [
                `coev_${crypto.randomUUID().slice(0, 12)}`,
                msg.organizationId,
                msg.id,
                msg.channel === 'WEB_PUSH'
                  ? `Push provider accepted request (providerMessageId=${providerMessageId || 'n/a'}). Actual display awaits service worker delivery.`
                  : `Provider accepted submission (providerMessageId=${providerMessageId || 'n/a'}). Awaiting delivery receipt.`,
                acceptedMeta,
                now,
              ]
            );

            const delStatus = msg.channel === 'WEB_PUSH' ? 'ACCEPTED_BY_PUSH_SERVICE' : 'SENT';
            const linkedUpdateId =
              typeof msg.payload?.updateId === 'string' && msg.payload.updateId.trim()
                ? msg.payload.updateId.trim()
                : null;
            if (linkedUpdateId && msg.customerId) {
              await db.query(
                `UPDATE business_update_deliveries
                 SET delivery_status = $1, provider_message_id = COALESCE($2, provider_message_id), error_message = NULL, updated_at = $3::timestamptz
                 WHERE organization_id = $4::uuid
                   AND (
                     outbox_message_id = $5
                     OR (update_id = $6 AND customer_id = $7 AND channel = $8)
                   )`,
                [delStatus, providerMessageId, now, msg.organizationId, msg.id, linkedUpdateId, msg.customerId, msg.channel]
              );
            } else {
              await db.query(
                `UPDATE business_update_deliveries
                 SET delivery_status = $1, provider_message_id = COALESCE($2, provider_message_id), error_message = NULL, updated_at = $3::timestamptz
                 WHERE organization_id = $4::uuid AND outbox_message_id = $5`,
                [delStatus, providerMessageId, now, msg.organizationId, msg.id]
              );
            }
            await db.query(
              `UPDATE comm_distribution_items
               SET status = 'PROVIDER_ACCEPTED', provider_message_id = COALESCE($1, provider_message_id), error_message = NULL, updated_at = $2::timestamptz
               WHERE organization_id = $3::uuid AND outbox_message_id = $4`,
              [providerMessageId, now, msg.organizationId, msg.id]
            );
            if (msg.customerId) {
              await db.query(
                `UPDATE customer_relationship_spaces SET last_shared_at = $1::timestamptz, updated_at = $1::timestamptz
                 WHERE organization_id = $2::uuid AND customer_id = $3`,
                [now, msg.organizationId, msg.customerId]
              );
              const label =
                msg.channel === 'WEB_PUSH'
                  ? 'Browser notification accepted by push service'
                  : msg.channel === 'WHATSAPP'
                    ? 'WhatsApp message accepted by provider'
                    : `${msg.channel} message accepted by provider`;
              await db.query(
                `INSERT INTO customer_activities (
                   id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
                 ) VALUES ($1, $2::uuid, $3, $4, $5, $6::jsonb, 'COMM_WORKER', $7, NULL, $8::timestamptz, $8::timestamptz)
                 ON CONFLICT (organization_id, dedupe_key) DO NOTHING`,
                [
                  `act_${crypto.randomUUID().slice(0, 12)}`,
                  msg.organizationId,
                  msg.customerId,
                  msg.channel === 'WEB_PUSH' ? 'NOTIFICATION_ACCEPTED' : 'COMM_SENT',
                  label,
                  JSON.stringify({ outboxMessageId: msg.id, channel: msg.channel, providerMessageId, subject: msg.subject }),
                  `outbox_sent:${msg.id}`,
                  now,
                ]
              );
            }
          }
        );
        return { finalStatus: 'SENT', providerMessageId };
      }

      const canRetry = failureClass === 'RETRYABLE' && nextAttempt < msg.maxAttempts;
      const finalStatus: OutboxMessageStatus = canRetry ? 'RETRY_WAIT' : 'FAILED';
      const retryDelayMs = canRetry ? computeRetryDelayMs(nextAttempt, retryAfterSeconds) : 0;
      const nextRetryAt = canRetry ? new Date(Date.now() + retryDelayMs).toISOString() : null;
      const deadLetteredAt = !canRetry ? now : null;

      await withPostgresTransaction(
        { tenantContext: { source: 'system', organizationId: msg.organizationId } },
        async db => {
          await db.query(
            `UPDATE comm_outbox_messages
             SET status = $1, attempt_count = $2, next_retry_at = $3::timestamptz, lease_owner = NULL, lease_expires_at = NULL,
                 error_class = $4, error_code = $5, error_message = $6, dead_lettered_at = $7::timestamptz, updated_at = $8::timestamptz
             WHERE id = $9 AND organization_id = $10::uuid`,
            [
              finalStatus,
              nextAttempt,
              nextRetryAt,
              failureClass,
              errorCode,
              errorMessage,
              deadLetteredAt,
              now,
              msg.id,
              msg.organizationId,
            ]
          );
          const rejectedMeta =
            msg.channel === 'WEB_PUSH'
              ? JSON.stringify({
                  telemetryEvent: 'PUSH_PROVIDER_REJECTED',
                  errorCode,
                  expired: pushExpired,
                  ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
                })
              : '{}';
          await db.query(
            `INSERT INTO comm_outbox_events (id, organization_id, message_id, previous_status, new_status, event_source, detail, metadata_json, created_at)
             VALUES ($1, $2::uuid, $3, 'PROCESSING', $4, 'WORKER_DISPATCH', $5, $6::jsonb, $7::timestamptz)`,
            [
              `coev_${crypto.randomUUID().slice(0, 12)}`,
              msg.organizationId,
              msg.id,
              finalStatus,
              canRetry
                ? `Retryable failure (${errorCode}${retryAfterSeconds ? `, Retry-After=${retryAfterSeconds}s` : ''}); scheduled retry #${nextAttempt} at ${nextRetryAt}`
                : `Dead-lettered after ${nextAttempt} attempt(s): ${errorMessage}`,
              rejectedMeta,
              now,
            ]
          );
          let delStatus = pushExpired ? 'EXPIRED' : finalStatus === 'RETRY_WAIT' ? 'QUEUED' : 'FAILED';
          const linkedUpdateIdFail =
            typeof msg.payload?.updateId === 'string' && msg.payload.updateId.trim()
              ? msg.payload.updateId.trim()
              : null;
          let siblingSucceededOrPending = { succeeded: 0, pending: 0 };
          if (msg.channel === 'WEB_PUSH' && linkedUpdateIdFail && msg.customerId) {
            const sibRes = await db.query<{ succeeded: string; pending: string }>(
              `SELECT
                 COALESCE(SUM(CASE WHEN status IN ('SENT', 'DELIVERED') THEN 1 ELSE 0 END), 0)::text AS succeeded,
                 COALESCE(SUM(CASE WHEN status IN ('PENDING', 'PROCESSING', 'RETRY_WAIT') THEN 1 ELSE 0 END), 0)::text AS pending
               FROM comm_outbox_messages
               WHERE organization_id = $1::uuid AND customer_id = $2 AND channel = 'WEB_PUSH'
                 AND id <> $3 AND payload_json->>'updateId' = $4`,
              [msg.organizationId, msg.customerId, msg.id, linkedUpdateIdFail]
            );
            siblingSucceededOrPending = {
              succeeded: Number(sibRes.rows[0]?.succeeded || 0),
              pending: Number(sibRes.rows[0]?.pending || 0),
            };
          }
          if (siblingSucceededOrPending.succeeded === 0) {
            if (siblingSucceededOrPending.pending > 0) {
              delStatus = 'QUEUED';
            }
            if (linkedUpdateIdFail && msg.customerId) {
              await db.query(
                `UPDATE business_update_deliveries
                 SET delivery_status = $1, error_message = $2, updated_at = $3::timestamptz
                 WHERE organization_id = $4::uuid
                   AND (
                     outbox_message_id = $5
                     OR (update_id = $6 AND customer_id = $7 AND channel = $8)
                   )
                   AND delivery_status NOT IN ('ACCEPTED_BY_PUSH_SERVICE', 'SENT', 'DELIVERED')`,
                [
                  delStatus,
                  siblingSucceededOrPending.pending > 0 ? null : (errorMessage || errorCode || 'Delivery failed'),
                  now,
                  msg.organizationId,
                  msg.id,
                  linkedUpdateIdFail,
                  msg.customerId,
                  msg.channel,
                ]
              );
            } else {
              await db.query(
                `UPDATE business_update_deliveries
                 SET delivery_status = $1, error_message = $2, updated_at = $3::timestamptz
                 WHERE organization_id = $4::uuid AND outbox_message_id = $5
                   AND delivery_status NOT IN ('ACCEPTED_BY_PUSH_SERVICE', 'SENT', 'DELIVERED')`,
                [delStatus, errorMessage || errorCode || 'Delivery failed', now, msg.organizationId, msg.id]
              );
            }
          }
          await db.query(
            `UPDATE comm_distribution_items
             SET status = $1, error_message = $2, updated_at = $3::timestamptz
             WHERE organization_id = $4::uuid AND outbox_message_id = $5`,
            [finalStatus === 'RETRY_WAIT' ? 'QUEUED' : 'FAILED', errorMessage || errorCode || 'Delivery failed', now, msg.organizationId, msg.id]
          );
          if (!canRetry && msg.customerId) {
            await db.query(
              `INSERT INTO customer_activities (
                 id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
               ) VALUES ($1, $2::uuid, $3, 'NOTIFICATION_FAILED', $4, $5::jsonb, 'COMM_WORKER', $6, NULL, $7::timestamptz, $7::timestamptz)
               ON CONFLICT (organization_id, dedupe_key) DO NOTHING`,
              [
                `act_${crypto.randomUUID().slice(0, 12)}`,
                msg.organizationId,
                msg.customerId,
                pushExpired ? 'Browser push subscription expired and cleaned up' : `${msg.channel} delivery failed`,
                JSON.stringify({ outboxMessageId: msg.id, channel: msg.channel, errorCode, errorMessage }),
                `outbox_fail:${msg.id}`,
                now,
              ]
            );
          }
        }
      );
      if (finalStatus === 'FAILED' && msg.channel === 'WEB_PUSH' && msg.customerId) {
        try {
          await this.evaluateAndEnqueueSmartFallback(msg);
        } catch {}
      }
      return { finalStatus, providerMessageId: null };
    }

    const db = getDb();

    if (accepted) {
      db.transaction(() => {
        db.prepare(
          `UPDATE comm_outbox_messages
           SET status = 'SENT', attempt_count = ?, provider_message_id = ?, sent_at = ?,
               lease_owner = NULL, lease_expires_at = NULL, error_class = NULL, error_code = NULL, error_message = NULL, updated_at = ?
           WHERE id = ? AND organization_id = ?`
        ).run(nextAttempt, providerMessageId, now, now, msg.id, msg.organizationId);

        recordEventSqlite(db, {
          organizationId: msg.organizationId,
          messageId: msg.id,
          previousStatus: 'PROCESSING',
          newStatus: 'SENT',
          eventSource: 'WORKER_DISPATCH',
          detail:
            msg.channel === 'WEB_PUSH'
              ? `Push provider accepted request (providerMessageId=${providerMessageId || 'n/a'}). Actual display awaits service worker delivery.`
              : `Provider accepted submission (providerMessageId=${providerMessageId || 'n/a'}). Awaiting delivery receipt.`,
          metadata: msg.channel === 'WEB_PUSH' ? { telemetryEvent: 'PUSH_PROVIDER_ACCEPTED', providerMessageId } : undefined,
        });

        // Synchronize linked business_update_deliveries & Customer 360 timeline without duplicating events
        try {
          const delStatus = msg.channel === 'WEB_PUSH' ? 'ACCEPTED_BY_PUSH_SERVICE' : 'SENT';
          const linkedUpdateId =
            typeof msg.payload?.updateId === 'string' && msg.payload.updateId.trim()
              ? msg.payload.updateId.trim()
              : null;
          if (linkedUpdateId && msg.customerId) {
            db.prepare(
              `UPDATE business_update_deliveries
               SET delivery_status = ?, provider_message_id = COALESCE(?, provider_message_id), error_message = NULL, updated_at = ?
               WHERE organization_id = ?
                 AND (
                   outbox_message_id = ?
                   OR (update_id = ? AND customer_id = ? AND channel = ?)
                 )`
            ).run(delStatus, providerMessageId, now, msg.organizationId, msg.id, linkedUpdateId, msg.customerId, msg.channel);
          } else {
            db.prepare(
              `UPDATE business_update_deliveries
               SET delivery_status = ?, provider_message_id = COALESCE(?, provider_message_id), error_message = NULL, updated_at = ?
               WHERE organization_id = ? AND outbox_message_id = ?`
            ).run(delStatus, providerMessageId, now, msg.organizationId, msg.id);
          }

          db.prepare(
            `UPDATE comm_distribution_items
             SET status = 'PROVIDER_ACCEPTED', provider_message_id = COALESCE(?, provider_message_id), error_message = NULL, updated_at = ?
             WHERE organization_id = ? AND outbox_message_id = ?`
          ).run(providerMessageId, now, msg.organizationId, msg.id);

          if (msg.customerId) {
            try {
              db.prepare(
                `UPDATE customer_relationship_spaces SET last_shared_at = ?, updated_at = ?
                 WHERE organization_id = ? AND customer_id = ?`
              ).run(now, now, msg.organizationId, msg.customerId);
            } catch {}
          }

          if (msg.customerId) {
            const label =
              msg.channel === 'WEB_PUSH'
                ? 'Browser notification accepted by push service'
                : msg.channel === 'WHATSAPP'
                  ? 'WhatsApp message accepted by provider'
                  : `${msg.channel} message accepted by provider`;
            db.prepare(
              `INSERT OR IGNORE INTO customer_activities (
                 id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, 'COMM_WORKER', ?, 'system', ?, ?)`
            ).run(
              `act_${crypto.randomUUID().slice(0, 12)}`,
              msg.organizationId,
              msg.customerId,
              msg.channel === 'WEB_PUSH' ? 'NOTIFICATION_ACCEPTED' : 'COMM_SENT',
              label,
              JSON.stringify({ outboxMessageId: msg.id, channel: msg.channel, providerMessageId, subject: msg.subject }),
              `outbox_sent:${msg.id}`,
              now,
              now
            );
          }
        } catch {}
      })();
      return { finalStatus: 'SENT', providerMessageId };
    }

    const canRetry = failureClass === 'RETRYABLE' && nextAttempt < msg.maxAttempts;
    const finalStatus: OutboxMessageStatus = canRetry ? 'RETRY_WAIT' : 'FAILED';
    const retryDelayMs = canRetry ? computeRetryDelayMs(nextAttempt, retryAfterSeconds) : 0;
    const nextRetryAt = canRetry ? new Date(Date.now() + retryDelayMs).toISOString() : null;
    const deadLetteredAt = !canRetry ? now : null;

    db.transaction(() => {
      db.prepare(
        `UPDATE comm_outbox_messages
         SET status = ?, attempt_count = ?, next_retry_at = ?, lease_owner = NULL, lease_expires_at = NULL,
             error_class = ?, error_code = ?, error_message = ?, dead_lettered_at = ?, updated_at = ?
         WHERE id = ? AND organization_id = ?`
      ).run(
        finalStatus,
        nextAttempt,
        nextRetryAt,
        failureClass,
        errorCode,
        errorMessage,
        deadLetteredAt,
        now,
        msg.id,
        msg.organizationId
      );
      recordEventSqlite(db, {
        organizationId: msg.organizationId,
        messageId: msg.id,
        previousStatus: 'PROCESSING',
        newStatus: finalStatus,
        eventSource: 'WORKER_DISPATCH',
        detail: canRetry
          ? `Retryable failure (${errorCode}${retryAfterSeconds ? `, Retry-After=${retryAfterSeconds}s` : ''}); scheduled retry #${nextAttempt} at ${nextRetryAt}`
          : `Dead-lettered after ${nextAttempt} attempt(s): ${errorMessage}`,
        metadata:
          msg.channel === 'WEB_PUSH'
            ? {
                telemetryEvent: 'PUSH_PROVIDER_REJECTED',
                errorCode,
                expired: pushExpired,
                ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
              }
            : undefined,
      });

      try {
        let delStatus = pushExpired ? 'EXPIRED' : finalStatus === 'RETRY_WAIT' ? 'QUEUED' : 'FAILED';
        const linkedUpdateIdFail =
          typeof msg.payload?.updateId === 'string' && msg.payload.updateId.trim()
            ? msg.payload.updateId.trim()
            : null;
        let siblingSucceeded = 0;
        let siblingPending = 0;
        if (msg.channel === 'WEB_PUSH' && linkedUpdateIdFail && msg.customerId) {
          const sibRow = db
            .prepare(
              `SELECT
                 COALESCE(SUM(CASE WHEN status IN ('SENT', 'DELIVERED') THEN 1 ELSE 0 END), 0) AS succeeded,
                 COALESCE(SUM(CASE WHEN status IN ('PENDING', 'PROCESSING', 'RETRY_WAIT') THEN 1 ELSE 0 END), 0) AS pending
               FROM comm_outbox_messages
               WHERE organization_id = ? AND customer_id = ? AND channel = 'WEB_PUSH'
                 AND id != ? AND payload_json LIKE ?`
            )
            .get(msg.organizationId, msg.customerId, msg.id, `%"updateId":"${linkedUpdateIdFail}"%`) as any;
          siblingSucceeded = Number(sibRow?.succeeded || 0);
          siblingPending = Number(sibRow?.pending || 0);
        }
        if (siblingSucceeded === 0) {
          if (siblingPending > 0) {
            delStatus = 'QUEUED';
          }
          if (linkedUpdateIdFail && msg.customerId) {
            db.prepare(
              `UPDATE business_update_deliveries
               SET delivery_status = ?, error_message = ?, updated_at = ?
               WHERE organization_id = ?
                 AND (
                   outbox_message_id = ?
                   OR (update_id = ? AND customer_id = ? AND channel = ?)
                 )
                 AND delivery_status NOT IN ('ACCEPTED_BY_PUSH_SERVICE', 'SENT', 'DELIVERED')`
            ).run(
              delStatus,
              siblingPending > 0 ? null : (errorMessage || errorCode || 'Delivery failed'),
              now,
              msg.organizationId,
              msg.id,
              linkedUpdateIdFail,
              msg.customerId,
              msg.channel
            );
          } else {
            db.prepare(
              `UPDATE business_update_deliveries
               SET delivery_status = ?, error_message = ?, updated_at = ?
               WHERE organization_id = ? AND outbox_message_id = ?
                 AND delivery_status NOT IN ('ACCEPTED_BY_PUSH_SERVICE', 'SENT', 'DELIVERED')`
            ).run(delStatus, errorMessage || errorCode || 'Delivery failed', now, msg.organizationId, msg.id);
          }
        }

        db.prepare(
          `UPDATE comm_distribution_items
           SET status = ?, error_message = ?, updated_at = ?
           WHERE organization_id = ? AND outbox_message_id = ?`
        ).run(finalStatus === 'RETRY_WAIT' ? 'QUEUED' : 'FAILED', errorMessage || errorCode || 'Delivery failed', now, msg.organizationId, msg.id);

        if (!canRetry && msg.customerId) {
          db.prepare(
            `INSERT OR IGNORE INTO customer_activities (
               id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
             ) VALUES (?, ?, ?, 'NOTIFICATION_FAILED', ?, ?, 'COMM_WORKER', ?, 'system', ?, ?)`
          ).run(
            `act_${crypto.randomUUID().slice(0, 12)}`,
            msg.organizationId,
            msg.customerId,
            pushExpired ? 'Browser push subscription expired and cleaned up' : `${msg.channel} delivery failed`,
            JSON.stringify({ outboxMessageId: msg.id, channel: msg.channel, errorCode, errorMessage }),
            `outbox_fail:${msg.id}`,
            now,
            now
          );
        }
      } catch {}
    })();

    if (finalStatus === 'FAILED' && msg.channel === 'WEB_PUSH' && msg.customerId) {
      try {
        await this.evaluateAndEnqueueSmartFallback(msg);
      } catch {}
    }

    return { finalStatus, providerMessageId: null };
  },

  /**
   * Stage 3 Phase 4 — Strictly consent-gated, idempotent Smart Fallback (EMAIL -> WHATSAPP).
   * Fires ONLY when a customer WEB_PUSH notification reaches terminal FAILED state AND:
   * 1. Zero sibling WEB_PUSH devices for the same logical notification succeeded or remain PENDING/PROCESSING/RETRY_WAIT.
   * 2. Customer is active, not opted_out_all, and allows the notification category.
   * 3. Candidate channel (EMAIL or WHATSAPP) is configured and enabled in tenant `comm_provider_configs`
   *    (and non-mock in non-test environments).
   * 4. Customer has explicit OPTED_IN consent in `customer_comm_consents` and no OPTED_OUT/SUPPRESSED status.
   * 5. Deterministic idempotency key `fallback:<logicalEventKey>` prevents duplicate fallback across retries/devices.
   * Never claims fallback delivery succeeded before actual provider dispatch & acceptance.
   */
  async evaluateAndEnqueueSmartFallback(
    failedPushMsg: OutboxMessageRecord,
    opts?: { allowMockProviderInTest?: boolean }
  ): Promise<{
    triggered: boolean;
    channel: 'EMAIL' | 'WHATSAPP' | null;
    fallbackOutboxMessageId: string | null;
    deduplicated: boolean;
    reason: string;
  }> {
    if (
      failedPushMsg.channel !== 'WEB_PUSH' ||
      !failedPushMsg.customerId ||
      failedPushMsg.payload?.isFallback === true ||
      failedPushMsg.payload?.isTestCampaign === true ||
      failedPushMsg.messageCategory === 'STAFF_NOTIFICATION'
    ) {
      return { triggered: false, channel: null, fallbackOutboxMessageId: null, deduplicated: false, reason: 'NOT_ELIGIBLE_MESSAGE_TYPE' };
    }

    const orgId = failedPushMsg.organizationId;
    const customerId = failedPushMsg.customerId;
    const notifId =
      typeof failedPushMsg.payload?.notificationId === 'string' && failedPushMsg.payload.notificationId.trim()
        ? failedPushMsg.payload.notificationId.trim()
        : null;
    const updateId =
      typeof failedPushMsg.payload?.updateId === 'string' && failedPushMsg.payload.updateId.trim()
        ? failedPushMsg.payload.updateId.trim()
        : null;
    const logicalKey = notifId ? `notif:${notifId}` : updateId ? `upd:${updateId}:${customerId}` : `msg:${failedPushMsg.id}`;
    const fallbackIdemKey = `fallback:${logicalKey}`;

    const sysCtx: ScopeContext = {
      organizationId: orgId,
      userId: 'system_fallback',
      membershipId: 'system_fallback',
      membershipVersion: 1,
      // Fallback evaluation runs outside the originating HTTP request. Give
      // its tenant transaction a fresh UUID while retaining the message ID in
      // the deterministic fallback key and logs.
      requestId: crypto.randomUUID(),
      roleKeys: ['SYSTEM'],
      permissions: ['org:read', 'projects:write'],
      source: 'system',
    };

    // Gate 1: Verify NO sibling WEB_PUSH device succeeded or is still pending/retrying for the same logical event
    let siblingActiveOrSucceeded = 0;
    let existingFallbackRow: { id: string; channel: string } | null = null;
    if (isPostgresEnabled()) {
      await withPostgresTransaction({ readOnly: true, tenantContext: { source: 'system', organizationId: orgId } }, async db => {
        const fbRes = await db.query<{ id: string; channel: string }>(
          `SELECT id, channel FROM comm_outbox_messages WHERE organization_id = $1::uuid AND idempotency_key = $2 LIMIT 1`,
          [orgId, fallbackIdemKey]
        );
        existingFallbackRow = fbRes.rows[0] || null;
        if (notifId || updateId) {
          const sibRes = await db.query<{ c: string }>(
            `SELECT COUNT(*)::text AS c FROM comm_outbox_messages
             WHERE organization_id = $1::uuid AND customer_id = $2 AND channel = 'WEB_PUSH'
               AND status IN ('SENT', 'DELIVERED', 'PENDING', 'PROCESSING', 'RETRY_WAIT')
               AND (
                 ($3::text IS NOT NULL AND payload_json->>'notificationId' = $3)
                 OR ($4::text IS NOT NULL AND payload_json->>'updateId' = $4)
               )`,
            [orgId, customerId, notifId, updateId]
          );
          siblingActiveOrSucceeded = Number(sibRes.rows[0]?.c || 0);
        }
      });
    } else {
      const db = getDb();
      existingFallbackRow =
        (db
          .prepare(`SELECT id, channel FROM comm_outbox_messages WHERE organization_id = ? AND idempotency_key = ? LIMIT 1`)
          .get(orgId, fallbackIdemKey) as { id: string; channel: string } | undefined) || null;
      if (notifId || updateId) {
        const patterns: string[] = [];
        const params: unknown[] = [orgId, customerId];
        if (notifId) {
          patterns.push(`payload_json LIKE ?`);
          params.push(`%"notificationId":"${notifId}"%`);
        }
        if (updateId) {
          patterns.push(`payload_json LIKE ?`);
          params.push(`%"updateId":"${updateId}"%`);
        }
        const sib = db
          .prepare(
            `SELECT COUNT(*) AS c FROM comm_outbox_messages
             WHERE organization_id = ? AND customer_id = ? AND channel = 'WEB_PUSH'
               AND status IN ('SENT', 'DELIVERED', 'PENDING', 'PROCESSING', 'RETRY_WAIT')
               AND (${patterns.join(' OR ')})`
          )
          .get(...params) as { c: number };
        siblingActiveOrSucceeded = Number(sib?.c || 0);
      }
    }

    if (existingFallbackRow) {
      return {
        triggered: false,
        channel: (existingFallbackRow.channel === 'EMAIL' || existingFallbackRow.channel === 'WHATSAPP'
          ? existingFallbackRow.channel
          : null),
        fallbackOutboxMessageId: existingFallbackRow.id,
        deduplicated: true,
        reason: 'FALLBACK_ALREADY_QUEUED',
      };
    }

    if (siblingActiveOrSucceeded > 0) {
      return {
        triggered: false,
        channel: null,
        fallbackOutboxMessageId: null,
        deduplicated: false,
        reason: 'OTHER_PUSH_DEVICE_SUCCEEDED_OR_PENDING',
      };
    }

    // Gate 2: Check customer notification preferences & category eligibility
    const prefs = await this.getNotificationPreferences(sysCtx, customerId);
    if (prefs.optedOutAll) {
      return { triggered: false, channel: null, fallbackOutboxMessageId: null, deduplicated: false, reason: 'CUSTOMER_OPTED_OUT_ALL' };
    }
    const catKey = mapNotificationCategoryToPrefKey(failedPushMsg.payload?.category);
    if (prefs.categoryPreferences && prefs.categoryPreferences[catKey] === false) {
      return { triggered: false, channel: null, fallbackOutboxMessageId: null, deduplicated: false, reason: 'CATEGORY_DISABLED_BY_CUSTOMER' };
    }

    // Gate 3 & 4: Evaluate candidate channels (EMAIL first, then WHATSAPP) requiring:
    //   - enabled customer preference
    //   - enabled tenant provider config (non-mock in production)
    //   - explicit OPTED_IN consent in customer_comm_consents (no OPTED_OUT/SUPPRESSED)
    //   - valid customer contact address
    const candidates: Array<'EMAIL' | 'WHATSAPP'> = ['EMAIL', 'WHATSAPP'];
    for (const ch of candidates) {
      if (ch === 'EMAIL' && !prefs.emailEnabled) continue;
      if (ch === 'WHATSAPP' && !prefs.whatsappEnabled) continue;

      const cfg = await loadTenantProviderConfig(orgId, ch);
      const allowMock = process.env.NODE_ENV === 'test' && opts?.allowMockProviderInTest !== false;
      if (!cfg || !cfg.isEnabled || (cfg.isMock && !allowMock)) {
        continue;
      }

      const aliases = ch === 'EMAIL' ? ['EMAIL', 'EMAIL_SMTP'] : ['WHATSAPP', 'WHATSAPP_OFFICIAL'];
      let hasExplicitConsent = false;
      let contactAddress: string | null = null;

      if (isPostgresEnabled()) {
        await withPostgresTransaction({ readOnly: true, tenantContext: { source: 'system', organizationId: orgId } }, async db => {
          const consRes = await db.query<{ consent_status: string }>(
            `SELECT consent_status FROM customer_comm_consents
             WHERE organization_id = $1::uuid AND customer_id = $2 AND UPPER(channel_type) = ANY($3::text[])`,
            [orgId, customerId, aliases]
          );
          const statuses = consRes.rows.map(r => String(r.consent_status || '').toUpperCase());
          hasExplicitConsent =
            statuses.includes('OPTED_IN') && !statuses.includes('OPTED_OUT') && !statuses.includes('SUPPRESSED');
          if (!hasExplicitConsent) return;
          const contactTypes = ch === 'EMAIL' ? ['EMAIL', 'ALTERNATE_EMAIL'] : ['PHONE', 'ALTERNATE_PHONE'];
          const ctRes = await db.query<{ v?: string }>(
            `SELECT COALESCE(normalized_value, raw_value) AS v FROM customer_contacts
             WHERE organization_id = $1::uuid AND customer_id = $2 AND contact_type = ANY($3::text[])
             ORDER BY is_primary DESC, created_at ASC LIMIT 1`,
            [orgId, customerId, contactTypes]
          );
          contactAddress = ctRes.rows[0]?.v ? String(ctRes.rows[0].v).trim() : null;
        });
      } else {
        const db = getDb();
        const ph = aliases.map(() => '?').join(',');
        const consRows = db
          .prepare(
            `SELECT consent_status FROM customer_comm_consents
             WHERE organization_id = ? AND customer_id = ? AND UPPER(channel_type) IN (${ph})`
          )
          .all(orgId, customerId, ...aliases) as Array<{ consent_status: string }>;
        const statuses = consRows.map(r => String(r.consent_status || '').toUpperCase());
        hasExplicitConsent =
          statuses.includes('OPTED_IN') && !statuses.includes('OPTED_OUT') && !statuses.includes('SUPPRESSED');
        if (hasExplicitConsent) {
          const contactTypes = ch === 'EMAIL' ? ['EMAIL', 'ALTERNATE_EMAIL'] : ['PHONE', 'ALTERNATE_PHONE'];
          const ctRow = db
            .prepare(
              `SELECT COALESCE(normalized_value, raw_value) AS v FROM customer_contacts
               WHERE organization_id = ? AND customer_id = ? AND contact_type IN (?, ?)
               ORDER BY is_primary DESC, created_at ASC LIMIT 1`
            )
            .get(orgId, customerId, contactTypes[0], contactTypes[1]) as { v?: string } | undefined;
          contactAddress = ctRow?.v ? String(ctRow.v).trim() : null;
        }
      }

      if (!hasExplicitConsent || !contactAddress) continue;

      const enq = await this.enqueueMessage(sysCtx, {
        customerId,
        channel: ch,
        providerName: cfg.providerName,
        messageCategory: 'NOTIFICATION',
        recipientAddress: contactAddress,
        subject: failedPushMsg.subject || 'Important Update',
        bodyText: failedPushMsg.bodyText,
        payload: {
          isFallback: true,
          fallbackForNotificationId: notifId,
          fallbackForOutboxMessageId: failedPushMsg.id,
          fallbackReason: 'ALL_PUSH_DEVICES_TERMINALLY_FAILED',
          deepLink: typeof failedPushMsg.payload?.deepLink === 'string' ? failedPushMsg.payload.deepLink : null,
          category: typeof failedPushMsg.payload?.category === 'string' ? failedPushMsg.payload.category : null,
        },
        idempotencyKey: fallbackIdemKey,
      });

      if (enq.suppressed) {
        continue;
      }

      const evNow = new Date().toISOString();
      try {
        if (isPostgresEnabled()) {
          await withPostgresTransaction({ tenantContext: { source: 'system', organizationId: orgId } }, async db => {
            await db.query(
              `INSERT INTO comm_outbox_events (id, organization_id, message_id, previous_status, new_status, event_source, provider_event_id, detail, metadata_json, created_at)
               VALUES ($1, $2::uuid, $3, 'FAILED', 'FALLBACK_QUEUED', 'FALLBACK_ENGINE', $4, $5, $6::jsonb, $7::timestamptz)
               ON CONFLICT (organization_id, provider_event_id) WHERE provider_event_id IS NOT NULL DO NOTHING`,
              [
                `coev_${crypto.randomUUID().slice(0, 12)}`,
                orgId,
                failedPushMsg.id,
                `fbq:${fallbackIdemKey}`,
                `Queued ${ch} fallback message (${enq.message.id}) after terminal push failure; delivery awaits provider acceptance.`,
                JSON.stringify({ fallbackChannel: ch, fallbackOutboxMessageId: enq.message.id }),
                evNow,
              ]
            );
          });
        } else {
          recordEventSqlite(getDb(), {
            organizationId: orgId,
            messageId: failedPushMsg.id,
            previousStatus: 'FAILED',
            newStatus: 'FALLBACK_QUEUED',
            eventSource: 'FALLBACK_ENGINE',
            providerEventId: `fbq:${fallbackIdemKey}`,
            detail: `Queued ${ch} fallback message (${enq.message.id}) after terminal push failure; delivery awaits provider acceptance.`,
            metadata: { fallbackChannel: ch, fallbackOutboxMessageId: enq.message.id },
          });
        }
      } catch {}

      return {
        triggered: !enq.deduplicated,
        channel: ch,
        fallbackOutboxMessageId: enq.message.id,
        deduplicated: enq.deduplicated,
        reason: enq.deduplicated ? 'FALLBACK_ALREADY_QUEUED' : `FALLBACK_QUEUED_${ch}`,
      };
    }

    return {
      triggered: false,
      channel: null,
      fallbackOutboxMessageId: null,
      deduplicated: false,
      reason: 'NO_ELIGIBLE_CONFIGURED_CONSENTED_FALLBACK_CHANNEL',
    };
  },

  /**
   * Applies a verified provider delivery/read webhook with replay protection (`providerEventId`).
   * Transitions SENT -> DELIVERED -> READ or FAILED while keeping states strictly distinct.
   */
  async applyDeliveryWebhook(
    organizationId: string,
    input: {
      providerMessageId: string;
      providerEventId: string;
      status: 'DELIVERED' | 'READ' | 'FAILED';
      detail?: string | null;
    }
  ): Promise<{ applied: boolean; duplicate: boolean; messageId: string | null }> {
    const outboxTargetStatus = input.status === 'READ' ? 'DELIVERED' : input.status;
    if (isPostgresEnabled()) {
      return withPostgresTransaction(
        { tenantContext: { source: 'system', organizationId } },
        async db => {
          const dup = await db.query(
            `SELECT id FROM comm_outbox_events WHERE organization_id = $1::uuid AND provider_event_id = $2`,
            [organizationId, input.providerEventId]
          );
          if (dup.rows[0]) {
            return { applied: false, duplicate: true, messageId: null };
          }
          const msgRes = await db.query<any>(
            `SELECT * FROM comm_outbox_messages WHERE organization_id = $1::uuid AND provider_message_id = $2 LIMIT 1`,
            [organizationId, input.providerMessageId]
          );
          const msg = msgRes.rows[0];
          if (!msg) {
            return { applied: false, duplicate: false, messageId: null };
          }
          const now = new Date().toISOString();
          await db.query(
            `UPDATE comm_outbox_messages
             SET status = $1, delivered_at = CASE WHEN $1 = 'DELIVERED' THEN COALESCE(delivered_at, $2::timestamptz) ELSE delivered_at END, updated_at = $2::timestamptz
             WHERE id = $3 AND organization_id = $4::uuid`,
            [outboxTargetStatus, now, msg.id, organizationId]
          );
          await db.query(
            `INSERT INTO comm_outbox_events (id, organization_id, message_id, previous_status, new_status, event_source, provider_event_id, detail, metadata_json, created_at)
             VALUES ($1, $2::uuid, $3, $4, $5, 'DELIVERY_WEBHOOK', $6, $7, '{}'::jsonb, $8::timestamptz)`,
            [
              `coev_${crypto.randomUUID().slice(0, 12)}`,
              organizationId,
              msg.id,
              msg.status,
              input.status,
              input.providerEventId,
              input.detail || `Provider confirmed ${input.status}`,
              now,
            ]
          );
          await db.query(
            `UPDATE business_update_deliveries
             SET delivery_status = $1, error_message = CASE WHEN $1 = 'FAILED' THEN $2 ELSE error_message END, updated_at = $3::timestamptz
             WHERE organization_id = $4::uuid AND outbox_message_id = $5`,
            [outboxTargetStatus, input.detail || null, now, organizationId, msg.id]
          );
          await db.query(
            `UPDATE comm_distribution_items
             SET status = $1, delivered_at = CASE WHEN $1 IN ('DELIVERED', 'READ') THEN COALESCE(delivered_at, $2::timestamptz) ELSE delivered_at END,
                 error_message = CASE WHEN $1 = 'FAILED' THEN $3 ELSE error_message END, updated_at = $2::timestamptz
             WHERE organization_id = $4::uuid AND outbox_message_id = $5`,
            [input.status, now, input.detail || null, organizationId, msg.id]
          );
          if (msg.customer_id) {
            await db.query(
              `INSERT INTO customer_activities (
                 id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
               ) VALUES ($1, $2::uuid, $3, $4, $5, $6::jsonb, 'DELIVERY_WEBHOOK', $7, NULL, $8::timestamptz, $8::timestamptz)
               ON CONFLICT (organization_id, dedupe_key) DO NOTHING`,
              [
                `act_${crypto.randomUUID().slice(0, 12)}`,
                organizationId,
                msg.customer_id,
                input.status === 'DELIVERED' ? 'COMM_DELIVERED' : 'NOTIFICATION_FAILED',
                input.status === 'DELIVERED'
                  ? `${msg.channel} delivery confirmed by provider`
                  : `${msg.channel} delivery failed (provider webhook)`,
                JSON.stringify({ outboxMessageId: msg.id, providerMessageId: input.providerMessageId, providerEventId: input.providerEventId, status: input.status }),
                `webhook:${input.providerEventId}`,
                now,
              ]
            );
          }
          return { applied: true, duplicate: false, messageId: String(msg.id) };
        }
      );
    }

    const db = getDb();
    const dup = db
      .prepare(`SELECT id FROM comm_outbox_events WHERE organization_id = ? AND provider_event_id = ?`)
      .get(organizationId, input.providerEventId);
    if (dup) {
      return { applied: false, duplicate: true, messageId: null };
    }

    const msg = db
      .prepare(`SELECT * FROM comm_outbox_messages WHERE organization_id = ? AND provider_message_id = ? LIMIT 1`)
      .get(organizationId, input.providerMessageId) as any;
    if (!msg) {
      return { applied: false, duplicate: false, messageId: null };
    }

    const now = new Date().toISOString();
    db.transaction(() => {
      db.prepare(
        `UPDATE comm_outbox_messages
         SET status = ?, delivered_at = CASE WHEN ? = 'DELIVERED' THEN COALESCE(delivered_at, ?) ELSE delivered_at END, updated_at = ?
         WHERE id = ? AND organization_id = ?`
      ).run(outboxTargetStatus, outboxTargetStatus, now, now, msg.id, organizationId);

      recordEventSqlite(db, {
        organizationId,
        messageId: msg.id,
        previousStatus: msg.status,
        newStatus: input.status,
        eventSource: 'DELIVERY_WEBHOOK',
        providerEventId: input.providerEventId,
        detail: input.detail || `Provider confirmed ${input.status}`,
      });

      // Synchronize business_update_deliveries and Customer 360 timeline on provider webhook confirmation
      try {
        db.prepare(
          `UPDATE business_update_deliveries
           SET delivery_status = ?, error_message = CASE WHEN ? = 'FAILED' THEN ? ELSE error_message END, updated_at = ?
           WHERE organization_id = ? AND outbox_message_id = ?`
        ).run(outboxTargetStatus, outboxTargetStatus, input.detail || null, now, organizationId, msg.id);

        db.prepare(
          `UPDATE comm_distribution_items
           SET status = ?, delivered_at = CASE WHEN ? IN ('DELIVERED', 'READ') THEN COALESCE(delivered_at, ?) ELSE delivered_at END,
               error_message = CASE WHEN ? = 'FAILED' THEN ? ELSE error_message END, updated_at = ?
           WHERE organization_id = ? AND outbox_message_id = ?`
        ).run(input.status, input.status, now, input.status, input.detail || null, now, organizationId, msg.id);

        if (msg.customer_id) {
          db.prepare(
            `INSERT OR IGNORE INTO customer_activities (
               id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, 'DELIVERY_WEBHOOK', ?, 'system', ?, ?)`
          ).run(
            `act_${crypto.randomUUID().slice(0, 12)}`,
            organizationId,
            msg.customer_id,
            input.status === 'DELIVERED' ? 'COMM_DELIVERED' : 'NOTIFICATION_FAILED',
            input.status === 'DELIVERED'
              ? `${msg.channel} delivery confirmed by provider`
              : `${msg.channel} delivery failed (provider webhook)`,
            JSON.stringify({ outboxMessageId: msg.id, providerMessageId: input.providerMessageId, providerEventId: input.providerEventId, status: input.status }),
            `webhook:${input.providerEventId}`,
            now,
            now
          );
        }
      } catch {}
    })();

    return { applied: true, duplicate: false, messageId: String(msg.id) };
  },

  async listMessages(
    ctx: ScopeContext,
    filters: { customerId?: string; channel?: string; status?: string; limit?: number } = {}
  ): Promise<OutboxMessageRecord[]> {
    assertStaffContext(ctx);
    const limit = Math.max(1, Math.min(200, filters.limit || 50));
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const clauses = ['organization_id = $1'];
        const params: unknown[] = [ctx.organizationId];
        if (filters.customerId) { params.push(filters.customerId); clauses.push(`customer_id = $${params.length}`); }
        if (filters.channel) { params.push(filters.channel.toUpperCase()); clauses.push(`channel = $${params.length}`); }
        if (filters.status) { params.push(filters.status.toUpperCase()); clauses.push(`status = $${params.length}`); }
        params.push(limit);
        const res = await db.query<any>(
          `SELECT * FROM comm_outbox_messages WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT $${params.length}`,
          params
        );
        return res.rows.map(mapOutboxRow);
      });
    }
    const clauses = ['organization_id = ?'];
    const params: unknown[] = [ctx.organizationId];
    if (filters.customerId) { clauses.push('customer_id = ?'); params.push(filters.customerId); }
    if (filters.channel) { clauses.push('channel = ?'); params.push(filters.channel.toUpperCase()); }
    if (filters.status) { clauses.push('status = ?'); params.push(filters.status.toUpperCase()); }
    params.push(limit);
    const rows = getDb()
      .prepare(`SELECT * FROM comm_outbox_messages WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as any[];
    return rows.map(mapOutboxRow);
  },

  async getMessageWithEvents(ctx: ScopeContext, messageId: string): Promise<{ message: OutboxMessageRecord; events: DeliveryEventRecord[] } | null> {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const rowRes = await db.query<any>(
          `SELECT * FROM comm_outbox_messages WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
          [ctx.organizationId, messageId]
        );
        const row = rowRes.rows[0];
        if (!row) return null;
        const evRes = await db.query<any>(
          `SELECT * FROM comm_outbox_events WHERE organization_id = $1::uuid AND message_id = $2 ORDER BY created_at ASC`,
          [ctx.organizationId, messageId]
        );
        return { message: mapOutboxRow(row), events: evRes.rows.map(mapEventRow) };
      });
    }
    const db = getDb();
    const row = db
      .prepare(`SELECT * FROM comm_outbox_messages WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, messageId);
    if (!row) return null;
    const evRows = db
      .prepare(`SELECT * FROM comm_outbox_events WHERE organization_id = ? AND message_id = ? ORDER BY created_at ASC`)
      .all(ctx.organizationId, messageId) as any[];
    return { message: mapOutboxRow(row), events: evRows.map(mapEventRow) };
  },

  async cancelMessage(ctx: ScopeContext, messageId: string): Promise<OutboxMessageRecord> {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM comm_outbox_messages WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
          [ctx.organizationId, messageId]
        );
        const row = res.rows[0];
        if (!row) throw new TenantDomainError(404, 'MESSAGE_NOT_FOUND', 'Message not found in this organization.');
        if (row.status !== 'PENDING' && row.status !== 'RETRY_WAIT') {
          throw new TenantDomainError(409, 'MESSAGE_NOT_CANCELLABLE', `Cannot cancel message in '${row.status}' state.`);
        }
        const now = new Date().toISOString();
        const upd = await db.query<any>(
          `UPDATE comm_outbox_messages
           SET status = 'CANCELLED', next_retry_at = NULL, updated_at = $3::timestamptz
           WHERE organization_id = $1::uuid AND id = $2
           RETURNING *`,
          [ctx.organizationId, messageId, now]
        );
        await db.query(
          `INSERT INTO comm_outbox_events (
             id, organization_id, message_id, previous_status, new_status, event_source, detail, metadata_json, created_at
           ) VALUES ($1, $2::uuid, $3, $4, 'CANCELLED', 'STAFF_CANCEL', 'Cancelled prior to provider dispatch.', '{}'::jsonb, $5::timestamptz)`,
          [`cevt_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, messageId, row.status, now]
        );
        return mapOutboxRow(upd.rows[0]);
      });
    }
    const db = getDb();
    const row = db
      .prepare(`SELECT * FROM comm_outbox_messages WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, messageId) as any;
    if (!row) throw new TenantDomainError(404, 'MESSAGE_NOT_FOUND', 'Message not found in this organization.');
    if (row.status !== 'PENDING' && row.status !== 'RETRY_WAIT') {
      throw new TenantDomainError(409, 'MESSAGE_NOT_CANCELLABLE', `Cannot cancel message in '${row.status}' state.`);
    }
    const now = new Date().toISOString();
    db.transaction(() => {
      db.prepare(`UPDATE comm_outbox_messages SET status = 'CANCELLED', next_retry_at = NULL, updated_at = ? WHERE id = ? AND organization_id = ?`)
        .run(now, messageId, ctx.organizationId);
      recordEventSqlite(db, {
        organizationId: ctx.organizationId,
        messageId,
        previousStatus: row.status,
        newStatus: 'CANCELLED',
        eventSource: 'STAFF_CANCEL',
        detail: 'Cancelled prior to provider dispatch.',
      });
    })();
    return mapOutboxRow(db.prepare(`SELECT * FROM comm_outbox_messages WHERE id = ?`).get(messageId));
  },

  async getAnalytics(ctx: ScopeContext) {
    assertStaffContext(ctx);
    let byStatus: Array<{ status: string; count: number | string }>;
    let byChannel: Array<{ channel: string; count: number | string }>;
    if (isPostgresEnabled()) {
      const pgRes = await runScopedRead(ctx, async db => {
        const s = await db.query<{ status: string; count: string }>(
          `SELECT status, COUNT(*)::text AS count FROM comm_outbox_messages WHERE organization_id = $1::uuid GROUP BY status`,
          [ctx.organizationId]
        );
        const c = await db.query<{ channel: string; count: string }>(
          `SELECT channel, COUNT(*)::text AS count FROM comm_outbox_messages WHERE organization_id = $1::uuid GROUP BY channel`,
          [ctx.organizationId]
        );
        return { s: s.rows, c: c.rows };
      });
      byStatus = pgRes.s;
      byChannel = pgRes.c;
    } else {
      const db = getDb();
      byStatus = db
        .prepare(`SELECT status, COUNT(*) AS count FROM comm_outbox_messages WHERE organization_id = ? GROUP BY status`)
        .all(ctx.organizationId) as Array<{ status: string; count: number }>;
      byChannel = db
        .prepare(`SELECT channel, COUNT(*) AS count FROM comm_outbox_messages WHERE organization_id = ? GROUP BY channel`)
        .all(ctx.organizationId) as Array<{ channel: string; count: number }>;
    }
    const statusMap: Record<string, number> = {};
    for (const r of byStatus) statusMap[r.status] = Number(r.count);
    const channelMap: Record<string, number> = {};
    for (const r of byChannel) channelMap[r.channel] = Number(r.count);
    const total = Object.values(statusMap).reduce((s, n) => s + n, 0);
    return {
      totalMessages: total,
      statusBreakdown: statusMap,
      channelBreakdown: channelMap,
      deliveryRatePercent: statusMap.SENT || statusMap.DELIVERED
        ? Number((((statusMap.DELIVERED || 0) / Math.max(1, (statusMap.SENT || 0) + (statusMap.DELIVERED || 0))) * 100).toFixed(1))
        : 0,
    };
  },

  async getNotificationPreferences(ctx: ScopeContext, customerId: string): Promise<CustomerNotificationPreferences> {
    assertStaffContext(ctx);
    const row = isPostgresEnabled()
      ? await runScopedRead(ctx, async db => {
          const r = await db.query<any>(
            `SELECT * FROM customer_notification_preferences WHERE organization_id = $1::uuid AND customer_id = $2 LIMIT 1`,
            [ctx.organizationId, customerId]
          );
          return r.rows[0] || null;
        })
      : (getDb()
          .prepare(`SELECT * FROM customer_notification_preferences WHERE organization_id = ? AND customer_id = ?`)
          .get(ctx.organizationId, customerId) as any);
    if (!row) {
      return {
        organizationId: ctx.organizationId,
        customerId,
        whatsappEnabled: true,
        smsEnabled: true,
        telegramEnabled: true,
        emailEnabled: true,
        webPushEnabled: false,
        quietHoursStart: null,
        quietHoursEnd: null,
        timezone: 'Asia/Kolkata',
        maxMessagesPerDay: 5,
        optedOutAll: false,
        categoryPreferences: { ...DEFAULT_CATEGORY_PREFS },
        updatedAt: null,
      };
    }
    const parsedCats =
      row.category_prefs_json && typeof row.category_prefs_json === 'object'
        ? (row.category_prefs_json as Partial<NotificationCategoryPreferences>)
        : parseJsonSafe<Partial<NotificationCategoryPreferences>>(row.category_prefs_json, {});
    return {
      organizationId: String(row.organization_id),
      customerId: String(row.customer_id),
      whatsappEnabled: Boolean(row.whatsapp_enabled),
      smsEnabled: Boolean(row.sms_enabled),
      telegramEnabled: Boolean(row.telegram_enabled),
      emailEnabled: Boolean(row.email_enabled),
      webPushEnabled: Boolean(row.web_push_enabled),
      quietHoursStart: row.quiet_hours_start ?? null,
      quietHoursEnd: row.quiet_hours_end ?? null,
      timezone: String(row.timezone || 'Asia/Kolkata'),
      maxMessagesPerDay: Number(row.max_messages_per_day || 5),
      optedOutAll: Boolean(row.opted_out_all),
      categoryPreferences: {
        ...DEFAULT_CATEGORY_PREFS,
        ...parsedCats,
      },
      updatedAt: row.updated_at ? String(row.updated_at) : null,
    };
  },

  async upsertNotificationPreferences(
    ctx: ScopeContext,
    customerId: string,
    patch: Partial<Omit<CustomerNotificationPreferences, 'organizationId' | 'customerId' | 'updatedAt' | 'categoryPreferences'>> & {
      categoryPreferences?: Partial<NotificationCategoryPreferences>;
    }
  ): Promise<CustomerNotificationPreferences> {
    assertStaffContext(ctx);
    const cur = await this.getNotificationPreferences(ctx, customerId);
    const next: CustomerNotificationPreferences = {
      ...cur,
      ...patch,
      categoryPreferences: {
        ...cur.categoryPreferences,
        ...(patch.categoryPreferences || {}),
      },
      maxMessagesPerDay: Math.max(1, Math.min(50, Number(patch.maxMessagesPerDay ?? cur.maxMessagesPerDay))),
      updatedAt: new Date().toISOString(),
    };
    const id = `cnp_${crypto.randomUUID().slice(0, 12)}`;
    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO customer_notification_preferences (
             id, organization_id, customer_id, whatsapp_enabled, sms_enabled, telegram_enabled, email_enabled, web_push_enabled,
             quiet_hours_start, quiet_hours_end, timezone, max_messages_per_day, opted_out_all, category_prefs_json, updated_at
           ) VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15::timestamptz)
           ON CONFLICT (organization_id, customer_id) DO UPDATE SET
             whatsapp_enabled = EXCLUDED.whatsapp_enabled,
             sms_enabled = EXCLUDED.sms_enabled,
             telegram_enabled = EXCLUDED.telegram_enabled,
             email_enabled = EXCLUDED.email_enabled,
             web_push_enabled = EXCLUDED.web_push_enabled,
             quiet_hours_start = EXCLUDED.quiet_hours_start,
             quiet_hours_end = EXCLUDED.quiet_hours_end,
             timezone = EXCLUDED.timezone,
             max_messages_per_day = EXCLUDED.max_messages_per_day,
             opted_out_all = EXCLUDED.opted_out_all,
             category_prefs_json = EXCLUDED.category_prefs_json,
             updated_at = EXCLUDED.updated_at`,
          [
            id,
            ctx.organizationId,
            customerId,
            next.whatsappEnabled,
            next.smsEnabled,
            next.telegramEnabled,
            next.emailEnabled,
            next.webPushEnabled,
            next.quietHoursStart,
            next.quietHoursEnd,
            next.timezone,
            next.maxMessagesPerDay,
            next.optedOutAll,
            JSON.stringify(next.categoryPreferences),
            next.updatedAt,
          ]
        );
      });
      return next;
    }
    getDb()
      .prepare(
        `INSERT INTO customer_notification_preferences (
           id, organization_id, customer_id, whatsapp_enabled, sms_enabled, telegram_enabled, email_enabled, web_push_enabled,
           quiet_hours_start, quiet_hours_end, timezone, max_messages_per_day, opted_out_all, category_prefs_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(organization_id, customer_id) DO UPDATE SET
           whatsapp_enabled = excluded.whatsapp_enabled,
           sms_enabled = excluded.sms_enabled,
           telegram_enabled = excluded.telegram_enabled,
           email_enabled = excluded.email_enabled,
           web_push_enabled = excluded.web_push_enabled,
           quiet_hours_start = excluded.quiet_hours_start,
           quiet_hours_end = excluded.quiet_hours_end,
           timezone = excluded.timezone,
           max_messages_per_day = excluded.max_messages_per_day,
           opted_out_all = excluded.opted_out_all,
           category_prefs_json = excluded.category_prefs_json,
           updated_at = excluded.updated_at`
      )
      .run(
        id,
        ctx.organizationId,
        customerId,
        next.whatsappEnabled ? 1 : 0,
        next.smsEnabled ? 1 : 0,
        next.telegramEnabled ? 1 : 0,
        next.emailEnabled ? 1 : 0,
        next.webPushEnabled ? 1 : 0,
        next.quietHoursStart,
        next.quietHoursEnd,
        next.timezone,
        next.maxMessagesPerDay,
        next.optedOutAll ? 1 : 0,
        JSON.stringify(next.categoryPreferences),
        next.updatedAt
      );
    return next;
  },

  /**
   * Deterministic-first AI Communication Assistant.
   * Drafts messages, recommends channels, or explains delivery failures strictly using
   * verified tenant data. NEVER bypasses consent, suppression, or quiet hours.
   */
  async aiAssistCommunication(
    ctx: ScopeContext,
    input: {
      mode: 'DRAFT_MESSAGE' | 'RECOMMEND_CHANNEL' | 'EXPLAIN_FAILURE';
      customerId?: string | null;
      messageId?: string | null;
      goal?: string | null;
      channel?: UniversalCommChannel;
    }
  ) {
    assertStaffContext(ctx);
    if (input.mode === 'EXPLAIN_FAILURE' && input.messageId) {
      const detail = await this.getMessageWithEvents(ctx, input.messageId);
      if (!detail) throw new TenantDomainError(404, 'MESSAGE_NOT_FOUND', 'Message not found in this organization.');
      const m = detail.message;
      const explanation =
        m.status === 'SUPPRESSED'
          ? `Message was blocked by deterministic policy (${m.errorCode || 'SUPPRESSED'}): ${m.errorMessage || 'Respect customer consent/preferences.'}`
          : m.status === 'FAILED'
          ? `Message failed after ${m.attemptCount} attempt(s) (${m.errorCode || 'PROVIDER_ERROR'}): ${m.errorMessage || 'Check provider credentials and recipient address.'}`
          : `Current status is ${m.status}. ${m.status === 'SENT' ? 'Provider accepted the submission; awaiting delivery receipt webhook.' : ''}`;
      return {
        mode: input.mode,
        engine: 'deterministic',
        explanation,
        recommendedAction:
          m.status === 'SUPPRESSED'
            ? 'Do not retry outbound send; review customer consent and notification preferences.'
            : 'Verify provider status in Settings → Communication and confirm recipient details before re-sending.',
      };
    }

    const pref = input.customerId ? await this.getNotificationPreferences(ctx, input.customerId) : null;
    if (input.mode === 'RECOMMEND_CHANNEL') {
      if (pref?.optedOutAll) {
        return {
          mode: input.mode,
          engine: 'deterministic',
          recommendedChannel: null,
          reason: 'Customer has opted out of all notifications. Do not send outbound messages.',
        };
      }
      const order: Array<{ ch: UniversalCommChannel; ok: boolean }> = [
        { ch: 'WHATSAPP', ok: pref ? pref.whatsappEnabled : true },
        { ch: 'EMAIL', ok: pref ? pref.emailEnabled : true },
        { ch: 'SMS', ok: pref ? pref.smsEnabled : true },
        { ch: 'WEB_PUSH', ok: pref ? pref.webPushEnabled : false },
        { ch: 'TELEGRAM', ok: pref ? pref.telegramEnabled : true },
      ];
      const chosen = order.find(o => o.ok)?.ch || null;
      return {
        mode: input.mode,
        engine: 'deterministic',
        recommendedChannel: chosen,
        reason: chosen
          ? `Recommended ${chosen} based on customer notification preferences and active channel eligibility.`
          : 'No enabled channel available for this customer.',
      };
    }

    // DRAFT_MESSAGE (requires review & deterministic policy check before sending)
    const goalText = (input.goal || 'share an important update').trim();
    const targetCh = input.channel || 'EMAIL';
    return {
      mode: 'DRAFT_MESSAGE',
      engine: 'deterministic',
      channel: targetCh,
      subject: `Update regarding your inquiry`,
      draftBody: `Hello, we are reaching out to ${goalText}. Please reply or visit your permanent customer relationship space for full details.`,
      policyNotice: 'AI-assisted drafts are never sent automatically and must pass deterministic consent, suppression, quiet-hours, and template checks.',
    };
  },
};

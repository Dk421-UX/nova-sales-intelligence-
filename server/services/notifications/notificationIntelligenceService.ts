/**
 * Phase 6 — Notification Intelligence Engine (Priority 1: Native Browser-Based Notifications + In-App Center)
 *
 * Features:
 * - Unified event-to-notification pipeline evaluating deterministic relevance & priority
 *   (CRITICAL, IMPORTANT, RELEVANT, INFORMATIONAL).
 * - Strict audience separation: CUSTOMER notifications vs STAFF notifications.
 * - Deduplication (`dedupeKey`), grouping (`groupKey`), quiet hours, consent & frequency caps.
 * - Dispatches native Web Push via Phase 5 `universalCommEngine` when permitted & active device exists,
 *   with automatic graceful in-app fallback when browser notifications are unsupported or denied.
 */
import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from '../../repositories/types.ts';
import {
  evaluateDeterministicSendPolicy,
  isWithinQuietHours,
  universalCommEngine,
} from '../communications/universalCommEngine.ts';
import {
  containsRawRelationshipSpaceToken,
  extractSafeRelationshipSection,
  mapEventTypeToStaffCategory,
  sanitizePublicNotificationImageUrl,
  webPushService,
} from '../communications/webPushService.ts';
import { fcmPushService } from '../communications/fcmPushService.ts';
import { publishConnectEvent } from '../connect/realtimeGateway.ts';
import { TenantDomainError } from '../tenant/types.ts';
import {
  classifySmartNotificationPriority,
  enrichNotificationCard,
  isEventSuppressedByCategoryPreferences,
  NotificationCardIntelligence,
} from './notificationIntelligenceEngine.ts';

export type NotificationPriority = 'CRITICAL' | 'IMPORTANT' | 'RELEVANT' | 'INFORMATIONAL';
export type NotificationAudience = 'CUSTOMER' | 'STAFF';

export interface NotificationRecord {
  id: string;
  organizationId: string;
  audienceType: NotificationAudience;
  customerId: string | null;
  userId: string | null;
  eventType: string;
  priority: NotificationPriority;
  title: string;
  body: string;
  deepLink: string | null;
  groupKey: string | null;
  dedupeKey: string | null;
  isRead: boolean;
  readAt: string | null;
  deliveryChannel: 'IN_APP' | 'WEB_PUSH' | 'EXTERNAL';
  outboxMessageId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  intelligence?: NotificationCardIntelligence;
}

function mapNotifRow(r: any): NotificationRecord {
  const metadata =
    r.metadata_json && typeof r.metadata_json === 'object'
      ? r.metadata_json
      : typeof r.metadata_json === 'string'
      ? JSON.parse(r.metadata_json || '{}')
      : {};
  const audienceType = r.audience_type as NotificationAudience;
  const eventType = String(r.event_type);
  const priority = r.priority as NotificationPriority;
  const deepLink = r.deep_link ?? null;
  const createdAt = String(r.created_at);
  const organizationId = String(r.organization_id);

  return {
    id: String(r.id),
    organizationId,
    audienceType,
    customerId: r.customer_id ? String(r.customer_id) : null,
    userId: r.user_id ? String(r.user_id) : null,
    eventType,
    priority,
    title: String(r.title),
    body: String(r.body),
    deepLink,
    groupKey: r.group_key ?? null,
    dedupeKey: r.dedupe_key ?? null,
    isRead: Boolean(r.is_read),
    readAt: r.read_at ? String(r.read_at) : null,
    deliveryChannel: r.delivery_channel,
    outboxMessageId: r.outbox_message_id ?? null,
    metadata,
    createdAt,
    intelligence: enrichNotificationCard({
      eventType,
      priority,
      deepLink,
      audienceType,
      organizationId,
      createdAt,
      metadata,
    }),
  };
}

/**
 * Deterministic event relevance & priority rules (transparent business rules, never AI guesswork).
 */
export function classifyNotificationPriority(eventType: string): NotificationPriority {
  const t = eventType.trim().toUpperCase();
  if (/(BOOKING_CONFIRMED|COMMUNICATION_FAILURE|SECURITY_ALERT|HUMAN_HANDOFF_REQUEST)/.test(t)) return 'CRITICAL';
  if (/(OVERDUE_FOLLOWUP|NEW_INQUIRY|CUSTOMER_NEEDS_ATTENTION|BOOKING_UPDATE|DOCUMENT_PUBLISHED)/.test(t)) return 'IMPORTANT';
  if (/(HIGH_CONFIDENCE_MATCH|RECOMMENDATION_READY|RELATIONSHIP_UPDATE|COMPANY_REPLY)/.test(t)) return 'RELEVANT';
  return 'INFORMATIONAL';
}

export const notificationIntelligenceService = {
  /**
   * Emits a notification through the unified intelligence pipeline:
   * 1. Classifies deterministic priority (unless explicitly constrained).
   * 2. Deduplicates via `dedupeKey`.
   * 3. Evaluates customer preferences/quiet hours/opt-out and active Web Push devices.
   * 4. Persists durable in-app notification (`viyaan_notifications`) and, when permitted + subscribed,
   *    enqueues Web Push via Phase 5 durable outbox (`WEB_PUSH`).
   */
  async emitNotification(
    ctx: ScopeContext,
    input: {
      audienceType: NotificationAudience;
      customerId?: string | null;
      userId?: string | null;
      eventType: string;
      priority?: NotificationPriority;
      title: string;
      body: string;
      imageUrl?: string | null;
      deepLink?: string | null;
      groupKey?: string | null;
      dedupeKey?: string | null;
      metadata?: Record<string, unknown>;
      nowDate?: Date;
    }
  ): Promise<{
    notification: NotificationRecord;
    deduplicated: boolean;
    webPushQueued: boolean;
    queuedDeviceCount?: number;
    queuedOutboxMessageIds?: string[];
    fallbackReason?: string | null;
  }> {
    assertStaffContext(ctx);

    const normalizedDedupeKey =
      typeof input.dedupeKey === 'string' && input.dedupeKey.trim() ? input.dedupeKey.trim() : null;

    // Fast-path read for already-committed duplicate events (avoids unnecessary preference/subscription lookups)
    if (normalizedDedupeKey) {
      const existing = isPostgresEnabled()
        ? await runScopedRead(ctx, async db => {
            const r = await db.query<any>(
              `SELECT * FROM viyaan_notifications WHERE organization_id = $1::uuid AND dedupe_key = $2 LIMIT 1`,
              [ctx.organizationId, normalizedDedupeKey]
            );
            return r.rows[0] || null;
          })
        : getDb()
            .prepare(`SELECT * FROM viyaan_notifications WHERE organization_id = ? AND dedupe_key = ?`)
            .get(ctx.organizationId, normalizedDedupeKey);
      if (existing) {
        return {
          notification: mapNotifRow(existing),
          deduplicated: true,
          webPushQueued: false,
          fallbackReason: 'Deduplicated identical notification event.',
        };
      }
    }

    const smartDecision = classifySmartNotificationPriority(input.eventType, input.metadata);
    const priority = input.priority || smartDecision.storagePriority || classifyNotificationPriority(input.eventType);
    const id = `vntf_${crypto.randomUUID().slice(0, 12)}`;
    const now = (input.nowDate || new Date()).toISOString();
    const normalizedEventType = input.eventType.trim().toUpperCase();
    const normalizedTitle = input.title.trim().slice(0, 180);
    const normalizedBody = input.body.trim().slice(0, 1000);
    const metadataStr = JSON.stringify(input.metadata || {});

    // Read-only resolution of Web Push targets BEFORE entering the atomic write transaction.
    // No writes happen here, so losing a concurrent dedupe race leaves ZERO orphan outbox jobs.
    type PendingPushTarget = {
      customerId: string | null;
      providerName?: string | null;
      messageCategory: 'NOTIFICATION' | 'STAFF_NOTIFICATION';
      recipientAddress: string;
      payload: Record<string, unknown>;
      idempotencyKey: string;
    };

    const pushTargets: PendingPushTarget[] = [];
    let fallbackReason: string | null = null;

    if (input.audienceType === 'CUSTOMER' && input.customerId) {
      const prefs = await universalCommEngine.getNotificationPreferences(ctx, input.customerId);
      const catSuppression = isEventSuppressedByCategoryPreferences({
        eventType: normalizedEventType,
        metadata: input.metadata,
        categoryPreferences: prefs.categoryPreferences as unknown as Record<string, boolean>,
      });
      if (prefs.optedOutAll && !smartDecision.mandatory) {
        fallbackReason = 'Customer opted out of all push notifications; stored in-app only.';
      } else if (prefs.updatedAt !== null && !prefs.webPushEnabled) {
        // Only treat webPushEnabled=false as an opt-out when a preference record was explicitly persisted.
        // If no preference row exists yet, an active browser subscription / FCM token IS valid opt-in consent
        // (consistent with evaluateDeterministicSendPolicy and materializeUpdateBatch).
        fallbackReason = 'Browser notifications not enabled by customer; stored as in-app fallback.';
      } else if (catSuppression.suppressed) {
        fallbackReason = `Customer disabled optional notification category (${catSuppression.preferenceKey}); stored in-app only.`;
      } else if (
        !smartDecision.mandatory &&
        isWithinQuietHours(prefs.quietHoursStart, prefs.quietHoursEnd, input.nowDate || new Date())
      ) {
        fallbackReason = 'Customer quiet hours active; deferred push and stored in-app.';
      } else {
        const [subs, fcmTokens] = await Promise.all([
          webPushService.listActiveSubscriptions(ctx, input.customerId),
          fcmPushService.listActiveCustomerTokens(ctx, input.customerId),
        ]);
        if (subs.length === 0 && fcmTokens.length === 0) {
          fallbackReason = 'No active browser push devices registered; stored as in-app fallback.';
        } else {
          // Never duplicate raw p256dh/authSecret or raw FCM registration tokens into comm_outbox_messages;
          // live encryption keys and FCM tokens are resolved from their dedicated tables at dispatch time.
          const customerTag = normalizedDedupeKey
            ? `ntf:${normalizedDedupeKey.slice(0, 80)}`
            : `notif:${id}`;
          const customerRequireInteraction =
            priority === 'CRITICAL' ||
            smartDecision.requireInteraction ||
            ['APPOINTMENT_REMINDER', 'BOOKING_CONFIRMED', 'BOOKING_UPDATE'].includes(normalizedEventType);
          const createdEpochMs = Date.parse(now) || Date.now();
          const linkedUpdateId =
            input.metadata && typeof input.metadata.updateId === 'string' && input.metadata.updateId.trim()
              ? input.metadata.updateId.trim()
              : null;
          const safePushImage = sanitizePublicNotificationImageUrl(
            input.imageUrl ??
              (input.metadata && typeof input.metadata.imageUrl === 'string' ? input.metadata.imageUrl : null)
          );
          const safeSection = extractSafeRelationshipSection(input.deepLink) || smartDecision.defaultSection;
          // Never store raw `/r/<token>` customer credentials inside outbox JSON; worker signs an opaque launch URL at dispatch time.
          const outboxSafeDeepLink =
            input.deepLink && !containsRawRelationshipSpaceToken(input.deepLink) ? input.deepLink : null;

          // Customer Relationship Space FCM targets (strictly isolated to CUSTOMER audience)
          for (const tok of fcmTokens.slice(0, 10)) {
            pushTargets.push({
              customerId: input.customerId,
              providerName: 'firebase_fcm',
              messageCategory: 'NOTIFICATION',
              recipientAddress: `fcm:${tok.id}`,
              payload: {
                pushProvider: 'FCM',
                fcmTokenId: tok.id,
                deepLink: outboxSafeDeepLink,
                ...(safeSection ? { section: safeSection } : {}),
                ...(safePushImage ? { image: safePushImage } : {}),
                notificationId: id,
                ...(linkedUpdateId ? { updateId: linkedUpdateId } : {}),
                priority,
                smartPriority: smartDecision.smartPriority,
                mandatory: smartDecision.mandatory,
                ...(!linkedUpdateId ? { actionLabel: smartDecision.actionLabel } : {}),
                category: normalizedEventType,
                tag: customerTag,
                timestamp: createdEpochMs,
                requireInteraction: customerRequireInteraction,
                audienceType: 'CUSTOMER',
              },
              idempotencyKey: normalizedDedupeKey
                ? `fcm:${normalizedDedupeKey}:${tok.id}`
                : `fcm:${id}:${tok.id}`,
            });
          }

          // Existing standards-based VAPID Web Push subscriptions (preserved untouched)
          for (const sub of subs.slice(0, 5)) {
            pushTargets.push({
              customerId: input.customerId,
              providerName: null,
              messageCategory: 'NOTIFICATION',
              recipientAddress: sub.endpoint,
              payload: {
                pushProvider: 'VAPID',
                deepLink: outboxSafeDeepLink,
                ...(safeSection ? { section: safeSection } : {}),
                ...(safePushImage ? { image: safePushImage } : {}),
                notificationId: id,
                ...(linkedUpdateId ? { updateId: linkedUpdateId } : {}),
                priority,
                smartPriority: smartDecision.smartPriority,
                mandatory: smartDecision.mandatory,
                ...(!linkedUpdateId ? { actionLabel: smartDecision.actionLabel } : {}),
                category: normalizedEventType,
                tag: customerTag,
                timestamp: createdEpochMs,
                requireInteraction: customerRequireInteraction,
                subscriptionId: sub.id,
                audienceType: 'CUSTOMER',
              },
              idempotencyKey: normalizedDedupeKey
                ? `push:${normalizedDedupeKey}:${sub.id}`
                : `push:${id}:${sub.id}`,
            });
          }
        }
      }
    }

    if (input.audienceType === 'STAFF') {
      const categoryKey = mapEventTypeToStaffCategory(input.eventType);
      const staffSubs = await webPushService.listActiveStaffSubscriptions(ctx, input.userId || null);
      if (staffSubs.length === 0) {
        fallbackReason = 'No active staff browser push subscriptions registered; stored in-app.';
      } else {
        const prefCache = new Map<string, Awaited<ReturnType<typeof webPushService.getStaffPreferences>>>();
        for (const sub of staffSubs.slice(0, 15)) {
          let prefs = prefCache.get(sub.userId);
          if (!prefs) {
            prefs = await webPushService.getStaffPreferences(ctx, sub.userId);
            prefCache.set(sub.userId, prefs);
          }
          if (!prefs.pushEnabled || !prefs.categories[categoryKey]) continue;
          pushTargets.push({
            customerId: null,
            messageCategory: 'STAFF_NOTIFICATION',
            recipientAddress: sub.endpoint,
            payload: {
              deepLink: input.deepLink || `/workspaces/${ctx.organizationId}/notifications`,
              notificationId: id,
              priority,
              category: categoryKey,
              playSound: prefs.soundEnabled,
              subscriptionId: sub.id,
              audienceType: 'STAFF',
              userId: sub.userId,
            },
            idempotencyKey: normalizedDedupeKey
              ? `staffpush:${normalizedDedupeKey}:${sub.id}`
              : `staffpush:${id}:${sub.id}`,
          });
        }
        if (pushTargets.length === 0) {
          fallbackReason = `Staff browser push skipped per user notification preferences (${categoryKey}); stored in-app.`;
        }
      }
    }

    let notification: NotificationRecord;
    let deduplicated = false;
    let webPushQueued = false;
    let queuedOutboxMessageIds: string[] = [];

    if (isPostgresEnabled()) {
      // Single atomic PostgreSQL transaction:
      // 1) Insert-first deduplication via ON CONFLICT (organization_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
      //    (PG serializes concurrent same-key writers at the unique index and lets all unrelated SQL errors propagate).
      // 2) Only the winning writer inserts corresponding comm_outbox_messages inside the SAME transaction.
      // 3) If outbox insertion fails, the entire transaction rolls back — zero orphan notification or outbox rows.
      const txResult = await runScopedWrite(ctx, async db => {
        const insRes = await db.query<any>(
          `INSERT INTO viyaan_notifications (
             id, organization_id, audience_type, customer_id, user_id, event_type, priority,
             title, body, deep_link, group_key, dedupe_key, is_read, delivery_channel, outbox_message_id, metadata_json, created_at
           ) VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, FALSE, 'IN_APP', NULL, $13::jsonb, $14::timestamptz)
           ON CONFLICT (organization_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
           RETURNING *`,
          [
            id,
            ctx.organizationId,
            input.audienceType,
            input.customerId ?? null,
            input.userId ?? null,
            normalizedEventType,
            priority,
            normalizedTitle,
            normalizedBody,
            input.deepLink ?? null,
            input.groupKey ?? null,
            normalizedDedupeKey,
            metadataStr,
            now,
          ]
        );

        if (!insRes.rows[0]) {
          // Concurrent duplicate lost the unique index race — fetch the committed owner row and skip outbox writes.
          const existingRes = await db.query<any>(
            `SELECT * FROM viyaan_notifications WHERE organization_id = $1::uuid AND dedupe_key = $2 LIMIT 1`,
            [ctx.organizationId, normalizedDedupeKey]
          );
          if (!existingRes.rows[0]) {
            throw new Error('Notification insert conflicted on dedupe_key but existing row could not be located.');
          }
          return {
            notification: mapNotifRow(existingRes.rows[0]),
            deduplicated: true,
            webPushQueued: false,
          };
        }

        let row = insRes.rows[0];
        let deliveryChannel: 'IN_APP' | 'WEB_PUSH' = 'IN_APP';
        let outboxMessageId: string | null = null;
        let queued = false;
        const queuedIds: string[] = [];
        let suppressedReason: string | null = null;

        for (const target of pushTargets) {
          const enq = await universalCommEngine.enqueueMessage(ctx, {
            customerId: target.customerId,
            channel: 'WEB_PUSH',
            providerName: target.providerName ?? null,
            messageCategory: target.messageCategory,
            recipientAddress: target.recipientAddress,
            subject: input.title,
            bodyText: input.body,
            payload: target.payload,
            idempotencyKey: target.idempotencyKey,
            nowDate: input.nowDate,
            tx: db,
            deferWorkerDrain: true,
          });
          if (!enq.suppressed) {
            deliveryChannel = 'WEB_PUSH';
            if (!outboxMessageId) outboxMessageId = enq.message.id;
            queuedIds.push(enq.message.id);
            queued = true;
          } else if (!suppressedReason) {
            suppressedReason = enq.message.errorMessage || enq.message.errorCode || 'Push notification suppressed by delivery policy.';
          }
        }

        if (queued && outboxMessageId) {
          const updRes = await db.query<any>(
            `UPDATE viyaan_notifications
             SET delivery_channel = $1, outbox_message_id = $2
             WHERE organization_id = $3::uuid AND id = $4
             RETURNING *`,
            [deliveryChannel, outboxMessageId, ctx.organizationId, id]
          );
          if (updRes.rows[0]) row = updRes.rows[0];
        }

        return {
          notification: mapNotifRow(row),
          deduplicated: false,
          webPushQueued: queued,
          queuedOutboxMessageIds: queuedIds,
          suppressedReason: !queued ? suppressedReason : null,
        };
      });

      notification = txResult.notification;
      deduplicated = txResult.deduplicated;
      webPushQueued = txResult.webPushQueued;
      queuedOutboxMessageIds = txResult.queuedOutboxMessageIds || [];
      if (!webPushQueued && !fallbackReason && txResult.suppressedReason) {
        fallbackReason = txResult.suppressedReason;
      }
    } else {
      // Pre-evaluate read-only send policies so SQLite write transaction remains 100% synchronous & atomic.
      const sqliteTargetsWithPolicies: Array<{
        target: PendingPushTarget;
        policy: { allowed: boolean; reasonCode?: string; reason?: string };
      }> = [];
      for (const target of pushTargets) {
        const policy = await evaluateDeterministicSendPolicy(ctx, {
          organizationId: ctx.organizationId,
          customerId: target.customerId,
          channel: 'WEB_PUSH',
          recipientAddress: target.recipientAddress,
          messageCategory: target.messageCategory,
          nowDate: input.nowDate,
          isMandatory: Boolean(target.payload?.mandatory),
        });
        sqliteTargetsWithPolicies.push({ target, policy });
      }

      const db = getDb();
      const txResult = db.transaction(() => {
        const insInfo = db
          .prepare(
            `INSERT INTO viyaan_notifications (
               id, organization_id, audience_type, customer_id, user_id, event_type, priority,
               title, body, deep_link, group_key, dedupe_key, is_read, delivery_channel, outbox_message_id, metadata_json, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'IN_APP', NULL, ?, ?)
             ON CONFLICT(organization_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`
          )
          .run(
            id,
            ctx.organizationId,
            input.audienceType,
            input.customerId ?? null,
            input.userId ?? null,
            normalizedEventType,
            priority,
            normalizedTitle,
            normalizedBody,
            input.deepLink ?? null,
            input.groupKey ?? null,
            normalizedDedupeKey,
            metadataStr,
            now
          );

        if (insInfo.changes === 0) {
          const existingRow = db
            .prepare(`SELECT * FROM viyaan_notifications WHERE organization_id = ? AND dedupe_key = ?`)
            .get(ctx.organizationId, normalizedDedupeKey);
          if (!existingRow) {
            throw new Error('SQLite notification insert conflicted on dedupe_key but existing row was not found.');
          }
          return {
            notification: mapNotifRow(existingRow),
            deduplicated: true,
            webPushQueued: false,
          };
        }

        let deliveryChannel: 'IN_APP' | 'WEB_PUSH' = 'IN_APP';
        let outboxMessageId: string | null = null;
        let queued = false;
        const queuedIds: string[] = [];
        let suppressedReason: string | null = null;

        for (const { target, policy } of sqliteTargetsWithPolicies) {
          const enq = universalCommEngine.enqueueMessageInSqliteTx(
            ctx,
            {
              customerId: target.customerId,
              channel: 'WEB_PUSH',
              providerName: target.providerName ?? null,
              messageCategory: target.messageCategory,
              recipientAddress: target.recipientAddress,
              subject: input.title,
              bodyText: input.body,
              payload: target.payload,
              idempotencyKey: target.idempotencyKey,
            },
            policy
          );
          if (!enq.suppressed) {
            deliveryChannel = 'WEB_PUSH';
            if (!outboxMessageId) outboxMessageId = enq.message.id;
            queuedIds.push(enq.message.id);
            queued = true;
          } else if (!suppressedReason) {
            suppressedReason = enq.message.errorMessage || enq.message.errorCode || 'Push notification suppressed by delivery policy.';
          }
        }

        if (queued && outboxMessageId) {
          db.prepare(
            `UPDATE viyaan_notifications
             SET delivery_channel = ?, outbox_message_id = ?
             WHERE organization_id = ? AND id = ?`
          ).run(deliveryChannel, outboxMessageId, ctx.organizationId, id);
        }

        const row = db.prepare(`SELECT * FROM viyaan_notifications WHERE id = ?`).get(id);
        return {
          notification: mapNotifRow(row),
          deduplicated: false,
          webPushQueued: queued,
          queuedOutboxMessageIds: queuedIds,
          suppressedReason: !queued ? suppressedReason : null,
        };
      })();

      notification = txResult.notification;
      deduplicated = txResult.deduplicated;
      webPushQueued = txResult.webPushQueued;
      queuedOutboxMessageIds = txResult.queuedOutboxMessageIds || [];
      if (!webPushQueued && !fallbackReason && txResult.suppressedReason) {
        fallbackReason = txResult.suppressedReason;
      }
    }

    if (deduplicated) {
      return {
        notification,
        deduplicated: true,
        webPushQueued: false,
        fallbackReason: 'Deduplicated identical notification event.',
      };
    }

    if (webPushQueued) {
      import('../../workers/commWorker.ts').then(m => m.triggerInProcessCommWorkerDrain()).catch(() => {});
    }

    // Best-effort realtime broadcast after durable commit; failures never invalidate the committed notification.
    try {
      publishConnectEvent({
        type: 'notification.created',
        organizationId: notification.organizationId,
        audience: notification.audienceType === 'CUSTOMER' && notification.customerId ? 'STAFF_AND_CUSTOMER' : 'STAFF_ONLY',
        customerId: notification.audienceType === 'CUSTOMER' ? notification.customerId : null,
        payload: {
          notification,
        },
      });
    } catch (rtErr: any) {
      console.warn('[Notifications] Best-effort realtime publish (notification.created) failed:', rtErr?.message || rtErr);
    }

    return {
      notification,
      deduplicated: false,
      webPushQueued,
      queuedDeviceCount: queuedOutboxMessageIds.length,
      queuedOutboxMessageIds,
      fallbackReason,
    };
  },

  async listStaffNotifications(
    ctx: ScopeContext,
    filters: { unreadOnly?: boolean; priority?: string; limit?: number } = {}
  ): Promise<{ notifications: NotificationRecord[]; unreadCount: number }> {
    assertStaffContext(ctx);
    const userId = 'userId' in ctx && ctx.userId ? ctx.userId : null;
    const limit = Math.max(1, Math.min(100, filters.limit || 40));

    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const clauses = ['organization_id = $1::uuid', `audience_type = 'STAFF'`];
        const params: unknown[] = [ctx.organizationId];
        if (userId) {
          params.push(userId);
          clauses.push(`(user_id IS NULL OR user_id = $${params.length})`);
        } else {
          clauses.push('user_id IS NULL');
        }
        if (filters.unreadOnly) clauses.push('is_read = FALSE');
        if (filters.priority) {
          params.push(filters.priority.toUpperCase());
          clauses.push(`priority = $${params.length}`);
        }
        params.push(limit);
        const rowsRes = await db.query<any>(
          `SELECT * FROM viyaan_notifications WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT $${params.length}`,
          params
        );
        const unreadRes = await db.query<{ c: string }>(
          `SELECT COUNT(*)::text AS c FROM viyaan_notifications
           WHERE organization_id = $1::uuid AND audience_type = 'STAFF' AND is_read = FALSE AND ${
             userId ? '(user_id IS NULL OR user_id = $2)' : 'user_id IS NULL'
           }`,
          userId ? [ctx.organizationId, userId] : [ctx.organizationId]
        );
        return {
          notifications: rowsRes.rows.map(mapNotifRow),
          unreadCount: Number(unreadRes.rows[0]?.c || 0),
        };
      });
    }

    const db = getDb();
    const clauses = [
      'organization_id = ?',
      `audience_type = 'STAFF'`,
      userId ? '(user_id IS NULL OR user_id = ?)' : 'user_id IS NULL',
    ];
    const params: unknown[] = userId ? [ctx.organizationId, userId] : [ctx.organizationId];
    if (filters.unreadOnly) clauses.push('is_read = 0');
    if (filters.priority) {
      clauses.push('priority = ?');
      params.push(filters.priority.toUpperCase());
    }
    const rows = db
      .prepare(`SELECT * FROM viyaan_notifications WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, limit) as any[];
    const unread = db
      .prepare(
        `SELECT COUNT(*) AS c FROM viyaan_notifications
         WHERE organization_id = ? AND audience_type = 'STAFF' AND is_read = 0 AND ${userId ? '(user_id IS NULL OR user_id = ?)' : 'user_id IS NULL'}`
      )
      .get(...(userId ? [ctx.organizationId, userId] : [ctx.organizationId])) as { c: number };
    return {
      notifications: rows.map(mapNotifRow),
      unreadCount: Number(unread?.c || 0),
    };
  },

  async listCustomerNotifications(
    organizationId: string,
    customerId: string,
    opts: { unreadOnly?: boolean; limit?: number; offset?: number } = {}
  ): Promise<{
    notifications: NotificationRecord[];
    unreadCount: number;
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
  }> {
    const limit = Math.max(1, Math.min(100, Math.floor(opts.limit || 40)));
    const offset = Math.max(0, Math.min(10_000, Math.floor(opts.offset || 0)));
    if (isPostgresEnabled()) {
      return withPostgresTransaction(
        { tenantContext: { organizationId, source: 'system' }, readOnly: true },
        async db => {
          const clauses = ['organization_id = $1::uuid', `audience_type = 'CUSTOMER'`, 'customer_id = $2'];
          if (opts.unreadOnly) clauses.push('is_read = FALSE');
          const rowsRes = await db.query<any>(
            `SELECT * FROM viyaan_notifications WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4`,
            [organizationId, customerId, limit, offset]
          );
          const totalRes = await db.query<{ c: string }>(
            `SELECT COUNT(*)::text AS c FROM viyaan_notifications WHERE ${clauses.join(' AND ')}`,
            [organizationId, customerId]
          );
          const unreadRes = await db.query<{ c: string }>(
            `SELECT COUNT(*)::text AS c FROM viyaan_notifications
             WHERE organization_id = $1::uuid AND audience_type = 'CUSTOMER' AND customer_id = $2 AND is_read = FALSE`,
            [organizationId, customerId]
          );
          const total = Number(totalRes.rows[0]?.c || 0);
          const notifications = rowsRes.rows.map(mapNotifRow);
          return {
            notifications,
            unreadCount: Number(unreadRes.rows[0]?.c || 0),
            total,
            limit,
            offset,
            hasMore: offset + notifications.length < total,
          };
        }
      );
    }

    const db = getDb();
    const clauses = ['organization_id = ?', `audience_type = 'CUSTOMER'`, 'customer_id = ?'];
    const params: unknown[] = [organizationId, customerId];
    if (opts.unreadOnly) clauses.push('is_read = 0');
    const rows = db
      .prepare(`SELECT * FROM viyaan_notifications WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as any[];
    const totalRow = db
      .prepare(`SELECT COUNT(*) AS c FROM viyaan_notifications WHERE ${clauses.join(' AND ')}`)
      .get(...params) as { c: number };
    const unread = db
      .prepare(
        `SELECT COUNT(*) AS c FROM viyaan_notifications
         WHERE organization_id = ? AND audience_type = 'CUSTOMER' AND customer_id = ? AND is_read = 0`
      )
      .get(organizationId, customerId) as { c: number };
    const total = Number(totalRow?.c || 0);
    const notifications = rows.map(mapNotifRow);
    return {
      notifications,
      unreadCount: Number(unread?.c || 0),
      total,
      limit,
      offset,
      hasMore: offset + notifications.length < total,
    };
  },

  async markRead(
    organizationId: string,
    audienceType: NotificationAudience,
    notificationId: string,
    scope: { customerId?: string; userId?: string } = {}
  ): Promise<NotificationRecord> {
    const now = new Date().toISOString();
    let updated: NotificationRecord;
    if (isPostgresEnabled()) {
      updated = await withPostgresTransaction({ tenantContext: { organizationId, source: 'system' } }, async db => {
        const clauses = ['organization_id = $1::uuid', 'audience_type = $2', 'id = $3'];
        const params: unknown[] = [organizationId, audienceType, notificationId];
        if (audienceType === 'CUSTOMER' && scope.customerId) {
          params.push(scope.customerId);
          clauses.push(`customer_id = $${params.length}`);
        }
        params.push(now);
        const res = await db.query<any>(
          `UPDATE viyaan_notifications SET is_read = TRUE, read_at = $${params.length}::timestamptz
           WHERE ${clauses.join(' AND ')} RETURNING *`,
          params
        );
        if (!res.rows[0]) {
          throw new TenantDomainError(404, 'NOTIFICATION_NOT_FOUND', 'Notification not found.');
        }
        return mapNotifRow(res.rows[0]);
      });
    } else {
      const db = getDb();
      const clauses = ['organization_id = ?', 'audience_type = ?', 'id = ?'];
      const params: unknown[] = [organizationId, audienceType, notificationId];
      if (audienceType === 'CUSTOMER' && scope.customerId) {
        clauses.push('customer_id = ?');
        params.push(scope.customerId);
      }
      const info = db
        .prepare(`UPDATE viyaan_notifications SET is_read = 1, read_at = ? WHERE ${clauses.join(' AND ')}`)
        .run(now, ...params);
      if (info.changes === 0) {
        throw new TenantDomainError(404, 'NOTIFICATION_NOT_FOUND', 'Notification not found.');
      }
      updated = mapNotifRow(db.prepare(`SELECT * FROM viyaan_notifications WHERE id = ?`).get(notificationId));
    }

    try {
      publishConnectEvent({
        type: 'notification.updated',
        organizationId,
        audience: audienceType === 'CUSTOMER' && (updated.customerId || scope.customerId) ? 'STAFF_AND_CUSTOMER' : 'STAFF_ONLY',
        customerId: audienceType === 'CUSTOMER' ? (updated.customerId || scope.customerId || null) : null,
        payload: {
          action: 'READ',
          notificationId: updated.id,
          audienceType,
          customerId: updated.customerId,
          userId: updated.userId,
          isRead: true,
          readAt: updated.readAt || now,
        },
      });
    } catch (rtErr: any) {
      console.warn('[Notifications] Best-effort realtime publish (notification.updated:READ) failed:', rtErr?.message || rtErr);
    }

    return updated;
  },

  async markAllRead(
    organizationId: string,
    audienceType: NotificationAudience,
    scope: { customerId?: string; userId?: string } = {}
  ): Promise<number> {
    const now = new Date().toISOString();
    let updatedCount = 0;
    if (isPostgresEnabled()) {
      updatedCount = await withPostgresTransaction({ tenantContext: { organizationId, source: 'system' } }, async db => {
        if (audienceType === 'CUSTOMER' && scope.customerId) {
          const r = await db.query(
            `UPDATE viyaan_notifications SET is_read = TRUE, read_at = $1::timestamptz
             WHERE organization_id = $2::uuid AND audience_type = 'CUSTOMER' AND customer_id = $3 AND is_read = FALSE`,
            [now, organizationId, scope.customerId]
          );
          return r.rowCount || 0;
        }
        if (scope.userId) {
          const r = await db.query(
            `UPDATE viyaan_notifications SET is_read = TRUE, read_at = $1::timestamptz
             WHERE organization_id = $2::uuid AND audience_type = 'STAFF' AND (user_id IS NULL OR user_id = $3) AND is_read = FALSE`,
            [now, organizationId, scope.userId]
          );
          return r.rowCount || 0;
        }
        const r = await db.query(
          `UPDATE viyaan_notifications SET is_read = TRUE, read_at = $1::timestamptz
           WHERE organization_id = $2::uuid AND audience_type = 'STAFF' AND is_read = FALSE`,
          [now, organizationId]
        );
        return r.rowCount || 0;
      });
    } else {
      const db = getDb();
      if (audienceType === 'CUSTOMER' && scope.customerId) {
        updatedCount = db
          .prepare(
            `UPDATE viyaan_notifications SET is_read = 1, read_at = ?
             WHERE organization_id = ? AND audience_type = 'CUSTOMER' AND customer_id = ? AND is_read = 0`
          )
          .run(now, organizationId, scope.customerId).changes;
      } else if (scope.userId) {
        updatedCount = db
          .prepare(
            `UPDATE viyaan_notifications SET is_read = 1, read_at = ?
             WHERE organization_id = ? AND audience_type = 'STAFF' AND (user_id IS NULL OR user_id = ?) AND is_read = 0`
          )
          .run(now, organizationId, scope.userId).changes;
      } else {
        updatedCount = db
          .prepare(`UPDATE viyaan_notifications SET is_read = 1, read_at = ? WHERE organization_id = ? AND audience_type = 'STAFF' AND is_read = 0`)
          .run(now, organizationId).changes;
      }
    }

    if (updatedCount > 0) {
      try {
        publishConnectEvent({
          type: 'notification.updated',
          organizationId,
          audience: audienceType === 'CUSTOMER' && scope.customerId ? 'STAFF_AND_CUSTOMER' : 'STAFF_ONLY',
          customerId: audienceType === 'CUSTOMER' ? (scope.customerId || null) : null,
          payload: {
            action: 'READ_ALL',
            audienceType,
            customerId: scope.customerId || null,
            userId: scope.userId || null,
            updatedCount,
            readAt: now,
          },
        });
      } catch (rtErr: any) {
        console.warn('[Notifications] Best-effort realtime publish (notification.updated:READ_ALL) failed:', rtErr?.message || rtErr);
      }
    }

    return updatedCount;
  },

  async clearStaffNotifications(ctx: ScopeContext): Promise<number> {
    assertStaffContext(ctx);
    const userId = 'userId' in ctx && ctx.userId ? ctx.userId : null;
    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = userId
          ? await db.query(
              `DELETE FROM viyaan_notifications WHERE organization_id = $1::uuid AND audience_type = 'STAFF' AND (user_id IS NULL OR user_id = $2)`,
              [ctx.organizationId, userId]
            )
          : await db.query(
              `DELETE FROM viyaan_notifications WHERE organization_id = $1::uuid AND audience_type = 'STAFF'`,
              [ctx.organizationId]
            );
        return res.rowCount || 0;
      });
    }
    const db = getDb();
    return userId
      ? db
          .prepare(`DELETE FROM viyaan_notifications WHERE organization_id = ? AND audience_type = 'STAFF' AND (user_id IS NULL OR user_id = ?)`)
          .run(ctx.organizationId, userId).changes
      : db
          .prepare(`DELETE FROM viyaan_notifications WHERE organization_id = ? AND audience_type = 'STAFF'`)
          .run(ctx.organizationId).changes;
  },

  /**
   * Executes a REAL end-to-end encrypted Web Push test for the requesting staff user's active devices.
   * Never fakes success with an in-app toast when no browser push subscription is active or push service rejects it.
   */
  async sendTestPushForStaff(
    ctx: ScopeContext,
    fetchImpl?: typeof fetch
  ): Promise<{
    notification: NotificationRecord;
    totalDevices: number;
    deliveredDevices: number;
    expiredDevices: number;
    failedDevices: number;
    results: Array<{
      subscriptionId: string;
      deviceLabel: string | null;
      status: 'ACCEPTED_BY_PUSH_SERVICE' | 'EXPIRED' | 'FAILED';
      errorCode?: string;
      errorMessage?: string;
    }>;
  }> {
    assertStaffContext(ctx);
    const userId = 'userId' in ctx && ctx.userId ? ctx.userId : null;
    if (!userId) {
      throw new TenantDomainError(401, 'STAFF_USER_REQUIRED', 'Authenticated staff user is required.');
    }
    const subs = await webPushService.listActiveStaffSubscriptions(ctx, userId);
    const prefs = await webPushService.getStaffPreferences(ctx, userId);
    const emitted = await this.emitNotification(ctx, {
      audienceType: 'STAFF',
      userId,
      eventType: 'SYSTEM_ALERT',
      priority: 'RELEVANT',
      title: 'VIYAAN AI — Verified Web Push Test',
      body: `End-to-end encrypted RFC 8291 Web Push verified at ${new Date().toLocaleTimeString()}. Click to open Notifications.`,
      deepLink: `/workspaces/${ctx.organizationId}/notifications`,
      metadata: { isTestPush: true },
    });

    const results: Array<{
      subscriptionId: string;
      deviceLabel: string | null;
      status: 'ACCEPTED_BY_PUSH_SERVICE' | 'EXPIRED' | 'FAILED';
      errorCode?: string;
      errorMessage?: string;
    }> = [];
    let deliveredDevices = 0;
    let expiredDevices = 0;
    let failedDevices = 0;

    for (const sub of subs) {
      const res = await webPushService.dispatchWebPush({
        organizationId: ctx.organizationId,
        endpoint: sub.endpoint,
        p256dh: sub.p256dh,
        authSecret: sub.authSecret,
        title: emitted.notification.title,
        body: emitted.notification.body,
        url: emitted.notification.deepLink,
        tag: `viyaan-test-${Date.now()}`,
        category: 'systemAlert',
        playSound: prefs.soundEnabled,
        isMock: process.env.NODE_ENV === 'test' && !fetchImpl,
        fetchImpl,
      });
      if (res.accepted) deliveredDevices++;
      else if (res.pushDeliveryStatus === 'EXPIRED') expiredDevices++;
      else failedDevices++;
      results.push({
        subscriptionId: sub.id,
        deviceLabel: sub.deviceLabel,
        status: res.pushDeliveryStatus,
        errorCode: res.errorCode,
        errorMessage: res.errorMessage,
      });
    }

    return {
      notification: emitted.notification,
      totalDevices: subs.length,
      deliveredDevices,
      expiredDevices,
      failedDevices,
      results,
    };
  },
};

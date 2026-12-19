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
import { isWithinQuietHours, universalCommEngine } from '../communications/universalCommEngine.ts';
import { webPushService } from '../communications/webPushService.ts';
import { TenantDomainError } from '../tenant/types.ts';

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
}

function mapNotifRow(r: any): NotificationRecord {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    audienceType: r.audience_type as NotificationAudience,
    customerId: r.customer_id ? String(r.customer_id) : null,
    userId: r.user_id ? String(r.user_id) : null,
    eventType: String(r.event_type),
    priority: r.priority as NotificationPriority,
    title: String(r.title),
    body: String(r.body),
    deepLink: r.deep_link ?? null,
    groupKey: r.group_key ?? null,
    dedupeKey: r.dedupe_key ?? null,
    isRead: Boolean(r.is_read),
    readAt: r.read_at ? String(r.read_at) : null,
    deliveryChannel: r.delivery_channel,
    outboxMessageId: r.outbox_message_id ?? null,
    metadata:
      r.metadata_json && typeof r.metadata_json === 'object'
        ? r.metadata_json
        : typeof r.metadata_json === 'string'
        ? JSON.parse(r.metadata_json || '{}')
        : {},
    createdAt: String(r.created_at),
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
    fallbackReason?: string | null;
  }> {
    assertStaffContext(ctx);

    if (input.dedupeKey) {
      const existing = isPostgresEnabled()
        ? await runScopedRead(ctx, async db => {
            const r = await db.query<any>(
              `SELECT * FROM viyaan_notifications WHERE organization_id = $1::uuid AND dedupe_key = $2 LIMIT 1`,
              [ctx.organizationId, input.dedupeKey]
            );
            return r.rows[0] || null;
          })
        : getDb()
            .prepare(`SELECT * FROM viyaan_notifications WHERE organization_id = ? AND dedupe_key = ?`)
            .get(ctx.organizationId, input.dedupeKey);
      if (existing) {
        return {
          notification: mapNotifRow(existing),
          deduplicated: true,
          webPushQueued: false,
          fallbackReason: 'Deduplicated identical notification event.',
        };
      }
    }

    const priority = input.priority || classifyNotificationPriority(input.eventType);
    const id = `vntf_${crypto.randomUUID().slice(0, 12)}`;
    const now = (input.nowDate || new Date()).toISOString();

    let deliveryChannel: 'IN_APP' | 'WEB_PUSH' = 'IN_APP';
    let outboxMessageId: string | null = null;
    let webPushQueued = false;
    let fallbackReason: string | null = null;

    // Attempt Priority 1 native Web Push for CUSTOMER notifications when explicitly opted in + active device exists
    if (input.audienceType === 'CUSTOMER' && input.customerId) {
      const prefs = await universalCommEngine.getNotificationPreferences(ctx, input.customerId);
      if (prefs.optedOutAll) {
        fallbackReason = 'Customer opted out of all push notifications; stored in-app only.';
      } else if (!prefs.webPushEnabled) {
        fallbackReason = 'Browser notifications not enabled by customer; stored as in-app fallback.';
      } else if (isWithinQuietHours(prefs.quietHoursStart, prefs.quietHoursEnd, input.nowDate || new Date())) {
        fallbackReason = 'Customer quiet hours active; deferred push and stored in-app.';
      } else {
        const subs = await webPushService.listActiveSubscriptions(ctx, input.customerId);
        if (subs.length === 0) {
          fallbackReason = 'No active browser push devices registered; stored as in-app fallback.';
        } else {
          // Enqueue push notification for each active subscribed device via Phase 5 durable outbox
          for (const sub of subs.slice(0, 5)) {
            const enq = await universalCommEngine.enqueueMessage(ctx, {
              customerId: input.customerId,
              channel: 'WEB_PUSH',
              messageCategory: 'NOTIFICATION',
              recipientAddress: sub.endpoint,
              subject: input.title,
              bodyText: input.body,
              payload: { deepLink: input.deepLink || null, notificationId: id, priority },
              idempotencyKey: input.dedupeKey ? `push:${input.dedupeKey}:${sub.id}` : `push:${id}:${sub.id}`,
              nowDate: input.nowDate,
            });
            if (!enq.suppressed) {
              deliveryChannel = 'WEB_PUSH';
              outboxMessageId = enq.message.id;
              webPushQueued = true;
            }
          }
        }
      }
    }

    if (isPostgresEnabled()) {
      const inserted = await runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `INSERT INTO viyaan_notifications (
             id, organization_id, audience_type, customer_id, user_id, event_type, priority,
             title, body, deep_link, group_key, dedupe_key, is_read, delivery_channel, outbox_message_id, metadata_json, created_at
           ) VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, FALSE, $13, $14, $15::jsonb, $16::timestamptz)
           RETURNING *`,
          [
            id,
            ctx.organizationId,
            input.audienceType,
            input.customerId ?? null,
            input.userId ?? null,
            input.eventType.trim().toUpperCase(),
            priority,
            input.title.trim().slice(0, 180),
            input.body.trim().slice(0, 1000),
            input.deepLink ?? null,
            input.groupKey ?? null,
            input.dedupeKey ?? null,
            deliveryChannel,
            outboxMessageId,
            JSON.stringify(input.metadata || {}),
            now,
          ]
        );
        return res.rows[0];
      });
      return {
        notification: mapNotifRow(inserted),
        deduplicated: false,
        webPushQueued,
        fallbackReason,
      };
    }

    const db = getDb();
    db.prepare(
      `INSERT INTO viyaan_notifications (
         id, organization_id, audience_type, customer_id, user_id, event_type, priority,
         title, body, deep_link, group_key, dedupe_key, is_read, delivery_channel, outbox_message_id, metadata_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`
    ).run(
      id,
      ctx.organizationId,
      input.audienceType,
      input.customerId ?? null,
      input.userId ?? null,
      input.eventType.trim().toUpperCase(),
      priority,
      input.title.trim().slice(0, 180),
      input.body.trim().slice(0, 1000),
      input.deepLink ?? null,
      input.groupKey ?? null,
      input.dedupeKey ?? null,
      deliveryChannel,
      outboxMessageId,
      JSON.stringify(input.metadata || {}),
      now
    );

    const row = db.prepare(`SELECT * FROM viyaan_notifications WHERE id = ?`).get(id);
    return {
      notification: mapNotifRow(row),
      deduplicated: false,
      webPushQueued,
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
    opts: { unreadOnly?: boolean; limit?: number } = {}
  ): Promise<{ notifications: NotificationRecord[]; unreadCount: number }> {
    const limit = Math.max(1, Math.min(100, opts.limit || 40));
    if (isPostgresEnabled()) {
      return withPostgresTransaction(
        { tenantContext: { organizationId, source: 'system' }, readOnly: true },
        async db => {
          const clauses = ['organization_id = $1::uuid', `audience_type = 'CUSTOMER'`, 'customer_id = $2'];
          if (opts.unreadOnly) clauses.push('is_read = FALSE');
          const rowsRes = await db.query<any>(
            `SELECT * FROM viyaan_notifications WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT $3`,
            [organizationId, customerId, limit]
          );
          const unreadRes = await db.query<{ c: string }>(
            `SELECT COUNT(*)::text AS c FROM viyaan_notifications
             WHERE organization_id = $1::uuid AND audience_type = 'CUSTOMER' AND customer_id = $2 AND is_read = FALSE`,
            [organizationId, customerId]
          );
          return {
            notifications: rowsRes.rows.map(mapNotifRow),
            unreadCount: Number(unreadRes.rows[0]?.c || 0),
          };
        }
      );
    }

    const db = getDb();
    const clauses = ['organization_id = ?', `audience_type = 'CUSTOMER'`, 'customer_id = ?'];
    const params: unknown[] = [organizationId, customerId];
    if (opts.unreadOnly) clauses.push('is_read = 0');
    const rows = db
      .prepare(`SELECT * FROM viyaan_notifications WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, limit) as any[];
    const unread = db
      .prepare(
        `SELECT COUNT(*) AS c FROM viyaan_notifications
         WHERE organization_id = ? AND audience_type = 'CUSTOMER' AND customer_id = ? AND is_read = 0`
      )
      .get(organizationId, customerId) as { c: number };
    return {
      notifications: rows.map(mapNotifRow),
      unreadCount: Number(unread?.c || 0),
    };
  },

  async markRead(
    organizationId: string,
    audienceType: NotificationAudience,
    notificationId: string,
    scope: { customerId?: string; userId?: string } = {}
  ): Promise<NotificationRecord> {
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      return withPostgresTransaction({ tenantContext: { organizationId, source: 'system' } }, async db => {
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
    }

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
    return mapNotifRow(db.prepare(`SELECT * FROM viyaan_notifications WHERE id = ?`).get(notificationId));
  },

  async markAllRead(
    organizationId: string,
    audienceType: NotificationAudience,
    scope: { customerId?: string; userId?: string } = {}
  ): Promise<number> {
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      return withPostgresTransaction({ tenantContext: { organizationId, source: 'system' } }, async db => {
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
    }

    const db = getDb();
    if (audienceType === 'CUSTOMER' && scope.customerId) {
      return db
        .prepare(
          `UPDATE viyaan_notifications SET is_read = 1, read_at = ?
           WHERE organization_id = ? AND audience_type = 'CUSTOMER' AND customer_id = ? AND is_read = 0`
        )
        .run(now, organizationId, scope.customerId).changes;
    }
    if (scope.userId) {
      return db
        .prepare(
          `UPDATE viyaan_notifications SET is_read = 1, read_at = ?
           WHERE organization_id = ? AND audience_type = 'STAFF' AND (user_id IS NULL OR user_id = ?) AND is_read = 0`
        )
        .run(now, organizationId, scope.userId).changes;
    }
    return db
      .prepare(`UPDATE viyaan_notifications SET is_read = 1, read_at = ? WHERE organization_id = ? AND audience_type = 'STAFF' AND is_read = 0`)
      .run(now, organizationId).changes;
  },
};

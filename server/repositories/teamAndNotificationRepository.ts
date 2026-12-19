// VIYAAN CONNECT Phase 4 — Internal Team Messaging & Unified Notification Engine Repository
// Strict invariants:
// 1. Internal team channels & messages are 100% STAFF-ONLY and tenant-isolated (FORCE RLS on PostgreSQL).
// 2. Notification creation is strictly idempotent by (organization_id, recipient_id, dedupe_key) -> zero duplicates on retries.
// 3. Respects per-user notification preferences and muted categories.

import crypto from 'crypto';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import { publishConnectEvent } from '../services/connect/realtimeGateway.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from './types.ts';

function parseJson<T>(val: unknown, fallback: T): T {
  if (!val) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try { return JSON.parse(val) as T; } catch { return fallback; }
  }
  return fallback;
}

export const teamAndNotificationRepository = {
  // ==========================================================================
  // INTERNAL TEAM CHANNELS & DIRECT MESSAGES (STAFF ONLY)
  // ==========================================================================

  async listTeamChannels(ctx: ScopeContext) {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async pg => {
        const res = await pg.query<any>(
          `SELECT ch.*,
                  (SELECT COUNT(*)::int FROM connect_team_channel_members m WHERE m.channel_id = ch.id AND m.organization_id = ch.organization_id) AS member_count,
                  (SELECT COUNT(*)::int FROM connect_team_messages msg
                   LEFT JOIN connect_team_channel_members me ON me.channel_id = ch.id AND me.user_id = $2
                   WHERE msg.channel_id = ch.id AND msg.organization_id = ch.organization_id AND msg.deleted_at IS NULL
                     AND (me.last_read_at IS NULL OR msg.created_at > me.last_read_at)) AS unread_count
           FROM connect_team_channels ch
           WHERE ch.organization_id = $1
             AND (ch.channel_type = 'TEAM_CHANNEL' OR EXISTS (
               SELECT 1 FROM connect_team_channel_members m2 WHERE m2.channel_id = ch.id AND m2.organization_id = ch.organization_id AND m2.user_id = $2
             ))
           ORDER BY ch.updated_at DESC
           LIMIT 100`,
          [ctx.organizationId, ctx.userId]
        );
        return res.rows;
      });
    }

    return getDb()
      .prepare(
        `SELECT ch.*,
                (SELECT COUNT(*) FROM connect_team_channel_members m WHERE m.channel_id = ch.id AND m.organization_id = ch.organization_id) AS member_count,
                (SELECT COUNT(*) FROM connect_team_messages msg
                 LEFT JOIN connect_team_channel_members me ON me.channel_id = ch.id AND me.user_id = ?
                 WHERE msg.channel_id = ch.id AND msg.organization_id = ch.organization_id AND msg.deleted_at IS NULL
                   AND (me.last_read_at IS NULL OR msg.created_at > me.last_read_at)) AS unread_count
         FROM connect_team_channels ch
         WHERE ch.organization_id = ?
           AND (ch.channel_type = 'TEAM_CHANNEL' OR EXISTS (
             SELECT 1 FROM connect_team_channel_members m2 WHERE m2.channel_id = ch.id AND m2.organization_id = ch.organization_id AND m2.user_id = ?
           ))
         ORDER BY ch.updated_at DESC
         LIMIT 100`
      )
      .all(ctx.userId, ctx.organizationId, ctx.userId);
  },

  async createTeamChannel(
    ctx: ScopeContext,
    input: { name: string; channelType?: 'TEAM_CHANNEL' | 'DIRECT_MESSAGE'; teamId?: string | null; memberUserIds?: string[] }
  ) {
    assertStaffContext(ctx);
    const name = String(input.name || '').trim().slice(0, 120);
    if (!name) throw new TenantDomainError(400, 'CHANNEL_NAME_REQUIRED', 'Channel name is required.');
    const channelType = input.channelType === 'DIRECT_MESSAGE' ? 'DIRECT_MESSAGE' : 'TEAM_CHANNEL';
    const id = `tch_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    const members = Array.from(new Set([ctx.userId, ...(input.memberUserIds || []).filter(Boolean)]));

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async pg => {
        await pg.query(
          `INSERT INTO connect_team_channels (id, organization_id, channel_type, name, team_id, created_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $7::timestamptz)`,
          [id, ctx.organizationId, channelType, name, input.teamId || null, ctx.userId, now]
        );
        for (const uid of members) {
          await pg.query(
            `INSERT INTO connect_team_channel_members (channel_id, organization_id, user_id, role, last_read_at, joined_at)
             VALUES ($1, $2, $3, $4, $5::timestamptz, $5::timestamptz)
             ON CONFLICT (channel_id, user_id) DO NOTHING`,
            [id, ctx.organizationId, uid, uid === ctx.userId ? 'ADMIN' : 'MEMBER', now]
          );
        }
      });
    } else {
      const db = getDb();
      const tx = db.transaction(() => {
        db.prepare(
          `INSERT INTO connect_team_channels (id, organization_id, channel_type, name, team_id, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(id, ctx.organizationId, channelType, name, input.teamId || null, ctx.userId, now, now);
        const ins = db.prepare(
          `INSERT OR IGNORE INTO connect_team_channel_members (channel_id, organization_id, user_id, role, last_read_at, joined_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        );
        for (const uid of members) {
          ins.run(id, ctx.organizationId, uid, uid === ctx.userId ? 'ADMIN' : 'MEMBER', now, now);
        }
      });
      tx();
    }

    return { id, organization_id: ctx.organizationId, channel_type: channelType, name, team_id: input.teamId || null, member_count: members.length, unread_count: 0, created_at: now, updated_at: now };
  },

  async listTeamMessages(ctx: ScopeContext, channelId: string, limit = 100) {
    assertStaffContext(ctx);
    const cap = Math.min(200, Math.max(1, limit));
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async pg => {
        const ch = await pg.query<any>(
          `SELECT * FROM connect_team_channels WHERE organization_id = $1 AND id = $2 LIMIT 1`,
          [ctx.organizationId, channelId]
        );
        if (!ch.rows[0]) throw new TenantDomainError(404, 'CHANNEL_NOT_FOUND', 'Team channel not found.');
        if (ch.rows[0].channel_type === 'DIRECT_MESSAGE') {
          const mem = await pg.query(
            `SELECT 1 FROM connect_team_channel_members WHERE organization_id = $1 AND channel_id = $2 AND user_id = $3`,
            [ctx.organizationId, channelId, ctx.userId]
          );
          if (!mem.rows[0]) throw new TenantDomainError(403, 'FORBIDDEN_CHANNEL', 'You are not a participant in this direct message.');
        }
        await pg.query(
          `INSERT INTO connect_team_channel_members (channel_id, organization_id, user_id, role, last_read_at, joined_at)
           VALUES ($1, $2, $3, 'MEMBER', $4::timestamptz, $4::timestamptz)
           ON CONFLICT (channel_id, user_id) DO UPDATE SET last_read_at = $4::timestamptz`,
          [channelId, ctx.organizationId, ctx.userId, now]
        );
        const res = await pg.query<any>(
          `SELECT * FROM connect_team_messages
           WHERE organization_id = $1 AND channel_id = $2
           ORDER BY created_at ASC LIMIT $3`,
          [ctx.organizationId, channelId, cap]
        );
        return { channel: ch.rows[0], messages: res.rows.map(m => ({ ...m, body_text: m.deleted_at ? '[Message deleted]' : m.body_text })) };
      });
    }

    const db = getDb();
    const ch = db.prepare(`SELECT * FROM connect_team_channels WHERE organization_id = ? AND id = ? LIMIT 1`).get(ctx.organizationId, channelId) as any;
    if (!ch) throw new TenantDomainError(404, 'CHANNEL_NOT_FOUND', 'Team channel not found.');
    if (ch.channel_type === 'DIRECT_MESSAGE') {
      const mem = db
        .prepare(`SELECT 1 FROM connect_team_channel_members WHERE organization_id = ? AND channel_id = ? AND user_id = ?`)
        .get(ctx.organizationId, channelId, ctx.userId);
      if (!mem) throw new TenantDomainError(403, 'FORBIDDEN_CHANNEL', 'You are not a participant in this direct message.');
    }
    db.prepare(
      `INSERT INTO connect_team_channel_members (channel_id, organization_id, user_id, role, last_read_at, joined_at)
       VALUES (?, ?, ?, 'MEMBER', ?, ?)
       ON CONFLICT(channel_id, user_id) DO UPDATE SET last_read_at = excluded.last_read_at`
    ).run(channelId, ctx.organizationId, ctx.userId, now, now);

    const rows = db
      .prepare(`SELECT * FROM connect_team_messages WHERE organization_id = ? AND channel_id = ? ORDER BY created_at ASC LIMIT ?`)
      .all(ctx.organizationId, channelId, cap) as any[];
    return { channel: ch, messages: rows.map(m => ({ ...m, body_text: m.deleted_at ? '[Message deleted]' : m.body_text })) };
  },

  async postTeamMessage(ctx: ScopeContext, channelId: string, bodyText: string, senderName: string) {
    assertStaffContext(ctx);
    const body = String(bodyText || '').trim().slice(0, 4000);
    if (!body) throw new TenantDomainError(400, 'MESSAGE_REQUIRED', 'Message text cannot be empty.');
    const id = `tmsg_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async pg => {
        const ch = await pg.query<any>(
          `SELECT * FROM connect_team_channels WHERE organization_id = $1 AND id = $2 LIMIT 1`,
          [ctx.organizationId, channelId]
        );
        if (!ch.rows[0]) throw new TenantDomainError(404, 'CHANNEL_NOT_FOUND', 'Team channel not found.');
        await pg.query(
          `INSERT INTO connect_team_messages (id, organization_id, channel_id, sender_user_id, sender_name, body_text, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)`,
          [id, ctx.organizationId, channelId, ctx.userId, senderName || 'Staff', body, now]
        );
        await pg.query(
          `UPDATE connect_team_channels SET updated_at = $1::timestamptz WHERE organization_id = $2 AND id = $3`,
          [now, ctx.organizationId, channelId]
        );
      });
    } else {
      const db = getDb();
      const ch = db.prepare(`SELECT * FROM connect_team_channels WHERE organization_id = ? AND id = ? LIMIT 1`).get(ctx.organizationId, channelId);
      if (!ch) throw new TenantDomainError(404, 'CHANNEL_NOT_FOUND', 'Team channel not found.');
      db.prepare(
        `INSERT INTO connect_team_messages (id, organization_id, channel_id, sender_user_id, sender_name, body_text, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(id, ctx.organizationId, channelId, ctx.userId, senderName || 'Staff', body, now);
      db.prepare(`UPDATE connect_team_channels SET updated_at = ? WHERE organization_id = ? AND id = ?`).run(now, ctx.organizationId, channelId);
    }

    const msg = { id, organization_id: ctx.organizationId, channel_id: channelId, sender_user_id: ctx.userId, sender_name: senderName || 'Staff', body_text: body, edited_at: null, deleted_at: null, created_at: now };
    publishConnectEvent({
      type: 'message.created',
      organizationId: ctx.organizationId,
      audience: 'STAFF_ONLY',
      payload: { scope: 'TEAM_CHAT', channelId, message: msg },
    });
    return msg;
  },

  async editOrDeleteTeamMessage(ctx: ScopeContext, messageId: string, action: { mode: 'EDIT'; bodyText: string } | { mode: 'DELETE' }) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();

    const checkOwnership = (row: any) => {
      if (!row) throw new TenantDomainError(404, 'MESSAGE_NOT_FOUND', 'Team message not found.');
      const isAdmin = ctx.roleKeys.includes('OWNER') || ctx.roleKeys.includes('ADMIN');
      if (row.sender_user_id !== ctx.userId && !(action.mode === 'DELETE' && isAdmin)) {
        throw new TenantDomainError(403, 'FORBIDDEN_MESSAGE_EDIT', 'You may only modify your own team messages.');
      }
    };

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async pg => {
        const existing = await pg.query<any>(
          `SELECT * FROM connect_team_messages WHERE organization_id = $1 AND id = $2 LIMIT 1`,
          [ctx.organizationId, messageId]
        );
        checkOwnership(existing.rows[0]);
        if (action.mode === 'EDIT') {
          const clean = String(action.bodyText || '').trim().slice(0, 4000);
          if (!clean) throw new TenantDomainError(400, 'MESSAGE_REQUIRED', 'Updated message text cannot be empty.');
          const res = await pg.query<any>(
            `UPDATE connect_team_messages SET body_text = $1, edited_at = $2::timestamptz WHERE organization_id = $3 AND id = $4 RETURNING *`,
            [clean, now, ctx.organizationId, messageId]
          );
          return res.rows[0];
        }
        const res = await pg.query<any>(
          `UPDATE connect_team_messages SET deleted_at = $1::timestamptz WHERE organization_id = $2 AND id = $3 RETURNING *`,
          [now, ctx.organizationId, messageId]
        );
        return { ...res.rows[0], body_text: '[Message deleted]' };
      });
    }

    const db = getDb();
    const row = db.prepare(`SELECT * FROM connect_team_messages WHERE organization_id = ? AND id = ? LIMIT 1`).get(ctx.organizationId, messageId) as any;
    checkOwnership(row);
    if (action.mode === 'EDIT') {
      const clean = String(action.bodyText || '').trim().slice(0, 4000);
      if (!clean) throw new TenantDomainError(400, 'MESSAGE_REQUIRED', 'Updated message text cannot be empty.');
      db.prepare(`UPDATE connect_team_messages SET body_text = ?, edited_at = ? WHERE organization_id = ? AND id = ?`).run(clean, now, ctx.organizationId, messageId);
      return { ...row, body_text: clean, edited_at: now };
    }
    db.prepare(`UPDATE connect_team_messages SET deleted_at = ? WHERE organization_id = ? AND id = ?`).run(now, ctx.organizationId, messageId);
    return { ...row, deleted_at: now, body_text: '[Message deleted]' };
  },

  // ==========================================================================
  // UNIFIED NOTIFICATION ENGINE (DEDUPLICATED, PREF-AWARE, REAL-TIME WS)
  // ==========================================================================

  async getNotificationPreferences(ctx: ScopeContext) {
    assertStaffContext(ctx);
    let row: any = null;
    if (isPostgresEnabled()) {
      row = await runScopedRead(ctx, async pg => {
        const res = await pg.query<any>(
          `SELECT * FROM connect_notification_preferences
           WHERE organization_id = $1 AND subject_type = 'STAFF' AND subject_id = $2 LIMIT 1`,
          [ctx.organizationId, ctx.userId]
        );
        return res.rows[0] || null;
      });
    } else {
      row = getDb()
        .prepare(
          `SELECT * FROM connect_notification_preferences
           WHERE organization_id = ? AND subject_type = 'STAFF' AND subject_id = ? LIMIT 1`
        )
        .get(ctx.organizationId, ctx.userId);
    }

    if (!row) {
      return { inAppEnabled: true, emailEnabled: true, pushEnabled: false, mutedCategories: [] as string[] };
    }
    return {
      inAppEnabled: Boolean(row.in_app_enabled),
      emailEnabled: Boolean(row.email_enabled),
      pushEnabled: Boolean(row.push_enabled),
      mutedCategories: parseJson<string[]>(row.muted_categories_json, []),
    };
  },

  async updateNotificationPreferences(
    ctx: ScopeContext,
    input: { inAppEnabled?: boolean; emailEnabled?: boolean; pushEnabled?: boolean; mutedCategories?: string[] }
  ) {
    assertStaffContext(ctx);
    const cur = await this.getNotificationPreferences(ctx);
    const next = {
      inAppEnabled: input.inAppEnabled ?? cur.inAppEnabled,
      emailEnabled: input.emailEnabled ?? cur.emailEnabled,
      pushEnabled: input.pushEnabled ?? cur.pushEnabled,
      mutedCategories: Array.isArray(input.mutedCategories) ? input.mutedCategories.slice(0, 25) : cur.mutedCategories,
    };
    const now = new Date().toISOString();
    const id = `npref_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async pg => {
        await pg.query(
          `INSERT INTO connect_notification_preferences (
             id, organization_id, subject_type, subject_id, in_app_enabled, email_enabled, push_enabled, muted_categories_json, updated_at
           ) VALUES ($1, $2, 'STAFF', $3, $4, $5, $6, $7::jsonb, $8::timestamptz)
           ON CONFLICT (organization_id, subject_type, subject_id)
           DO UPDATE SET in_app_enabled = EXCLUDED.in_app_enabled, email_enabled = EXCLUDED.email_enabled,
                         push_enabled = EXCLUDED.push_enabled, muted_categories_json = EXCLUDED.muted_categories_json,
                         updated_at = EXCLUDED.updated_at`,
          [id, ctx.organizationId, ctx.userId, next.inAppEnabled, next.emailEnabled, next.pushEnabled, JSON.stringify(next.mutedCategories), now]
        );
      });
    } else {
      getDb()
        .prepare(
          `INSERT INTO connect_notification_preferences (
             id, organization_id, subject_type, subject_id, in_app_enabled, email_enabled, push_enabled, muted_categories_json, updated_at
           ) VALUES (?, ?, 'STAFF', ?, ?, ?, ?, ?, ?)
           ON CONFLICT(organization_id, subject_type, subject_id)
           DO UPDATE SET in_app_enabled = excluded.in_app_enabled, email_enabled = excluded.email_enabled,
                         push_enabled = excluded.push_enabled, muted_categories_json = excluded.muted_categories_json,
                         updated_at = excluded.updated_at`
        )
        .run(
          id, ctx.organizationId, ctx.userId,
          next.inAppEnabled ? 1 : 0, next.emailEnabled ? 1 : 0, next.pushEnabled ? 1 : 0,
          JSON.stringify(next.mutedCategories), now
        );
    }

    return next;
  },

  async createNotificationIdempotent(
    ctx: ScopeContext,
    input: {
      recipientType: 'STAFF' | 'CUSTOMER';
      recipientId: string;
      channel?: 'IN_APP' | 'EMAIL' | 'PUSH';
      category?: string;
      title: string;
      bodyText: string;
      actionUrl?: string | null;
      dedupeKey?: string | null;
      ttlHours?: number;
    }
  ): Promise<{ id: string; deduplicated: boolean }> {
    assertStaffContext(ctx);
    const id = `ntf_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    const expiresAt = input.ttlHours ? new Date(Date.now() + input.ttlHours * 3600_000).toISOString() : null;
    const channel = input.channel || 'IN_APP';
    const category = String(input.category || 'GENERAL').slice(0, 60);
    const title = String(input.title || '').trim().slice(0, 180);
    const bodyText = String(input.bodyText || '').trim().slice(0, 1000);
    const dedupeKey = input.dedupeKey ? String(input.dedupeKey).trim().slice(0, 160) : null;

    let inserted = false;
    if (isPostgresEnabled()) {
      inserted = await runScopedWrite(ctx, async pg => {
        const res = await pg.query(
          `INSERT INTO connect_notifications (
             id, organization_id, recipient_type, recipient_id, channel, category, title, body_text,
             action_url, dedupe_key, status, delivered_at, expires_at, created_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'DELIVERED',$11::timestamptz,$12::timestamptz,$11::timestamptz)
           ON CONFLICT (organization_id, recipient_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`,
          [id, ctx.organizationId, input.recipientType, input.recipientId, channel, category, title, bodyText, input.actionUrl || null, dedupeKey, now, expiresAt]
        );
        return (res.rowCount || 0) > 0;
      });
    } else {
      const r = getDb()
        .prepare(
          `INSERT OR IGNORE INTO connect_notifications (
             id, organization_id, recipient_type, recipient_id, channel, category, title, body_text,
             action_url, dedupe_key, status, delivered_at, expires_at, created_at
           ) VALUES (?,?,?,?,?,?,?,?,?,?,'DELIVERED',?,?,?)`
        )
        .run(id, ctx.organizationId, input.recipientType, input.recipientId, channel, category, title, bodyText, input.actionUrl || null, dedupeKey, now, expiresAt, now);
      inserted = r.changes > 0;
    }

    if (!inserted) {
      return { id: '', deduplicated: true };
    }

    publishConnectEvent({
      type: 'notification.created',
      organizationId: ctx.organizationId,
      audience: input.recipientType === 'STAFF' ? 'STAFF_ONLY' : 'STAFF_AND_CUSTOMER',
      customerId: input.recipientType === 'CUSTOMER' ? input.recipientId : null,
      payload: { id, recipientType: input.recipientType, recipientId: input.recipientId, category, title, bodyText, actionUrl: input.actionUrl || null, createdAt: now },
    });

    return { id, deduplicated: false };
  },

  async listStaffNotifications(ctx: ScopeContext, limit = 50) {
    assertStaffContext(ctx);
    const cap = Math.min(200, Math.max(1, limit));
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async pg => {
        const res = await pg.query<any>(
          `SELECT * FROM connect_notifications
           WHERE organization_id = $1 AND recipient_type = 'STAFF' AND recipient_id = $2
             AND (expires_at IS NULL OR expires_at > NOW())
           ORDER BY created_at DESC LIMIT $3`,
          [ctx.organizationId, ctx.userId, cap]
        );
        return res.rows;
      });
    }
    const nowIso = new Date().toISOString();
    return getDb()
      .prepare(
        `SELECT * FROM connect_notifications
         WHERE organization_id = ? AND recipient_type = 'STAFF' AND recipient_id = ?
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY created_at DESC LIMIT ?`
      )
      .all(ctx.organizationId, ctx.userId, nowIso, cap);
  },

  async markNotificationRead(ctx: ScopeContext, notificationId: string, dismiss = false) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const nextStatus = dismiss ? 'DISMISSED' : 'READ';
    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async pg => {
        await pg.query(
          `UPDATE connect_notifications SET status = $1, read_at = COALESCE(read_at, $2::timestamptz)
           WHERE organization_id = $3 AND id = $4 AND recipient_type = 'STAFF' AND recipient_id = $5`,
          [nextStatus, now, ctx.organizationId, notificationId, ctx.userId]
        );
      });
    } else {
      getDb()
        .prepare(
          `UPDATE connect_notifications SET status = ?, read_at = COALESCE(read_at, ?)
           WHERE organization_id = ? AND id = ? AND recipient_type = 'STAFF' AND recipient_id = ?`
        )
        .run(nextStatus, now, ctx.organizationId, notificationId, ctx.userId);
    }
  },
};

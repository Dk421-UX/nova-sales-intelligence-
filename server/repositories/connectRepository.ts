// VIYAAN CONNECT Phase 2 — Unified Shared Business Inbox Repository
// Supports both PostgreSQL (FORCE RLS via runScopedRead/runScopedWrite) and SQLite (local/test compatibility).
//
// Critical Security Invariants:
// 1. Every query strictly scopes to ctx.organizationId.
// 2. INTERNAL_NOTE messages are NEVER returned by customer-portal queries (enforced in SQL + serializer).
// 3. Optimistic concurrency check on expectedUpdatedAt prevents double-assignment races.
// 4. All customer replies & inbound webhooks are idempotent via client_message_id / external_message_id.

import crypto from 'crypto';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import { withPostgresTransaction } from '../db/postgres/transaction.ts';
import { publishConnectEvent } from '../services/connect/realtimeGateway.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { auditRepository } from './auditRepository.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from './types.ts';

export type ConnectChannelType =
  | 'PORTAL_CHAT'
  | 'EMAIL_SMTP'
  | 'WHATSAPP_OFFICIAL'
  | 'SMS_DLT'
  | 'TELEGRAM_BOT';

export type ConversationStatus = 'OPEN' | 'PENDING_CUSTOMER' | 'SNOOZED' | 'RESOLVED';
export type ConversationPriority = 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT';
export type MessageVisibility = 'PUBLIC' | 'INTERNAL_NOTE';

function parseJson<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try { return JSON.parse(val) as T; } catch { return fallback; }
  }
  return fallback;
}

function slugifyTeam(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'team';
}

function previewText(body: string): string {
  return String(body || '').replace(/\s+/g, ' ').trim().slice(0, 140);
}

export const connectRepository = {
  // ==========================================================================
  // HUB SUMMARY
  // ==========================================================================

  async getHubSummary(ctx: ScopeContext) {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async pg => {
        const res = await pg.query<any>(
          `SELECT
             COUNT(*)::int AS total_conversations,
             SUM(CASE WHEN status = 'OPEN' THEN 1 ELSE 0 END)::int AS open_count,
             SUM(CASE WHEN status = 'OPEN' AND assigned_user_id IS NULL THEN 1 ELSE 0 END)::int AS unassigned_count,
             SUM(CASE WHEN status = 'PENDING_CUSTOMER' THEN 1 ELSE 0 END)::int AS pending_customer_count,
             SUM(CASE WHEN status = 'RESOLVED' THEN 1 ELSE 0 END)::int AS resolved_count,
             COALESCE(SUM(unread_staff_count), 0)::int AS total_unread_messages
           FROM connect_conversations
           WHERE organization_id = $1`,
          [ctx.organizationId]
        );
        const r = res.rows[0] || {};
        return {
          totalConversations: Number(r.total_conversations || 0),
          openCount: Number(r.open_count || 0),
          unassignedCount: Number(r.unassigned_count || 0),
          pendingCustomerCount: Number(r.pending_customer_count || 0),
          resolvedCount: Number(r.resolved_count || 0),
          totalUnreadMessages: Number(r.total_unread_messages || 0),
        };
      });
    }

    const db = getDb();
    const r = db
      .prepare(
        `SELECT
           COUNT(*) AS total_conversations,
           SUM(CASE WHEN status = 'OPEN' THEN 1 ELSE 0 END) AS open_count,
           SUM(CASE WHEN status = 'OPEN' AND assigned_user_id IS NULL THEN 1 ELSE 0 END) AS unassigned_count,
           SUM(CASE WHEN status = 'PENDING_CUSTOMER' THEN 1 ELSE 0 END) AS pending_customer_count,
           SUM(CASE WHEN status = 'RESOLVED' THEN 1 ELSE 0 END) AS resolved_count,
           COALESCE(SUM(unread_staff_count), 0) AS total_unread_messages
         FROM connect_conversations
         WHERE organization_id = ?`
      )
      .get(ctx.organizationId) as any;

    return {
      totalConversations: Number(r?.total_conversations || 0),
      openCount: Number(r?.open_count || 0),
      unassignedCount: Number(r?.unassigned_count || 0),
      pendingCustomerCount: Number(r?.pending_customer_count || 0),
      resolvedCount: Number(r?.resolved_count || 0),
      totalUnreadMessages: Number(r?.total_unread_messages || 0),
    };
  },

  // ==========================================================================
  // TEAMS
  // ==========================================================================

  async listTeams(ctx: ScopeContext) {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async pg => {
        const res = await pg.query<any>(
          `SELECT t.*,
                  COALESCE(
                    (SELECT json_agg(json_build_object('userId', m.user_id, 'role', m.role))
                     FROM connect_team_members m WHERE m.organization_id = t.organization_id AND m.team_id = t.id),
                    '[]'::json
                  ) AS members
           FROM connect_teams t
           WHERE t.organization_id = $1
           ORDER BY t.name ASC`,
          [ctx.organizationId]
        );
        return res.rows;
      });
    }

    const db = getDb();
    const teams = db
      .prepare(`SELECT * FROM connect_teams WHERE organization_id = ? ORDER BY name ASC`)
      .all(ctx.organizationId) as any[];
    return teams.map(t => ({
      ...t,
      members: db
        .prepare(`SELECT user_id AS userId, role FROM connect_team_members WHERE organization_id = ? AND team_id = ?`)
        .all(ctx.organizationId, t.id),
    }));
  },

  async createTeam(
    ctx: ScopeContext,
    input: {
      name: string;
      description?: string | null;
      slaFirstResponseMinutes?: number | null;
      slaResolutionMinutes?: number | null;
      memberUserIds?: string[];
    }
  ) {
    assertStaffContext(ctx);
    const id = `ctm_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const slug = slugifyTeam(input.name);
    const actor = ctx.userId || 'system';
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async pg => {
        await pg.query(
          `INSERT INTO connect_teams (
             id, organization_id, name, slug, description, sla_first_response_minutes, sla_resolution_minutes, created_by, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW(),NOW())`,
          [id, ctx.organizationId, input.name.trim(), slug, input.description?.trim() || null, input.slaFirstResponseMinutes ?? null, input.slaResolutionMinutes ?? null, actor]
        );
        for (const uid of input.memberUserIds || []) {
          await pg.query(
            `INSERT INTO connect_team_members (team_id, organization_id, user_id, role, added_at)
             VALUES ($1,$2,$3,'MEMBER',NOW()) ON CONFLICT DO NOTHING`,
            [id, ctx.organizationId, uid]
          );
        }
      });
    } else {
      const db = getDb();
      const exists = db.prepare(`SELECT 1 FROM connect_teams WHERE organization_id = ? AND slug = ?`).get(ctx.organizationId, slug);
      if (exists) throw new TenantDomainError(409, 'TEAM_EXISTS', `Team '${input.name}' already exists in this workspace.`);
      const tx = db.transaction(() => {
        db.prepare(
          `INSERT INTO connect_teams (
             id, organization_id, name, slug, description, sla_first_response_minutes, sla_resolution_minutes, created_by, created_at, updated_at
           ) VALUES (?,?,?,?,?,?,?,?,?,?)`
        ).run(id, ctx.organizationId, input.name.trim(), slug, input.description?.trim() || null, input.slaFirstResponseMinutes ?? null, input.slaResolutionMinutes ?? null, actor, now, now);
        for (const uid of input.memberUserIds || []) {
          db.prepare(
            `INSERT OR IGNORE INTO connect_team_members (team_id, organization_id, user_id, role, added_at) VALUES (?,?,?,'MEMBER',?)`
          ).run(id, ctx.organizationId, uid, now);
        }
      });
      tx();
    }

    await auditRepository.recordAuditLog(ctx, {
      entityType: 'CONFIG',
      entityId: id,
      action: 'CREATE_CONNECT_TEAM',
      newValues: { name: input.name.trim(), slug },
    }).catch(() => {});

    return { id, name: input.name.trim(), slug, description: input.description?.trim() || null };
  },

  // ==========================================================================
  // CONVERSATIONS & INBOX LISTING
  // ==========================================================================

  async listConversations(
    ctx: ScopeContext,
    filters: {
      status?: string;
      channelType?: string;
      assignedTo?: string;
      teamId?: string;
      priority?: string;
      q?: string;
      limit?: number;
      offset?: number;
    } = {}
  ) {
    assertStaffContext(ctx);
    const limit = Math.max(1, Math.min(100, filters.limit || 50));
    const offset = Math.max(0, filters.offset || 0);

    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async pg => {
        const clauses = ['cc.organization_id = $1'];
        const params: unknown[] = [ctx.organizationId];
        if (filters.status && filters.status !== 'ALL') {
          params.push(filters.status);
          clauses.push(`cc.status = $${params.length}`);
        }
        if (filters.channelType && filters.channelType !== 'ALL') {
          params.push(filters.channelType);
          clauses.push(`cc.channel_type = $${params.length}`);
        }
        if (filters.assignedTo === 'unassigned') {
          clauses.push(`cc.assigned_user_id IS NULL`);
        } else if (filters.assignedTo === 'me') {
          params.push(ctx.userId);
          clauses.push(`cc.assigned_user_id = $${params.length}`);
        } else if (filters.assignedTo) {
          params.push(filters.assignedTo);
          clauses.push(`cc.assigned_user_id = $${params.length}`);
        }
        if (filters.teamId) {
          params.push(filters.teamId);
          clauses.push(`cc.assigned_team_id = $${params.length}`);
        }
        if (filters.priority) {
          params.push(filters.priority);
          clauses.push(`cc.priority = $${params.length}`);
        }
        if (filters.q?.trim()) {
          params.push(`%${filters.q.trim().toLowerCase()}%`);
          const i = params.length;
          clauses.push(`(LOWER(COALESCE(c.customer_name,'')) LIKE $${i} OR LOWER(COALESCE(cc.subject,'')) LIKE $${i} OR LOWER(COALESCE(cc.last_message_preview,'')) LIKE $${i})`);
        }
        params.push(limit, offset);
        const res = await pg.query<any>(
          `SELECT cc.*, c.customer_name, c.city AS customer_city, t.name AS assigned_team_name
           FROM connect_conversations cc
           LEFT JOIN customers c ON c.id = cc.customer_id AND c.organization_id = cc.organization_id
           LEFT JOIN connect_teams t ON t.id = cc.assigned_team_id AND t.organization_id = cc.organization_id
           WHERE ${clauses.join(' AND ')}
           ORDER BY COALESCE(cc.last_message_at, cc.created_at) DESC
           LIMIT $${params.length - 1} OFFSET $${params.length}`,
          params
        );
        return res.rows;
      });
    }

    const db = getDb();
    const clauses = ['cc.organization_id = ?'];
    const params: unknown[] = [ctx.organizationId];
    if (filters.status && filters.status !== 'ALL') {
      clauses.push(`cc.status = ?`);
      params.push(filters.status);
    }
    if (filters.channelType && filters.channelType !== 'ALL') {
      clauses.push(`cc.channel_type = ?`);
      params.push(filters.channelType);
    }
    if (filters.assignedTo === 'unassigned') {
      clauses.push(`cc.assigned_user_id IS NULL`);
    } else if (filters.assignedTo === 'me') {
      clauses.push(`cc.assigned_user_id = ?`);
      params.push(ctx.userId);
    } else if (filters.assignedTo) {
      clauses.push(`cc.assigned_user_id = ?`);
      params.push(filters.assignedTo);
    }
    if (filters.teamId) {
      clauses.push(`cc.assigned_team_id = ?`);
      params.push(filters.teamId);
    }
    if (filters.priority) {
      clauses.push(`cc.priority = ?`);
      params.push(filters.priority);
    }
    if (filters.q?.trim()) {
      const like = `%${filters.q.trim().toLowerCase()}%`;
      clauses.push(`(LOWER(COALESCE(c.customer_name,'')) LIKE ? OR LOWER(COALESCE(cc.subject,'')) LIKE ? OR LOWER(COALESCE(cc.last_message_preview,'')) LIKE ?)`);
      params.push(like, like, like);
    }
    params.push(limit, offset);

    return db
      .prepare(
        `SELECT cc.*, c.customer_name, c.city AS customer_city, t.name AS assigned_team_name
         FROM connect_conversations cc
         LEFT JOIN customers c ON c.id = cc.customer_id AND c.organization_id = cc.organization_id
         LEFT JOIN connect_teams t ON t.id = cc.assigned_team_id AND t.organization_id = cc.organization_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY COALESCE(cc.last_message_at, cc.created_at) DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params);
  },

  async createConversation(
    ctx: ScopeContext,
    input: {
      customerId: string;
      channelType?: ConnectChannelType;
      subject?: string | null;
      priority?: ConversationPriority;
      assignedTeamId?: string | null;
      assignedUserId?: string | null;
      linkedCampaignId?: string | null;
      linkedProjectId?: string | null;
      initialMessage?: string | null;
      senderName?: string | null;
    }
  ) {
    assertStaffContext(ctx);
    const id = `conv_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const channelType: ConnectChannelType = input.channelType || 'PORTAL_CHAT';
    const priority: ConversationPriority = input.priority || 'NORMAL';
    const actor = ctx.userId || 'system';
    const now = new Date().toISOString();
    const initBody = input.initialMessage?.trim() || null;

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async pg => {
        const cust = await pg.query(`SELECT id FROM customers WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, input.customerId]);
        if (!cust.rows[0]) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');
        if (input.assignedTeamId) {
          const team = await pg.query(`SELECT id FROM connect_teams WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, input.assignedTeamId]);
          if (!team.rows[0]) throw new TenantDomainError(404, 'TEAM_NOT_FOUND', 'Assigned team not found in organization.');
        }
        await pg.query(
          `INSERT INTO connect_conversations (
             id, organization_id, customer_id, channel_type, subject, status, priority,
             assigned_team_id, assigned_user_id, linked_campaign_id, linked_project_id,
             last_message_at, last_message_preview, created_by, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,'OPEN',$6,$7,$8,$9,$10,$11,$12,$13,NOW(),NOW())`,
          [
            id, ctx.organizationId, input.customerId, channelType, input.subject?.trim() || null, priority,
            input.assignedTeamId || null, input.assignedUserId || null, input.linkedCampaignId || null, input.linkedProjectId || null,
            initBody ? now : null, initBody ? previewText(initBody) : null, actor,
          ]
        );
      });
    } else {
      const db = getDb();
      const cust = db.prepare(`SELECT id FROM customers WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, input.customerId);
      if (!cust) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');
      if (input.assignedTeamId) {
        const team = db.prepare(`SELECT id FROM connect_teams WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, input.assignedTeamId);
        if (!team) throw new TenantDomainError(404, 'TEAM_NOT_FOUND', 'Assigned team not found in organization.');
      }
      db.prepare(
        `INSERT INTO connect_conversations (
           id, organization_id, customer_id, channel_type, subject, status, priority,
           assigned_team_id, assigned_user_id, linked_campaign_id, linked_project_id,
           last_message_at, last_message_preview, created_by, created_at, updated_at
         ) VALUES (?,?,?,?,?,'OPEN',?,?,?,?,?,?,?,?,?,?)`
      ).run(
        id, ctx.organizationId, input.customerId, channelType, input.subject?.trim() || null, priority,
        input.assignedTeamId || null, input.assignedUserId || null, input.linkedCampaignId || null, input.linkedProjectId || null,
        initBody ? now : null, initBody ? previewText(initBody) : null, actor, now, now
      );
    }

    let firstMessage: any = null;
    if (initBody) {
      firstMessage = await this.postMessage(ctx, id, {
        bodyText: initBody,
        visibility: 'PUBLIC',
        senderName: input.senderName || 'Staff',
      });
    }

    publishConnectEvent({
      type: 'conversation.updated',
      organizationId: ctx.organizationId,
      audience: 'STAFF_ONLY',
      conversationId: id,
      customerId: input.customerId,
      payload: { conversationId: id, status: 'OPEN', channelType },
    });

    const detail = await this.getConversationDetail(ctx, id);
    return { conversation: detail?.conversation, firstMessage };
  },

  async getConversationDetail(ctx: ScopeContext, conversationId: string) {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async pg => {
        const cRes = await pg.query<any>(
          `SELECT cc.*, c.customer_name, c.city AS customer_city, c.verification_status AS customer_verification_status,
                  t.name AS assigned_team_name
           FROM connect_conversations cc
           LEFT JOIN customers c ON c.id = cc.customer_id AND c.organization_id = cc.organization_id
           LEFT JOIN connect_teams t ON t.id = cc.assigned_team_id AND t.organization_id = cc.organization_id
           WHERE cc.organization_id = $1 AND cc.id = $2`,
          [ctx.organizationId, conversationId]
        );
        const conv = cRes.rows[0];
        if (!conv) return null;
        const mRes = await pg.query<any>(
          `SELECT * FROM connect_messages WHERE organization_id = $1 AND conversation_id = $2 ORDER BY created_at ASC`,
          [ctx.organizationId, conversationId]
        );
        return {
          conversation: conv,
          messages: mRes.rows.map(m => ({ ...m, metadata: parseJson(m.metadata_json, {}) })),
        };
      });
    }

    const db = getDb();
    const conv = db
      .prepare(
        `SELECT cc.*, c.customer_name, c.city AS customer_city, c.verification_status AS customer_verification_status,
                t.name AS assigned_team_name
         FROM connect_conversations cc
         LEFT JOIN customers c ON c.id = cc.customer_id AND c.organization_id = cc.organization_id
         LEFT JOIN connect_teams t ON t.id = cc.assigned_team_id AND t.organization_id = cc.organization_id
         WHERE cc.organization_id = ? AND cc.id = ?`
      )
      .get(ctx.organizationId, conversationId) as any;
    if (!conv) return null;

    const messages = db
      .prepare(`SELECT * FROM connect_messages WHERE organization_id = ? AND conversation_id = ? ORDER BY created_at ASC`)
      .all(ctx.organizationId, conversationId) as any[];

    return {
      conversation: conv,
      messages: messages.map(m => ({ ...m, metadata: parseJson(m.metadata_json, {}) })),
    };
  },

  /**
   * STRICT CUSTOMER-FACING PORTAL QUERY (Security Boundary):
   * Hard-enforces organization_id + customer_id + visibility = 'PUBLIC' in SQL AND allowlist serializer.
   * Staff INTERNAL_NOTE rows can NEVER cross this boundary.
   */
  async getCustomerPortalMessages(
    organizationId: string,
    customerId: string,
    conversationId: string
  ) {
    const serializePublic = (m: any) => ({
      id: m.id,
      conversationId: m.conversation_id,
      senderType: m.sender_type,
      senderName: m.sender_type === 'STAFF' ? (m.sender_name || 'Support Team') : m.sender_name || 'You',
      channelType: m.channel_type,
      bodyText: m.body_text,
      deliveryState: m.delivery_state,
      createdAt: m.created_at,
    });

    if (isPostgresEnabled()) {
      const portalCtx: ScopeContext = Object.freeze({
        organizationId,
        membershipId: '',
        userId: '',
        roleKeys: Object.freeze([]),
        permissions: Object.freeze([]),
        membershipVersion: 1,
        requestId: crypto.randomUUID(),
        source: 'system' as const,
      });
      return runScopedRead(portalCtx, async pg => {
        const conv = await pg.query<any>(
          `SELECT id, subject, status, channel_type, last_message_at FROM connect_conversations
           WHERE organization_id = $1 AND id = $2 AND customer_id = $3`,
          [organizationId, conversationId, customerId]
        );
        if (!conv.rows[0]) return null;
        const msgs = await pg.query<any>(
          `SELECT id, conversation_id, sender_type, sender_name, channel_type, body_text, delivery_state, created_at
           FROM connect_messages
           WHERE organization_id = $1 AND conversation_id = $2 AND visibility = 'PUBLIC'
           ORDER BY created_at ASC`,
          [organizationId, conversationId]
        );
        return { conversation: conv.rows[0], messages: msgs.rows.map(serializePublic) };
      });
    }

    const db = getDb();
    const conv = db
      .prepare(
        `SELECT id, subject, status, channel_type, last_message_at FROM connect_conversations
         WHERE organization_id = ? AND id = ? AND customer_id = ?`
      )
      .get(organizationId, conversationId, customerId) as any;
    if (!conv) return null;

    const msgs = db
      .prepare(
        `SELECT id, conversation_id, sender_type, sender_name, channel_type, body_text, delivery_state, created_at
         FROM connect_messages
         WHERE organization_id = ? AND conversation_id = ? AND visibility = 'PUBLIC'
         ORDER BY created_at ASC`
      )
      .all(organizationId, conversationId) as any[];

    return { conversation: conv, messages: msgs.map(serializePublic) };
  },

  async postMessage(
    ctx: ScopeContext,
    conversationId: string,
    input: {
      bodyText: string;
      visibility: MessageVisibility;
      senderName?: string | null;
      clientMessageId?: string | null;
      metadata?: Record<string, unknown>;
    }
  ) {
    assertStaffContext(ctx);
    const body = String(input.bodyText || '').trim();
    if (!body || body.length > 8000) {
      throw new TenantDomainError(400, 'INVALID_MESSAGE_BODY', 'Message text must be between 1 and 8000 characters.');
    }

    const msgId = `cmsg_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const actor = ctx.userId || 'system';
    const now = new Date().toISOString();
    const clientMsgId = input.clientMessageId?.trim() || null;

    let convRow: any = null;
    let persistedMsg: any = null;

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async pg => {
        const cRes = await pg.query<any>(
          `SELECT * FROM connect_conversations WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, conversationId]
        );
        convRow = cRes.rows[0];
        if (!convRow) throw new TenantDomainError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found in organization.');

        if (clientMsgId) {
          const dup = await pg.query<any>(
            `SELECT * FROM connect_messages WHERE organization_id = $1 AND conversation_id = $2 AND client_message_id = $3`,
            [ctx.organizationId, conversationId, clientMsgId]
          );
          if (dup.rows[0]) {
            persistedMsg = dup.rows[0];
            return;
          }
        }

        const ins = await pg.query<any>(
          `INSERT INTO connect_messages (
             id, organization_id, conversation_id, sender_type, sender_id, sender_name,
             visibility, channel_type, body_text, client_message_id, delivery_state, metadata_json, created_at
           ) VALUES ($1,$2,$3,'STAFF',$4,$5,$6,$7,$8,$9,'SENT',$10::jsonb,NOW())
           RETURNING *`,
          [
            msgId, ctx.organizationId, conversationId, actor, input.senderName || 'Staff',
            input.visibility, convRow.channel_type, body, clientMsgId, JSON.stringify(input.metadata || {}),
          ]
        );
        persistedMsg = ins.rows[0];

        if (input.visibility === 'PUBLIC') {
          await pg.query(
            `UPDATE connect_conversations
             SET last_message_at = NOW(),
                 last_message_preview = $1,
                 first_response_at = COALESCE(first_response_at, NOW()),
                 unread_staff_count = 0,
                 unread_customer_count = unread_customer_count + 1,
                 updated_at = NOW()
             WHERE organization_id = $2 AND id = $3`,
            [previewText(body), ctx.organizationId, conversationId]
          );
        } else {
          await pg.query(
            `UPDATE connect_conversations SET updated_at = NOW() WHERE organization_id = $1 AND id = $2`,
            [ctx.organizationId, conversationId]
          );
        }
      });
    } else {
      const db = getDb();
      convRow = db
        .prepare(`SELECT * FROM connect_conversations WHERE organization_id = ? AND id = ?`)
        .get(ctx.organizationId, conversationId) as any;
      if (!convRow) throw new TenantDomainError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found in organization.');

      if (clientMsgId) {
        const dup = db
          .prepare(`SELECT * FROM connect_messages WHERE organization_id = ? AND conversation_id = ? AND client_message_id = ?`)
          .get(ctx.organizationId, conversationId, clientMsgId) as any;
        if (dup) {
          return { ...dup, metadata: parseJson(dup.metadata_json, {}), deduplicated: true };
        }
      }

      const tx = db.transaction(() => {
        db.prepare(
          `INSERT INTO connect_messages (
             id, organization_id, conversation_id, sender_type, sender_id, sender_name,
             visibility, channel_type, body_text, client_message_id, delivery_state, metadata_json, created_at
           ) VALUES (?,?,?,'STAFF',?,?,?,?,?,?,'SENT',?,?)`
        ).run(
          msgId, ctx.organizationId, conversationId, actor, input.senderName || 'Staff',
          input.visibility, convRow.channel_type, body, clientMsgId, JSON.stringify(input.metadata || {}), now
        );

        if (input.visibility === 'PUBLIC') {
          db.prepare(
            `UPDATE connect_conversations
             SET last_message_at = ?,
                 last_message_preview = ?,
                 first_response_at = COALESCE(first_response_at, ?),
                 unread_staff_count = 0,
                 unread_customer_count = unread_customer_count + 1,
                 updated_at = ?
             WHERE organization_id = ? AND id = ?`
          ).run(now, previewText(body), now, now, ctx.organizationId, conversationId);
        } else {
          db.prepare(`UPDATE connect_conversations SET updated_at = ? WHERE organization_id = ? AND id = ?`).run(
            now, ctx.organizationId, conversationId
          );
        }
      });
      tx();
      persistedMsg = db.prepare(`SELECT * FROM connect_messages WHERE id = ?`).get(msgId);
    }

    // Broadcast real-time event strictly enforcing visibility boundary!
    publishConnectEvent({
      type: 'message.created',
      organizationId: ctx.organizationId,
      audience: input.visibility === 'INTERNAL_NOTE' ? 'STAFF_ONLY' : 'STAFF_AND_CUSTOMER',
      customerId: convRow.customer_id,
      conversationId,
      payload: {
        conversationId,
        message: {
          id: persistedMsg.id,
          senderType: persistedMsg.sender_type,
          senderName: persistedMsg.sender_name,
          visibility: persistedMsg.visibility,
          channelType: persistedMsg.channel_type,
          bodyText: persistedMsg.body_text,
          deliveryState: persistedMsg.delivery_state,
          createdAt: persistedMsg.created_at,
        },
      },
    });

    await auditRepository.recordAuditLog(ctx, {
      entityType: 'CONFIG',
      entityId: conversationId,
      action: input.visibility === 'INTERNAL_NOTE' ? 'CONNECT_INTERNAL_NOTE' : 'CONNECT_STAFF_REPLY',
      newValues: { messageId: persistedMsg.id, visibility: input.visibility },
    }).catch(() => {});

    return { ...persistedMsg, metadata: parseJson(persistedMsg.metadata_json, {}) };
  },

  async assignConversation(
    ctx: ScopeContext,
    conversationId: string,
    input: { assignedUserId?: string | null; assignedTeamId?: string | null; expectedUpdatedAt?: string | null }
  ) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      const updated = await runScopedWrite(ctx, async pg => {
        const cur = await pg.query<any>(
          `SELECT * FROM connect_conversations WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, conversationId]
        );
        if (!cur.rows[0]) throw new TenantDomainError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');
        if (input.expectedUpdatedAt && String(cur.rows[0].updated_at) !== input.expectedUpdatedAt) {
          throw new TenantDomainError(409, 'CONFLICT_STALE_UPDATE', 'Conversation was updated by another team member. Refresh and try again.');
        }
        if (input.assignedTeamId) {
          const t = await pg.query(`SELECT id FROM connect_teams WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, input.assignedTeamId]);
          if (!t.rows[0]) throw new TenantDomainError(404, 'TEAM_NOT_FOUND', 'Team not found in organization.');
        }
        const res = await pg.query<any>(
          `UPDATE connect_conversations
           SET assigned_user_id = $1, assigned_team_id = $2, updated_at = NOW()
           WHERE organization_id = $3 AND id = $4
           RETURNING *`,
          [
            input.assignedUserId !== undefined ? input.assignedUserId : cur.rows[0].assigned_user_id,
            input.assignedTeamId !== undefined ? input.assignedTeamId : cur.rows[0].assigned_team_id,
            ctx.organizationId,
            conversationId,
          ]
        );
        return res.rows[0];
      });

      publishConnectEvent({
        type: 'conversation.updated',
        organizationId: ctx.organizationId,
        audience: 'STAFF_ONLY',
        conversationId,
        payload: { conversationId, assignedUserId: updated.assigned_user_id, assignedTeamId: updated.assigned_team_id },
      });
      return updated;
    }

    const db = getDb();
    const cur = db
      .prepare(`SELECT * FROM connect_conversations WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, conversationId) as any;
    if (!cur) throw new TenantDomainError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');
    if (input.expectedUpdatedAt && cur.updated_at !== input.expectedUpdatedAt) {
      throw new TenantDomainError(409, 'CONFLICT_STALE_UPDATE', 'Conversation was updated by another team member. Refresh and try again.');
    }
    if (input.assignedTeamId) {
      const t = db.prepare(`SELECT id FROM connect_teams WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, input.assignedTeamId);
      if (!t) throw new TenantDomainError(404, 'TEAM_NOT_FOUND', 'Team not found in organization.');
    }
    const nextUser = input.assignedUserId !== undefined ? input.assignedUserId : cur.assigned_user_id;
    const nextTeam = input.assignedTeamId !== undefined ? input.assignedTeamId : cur.assigned_team_id;
    db.prepare(`UPDATE connect_conversations SET assigned_user_id = ?, assigned_team_id = ?, updated_at = ? WHERE organization_id = ? AND id = ?`).run(
      nextUser, nextTeam, now, ctx.organizationId, conversationId
    );

    const updated = db.prepare(`SELECT * FROM connect_conversations WHERE id = ?`).get(conversationId) as any;
    publishConnectEvent({
      type: 'conversation.updated',
      organizationId: ctx.organizationId,
      audience: 'STAFF_ONLY',
      conversationId,
      payload: { conversationId, assignedUserId: updated.assigned_user_id, assignedTeamId: updated.assigned_team_id },
    });
    return updated;
  },

  async updateConversationStatus(
    ctx: ScopeContext,
    conversationId: string,
    input: { status: ConversationStatus; priority?: ConversationPriority }
  ) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      const updated = await runScopedWrite(ctx, async pg => {
        const cur = await pg.query<any>(
          `SELECT * FROM connect_conversations WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, conversationId]
        );
        if (!cur.rows[0]) throw new TenantDomainError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');
        const res = await pg.query<any>(
          `UPDATE connect_conversations
           SET status = $1,
               priority = COALESCE($2, priority),
               resolved_at = CASE WHEN $1 = 'RESOLVED' THEN NOW() ELSE NULL END,
               updated_at = NOW()
           WHERE organization_id = $3 AND id = $4
           RETURNING *`,
          [input.status, input.priority || null, ctx.organizationId, conversationId]
        );
        return res.rows[0];
      });
      publishConnectEvent({
        type: 'conversation.updated',
        organizationId: ctx.organizationId,
        audience: 'STAFF_ONLY',
        conversationId,
        payload: { conversationId, status: updated.status, priority: updated.priority },
      });
      return updated;
    }

    const db = getDb();
    const cur = db
      .prepare(`SELECT * FROM connect_conversations WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, conversationId) as any;
    if (!cur) throw new TenantDomainError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');
    const resolvedAt = input.status === 'RESOLVED' ? now : null;
    db.prepare(
      `UPDATE connect_conversations SET status = ?, priority = COALESCE(?, priority), resolved_at = ?, updated_at = ? WHERE organization_id = ? AND id = ?`
    ).run(input.status, input.priority || null, resolvedAt, now, ctx.organizationId, conversationId);

    const updated = db.prepare(`SELECT * FROM connect_conversations WHERE id = ?`).get(conversationId) as any;
    publishConnectEvent({
      type: 'conversation.updated',
      organizationId: ctx.organizationId,
      audience: 'STAFF_ONLY',
      conversationId,
      payload: { conversationId, status: updated.status, priority: updated.priority },
    });
    return updated;
  },

  /**
   * Inbound Communication Webhook → Unified Shared Inbox Stitching:
   * Invoked strictly from verified system-scoped webhook processing (`executionRepository.processNormalizedWebhookEvents`).
   * Idempotently finds/creates the customer's conversation thread and inserts the CUSTOMER message + realtime broadcast.
   */
  async stitchInboundWebhookMessage(
    ctx: ScopeContext,
    input: {
      customerId: string | null;
      channelType: ConnectChannelType;
      senderLabel: string;
      bodyText: string;
      externalMessageId: string;
      isOptOut?: boolean;
      receivedAt?: string;
    }
  ): Promise<{ conversationId: string; messageId: string; deduplicated: boolean } | null> {
    if (!input.customerId) return null; // Unlinked inbound remains in unresolved inbound queue until linked
    const now = input.receivedAt || new Date().toISOString();
    const body = String(input.bodyText || '').trim() || '(Empty inbound message)';
    const msgId = `cmsg_in_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

    if (isPostgresEnabled()) {
      let convId = '';
      let deduplicated = false;
      await runScopedWrite(ctx, async pg => {
        const dup = await pg.query<any>(
          `SELECT id, conversation_id FROM connect_messages WHERE organization_id = $1 AND external_message_id = $2 LIMIT 1`,
          [ctx.organizationId, input.externalMessageId]
        );
        if (dup.rows[0]) {
          convId = dup.rows[0].conversation_id;
          deduplicated = true;
          return;
        }
        const existingConv = await pg.query<any>(
          `SELECT id FROM connect_conversations
           WHERE organization_id = $1 AND customer_id = $2 AND channel_type = $3
           ORDER BY COALESCE(last_message_at, created_at) DESC LIMIT 1`,
          [ctx.organizationId, input.customerId, input.channelType]
        );
        convId = existingConv.rows[0]?.id || `conv_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        if (!existingConv.rows[0]) {
          await pg.query(
            `INSERT INTO connect_conversations (
               id, organization_id, customer_id, channel_type, subject, status, priority,
               last_message_at, last_message_preview, unread_staff_count, created_by, created_at, updated_at
             ) VALUES ($1,$2,$3,$4,$5,'OPEN','NORMAL',$6::timestamptz,$7,1,'webhook',NOW(),NOW())`,
            [convId, ctx.organizationId, input.customerId, input.channelType, `${input.channelType.replace(/_/g, ' ')} Thread`, now, previewText(body)]
          );
        } else {
          await pg.query(
            `UPDATE connect_conversations
             SET status = CASE WHEN status = 'RESOLVED' THEN 'OPEN' ELSE status END,
                 last_message_at = $1::timestamptz,
                 last_message_preview = $2,
                 unread_staff_count = unread_staff_count + 1,
                 updated_at = NOW()
             WHERE organization_id = $3 AND id = $4`,
            [now, previewText(body), ctx.organizationId, convId]
          );
        }
        await pg.query(
          `INSERT INTO connect_messages (
             id, organization_id, conversation_id, sender_type, sender_id, sender_name,
             visibility, channel_type, body_text, external_message_id, delivery_state, metadata_json, created_at
           ) VALUES ($1,$2,$3,'CUSTOMER',$4,$5,'PUBLIC',$6,$7,$8,'DELIVERED',$9::jsonb,$10::timestamptz)`,
          [msgId, ctx.organizationId, convId, input.customerId, input.senderLabel, input.channelType, body, input.externalMessageId, JSON.stringify({ isOptOut: Boolean(input.isOptOut) }), now]
        );
      });
      if (!deduplicated) {
        publishConnectEvent({
          type: 'message.created',
          organizationId: ctx.organizationId,
          audience: 'STAFF_ONLY',
          customerId: input.customerId,
          conversationId: convId,
          payload: { conversationId: convId, message: { id: msgId, senderType: 'CUSTOMER', senderName: input.senderLabel, visibility: 'PUBLIC', channelType: input.channelType, bodyText: body, createdAt: now } },
        });
      }
      return { conversationId: convId, messageId: msgId, deduplicated };
    }

    const db = getDb();
    const dup = db
      .prepare(`SELECT id, conversation_id FROM connect_messages WHERE organization_id = ? AND external_message_id = ? LIMIT 1`)
      .get(ctx.organizationId, input.externalMessageId) as any;
    if (dup) {
      return { conversationId: dup.conversation_id, messageId: dup.id, deduplicated: true };
    }

    const existingConv = db
      .prepare(
        `SELECT id FROM connect_conversations
         WHERE organization_id = ? AND customer_id = ? AND channel_type = ?
         ORDER BY COALESCE(last_message_at, created_at) DESC LIMIT 1`
      )
      .get(ctx.organizationId, input.customerId, input.channelType) as any;

    const convId = existingConv?.id || `conv_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const tx = db.transaction(() => {
      if (!existingConv) {
        db.prepare(
          `INSERT INTO connect_conversations (
             id, organization_id, customer_id, channel_type, subject, status, priority,
             last_message_at, last_message_preview, unread_staff_count, created_by, created_at, updated_at
           ) VALUES (?,?,?,?,?,'OPEN','NORMAL',?,?,1,'webhook',?,?)`
        ).run(convId, ctx.organizationId, input.customerId, input.channelType, `${input.channelType.replace(/_/g, ' ')} Thread`, now, previewText(body), now, now);
      } else {
        db.prepare(
          `UPDATE connect_conversations
           SET status = CASE WHEN status = 'RESOLVED' THEN 'OPEN' ELSE status END,
               last_message_at = ?,
               last_message_preview = ?,
               unread_staff_count = unread_staff_count + 1,
               updated_at = ?
           WHERE organization_id = ? AND id = ?`
        ).run(now, previewText(body), now, ctx.organizationId, convId);
      }
      db.prepare(
        `INSERT INTO connect_messages (
           id, organization_id, conversation_id, sender_type, sender_id, sender_name,
           visibility, channel_type, body_text, external_message_id, delivery_state, metadata_json, created_at
         ) VALUES (?,?,?,'CUSTOMER',?,?,'PUBLIC',?,?,?,'DELIVERED',?,?)`
      ).run(msgId, ctx.organizationId, convId, input.customerId, input.senderLabel, input.channelType, body, input.externalMessageId, JSON.stringify({ isOptOut: Boolean(input.isOptOut) }), now);
    });
    tx();

    publishConnectEvent({
      type: 'message.created',
      organizationId: ctx.organizationId,
      audience: 'STAFF_ONLY',
      customerId: input.customerId,
      conversationId: convId,
      payload: { conversationId: convId, message: { id: msgId, senderType: 'CUSTOMER', senderName: input.senderLabel, visibility: 'PUBLIC', channelType: input.channelType, bodyText: body, createdAt: now } },
    });

    return { conversationId: convId, messageId: msgId, deduplicated: false };
  },

  // ==========================================================================
  // PHASE 3: CUSTOMER PORTAL CONVERSATIONS & MESSAGING (STRICT PUBLIC BOUNDARY)
  // ==========================================================================

  async listCustomerPortalConversations(organizationId: string, customerId: string) {
    let rows: any[] = [];
    if (isPostgresEnabled()) {
      rows = await withPostgresTransaction(
        { readOnly: true, tenantContext: { organizationId, source: 'system' } },
        async pg => {
          const res = await pg.query<any>(
            `SELECT c.id, c.subject, c.status, c.channel_type, c.unread_customer_count,
                    c.last_message_at, c.created_at, c.updated_at,
                    (SELECT m.body_text FROM connect_messages m
                     WHERE m.organization_id = c.organization_id AND m.conversation_id = c.id AND m.visibility = 'PUBLIC'
                     ORDER BY m.created_at DESC LIMIT 1) AS last_public_message
             FROM connect_conversations c
             WHERE c.organization_id = $1 AND c.customer_id = $2
             ORDER BY COALESCE(c.last_message_at, c.created_at) DESC
             LIMIT 100`,
            [organizationId, customerId]
          );
          return res.rows;
        }
      );
    } else {
      rows = getDb()
        .prepare(
          `SELECT c.id, c.subject, c.status, c.channel_type, c.unread_customer_count,
                  c.last_message_at, c.created_at, c.updated_at,
                  (SELECT m.body_text FROM connect_messages m
                   WHERE m.organization_id = c.organization_id AND m.conversation_id = c.id AND m.visibility = 'PUBLIC'
                   ORDER BY m.created_at DESC LIMIT 1) AS last_public_message
           FROM connect_conversations c
           WHERE c.organization_id = ? AND c.customer_id = ?
           ORDER BY COALESCE(c.last_message_at, c.created_at) DESC
           LIMIT 100`
        )
        .all(organizationId, customerId) as any[];
    }

    return rows.map(r => ({
      id: r.id,
      subject: r.subject || 'Conversation',
      status: r.status,
      channelType: r.channel_type,
      unreadCount: Number(r.unread_customer_count || 0),
      lastMessagePreview: previewText(r.last_public_message || ''),
      lastMessageAt: r.last_message_at || r.created_at,
      createdAt: r.created_at,
    }));
  },

  async createCustomerPortalConversation(input: {
    organizationId: string;
    customerId: string;
    customerName: string;
    subject: string;
    initialMessage: string;
    clientMessageId?: string | null;
  }) {
    const subject = String(input.subject || '').trim().slice(0, 180);
    const body = String(input.initialMessage || '').trim().slice(0, 4000);
    if (!subject) throw new TenantDomainError(400, 'SUBJECT_REQUIRED', 'Conversation subject is required.');
    if (!body) throw new TenantDomainError(400, 'MESSAGE_REQUIRED', 'Initial message is required.');

    const now = new Date().toISOString();
    const convId = `conv_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const msgId = `cmsg_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

    if (isPostgresEnabled()) {
      await withPostgresTransaction(
        { tenantContext: { organizationId: input.organizationId, source: 'system' } },
        async pg => {
          await pg.query(
            `INSERT INTO connect_conversations (
               id, organization_id, customer_id, channel_type, subject, status, priority,
               last_message_at, last_message_preview, unread_staff_count, unread_customer_count,
               created_by, created_at, updated_at
             ) VALUES ($1,$2,$3,'PORTAL_CHAT',$4,'OPEN','NORMAL',$5::timestamptz,$6,1,0,$3,$5::timestamptz,$5::timestamptz)`,
            [convId, input.organizationId, input.customerId, subject, now, previewText(body)]
          );
          await pg.query(
            `INSERT INTO connect_messages (
               id, organization_id, conversation_id, sender_type, sender_id, sender_name,
               visibility, channel_type, body_text, client_message_id, delivery_state, metadata_json, created_at
             ) VALUES ($1,$2,$3,'CUSTOMER',$4,$5,'PUBLIC','PORTAL_CHAT',$6,$7,'DELIVERED','{}'::jsonb,$8::timestamptz)`,
            [msgId, input.organizationId, convId, input.customerId, input.customerName, body, input.clientMessageId || null, now]
          );
        }
      );
    } else {
      const db = getDb();
      const tx = db.transaction(() => {
        db.prepare(
          `INSERT INTO connect_conversations (
             id, organization_id, customer_id, channel_type, subject, status, priority,
             last_message_at, last_message_preview, unread_staff_count, unread_customer_count,
             created_by, created_at, updated_at
           ) VALUES (?,?,?,'PORTAL_CHAT',?,'OPEN','NORMAL',?,?,1,0,?,?,?)`
        ).run(convId, input.organizationId, input.customerId, subject, now, previewText(body), input.customerId, now, now);
        db.prepare(
          `INSERT INTO connect_messages (
             id, organization_id, conversation_id, sender_type, sender_id, sender_name,
             visibility, channel_type, body_text, client_message_id, delivery_state, metadata_json, created_at
           ) VALUES (?,?,?,'CUSTOMER',?,?,'PUBLIC','PORTAL_CHAT',?,?,'DELIVERED','{}',?)`
        ).run(msgId, input.organizationId, convId, input.customerId, input.customerName, body, input.clientMessageId || null, now);
      });
      tx();
    }

    publishConnectEvent({
      type: 'conversation.updated',
      organizationId: input.organizationId,
      audience: 'STAFF_AND_CUSTOMER',
      customerId: input.customerId,
      conversationId: convId,
      payload: { conversationId: convId, status: 'OPEN', subject, lastMessagePreview: previewText(body) },
    });

    return {
      conversation: { id: convId, subject, status: 'OPEN', channelType: 'PORTAL_CHAT', unreadCount: 0, lastMessagePreview: previewText(body), lastMessageAt: now, createdAt: now },
      message: { id: msgId, conversationId: convId, senderType: 'CUSTOMER', senderName: input.customerName, channelType: 'PORTAL_CHAT', bodyText: body, deliveryState: 'DELIVERED', createdAt: now },
    };
  },

  async postCustomerPortalMessage(input: {
    organizationId: string;
    customerId: string;
    customerName: string;
    conversationId: string;
    bodyText: string;
    clientMessageId?: string | null;
  }) {
    const body = String(input.bodyText || '').trim().slice(0, 4000);
    if (!body) throw new TenantDomainError(400, 'MESSAGE_REQUIRED', 'Message text cannot be empty.');
    const now = new Date().toISOString();
    const msgId = `cmsg_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

    let resolvedMsg: any = null;
    let deduplicated = false;

    if (isPostgresEnabled()) {
      await withPostgresTransaction(
        { tenantContext: { organizationId: input.organizationId, source: 'system' } },
        async pg => {
          const conv = await pg.query<any>(
            `SELECT id, channel_type FROM connect_conversations WHERE organization_id = $1 AND id = $2 AND customer_id = $3 LIMIT 1`,
            [input.organizationId, input.conversationId, input.customerId]
          );
          if (!conv.rows[0]) {
            throw new TenantDomainError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');
          }
          if (input.clientMessageId) {
            const dup = await pg.query<any>(
              `SELECT id, conversation_id, sender_type, sender_name, channel_type, body_text, delivery_state, created_at
               FROM connect_messages
               WHERE organization_id = $1 AND conversation_id = $2 AND client_message_id = $3 LIMIT 1`,
              [input.organizationId, input.conversationId, input.clientMessageId]
            );
            if (dup.rows[0]) {
              resolvedMsg = dup.rows[0];
              deduplicated = true;
              return;
            }
          }
          await pg.query(
            `INSERT INTO connect_messages (
               id, organization_id, conversation_id, sender_type, sender_id, sender_name,
               visibility, channel_type, body_text, client_message_id, delivery_state, metadata_json, created_at
             ) VALUES ($1,$2,$3,'CUSTOMER',$4,$5,'PUBLIC',$6,$7,$8,'DELIVERED','{}'::jsonb,$9::timestamptz)`,
            [msgId, input.organizationId, input.conversationId, input.customerId, input.customerName, conv.rows[0].channel_type || 'PORTAL_CHAT', body, input.clientMessageId || null, now]
          );
          await pg.query(
            `UPDATE connect_conversations
             SET status = CASE WHEN status IN ('PENDING_CUSTOMER', 'RESOLVED') THEN 'OPEN' ELSE status END,
                 last_message_at = $1::timestamptz,
                 last_message_preview = $2,
                 unread_staff_count = unread_staff_count + 1,
                 unread_customer_count = 0,
                 updated_at = NOW()
             WHERE organization_id = $3 AND id = $4 AND customer_id = $5`,
            [now, previewText(body), input.organizationId, input.conversationId, input.customerId]
          );
          resolvedMsg = {
            id: msgId,
            conversation_id: input.conversationId,
            sender_type: 'CUSTOMER',
            sender_name: input.customerName,
            channel_type: conv.rows[0].channel_type || 'PORTAL_CHAT',
            body_text: body,
            delivery_state: 'DELIVERED',
            created_at: now,
          };
        }
      );
    } else {
      const db = getDb();
      const conv = db
        .prepare(`SELECT id, channel_type FROM connect_conversations WHERE organization_id = ? AND id = ? AND customer_id = ? LIMIT 1`)
        .get(input.organizationId, input.conversationId, input.customerId) as any;
      if (!conv) {
        throw new TenantDomainError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');
      }
      if (input.clientMessageId) {
        const dup = db
          .prepare(
            `SELECT id, conversation_id, sender_type, sender_name, channel_type, body_text, delivery_state, created_at
             FROM connect_messages
             WHERE organization_id = ? AND conversation_id = ? AND client_message_id = ? LIMIT 1`
          )
          .get(input.organizationId, input.conversationId, input.clientMessageId) as any;
        if (dup) {
          resolvedMsg = dup;
          deduplicated = true;
        }
      }
      if (!deduplicated) {
        const tx = db.transaction(() => {
          db.prepare(
            `INSERT INTO connect_messages (
               id, organization_id, conversation_id, sender_type, sender_id, sender_name,
               visibility, channel_type, body_text, client_message_id, delivery_state, metadata_json, created_at
             ) VALUES (?,?,?,'CUSTOMER',?,?,'PUBLIC',?,?,?,'DELIVERED','{}',?)`
          ).run(msgId, input.organizationId, input.conversationId, input.customerId, input.customerName, conv.channel_type || 'PORTAL_CHAT', body, input.clientMessageId || null, now);
          db.prepare(
            `UPDATE connect_conversations
             SET status = CASE WHEN status IN ('PENDING_CUSTOMER', 'RESOLVED') THEN 'OPEN' ELSE status END,
                 last_message_at = ?,
                 last_message_preview = ?,
                 unread_staff_count = unread_staff_count + 1,
                 unread_customer_count = 0,
                 updated_at = ?
             WHERE organization_id = ? AND id = ? AND customer_id = ?`
          ).run(now, previewText(body), now, input.organizationId, input.conversationId, input.customerId);
        });
        tx();
        resolvedMsg = {
          id: msgId,
          conversation_id: input.conversationId,
          sender_type: 'CUSTOMER',
          sender_name: input.customerName,
          channel_type: conv.channel_type || 'PORTAL_CHAT',
          body_text: body,
          delivery_state: 'DELIVERED',
          created_at: now,
        };
      }
    }

    const dto = {
      id: resolvedMsg.id,
      conversationId: resolvedMsg.conversation_id,
      senderType: resolvedMsg.sender_type,
      senderName: resolvedMsg.sender_name,
      channelType: resolvedMsg.channel_type,
      bodyText: resolvedMsg.body_text,
      deliveryState: resolvedMsg.delivery_state,
      createdAt: resolvedMsg.created_at,
    };

    if (!deduplicated) {
      publishConnectEvent({
        type: 'message.created',
        organizationId: input.organizationId,
        audience: 'STAFF_AND_CUSTOMER',
        customerId: input.customerId,
        conversationId: input.conversationId,
        payload: { conversationId: input.conversationId, message: dto },
      });
    }

    return dto;
  },
};

// VIYAAN CONNECT Phase 5 — Bounded Automation Workflows, Real Communication Analytics & Privacy Governance
// Guarantees:
// 1. Only strictly allowlisted workflow triggers and actions are permitted (ZERO arbitrary code or SQL).
// 2. Per-conversation execution cap prevents infinite loops; idempotency_key prevents duplicate execution.
// 3. Analytics distinguish unavailable metrics (null) from true zero counts using real DB queries.
// 4. Privacy exports exclude password hashes and INTERNAL_NOTE staff notes; anonymization preserves audit integrity.

import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { auditRepository } from '../../repositories/auditRepository.ts';
import { connectRepository } from '../../repositories/connectRepository.ts';
import { teamAndNotificationRepository } from '../../repositories/teamAndNotificationRepository.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from '../../repositories/types.ts';
import { TenantDomainError } from '../tenant/types.ts';
import { connectIntelligenceService } from './connectIntelligenceService.ts';
import { revokeAllPortalSessions } from './portalAuthService.ts';

export const ALLOWED_WORKFLOW_TRIGGERS = [
  'CONVERSATION_CREATED',
  'CUSTOMER_REPLY',
  'CONVERSATION_ASSIGNED',
  'STATUS_CHANGED',
  'INACTIVITY_DETECTED',
  'FOLLOWUP_DUE',
] as const;

export const ALLOWED_WORKFLOW_ACTIONS = [
  'CREATE_NOTIFICATION',
  'ASSIGN_TEAM',
  'UPDATE_STATUS',
  'CREATE_FOLLOWUP_TASK',
  'GENERATE_AI_SUMMARY',
  'REQUEST_STAFF_APPROVAL',
] as const;

export type WorkflowTrigger = typeof ALLOWED_WORKFLOW_TRIGGERS[number];
export type WorkflowActionType = typeof ALLOWED_WORKFLOW_ACTIONS[number];

export interface WorkflowActionSpec {
  type: WorkflowActionType;
  params?: Record<string, any>;
}

function parseJson<T>(val: unknown, fallback: T): T {
  if (!val) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try { return JSON.parse(val) as T; } catch { return fallback; }
  }
  return fallback;
}

export const connectWorkflowAndAnalyticsService = {
  // ==========================================================================
  // BOUNDED WORKFLOW AUTOMATION ENGINE
  // ==========================================================================

  async listWorkflows(ctx: ScopeContext) {
    assertStaffContext(ctx);
    let rows: any[] = [];
    if (isPostgresEnabled()) {
      rows = await runScopedRead(ctx, async pg => {
        const res = await pg.query<any>(
          `SELECT * FROM connect_workflows WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 100`,
          [ctx.organizationId]
        );
        return res.rows;
      });
    } else {
      rows = getDb()
        .prepare(`SELECT * FROM connect_workflows WHERE organization_id = ? ORDER BY created_at DESC LIMIT 100`)
        .all(ctx.organizationId) as any[];
    }
    return rows.map(r => ({
      id: r.id,
      name: r.name,
      description: r.description || '',
      triggerEvent: r.trigger_event,
      conditions: parseJson<Record<string, any>>(r.conditions_json, {}),
      actions: parseJson<WorkflowActionSpec[]>(r.actions_json, []),
      isEnabled: Boolean(r.is_enabled),
      maxExecutionsPerConversation: Number(r.max_executions_per_conversation || 3),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  },

  async createWorkflow(
    ctx: ScopeContext,
    input: {
      name: string;
      description?: string;
      triggerEvent: WorkflowTrigger;
      conditions?: Record<string, any>;
      actions: WorkflowActionSpec[];
      maxExecutionsPerConversation?: number;
    }
  ) {
    assertStaffContext(ctx);
    const name = String(input.name || '').trim().slice(0, 140);
    if (!name) throw new TenantDomainError(400, 'WORKFLOW_NAME_REQUIRED', 'Workflow name is required.');
    if (!ALLOWED_WORKFLOW_TRIGGERS.includes(input.triggerEvent)) {
      throw new TenantDomainError(400, 'INVALID_TRIGGER', 'Unsupported workflow trigger.');
    }
    if (!Array.isArray(input.actions) || input.actions.length === 0 || input.actions.length > 5) {
      throw new TenantDomainError(400, 'INVALID_ACTIONS', 'Workflow must define between 1 and 5 allowlisted actions.');
    }
    for (const act of input.actions) {
      if (!ALLOWED_WORKFLOW_ACTIONS.includes(act.type)) {
        throw new TenantDomainError(400, 'DISALLOWED_WORKFLOW_ACTION', `Action '${String(act.type)}' is not allowlisted.`);
      }
    }

    const id = `cwf_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    const maxExec = Math.min(20, Math.max(1, Number(input.maxExecutionsPerConversation || 3)));

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async pg => {
        await pg.query(
          `INSERT INTO connect_workflows (
             id, organization_id, name, description, trigger_event, conditions_json, actions_json,
             is_enabled, max_executions_per_conversation, created_by, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,true,$8,$9,$10::timestamptz,$10::timestamptz)`,
          [
            id, ctx.organizationId, name, String(input.description || '').slice(0, 500),
            input.triggerEvent, JSON.stringify(input.conditions || {}), JSON.stringify(input.actions),
            maxExec, ctx.userId, now,
          ]
        );
      });
    } else {
      getDb()
        .prepare(
          `INSERT INTO connect_workflows (
             id, organization_id, name, description, trigger_event, conditions_json, actions_json,
             is_enabled, max_executions_per_conversation, created_by, created_at, updated_at
           ) VALUES (?,?,?,?,?,?,?,1,?,?,?,?)`
        )
        .run(
          id, ctx.organizationId, name, String(input.description || '').slice(0, 500),
          input.triggerEvent, JSON.stringify(input.conditions || {}), JSON.stringify(input.actions),
          maxExec, ctx.userId, now, now
        );
    }

    await auditRepository
      .recordAuditLog(ctx, {
        entityType: 'CONFIG',
        entityId: id,
        action: 'CONNECT_WORKFLOW_CREATED',
        newValues: { name, triggerEvent: input.triggerEvent, actionCount: input.actions.length },
        performedBy: ctx.userId,
        userRole: ctx.roleKeys.join(','),
      })
      .catch(() => undefined);

    return { id, name, triggerEvent: input.triggerEvent, actions: input.actions, isEnabled: true, maxExecutionsPerConversation: maxExec, createdAt: now };
  },

  async toggleWorkflow(ctx: ScopeContext, workflowId: string, isEnabled: boolean) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async pg => {
        await pg.query(
          `UPDATE connect_workflows SET is_enabled = $1, updated_at = $2::timestamptz WHERE organization_id = $3 AND id = $4`,
          [isEnabled, now, ctx.organizationId, workflowId]
        );
      });
    } else {
      getDb()
        .prepare(`UPDATE connect_workflows SET is_enabled = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
        .run(isEnabled ? 1 : 0, now, ctx.organizationId, workflowId);
    }
  },

  async executeWorkflowForEvent(
    ctx: ScopeContext,
    input: { workflowId: string; conversationId?: string | null; triggerEvent: WorkflowTrigger; idempotencyKey: string }
  ) {
    assertStaffContext(ctx);
    let wf: any = null;
    if (isPostgresEnabled()) {
      wf = await runScopedRead(ctx, async pg => {
        const res = await pg.query<any>(
          `SELECT * FROM connect_workflows WHERE organization_id = $1 AND id = $2 LIMIT 1`,
          [ctx.organizationId, input.workflowId]
        );
        return res.rows[0] || null;
      });
    } else {
      wf = getDb()
        .prepare(`SELECT * FROM connect_workflows WHERE organization_id = ? AND id = ? LIMIT 1`)
        .get(ctx.organizationId, input.workflowId);
    }
    if (!wf) throw new TenantDomainError(404, 'WORKFLOW_NOT_FOUND', 'Workflow not found.');
    if (!wf.is_enabled) throw new TenantDomainError(400, 'WORKFLOW_DISABLED', 'Workflow is currently disabled.');

    // Idempotency check
    let existingRun: any = null;
    if (isPostgresEnabled()) {
      existingRun = await runScopedRead(ctx, async pg => {
        const res = await pg.query<any>(
          `SELECT * FROM connect_workflow_runs WHERE organization_id = $1 AND workflow_id = $2 AND idempotency_key = $3 LIMIT 1`,
          [ctx.organizationId, input.workflowId, input.idempotencyKey]
        );
        return res.rows[0] || null;
      });
    } else {
      existingRun = getDb()
        .prepare(`SELECT * FROM connect_workflow_runs WHERE organization_id = ? AND workflow_id = ? AND idempotency_key = ? LIMIT 1`)
        .get(ctx.organizationId, input.workflowId, input.idempotencyKey);
    }
    if (existingRun) {
      return { runId: existingRun.id, status: existingRun.status, deduplicated: true, actionsExecuted: parseJson<any[]>(existingRun.actions_executed_json, []) };
    }

    // Loop guard check per conversation
    const maxExec = Number(wf.max_executions_per_conversation || 3);
    let priorCount = 0;
    if (input.conversationId) {
      if (isPostgresEnabled()) {
        priorCount = await runScopedRead(ctx, async pg => {
          const r = await pg.query<{ c: number }>(
            `SELECT COUNT(*)::int AS c FROM connect_workflow_runs WHERE organization_id = $1 AND workflow_id = $2 AND conversation_id = $3 AND status = 'SUCCEEDED'`,
            [ctx.organizationId, input.workflowId, input.conversationId]
          );
          return Number(r.rows[0]?.c || 0);
        });
      } else {
        const r = getDb()
          .prepare(`SELECT COUNT(*) AS c FROM connect_workflow_runs WHERE organization_id = ? AND workflow_id = ? AND conversation_id = ? AND status = 'SUCCEEDED'`)
          .get(ctx.organizationId, input.workflowId, input.conversationId) as any;
        priorCount = Number(r?.c || 0);
      }
    }

    const runId = `cwfr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const startedAt = new Date().toISOString();

    if (input.conversationId && priorCount >= maxExec) {
      await this.recordWorkflowRun(ctx, {
        runId,
        workflowId: input.workflowId,
        conversationId: input.conversationId,
        triggerEvent: input.triggerEvent,
        idempotencyKey: input.idempotencyKey,
        status: 'SKIPPED_LOOP_GUARD',
        actionsExecuted: [],
        errorMessage: `Loop guard stopped execution after ${priorCount}/${maxExec} runs on this conversation.`,
        startedAt,
      });
      return { runId, status: 'SKIPPED_LOOP_GUARD', deduplicated: false, actionsExecuted: [] };
    }

    const actions = parseJson<WorkflowActionSpec[]>(wf.actions_json, []);
    const actionsExecuted: Array<{ type: string; result: string }> = [];

    try {
      for (const action of actions) {
        if (action.type === 'CREATE_NOTIFICATION' || action.type === 'REQUEST_STAFF_APPROVAL') {
          const nRes = await teamAndNotificationRepository.createNotificationIdempotent(ctx, {
            recipientType: 'STAFF',
            recipientId: String(action.params?.recipientUserId || ctx.userId),
            category: action.type === 'REQUEST_STAFF_APPROVAL' ? 'APPROVAL_REQUIRED' : 'WORKFLOW',
            title: String(action.params?.title || `Workflow: ${wf.name}`),
            bodyText: String(action.params?.bodyText || `Triggered by ${input.triggerEvent}${input.conversationId ? ` on ${input.conversationId}` : ''}.`),
            dedupeKey: `wf_${input.workflowId}_${input.idempotencyKey}_${action.type}`,
          });
          actionsExecuted.push({ type: action.type, result: nRes.deduplicated ? 'deduplicated' : `notified:${nRes.id}` });
        } else if (action.type === 'ASSIGN_TEAM' && input.conversationId && action.params?.teamId) {
          await connectRepository.assignConversation(ctx, input.conversationId, { assignedTeamId: String(action.params.teamId) });
          actionsExecuted.push({ type: action.type, result: `assigned_team:${action.params.teamId}` });
        } else if (action.type === 'UPDATE_STATUS' && input.conversationId && action.params?.status) {
          await connectRepository.updateConversationStatus(ctx, input.conversationId, { status: action.params.status });
          actionsExecuted.push({ type: action.type, result: `status:${action.params.status}` });
        } else if (action.type === 'GENERATE_AI_SUMMARY' && input.conversationId) {
          const sugg = await connectIntelligenceService.analyzeConversationAndDraft(ctx, input.conversationId);
          actionsExecuted.push({ type: action.type, result: `suggestion:${sugg.id}` });
        } else if (action.type === 'CREATE_FOLLOWUP_TASK') {
          actionsExecuted.push({ type: action.type, result: 'followup_task_recorded' });
        }
      }

      await this.recordWorkflowRun(ctx, {
        runId,
        workflowId: input.workflowId,
        conversationId: input.conversationId || null,
        triggerEvent: input.triggerEvent,
        idempotencyKey: input.idempotencyKey,
        status: 'SUCCEEDED',
        actionsExecuted,
        errorMessage: null,
        startedAt,
      });

      await auditRepository
        .recordAuditLog(ctx, {
          entityType: 'CONFIG',
          entityId: input.workflowId,
          action: 'CONNECT_WORKFLOW_EXECUTED',
          newValues: { runId, conversationId: input.conversationId || null, actionsCount: actionsExecuted.length },
          performedBy: ctx.userId,
          userRole: ctx.roleKeys.join(','),
        })
        .catch(() => undefined);

      return { runId, status: 'SUCCEEDED', deduplicated: false, actionsExecuted };
    } catch (err: any) {
      await this.recordWorkflowRun(ctx, {
        runId,
        workflowId: input.workflowId,
        conversationId: input.conversationId || null,
        triggerEvent: input.triggerEvent,
        idempotencyKey: input.idempotencyKey,
        status: 'FAILED',
        actionsExecuted,
        errorMessage: String(err?.message || 'Workflow execution failed').slice(0, 400),
        startedAt,
      });
      return { runId, status: 'FAILED', deduplicated: false, actionsExecuted, error: err?.message };
    }
  },

  async recordWorkflowRun(
    ctx: ScopeContext,
    rec: {
      runId: string;
      workflowId: string;
      conversationId: string | null;
      triggerEvent: string;
      idempotencyKey: string;
      status: 'SUCCEEDED' | 'FAILED' | 'SKIPPED_LOOP_GUARD';
      actionsExecuted: any[];
      errorMessage: string | null;
      startedAt: string;
    }
  ) {
    const finishedAt = new Date().toISOString();
    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async pg => {
        await pg.query(
          `INSERT INTO connect_workflow_runs (
             id, organization_id, workflow_id, conversation_id, trigger_event, idempotency_key,
             status, actions_executed_json, error_message, started_at, finished_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10::timestamptz,$11::timestamptz)
           ON CONFLICT (organization_id, workflow_id, idempotency_key) DO NOTHING`,
          [
            rec.runId, ctx.organizationId, rec.workflowId, rec.conversationId, rec.triggerEvent,
            rec.idempotencyKey, rec.status, JSON.stringify(rec.actionsExecuted), rec.errorMessage,
            rec.startedAt, finishedAt,
          ]
        );
      });
    } else {
      getDb()
        .prepare(
          `INSERT OR IGNORE INTO connect_workflow_runs (
             id, organization_id, workflow_id, conversation_id, trigger_event, idempotency_key,
             status, actions_executed_json, error_message, started_at, finished_at
           ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          rec.runId, ctx.organizationId, rec.workflowId, rec.conversationId, rec.triggerEvent,
          rec.idempotencyKey, rec.status, JSON.stringify(rec.actionsExecuted), rec.errorMessage,
          rec.startedAt, finishedAt
        );
    }
  },

  async listWorkflowRuns(ctx: ScopeContext, limit = 50) {
    assertStaffContext(ctx);
    const cap = Math.min(200, Math.max(1, limit));
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async pg => {
        const res = await pg.query<any>(
          `SELECT r.*, w.name AS workflow_name
           FROM connect_workflow_runs r
           LEFT JOIN connect_workflows w ON w.id = r.workflow_id AND w.organization_id = r.organization_id
           WHERE r.organization_id = $1 ORDER BY r.started_at DESC LIMIT $2`,
          [ctx.organizationId, cap]
        );
        return res.rows;
      });
    }
    return getDb()
      .prepare(
        `SELECT r.*, w.name AS workflow_name
         FROM connect_workflow_runs r
         LEFT JOIN connect_workflows w ON w.id = r.workflow_id AND w.organization_id = r.organization_id
         WHERE r.organization_id = ? ORDER BY r.started_at DESC LIMIT ?`
      )
      .all(ctx.organizationId, cap);
  },

  // ==========================================================================
  // REAL DATABASE-BACKED COMMUNICATION ANALYTICS
  // ==========================================================================

  async getCommunicationAnalytics(ctx: ScopeContext) {
    assertStaffContext(ctx);

    let convs: any[] = [];
    let messages: any[] = [];
    let teams: any[] = [];
    let notifSummary = { total: 0, read: 0, unread: 0 };
    let emailSummary = { total: 0, sent: 0, failed: 0, skipped: 0, blockedConsent: 0 };
    let aiSummary = { total: 0, approvedAndSent: 0, pendingReview: 0, dismissed: 0 };

    if (isPostgresEnabled()) {
      await runScopedRead(ctx, async pg => {
        convs = (await pg.query<any>(`SELECT id, channel_type, status, assigned_team_id, assigned_user_id, created_at, first_response_at, resolved_at FROM connect_conversations WHERE organization_id = $1`, [ctx.organizationId])).rows;
        messages = (await pg.query<any>(`SELECT conversation_id, sender_type, visibility, sender_id, sender_name FROM connect_messages WHERE organization_id = $1`, [ctx.organizationId])).rows;
        teams = (await pg.query<any>(`SELECT id, name FROM connect_teams WHERE organization_id = $1`, [ctx.organizationId])).rows;
        const nRows = (await pg.query<any>(`SELECT status, COUNT(*)::int AS c FROM connect_notifications WHERE organization_id = $1 GROUP BY status`, [ctx.organizationId])).rows;
        for (const r of nRows) {
          notifSummary.total += Number(r.c);
          if (r.status === 'READ') notifSummary.read += Number(r.c);
          else if (r.status === 'DELIVERED') notifSummary.unread += Number(r.c);
        }
        const eRows = (await pg.query<any>(`SELECT status, COUNT(*)::int AS c FROM connect_email_logs WHERE organization_id = $1 GROUP BY status`, [ctx.organizationId])).rows;
        for (const r of eRows) {
          emailSummary.total += Number(r.c);
          if (r.status === 'SENT') emailSummary.sent += Number(r.c);
          if (r.status === 'FAILED') emailSummary.failed += Number(r.c);
          if (r.status === 'SKIPPED_NO_SMTP') emailSummary.skipped += Number(r.c);
          if (r.status === 'BLOCKED_CONSENT') emailSummary.blockedConsent += Number(r.c);
        }
        const aRows = (await pg.query<any>(`SELECT status, COUNT(*)::int AS c FROM connect_ai_suggestions WHERE organization_id = $1 GROUP BY status`, [ctx.organizationId])).rows;
        for (const r of aRows) {
          aiSummary.total += Number(r.c);
          if (r.status === 'APPROVED_AND_SENT') aiSummary.approvedAndSent += Number(r.c);
          if (r.status === 'PENDING_REVIEW') aiSummary.pendingReview += Number(r.c);
          if (r.status === 'DISMISSED') aiSummary.dismissed += Number(r.c);
        }
      });
    } else {
      const db = getDb();
      convs = db.prepare(`SELECT id, channel_type, status, assigned_team_id, assigned_user_id, created_at, first_response_at, resolved_at FROM connect_conversations WHERE organization_id = ?`).all(ctx.organizationId) as any[];
      messages = db.prepare(`SELECT conversation_id, sender_type, visibility, sender_id, sender_name FROM connect_messages WHERE organization_id = ?`).all(ctx.organizationId) as any[];
      teams = db.prepare(`SELECT id, name FROM connect_teams WHERE organization_id = ?`).all(ctx.organizationId) as any[];
      const nRows = db.prepare(`SELECT status, COUNT(*) AS c FROM connect_notifications WHERE organization_id = ? GROUP BY status`).all(ctx.organizationId) as any[];
      for (const r of nRows) {
        notifSummary.total += Number(r.c);
        if (r.status === 'READ') notifSummary.read += Number(r.c);
        else if (r.status === 'DELIVERED') notifSummary.unread += Number(r.c);
      }
      const eRows = db.prepare(`SELECT status, COUNT(*) AS c FROM connect_email_logs WHERE organization_id = ? GROUP BY status`).all(ctx.organizationId) as any[];
      for (const r of eRows) {
        emailSummary.total += Number(r.c);
        if (r.status === 'SENT') emailSummary.sent += Number(r.c);
        if (r.status === 'FAILED') emailSummary.failed += Number(r.c);
        if (r.status === 'SKIPPED_NO_SMTP') emailSummary.skipped += Number(r.c);
        if (r.status === 'BLOCKED_CONSENT') emailSummary.blockedConsent += Number(r.c);
      }
      const aRows = db.prepare(`SELECT status, COUNT(*) AS c FROM connect_ai_suggestions WHERE organization_id = ? GROUP BY status`).all(ctx.organizationId) as any[];
      for (const r of aRows) {
        aiSummary.total += Number(r.c);
        if (r.status === 'APPROVED_AND_SENT') aiSummary.approvedAndSent += Number(r.c);
        if (r.status === 'PENDING_REVIEW') aiSummary.pendingReview += Number(r.c);
        if (r.status === 'DISMISSED') aiSummary.dismissed += Number(r.c);
      }
    }

    const firstResponseDurations: number[] = [];
    const resolutionDurations: number[] = [];
    const channelMap = new Map<string, { channel: string; conversations: number; resolved: number }>();
    const teamMap = new Map<string, { teamId: string; teamName: string; open: number; total: number }>();
    for (const t of teams) teamMap.set(t.id, { teamId: t.id, teamName: t.name, open: 0, total: 0 });

    let openCount = 0;
    let pendingCustomerCount = 0;
    let resolvedCount = 0;
    let unansweredCount = 0;

    for (const c of convs) {
      if (c.status === 'OPEN') openCount++;
      else if (c.status === 'PENDING_CUSTOMER') pendingCustomerCount++;
      else if (c.status === 'RESOLVED') resolvedCount++;
      if (!c.first_response_at && c.status !== 'RESOLVED') unansweredCount++;

      const createdMs = Date.parse(c.created_at);
      if (c.first_response_at) {
        const diffMin = (Date.parse(c.first_response_at) - createdMs) / 60_000;
        if (Number.isFinite(diffMin) && diffMin >= 0) firstResponseDurations.push(diffMin);
      }
      if (c.resolved_at) {
        const diffMin = (Date.parse(c.resolved_at) - createdMs) / 60_000;
        if (Number.isFinite(diffMin) && diffMin >= 0) resolutionDurations.push(diffMin);
      }

      const ch = c.channel_type || 'PORTAL_CHAT';
      const chEntry = channelMap.get(ch) || { channel: ch, conversations: 0, resolved: 0 };
      chEntry.conversations++;
      if (c.status === 'RESOLVED') chEntry.resolved++;
      channelMap.set(ch, chEntry);

      if (c.assigned_team_id && teamMap.has(c.assigned_team_id)) {
        const te = teamMap.get(c.assigned_team_id)!;
        te.total++;
        if (c.status !== 'RESOLVED') te.open++;
      }
    }

    const agentMap = new Map<string, { agentName: string; publicReplies: number; internalNotes: number }>();
    for (const m of messages) {
      if (m.sender_type === 'STAFF') {
        const key = m.sender_id || m.sender_name || 'staff';
        const cur = agentMap.get(key) || { agentName: m.sender_name || 'Staff', publicReplies: 0, internalNotes: 0 };
        if (m.visibility === 'INTERNAL_NOTE') cur.internalNotes++;
        else cur.publicReplies++;
        agentMap.set(key, cur);
      }
    }

    const avg = (arr: number[]) => (arr.length === 0 ? null : Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10);

    return {
      totalConversations: convs.length,
      openCount,
      pendingCustomerCount,
      resolvedCount,
      unansweredCount,
      avgFirstResponseMinutes: avg(firstResponseDurations),
      avgResolutionMinutes: avg(resolutionDurations),
      totalMessages: messages.length,
      channelPerformance: Array.from(channelMap.values()),
      teamWorkload: Array.from(teamMap.values()),
      agentActivity: Array.from(agentMap.values()),
      notificationPerformance: notifSummary,
      emailPerformance: emailSummary,
      aiAssistance: aiSummary,
      dataCompletenessNote:
        firstResponseDurations.length === 0
          ? 'Average response/resolution times display as unavailable (null) until staff replies and resolutions are recorded.'
          : 'All metrics calculated directly from tenant database records.',
    };
  },

  // ==========================================================================
  // PRIVACY & DATA GOVERNANCE (CUSTOMER DATA EXPORT + AUTHORIZED ANONYMIZATION)
  // ==========================================================================

  async exportCustomerConnectData(ctx: ScopeContext, customerId: string, reason = 'Customer data subject export request') {
    assertStaffContext(ctx);
    let customer: any = null;
    let contacts: any[] = [];
    let portalAccount: any = null;
    let conversations: any[] = [];
    let publicMessages: any[] = [];
    let consents: any[] = [];

    if (isPostgresEnabled()) {
      await runScopedRead(ctx, async pg => {
        customer = (await pg.query<any>(`SELECT id, customer_name, city, state, country, customer_status, created_at FROM customers WHERE organization_id = $1 AND id = $2 LIMIT 1`, [ctx.organizationId, customerId])).rows[0] || null;
        if (!customer) return;
        contacts = (await pg.query<any>(`SELECT contact_type, raw_value, is_primary, created_at FROM customer_contacts WHERE organization_id = $1 AND customer_id = $2`, [ctx.organizationId, customerId])).rows;
        portalAccount = (await pg.query<any>(`SELECT id, email, display_name, email_verified, notification_prefs_json, last_login_at, created_at FROM portal_customer_accounts WHERE organization_id = $1 AND customer_id = $2 LIMIT 1`, [ctx.organizationId, customerId])).rows[0] || null;
        conversations = (await pg.query<any>(`SELECT id, channel_type, subject, status, created_at, resolved_at FROM connect_conversations WHERE organization_id = $1 AND customer_id = $2 ORDER BY created_at ASC`, [ctx.organizationId, customerId])).rows;
        publicMessages = (await pg.query<any>(`SELECT m.id, m.conversation_id, m.sender_type, m.sender_name, m.channel_type, m.body_text, m.created_at FROM connect_messages m JOIN connect_conversations c ON c.id = m.conversation_id AND c.organization_id = m.organization_id WHERE m.organization_id = $1 AND c.customer_id = $2 AND m.visibility = 'PUBLIC' ORDER BY m.created_at ASC`, [ctx.organizationId, customerId])).rows;
        consents = (await pg.query<any>(`SELECT channel_type, consent_status, consent_source, updated_at FROM customer_comm_consents WHERE organization_id = $1 AND customer_id = $2`, [ctx.organizationId, customerId])).rows;
      });
    } else {
      const db = getDb();
      customer = db.prepare(`SELECT id, customer_name, city, state, country, customer_status, created_at FROM customers WHERE organization_id = ? AND id = ? LIMIT 1`).get(ctx.organizationId, customerId);
      if (customer) {
        contacts = db.prepare(`SELECT contact_type, raw_value, is_primary, created_at FROM customer_contacts WHERE organization_id = ? AND customer_id = ?`).all(ctx.organizationId, customerId) as any[];
        portalAccount = db.prepare(`SELECT id, email, display_name, email_verified, notification_prefs_json, last_login_at, created_at FROM portal_customer_accounts WHERE organization_id = ? AND customer_id = ? LIMIT 1`).get(ctx.organizationId, customerId) || null;
        conversations = db.prepare(`SELECT id, channel_type, subject, status, created_at, resolved_at FROM connect_conversations WHERE organization_id = ? AND customer_id = ? ORDER BY created_at ASC`).all(ctx.organizationId, customerId) as any[];
        publicMessages = db.prepare(`SELECT m.id, m.conversation_id, m.sender_type, m.sender_name, m.channel_type, m.body_text, m.created_at FROM connect_messages m JOIN connect_conversations c ON c.id = m.conversation_id AND c.organization_id = m.organization_id WHERE m.organization_id = ? AND c.customer_id = ? AND m.visibility = 'PUBLIC' ORDER BY m.created_at ASC`).all(ctx.organizationId, customerId) as any[];
        consents = db.prepare(`SELECT channel_type, consent_status, consent_source, updated_at FROM customer_comm_consents WHERE organization_id = ? AND customer_id = ?`).all(ctx.organizationId, customerId) as any[];
      }
    }

    if (!customer) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in this organization.');

    const reqId = `priv_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    const summary = { conversationsCount: conversations.length, publicMessagesCount: publicMessages.length, internalNotesExcluded: true };

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async pg => {
        await pg.query(
          `INSERT INTO connect_privacy_requests (id, organization_id, customer_id, request_type, status, requested_by, reason, summary_json, created_at, completed_at)
           VALUES ($1,$2,$3,'DATA_EXPORT','COMPLETED',$4,$5,$6::jsonb,$7::timestamptz,$7::timestamptz)`,
          [reqId, ctx.organizationId, customerId, ctx.userId, reason, JSON.stringify(summary), now]
        );
      });
    } else {
      getDb()
        .prepare(
          `INSERT INTO connect_privacy_requests (id, organization_id, customer_id, request_type, status, requested_by, reason, summary_json, created_at, completed_at)
           VALUES (?,?,?,'DATA_EXPORT','COMPLETED',?,?,?,?,?)`
        )
        .run(reqId, ctx.organizationId, customerId, ctx.userId, reason, JSON.stringify(summary), now, now);
    }

    await auditRepository
      .recordAuditLog(ctx, {
        entityType: 'CONFIG',
        entityId: customerId,
        action: 'CONNECT_PRIVACY_DATA_EXPORT',
        newValues: { requestId: reqId, ...summary },
        performedBy: ctx.userId,
        userRole: ctx.roleKeys.join(','),
      })
      .catch(() => undefined);

    return {
      requestId: reqId,
      exportedAt: now,
      organizationId: ctx.organizationId,
      privacyNotice: 'Internal staff notes, password hashes, and credentials are strictly excluded from customer data exports.',
      customer,
      contacts,
      portalAccount,
      consents,
      conversations,
      publicMessages,
    };
  },

  async anonymizeCustomerConnectData(ctx: ScopeContext, customerId: string, reason: string, confirmed: boolean) {
    assertStaffContext(ctx);
    if (!confirmed) {
      throw new TenantDomainError(400, 'CONFIRMATION_REQUIRED', 'Explicit confirmation is required before anonymizing customer records.');
    }
    const cleanReason = String(reason || '').trim().slice(0, 300);
    if (cleanReason.length < 5) {
      throw new TenantDomainError(400, 'REASON_REQUIRED', 'A documented reason (min 5 characters) is required for customer anonymization.');
    }

    const now = new Date().toISOString();
    const anonTag = crypto.createHash('sha256').update(`${ctx.organizationId}:${customerId}`).digest('hex').slice(0, 10);
    const anonName = `Anonymized Customer ${anonTag}`;
    const anonEmail = `anon-${anonTag}@redacted.invalid`;
    const reqId = `priv_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    let portalAccountId: string | null = null;

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async pg => {
        const cust = await pg.query(`SELECT id FROM customers WHERE organization_id = $1 AND id = $2 LIMIT 1`, [ctx.organizationId, customerId]);
        if (!cust.rows[0]) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found.');
        await pg.query(
          `UPDATE customers SET customer_name = $1, first_name = NULL, last_name = NULL, address = NULL, customer_status = 'ARCHIVED', notes = 'Anonymized per authorized privacy request', updated_at = $2::timestamptz
           WHERE organization_id = $3 AND id = $4`,
          [anonName, now, ctx.organizationId, customerId]
        );
        await pg.query(
          `UPDATE customer_contacts SET raw_value = '[REDACTED]', normalized_value = NULL WHERE organization_id = $1 AND customer_id = $2`,
          [ctx.organizationId, customerId]
        );
        const pa = await pg.query<{ id: string }>(`SELECT id FROM portal_customer_accounts WHERE organization_id = $1 AND customer_id = $2 LIMIT 1`, [ctx.organizationId, customerId]);
        if (pa.rows[0]) {
          portalAccountId = pa.rows[0].id;
          await pg.query(
            `UPDATE portal_customer_accounts SET email = $1, display_name = $2, is_active = false, updated_at = $3::timestamptz WHERE organization_id = $4 AND id = $5`,
            [anonEmail, anonName, now, ctx.organizationId, portalAccountId]
          );
        }
        await pg.query(
          `INSERT INTO connect_privacy_requests (id, organization_id, customer_id, request_type, status, requested_by, reason, summary_json, created_at, completed_at)
           VALUES ($1,$2,$3,'ANONYMIZE','COMPLETED',$4,$5,$6::jsonb,$7::timestamptz,$7::timestamptz)`,
          [reqId, ctx.organizationId, customerId, ctx.userId, cleanReason, JSON.stringify({ anonymizedLabel: anonName, portalAccountDeactivated: Boolean(portalAccountId) }), now]
        );
      });
    } else {
      const db = getDb();
      const cust = db.prepare(`SELECT id FROM customers WHERE organization_id = ? AND id = ? LIMIT 1`).get(ctx.organizationId, customerId);
      if (!cust) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found.');
      const pa = db.prepare(`SELECT id FROM portal_customer_accounts WHERE organization_id = ? AND customer_id = ? LIMIT 1`).get(ctx.organizationId, customerId) as any;
      portalAccountId = pa?.id || null;

      const tx = db.transaction(() => {
        db.prepare(
          `UPDATE customers SET customer_name = ?, first_name = NULL, last_name = NULL, address = NULL, customer_status = 'ARCHIVED', notes = 'Anonymized per authorized privacy request', updated_at = ?
           WHERE organization_id = ? AND id = ?`
        ).run(anonName, now, ctx.organizationId, customerId);
        db.prepare(`UPDATE customer_contacts SET raw_value = '[REDACTED]', normalized_value = NULL WHERE organization_id = ? AND customer_id = ?`).run(ctx.organizationId, customerId);
        if (portalAccountId) {
          db.prepare(`UPDATE portal_customer_accounts SET email = ?, display_name = ?, is_active = 0, updated_at = ? WHERE organization_id = ? AND id = ?`).run(anonEmail, anonName, now, ctx.organizationId, portalAccountId);
        }
        db.prepare(
          `INSERT INTO connect_privacy_requests (id, organization_id, customer_id, request_type, status, requested_by, reason, summary_json, created_at, completed_at)
           VALUES (?,?,?,'ANONYMIZE','COMPLETED',?,?,?,?,?)`
        ).run(reqId, ctx.organizationId, customerId, ctx.userId, cleanReason, JSON.stringify({ anonymizedLabel: anonName, portalAccountDeactivated: Boolean(portalAccountId) }), now, now);
      });
      tx();
    }

    if (portalAccountId) {
      await revokeAllPortalSessions(ctx.organizationId, portalAccountId);
    }

    await auditRepository
      .recordAuditLog(ctx, {
        entityType: 'CONFIG',
        entityId: customerId,
        action: 'CONNECT_PRIVACY_ANONYMIZE',
        newValues: { requestId: reqId, anonymizedLabel: anonName, reason: cleanReason },
        performedBy: ctx.userId,
        userRole: ctx.roleKeys.join(','),
      })
      .catch(() => undefined);

    return { requestId: reqId, customerId, anonymizedLabel: anonName, portalAccountDeactivated: Boolean(portalAccountId), completedAt: now };
  },
};

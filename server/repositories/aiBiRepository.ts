import crypto from 'crypto';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import {
  AskAssistantContext,
  EvidenceReference,
  GroundedBiAnswer,
  answerBusinessQuestion,
  chunkDocumentText,
  sanitizeUntrustedDocumentText,
} from '../services/aiBi/orchestrator.ts';
import {
  DEFAULT_AI_DATA_POLICY,
  DEFAULT_AI_FEATURE_PERMISSIONS,
  DEFAULT_AI_SETTINGS,
  DEFAULT_DASHBOARD_CONFIG,
  DEFAULT_INTELLIGENCE_MODULES,
  DEFAULT_RECOMMENDATION_POLICY,
  OrganizationAiSettings,
} from '../services/aiBi/providerLayer.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { auditRepository } from './auditRepository.ts';
import { customerRepository } from './customerRepository.ts';
import { intelligenceRepository } from './intelligenceRepository.ts';
import { qualityRepository } from './qualityRepository.ts';
import { retentionRepository } from './retentionRepository.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from './types.ts';

function parseJsonSafe<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try { return JSON.parse(val) as T; } catch { return fallback; }
  }
  return fallback;
}

function getActorId(ctx: ScopeContext): string {
  return 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
}

async function recordAiAudit(
  ctx: ScopeContext,
  entry: { entityId: string; action: string; newValues?: unknown },
  tx?: any
) {
  if (isPostgresEnabled()) {
    await auditRepository.recordAuditLog(
      ctx,
      { entityType: 'CONFIG', entityId: entry.entityId, action: entry.action, newValues: entry.newValues },
      tx
    );
    return;
  }
  try {
    getDb()
      .prepare(
        `INSERT INTO audit_logs (id, entity_type, entity_id, project_id, action, new_values, performed_by, user_role, created_at)
         VALUES (?, 'CONFIG', ?, NULL, ?, ?, ?, ?, ?)`
      )
      .run(
        `aud_${crypto.randomUUID().slice(0, 12)}`,
        entry.entityId,
        entry.action,
        JSON.stringify(entry.newValues ?? {}),
        getActorId(ctx),
        'roleKeys' in ctx && ctx.roleKeys?.[0] ? ctx.roleKeys[0] : 'ADMIN',
        new Date().toISOString()
      );
  } catch {
    // Non-blocking audit insert
  }
}

export const aiBiRepository = {
  async getAiSettings(ctx: ScopeContext): Promise<OrganizationAiSettings> {
    assertStaffContext(ctx);
    const hydrate = (r: any): OrganizationAiSettings => {
      if (!r) return { ...DEFAULT_AI_SETTINGS };
      const extra = parseJsonSafe<Record<string, any>>(r.intelligence_config_json, {});
      return {
        providerType: r.provider_type || 'deterministic_only',
        endpointUrl: r.endpoint_url || null,
        modelName: r.model_name || null,
        externalAiEnabled: Boolean(r.external_ai_enabled),
        maxContextChars: Number(r.max_context_chars || 6000),
        timeoutMs: Number(r.timeout_ms || 12000),
        piiPolicy: extra.piiPolicy || DEFAULT_AI_SETTINGS.piiPolicy,
        enabledModules: { ...DEFAULT_INTELLIGENCE_MODULES, ...(extra.enabledModules || {}) },
        aiDataPolicy: { ...DEFAULT_AI_DATA_POLICY, ...(extra.aiDataPolicy || {}) },
        aiFeaturePermissions: { ...DEFAULT_AI_FEATURE_PERMISSIONS, ...(extra.aiFeaturePermissions || {}) },
        recommendationPolicy: { ...DEFAULT_RECOMMENDATION_POLICY, ...(extra.recommendationPolicy || {}) },
        defaultDashboardConfig: { ...DEFAULT_DASHBOARD_CONFIG, ...(extra.defaultDashboardConfig || {}) },
      };
    };

    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const res = await db.query<any>(`SELECT * FROM organization_ai_settings WHERE organization_id = $1`, [ctx.organizationId]);
        return hydrate(res.rows[0]);
      });
    }
    const r = getDb().prepare(`SELECT * FROM organization_ai_settings WHERE organization_id = ?`).get(ctx.organizationId) as any;
    return hydrate(r);
  },

  async updateAiSettings(ctx: ScopeContext, patch: Partial<OrganizationAiSettings>): Promise<OrganizationAiSettings> {
    assertStaffContext(ctx);
    const cur = await this.getAiSettings(ctx);
    const next: OrganizationAiSettings = {
      providerType: patch.providerType || cur.providerType,
      endpointUrl: patch.endpointUrl !== undefined ? (patch.endpointUrl?.trim() || null) : cur.endpointUrl,
      modelName: patch.modelName !== undefined ? (patch.modelName?.trim() || null) : cur.modelName,
      externalAiEnabled: patch.externalAiEnabled !== undefined ? Boolean(patch.externalAiEnabled) : cur.externalAiEnabled,
      maxContextChars: Math.max(1000, Math.min(32000, Number(patch.maxContextChars ?? cur.maxContextChars))),
      timeoutMs: Math.max(2000, Math.min(60000, Number(patch.timeoutMs ?? cur.timeoutMs))),
      piiPolicy: patch.piiPolicy || cur.piiPolicy || 'MASK_BEFORE_EXTERNAL_AI',
      enabledModules: { ...DEFAULT_INTELLIGENCE_MODULES, ...(cur.enabledModules || {}), ...(patch.enabledModules || {}) },
      aiDataPolicy: { ...DEFAULT_AI_DATA_POLICY, ...(cur.aiDataPolicy || {}), ...(patch.aiDataPolicy || {}) },
      aiFeaturePermissions: { ...DEFAULT_AI_FEATURE_PERMISSIONS, ...(cur.aiFeaturePermissions || {}), ...(patch.aiFeaturePermissions || {}) },
      recommendationPolicy: { ...DEFAULT_RECOMMENDATION_POLICY, ...(cur.recommendationPolicy || {}), ...(patch.recommendationPolicy || {}) },
      defaultDashboardConfig: { ...DEFAULT_DASHBOARD_CONFIG, ...(cur.defaultDashboardConfig || {}), ...(patch.defaultDashboardConfig || {}) },
    };
    const intelligenceConfigJson = JSON.stringify({
      piiPolicy: next.piiPolicy,
      enabledModules: next.enabledModules,
      aiDataPolicy: next.aiDataPolicy,
      aiFeaturePermissions: next.aiFeaturePermissions,
      recommendationPolicy: next.recommendationPolicy,
      defaultDashboardConfig: next.defaultDashboardConfig,
    });
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO organization_ai_settings (organization_id, provider_type, endpoint_url, model_name, external_ai_enabled, max_context_chars, timeout_ms, intelligence_config_json, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::timestamptz, $9::timestamptz)
           ON CONFLICT (organization_id) DO UPDATE SET
             provider_type = EXCLUDED.provider_type,
             endpoint_url = EXCLUDED.endpoint_url,
             model_name = EXCLUDED.model_name,
             external_ai_enabled = EXCLUDED.external_ai_enabled,
             max_context_chars = EXCLUDED.max_context_chars,
             timeout_ms = EXCLUDED.timeout_ms,
             intelligence_config_json = EXCLUDED.intelligence_config_json,
             updated_at = EXCLUDED.updated_at`,
          [ctx.organizationId, next.providerType, next.endpointUrl, next.modelName, next.externalAiEnabled, next.maxContextChars, next.timeoutMs, intelligenceConfigJson, now]
        );
        await recordAiAudit(ctx, { entityId: ctx.organizationId, action: 'AI_SETTINGS_UPDATED', newValues: { providerType: next.providerType, externalAiEnabled: next.externalAiEnabled, piiPolicy: next.piiPolicy } }, db);
      });
      return next;
    }

    getDb()
      .prepare(
        `INSERT INTO organization_ai_settings (organization_id, provider_type, endpoint_url, model_name, external_ai_enabled, max_context_chars, timeout_ms, intelligence_config_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(organization_id) DO UPDATE SET
           provider_type = excluded.provider_type,
           endpoint_url = excluded.endpoint_url,
           model_name = excluded.model_name,
           external_ai_enabled = excluded.external_ai_enabled,
           max_context_chars = excluded.max_context_chars,
           timeout_ms = excluded.timeout_ms,
           intelligence_config_json = excluded.intelligence_config_json,
           updated_at = excluded.updated_at`
      )
      .run(ctx.organizationId, next.providerType, next.endpointUrl, next.modelName, next.externalAiEnabled ? 1 : 0, next.maxContextChars, next.timeoutMs, intelligenceConfigJson, now, now);
    await recordAiAudit(ctx, { entityId: ctx.organizationId, action: 'AI_SETTINGS_UPDATED', newValues: { providerType: next.providerType, externalAiEnabled: next.externalAiEnabled, piiPolicy: next.piiPolicy } });
    return next;
  },

  async listKnowledgeDocuments(ctx: ScopeContext) {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT id, organization_id, title, source_type, source_ref, version, chunks, is_stale, uploaded_by, created_at, updated_at
           FROM ai_knowledge_documents WHERE organization_id = $1 ORDER BY updated_at DESC LIMIT 100`,
          [ctx.organizationId]
        );
        return res.rows.map(r => ({ ...r, chunks: parseJsonSafe<string[]>(r.chunks, []) }));
      });
    }
    return (getDb()
      .prepare(
        `SELECT id, organization_id, title, source_type, source_ref, version, chunks, is_stale, uploaded_by, created_at, updated_at
         FROM ai_knowledge_documents WHERE organization_id = ? ORDER BY updated_at DESC LIMIT 100`
      )
      .all(ctx.organizationId) as any[]).map(r => ({
      ...r,
      is_stale: Boolean(r.is_stale),
      chunks: parseJsonSafe<string[]>(r.chunks, []),
    }));
  },

  async createKnowledgeDocument(
    ctx: ScopeContext,
    input: { title: string; sourceType?: 'COMPANY_DOC' | 'PROJECT_NOTE' | 'POLICY' | 'FAQ'; sourceRef?: string; contentText: string }
  ) {
    assertStaffContext(ctx);
    const id = `aidoc_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const safeContent = sanitizeUntrustedDocumentText(input.contentText);
    const chunks = chunkDocumentText(safeContent);
    const actor = getActorId(ctx);

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `INSERT INTO ai_knowledge_documents (id, organization_id, title, source_type, source_ref, version, content_text, chunks, is_stale, uploaded_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, 1, $6, $7::jsonb, false, $8, $9::timestamptz, $9::timestamptz)
           RETURNING id, organization_id, title, source_type, source_ref, version, chunks, is_stale, uploaded_by, created_at, updated_at`,
          [id, ctx.organizationId, input.title.trim(), input.sourceType || 'COMPANY_DOC', input.sourceRef?.trim() || null, safeContent, JSON.stringify(chunks), actor, now]
        );
        await recordAiAudit(ctx, { entityId: id, action: 'AI_DOCUMENT_INDEXED', newValues: { title: input.title, chunkCount: chunks.length } }, db);
        return res.rows[0];
      });
    }

    const db = getDb();
    db.prepare(
      `INSERT INTO ai_knowledge_documents (id, organization_id, title, source_type, source_ref, version, content_text, chunks, is_stale, uploaded_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, 0, ?, ?, ?)`
    ).run(id, ctx.organizationId, input.title.trim(), input.sourceType || 'COMPANY_DOC', input.sourceRef?.trim() || null, safeContent, JSON.stringify(chunks), actor, now, now);
    await recordAiAudit(ctx, { entityId: id, action: 'AI_DOCUMENT_INDEXED', newValues: { title: input.title, chunkCount: chunks.length } });
    const row = db.prepare(`SELECT id, organization_id, title, source_type, source_ref, version, chunks, is_stale, uploaded_by, created_at, updated_at FROM ai_knowledge_documents WHERE id = ?`).get(id) as any;
    return { ...row, is_stale: Boolean(row.is_stale), chunks: parseJsonSafe<string[]>(row.chunks, []) };
  },

  async deleteKnowledgeDocument(ctx: ScopeContext, docId: string) {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query(`DELETE FROM ai_knowledge_documents WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, docId]);
        if (!res.rowCount) throw new TenantDomainError(404, 'DOCUMENT_NOT_FOUND', 'Knowledge document not found.');
        return { deleted: true };
      });
    }
    const r = getDb().prepare(`DELETE FROM ai_knowledge_documents WHERE organization_id = ? AND id = ?`).run(ctx.organizationId, docId);
    if (!r.changes) throw new TenantDomainError(404, 'DOCUMENT_NOT_FOUND', 'Knowledge document not found.');
    return { deleted: true };
  },

  async listUserConversations(ctx: ScopeContext) {
    assertStaffContext(ctx);
    const userId = getActorId(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM ai_bi_conversations WHERE organization_id = $1 AND user_id = $2 ORDER BY updated_at DESC LIMIT 50`,
          [ctx.organizationId, userId]
        );
        return res.rows;
      });
    }
    return getDb()
      .prepare(`SELECT * FROM ai_bi_conversations WHERE organization_id = ? AND user_id = ? ORDER BY updated_at DESC LIMIT 50`)
      .all(ctx.organizationId, userId);
  },

  async getUserConversation(ctx: ScopeContext, conversationId: string) {
    assertStaffContext(ctx);
    const userId = getActorId(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const cRes = await db.query<any>(
          `SELECT * FROM ai_bi_conversations WHERE organization_id = $1 AND id = $2 AND user_id = $3`,
          [ctx.organizationId, conversationId, userId]
        );
        if (!cRes.rows[0]) throw new TenantDomainError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');
        const mRes = await db.query<any>(
          `SELECT * FROM ai_bi_messages WHERE organization_id = $1 AND conversation_id = $2 AND user_id = $3 ORDER BY created_at ASC`,
          [ctx.organizationId, conversationId, userId]
        );
        return { conversation: cRes.rows[0], messages: mRes.rows };
      });
    }

    const db = getDb();
    const conv = db
      .prepare(`SELECT * FROM ai_bi_conversations WHERE organization_id = ? AND id = ? AND user_id = ?`)
      .get(ctx.organizationId, conversationId, userId) as any;
    if (!conv) throw new TenantDomainError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');
    const msgs = (db
      .prepare(`SELECT * FROM ai_bi_messages WHERE organization_id = ? AND conversation_id = ? AND user_id = ? ORDER BY created_at ASC`)
      .all(ctx.organizationId, conversationId, userId) as any[]).map(m => ({
      ...m,
      evidence_references: parseJsonSafe(m.evidence_references, []),
      limitations: parseJsonSafe(m.limitations, []),
      executed_operations: parseJsonSafe(m.executed_operations, []),
    }));
    return { conversation: conv, messages: msgs };
  },

  async deleteUserConversation(ctx: ScopeContext, conversationId: string) {
    assertStaffContext(ctx);
    const userId = getActorId(ctx);
    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query(
          `DELETE FROM ai_bi_conversations WHERE organization_id = $1 AND id = $2 AND user_id = $3`,
          [ctx.organizationId, conversationId, userId]
        );
        if (!res.rowCount) throw new TenantDomainError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');
        return { deleted: true };
      });
    }
    const r = getDb()
      .prepare(`DELETE FROM ai_bi_conversations WHERE organization_id = ? AND id = ? AND user_id = ?`)
      .run(ctx.organizationId, conversationId, userId);
    if (!r.changes) throw new TenantDomainError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');
    return { deleted: true };
  },

  async askAndPersist(
    ctx: ScopeContext,
    input: { question: string; conversationId?: string | null; context?: AskAssistantContext; fetchImpl?: typeof fetch }
  ): Promise<{ conversationId: string; result: GroundedBiAnswer }> {
    assertStaffContext(ctx);
    const userId = getActorId(ctx);
    const [settings, knowledgeDocs] = await Promise.all([
      this.getAiSettings(ctx),
      this.listKnowledgeDocuments(ctx),
    ]);

    let conversationContext = '';
    let previousEvidenceReferences: EvidenceReference[] = [];
    if (input.conversationId) {
      const existing = await this.getUserConversation(ctx, input.conversationId);
      conversationContext = existing.messages
        .slice(-4)
        .map((m: any) => `${m.role}: ${String(m.content).slice(0, 240)}`)
        .join('\n');
      const lastAssistant = [...existing.messages].reverse().find((m: any) => m.role === 'assistant');
      if (lastAssistant) {
        previousEvidenceReferences = parseJsonSafe<EvidenceReference[]>(lastAssistant.evidence_references, []);
      }
    }

    const result = await answerBusinessQuestion({
      ctx,
      question: input.question,
      settings,
      knowledgeDocs,
      conversationContext,
      previousEvidenceReferences,
      context: input.context,
      fetchImpl: input.fetchImpl,
    });

    const convId = input.conversationId || `conv_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const title = input.question.trim().slice(0, 90);

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        if (!input.conversationId) {
          await db.query(
            `INSERT INTO ai_bi_conversations (id, organization_id, user_id, title, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5::timestamptz, $5::timestamptz)`,
            [convId, ctx.organizationId, userId, title, now]
          );
        } else {
          await db.query(
            `UPDATE ai_bi_conversations SET updated_at = $4::timestamptz WHERE organization_id = $1 AND id = $2 AND user_id = $3`,
            [ctx.organizationId, convId, userId, now]
          );
        }

        await db.query(
          `INSERT INTO ai_bi_messages (id, organization_id, conversation_id, user_id, role, content, created_at)
           VALUES ($1, $2, $3, $4, 'user', $5, $6::timestamptz)`,
          [`msg_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, convId, userId, input.question.trim(), now]
        );
        await db.query(
          `INSERT INTO ai_bi_messages (
             id, organization_id, conversation_id, user_id, role, content, answer_type, evidence_strength,
             evidence_references, calculation_explanation, limitations, suggested_action, executed_operations, provider_used, created_at
           ) VALUES ($1, $2, $3, $4, 'assistant', $5, $6, $7, $8::jsonb, $9, $10::jsonb, $11, $12::jsonb, $13, $14::timestamptz)`,
          [
            `msg_${crypto.randomUUID().slice(0, 12)}`,
            ctx.organizationId,
            convId,
            userId,
            result.answer,
            result.answerType,
            result.evidenceStrength,
            JSON.stringify(result.evidenceReferences),
            result.calculationExplanation,
            JSON.stringify(result.limitations),
            result.suggestedNextAction,
            JSON.stringify(result.executedOperations),
            result.providerUsed,
            now,
          ]
        );
        await recordAiAudit(
          ctx,
          { entityId: convId, action: result.blockedSecurityReason ? 'AI_BI_BLOCKED' : 'AI_BI_QUERY', newValues: { answerType: result.answerType, executedOperations: result.executedOperations, providerUsed: result.providerUsed } },
          db
        );
      });
    } else {
      const db = getDb();
      db.transaction(() => {
        if (!input.conversationId) {
          db.prepare(`INSERT INTO ai_bi_conversations (id, organization_id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
            .run(convId, ctx.organizationId, userId, title, now, now);
        } else {
          db.prepare(`UPDATE ai_bi_conversations SET updated_at = ? WHERE organization_id = ? AND id = ? AND user_id = ?`)
            .run(now, ctx.organizationId, convId, userId);
        }
        db.prepare(`INSERT INTO ai_bi_messages (id, organization_id, conversation_id, user_id, role, content, created_at) VALUES (?, ?, ?, ?, 'user', ?, ?)`)
          .run(`msg_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, convId, userId, input.question.trim(), now);
        db.prepare(
          `INSERT INTO ai_bi_messages (
             id, organization_id, conversation_id, user_id, role, content, answer_type, evidence_strength,
             evidence_references, calculation_explanation, limitations, suggested_action, executed_operations, provider_used, created_at
           ) VALUES (?, ?, ?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          `msg_${crypto.randomUUID().slice(0, 12)}`,
          ctx.organizationId,
          convId,
          userId,
          result.answer,
          result.answerType,
          result.evidenceStrength,
          JSON.stringify(result.evidenceReferences),
          result.calculationExplanation,
          JSON.stringify(result.limitations),
          result.suggestedNextAction,
          JSON.stringify(result.executedOperations),
          result.providerUsed,
          now
        );
      })();
      await recordAiAudit(ctx, { entityId: convId, action: result.blockedSecurityReason ? 'AI_BI_BLOCKED' : 'AI_BI_QUERY', newValues: { answerType: result.answerType, executedOperations: result.executedOperations } });
    }

    return { conversationId: convId, result };
  },

  async getExecutiveBusinessInsights(ctx: ScopeContext) {
    assertStaffContext(ctx);
    const [analytics, retDash, intelOv, qOv] = await Promise.all([
      customerRepository.getWorkspaceAnalytics(ctx),
      retentionRepository.getRetentionDashboard(ctx),
      intelligenceRepository.getIntelligenceOverview(ctx),
      qualityRepository.getQualityOverview(ctx),
    ]);

    const insights: Array<{
      id: string;
      category: string;
      title: string;
      summary: string;
      answerType: 'VERIFIED_FACT' | 'DERIVED_CALCULATION' | 'RECOMMENDATION';
      evidenceStrength: 'HIGH_VERIFIED' | 'MODERATE_PARTIAL';
      calculation: string;
    }> = [];

    insights.push({
      id: 'ins_customers',
      category: 'Customer Intelligence',
      title: `${analytics.total_customers} Customers · ${retDash.metrics.repeatCustomers} Repeat Buyers`,
      summary: `${retDash.metrics.activeCustomers} active relationships, ${retDash.metrics.inactiveCustomers} inactive, with ${retDash.metrics.pendingFollowups} pending and ${retDash.metrics.overdueFollowups} overdue follow-ups.`,
      answerType: 'DERIVED_CALCULATION',
      evidenceStrength: 'HIGH_VERIFIED',
      calculation: 'Aggregated from customers, customer_purchases, and customer_followups.',
    });

    insights.push({
      id: 'ins_inventory',
      category: `${intelOv.labels.inventoryLabel} Intelligence`,
      title: `${intelOv.inventoryOverview.availableInventory} of ${intelOv.inventoryOverview.totalInventory} ${intelOv.labels.unitLabel}s Available`,
      summary: `Across ${intelOv.inventoryOverview.totalProjects} ${intelOv.labels.projectLabel.toLowerCase()}(s), data completeness is ${intelOv.inventoryOverview.completenessPercent}% (${intelOv.inventoryOverview.conflictRecords} status/purchase conflicts).`,
      answerType: 'DERIVED_CALCULATION',
      evidenceStrength: intelOv.inventoryOverview.conflictRecords > 0 ? 'MODERATE_PARTIAL' : 'HIGH_VERIFIED',
      calculation: 'Aggregated from active projects and non-archived properties.',
    });

    insights.push({
      id: 'ins_opportunities',
      category: 'Opportunity Centre',
      title: `${intelOv.opportunitiesSummary.totalOpen} Open Business Opportunities (${intelOv.opportunitiesSummary.highPriority} High Priority)`,
      summary: `${intelOv.opportunitiesSummary.actioned} opportunity item(s) have been actioned by your team.`,
      answerType: 'RECOMMENDATION',
      evidenceStrength: 'HIGH_VERIFIED',
      calculation: 'Counted from organization-scoped business_opportunities.',
    });

    insights.push({
      id: 'ins_quality',
      category: 'Record Quality',
      title: `${qOv.averageQualityScore}% Average Record Quality · ${qOv.pendingReviews} Pending Reviews`,
      summary: `${qOv.potentialDuplicates} duplicate candidate(s) and ${qOv.conflictingInformation} open information conflict(s) awaiting review.`,
      answerType: 'VERIFIED_FACT',
      evidenceStrength: 'HIGH_VERIFIED',
      calculation: 'Computed from data_quality_issues, entity_match_candidates, and field_conflicts.',
    });

    return { insights, labels: intelOv.labels };
  },
};

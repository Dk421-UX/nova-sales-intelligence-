import crypto from 'crypto';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import {
  buildCustomerCampaignStrategyAndDraft,
  evaluateJourneyStepTransition,
  generateCampaignStrategyPlan,
  JourneyStepDefinition,
} from '../services/campaigns/campaignIntelligenceEngine.ts';
import { CampaignChannelType } from '../services/campaigns/campaignStudioEngine.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { auditRepository } from './auditRepository.ts';
import { campaignStudioRepository } from './campaignStudioRepository.ts';
import { customerRepository } from './customerRepository.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from './types.ts';

function parseJson<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try { return JSON.parse(val) as T; } catch { return fallback; }
  }
  return fallback;
}

export const campaignIntelligenceRepository = {
  async generateCampaignStrategy(ctx: ScopeContext, campaignId: string) {
    assertStaffContext(ctx);
    const detail = await campaignStudioRepository.getCampaignDetail(ctx, campaignId);
    if (!detail?.campaign) {
      throw new TenantDomainError(404, 'CAMPAIGN_NOT_FOUND', 'Campaign not found in organization.');
    }
    const policy = await campaignStudioRepository.getPolicy(ctx);
    const snap = detail.latestSnapshot;
    const eligibleCount = Number(snap?.eligible_count ?? 0);
    const excludedCount = Number(snap?.excluded_count ?? 0);
    const channelType = (detail.campaign.primary_channel || 'WHATSAPP_OFFICIAL') as CampaignChannelType;

    const strategy = generateCampaignStrategyPlan({
      campaignId: detail.campaign.id,
      campaignName: detail.campaign.name,
      objective: detail.campaign.campaign_type || 'RELATIONSHIP_UPDATE',
      channelType,
      eligibleCount,
      excludedCount,
      targetProjectName: detail.campaign.target_project_id || null,
      allowSelfApproval: Boolean(policy.allowSelfApproval),
    });

    return { strategy };
  },

  async generateCustomerStrategies(ctx: ScopeContext, campaignId: string, limit = 50) {
    assertStaffContext(ctx);
    const detail = await campaignStudioRepository.getCampaignDetail(ctx, campaignId);
    if (!detail?.campaign) {
      throw new TenantDomainError(404, 'CAMPAIGN_NOT_FOUND', 'Campaign not found in organization.');
    }
    const orgName = await campaignStudioRepository.getOrganizationName(ctx);
    const channelType = (detail.campaign.primary_channel || 'WHATSAPP_OFFICIAL') as CampaignChannelType;
    const objective = detail.campaign.campaign_type || 'RELATIONSHIP_UPDATE';
    const intelSummary = await customerRepository.getCustomerIntelligenceSummary(ctx);

    // Scope to latest audience snapshot members if available, otherwise up to limit org customers
    const snapshotMembers: any[] = Array.isArray(detail.latestSnapshot?.members_snapshot)
      ? detail.latestSnapshot.members_snapshot
      : [];
    const targetCustomerIds =
      snapshotMembers.length > 0
        ? snapshotMembers.map((m: any) => m.customerId || m.customer_id).filter(Boolean).slice(0, limit)
        : intelSummary.customers.map(c => c.customerId).slice(0, limit);

    const db = !isPostgresEnabled() ? getDb() : null;
    const actor = ctx.userId || 'system';
    const now = new Date().toISOString();
    const generated: any[] = [];

    for (const cid of targetCustomerIds) {
      const c360 = await customerRepository.getCustomer360(ctx, cid);
      if (!c360?.customer) continue;
      const consentRow = (c360.consents || []).find((co: any) => co.channel_type === channelType);
      const consentStatus = (consentRow?.consent_status || 'UNSPECIFIED') as 'OPTED_IN' | 'OPTED_OUT' | 'UNSPECIFIED';

      let isSuppressed = false;
      if (db) {
        try {
          const sup = db
            .prepare(`SELECT 1 FROM comm_suppressions WHERE organization_id = ? AND customer_id = ? AND channel_type = ? LIMIT 1`)
            .get(ctx.organizationId, cid, channelType);
          isSuppressed = Boolean(sup);
        } catch {}
      }

      const associatedProjects = Array.from(
        new Set((c360.purchases || []).map((p: any) => p.project_name || p.project_name_raw).filter(Boolean))
      ) as string[];
      const associatedProperties = Array.from(
        new Set((c360.purchases || []).map((p: any) => p.property_number || p.property_number_raw).filter(Boolean))
      ) as string[];

      const strat = buildCustomerCampaignStrategyAndDraft({
        customer: {
          customerId: cid,
          customerName: c360.customer.customer_name,
          city: c360.customer.city || null,
          purchaseCount: (c360.purchases || []).length,
          cohortKey: c360.purchaseCohort?.cohortKey || 'NO_PURCHASE_RECORDED',
          cohortLabel: c360.purchaseCohort?.cohortLabel || 'No Recorded Purchase',
          anchorPurchaseDate: c360.purchaseCohort?.anchorDate || null,
          anchorDatePrecision: c360.purchaseCohort?.anchorDatePrecision || 'UNKNOWN',
          associatedProjects,
          associatedProperties,
          relationshipPriority: c360.relationshipPriority?.priorityLevel || 'STANDARD',
          priorityEvidence: c360.relationshipPriority?.supportingEvidence || [],
          recordedPreferences: c360.preferences
            ? {
                preferredCities: c360.preferences.preferred_cities || [],
                preferredCategories: c360.preferences.preferred_categories || [],
                preferredFacing: c360.preferences.preferred_facing || null,
                budgetMax: c360.preferences.budget_max ?? null,
                preferredChannel: c360.preferences.preferred_channel || null,
              }
            : null,
          interactionCount: (c360.activities || []).length,
          lastInteractionAt: c360.activities?.[0]?.occurred_at || null,
          openFollowupCount: (c360.followups || []).filter((f: any) => f.status === 'PENDING').length,
          campaignReplyCount: (c360.inboundReplies || []).length,
          channelConsentStatus: consentStatus,
          isSuppressed,
        },
        organizationName: orgName,
        campaignObjective: objective,
        channelType,
        targetProjectName: null,
        baseSubjectTemplate: detail.campaign.subject_template || null,
        baseBodyTemplate: detail.campaign.body_template || null,
      });

      const id = `cstrat_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      if (isPostgresEnabled()) {
        await runScopedWrite(ctx, async pg => {
          await pg.query(
            `INSERT INTO campaign_customer_strategies (
               id, organization_id, campaign_id, customer_id, objective, recommended_channel,
               strategy_angle, included_reason, recorded_facts_json, populated_vars_json, missing_vars_json,
               draft_subject, draft_body, draft_rationale, requires_human_edit, risks_json, generated_by, created_at, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16::jsonb,$17,NOW(),NOW())
             ON CONFLICT (organization_id, campaign_id, customer_id) DO UPDATE SET
               objective = EXCLUDED.objective,
               recommended_channel = EXCLUDED.recommended_channel,
               strategy_angle = EXCLUDED.strategy_angle,
               included_reason = EXCLUDED.included_reason,
               recorded_facts_json = EXCLUDED.recorded_facts_json,
               populated_vars_json = EXCLUDED.populated_vars_json,
               missing_vars_json = EXCLUDED.missing_vars_json,
               draft_subject = EXCLUDED.draft_subject,
               draft_body = EXCLUDED.draft_body,
               draft_rationale = EXCLUDED.draft_rationale,
               requires_human_edit = EXCLUDED.requires_human_edit,
               risks_json = EXCLUDED.risks_json,
               updated_at = NOW()`,
            [
              id, ctx.organizationId, campaignId, cid, strat.objective, strat.recommendedChannel,
              strat.strategyAngle, strat.includedReason, JSON.stringify(strat.recordedFactsUsed),
              JSON.stringify(strat.populatedVariables), JSON.stringify(strat.missingVariables),
              strat.draftSubject, strat.draftBody, strat.draftRationale, strat.requiresHumanEdit,
              JSON.stringify(strat.risks), actor,
            ]
          );
        });
      } else if (db) {
        db.prepare(
          `INSERT INTO campaign_customer_strategies (
             id, organization_id, campaign_id, customer_id, objective, recommended_channel,
             strategy_angle, included_reason, recorded_facts_json, populated_vars_json, missing_vars_json,
             draft_subject, draft_body, draft_rationale, requires_human_edit, risks_json, generated_by, created_at, updated_at
           ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(organization_id, campaign_id, customer_id) DO UPDATE SET
             objective = excluded.objective,
             recommended_channel = excluded.recommended_channel,
             strategy_angle = excluded.strategy_angle,
             included_reason = excluded.included_reason,
             recorded_facts_json = excluded.recorded_facts_json,
             populated_vars_json = excluded.populated_vars_json,
             missing_vars_json = excluded.missing_vars_json,
             draft_subject = excluded.draft_subject,
             draft_body = excluded.draft_body,
             draft_rationale = excluded.draft_rationale,
             requires_human_edit = excluded.requires_human_edit,
             risks_json = excluded.risks_json,
             updated_at = excluded.updated_at`
        ).run(
          id, ctx.organizationId, campaignId, cid, strat.objective, strat.recommendedChannel,
          strat.strategyAngle, strat.includedReason, JSON.stringify(strat.recordedFactsUsed),
          JSON.stringify(strat.populatedVariables), JSON.stringify(strat.missingVariables),
          strat.draftSubject, strat.draftBody, strat.draftRationale, strat.requiresHumanEdit ? 1 : 0,
          JSON.stringify(strat.risks), actor, now, now
        );
      }

      generated.push({ ...strat, customerName: c360.customer.customer_name });
    }

    return { campaignId, generatedCount: generated.length, strategies: generated };
  },

  async listCustomerStrategies(ctx: ScopeContext, campaignId: string) {
    assertStaffContext(ctx);
    const mapRow = (r: any) => ({
      id: r.id,
      campaignId: r.campaign_id,
      customerId: r.customer_id,
      customerName: r.customer_name || null,
      objective: r.objective,
      recommendedChannel: r.recommended_channel,
      strategyAngle: r.strategy_angle,
      includedReason: r.included_reason,
      recordedFactsUsed: parseJson<string[]>(r.recorded_facts_json, []),
      populatedVariables: parseJson<Record<string, string>>(r.populated_vars_json, {}),
      missingVariables: parseJson<string[]>(r.missing_vars_json, []),
      draftSubject: r.draft_subject || null,
      draftBody: r.draft_body,
      humanEditedBody: r.human_edited_body || null,
      effectiveBody: r.human_edited_body || r.draft_body,
      draftRationale: r.draft_rationale,
      requiresHumanEdit: Boolean(r.requires_human_edit),
      risks: parseJson<string[]>(r.risks_json, []),
      updatedAt: r.updated_at,
    });

    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async pg => {
        const res = await pg.query<any>(
          `SELECT s.*, c.customer_name FROM campaign_customer_strategies s
           LEFT JOIN customers c ON c.id = s.customer_id AND c.organization_id = s.organization_id
           WHERE s.organization_id = $1 AND s.campaign_id = $2 ORDER BY s.updated_at DESC`,
          [ctx.organizationId, campaignId]
        );
        return res.rows.map(mapRow);
      });
    }

    const db = getDb();
    const rows = db
      .prepare(
        `SELECT s.*, c.customer_name FROM campaign_customer_strategies s
         LEFT JOIN customers c ON c.id = s.customer_id AND c.organization_id = s.organization_id
         WHERE s.organization_id = ? AND s.campaign_id = ? ORDER BY s.updated_at DESC`
      )
      .all(ctx.organizationId, campaignId) as any[];
    return rows.map(mapRow);
  },

  async updateCustomerStrategyDraft(ctx: ScopeContext, campaignId: string, customerId: string, humanEditedBody: string) {
    assertStaffContext(ctx);
    const actor = ctx.userId || 'system';
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      const updated = await runScopedWrite(ctx, async pg => {
        const res = await pg.query<any>(
          `UPDATE campaign_customer_strategies
           SET human_edited_body = $1, requires_human_edit = FALSE, updated_by = $2, updated_at = NOW()
           WHERE organization_id = $3 AND campaign_id = $4 AND customer_id = $5
           RETURNING *`,
          [humanEditedBody.trim(), actor, ctx.organizationId, campaignId, customerId]
        );
        return res.rows[0];
      });
      if (!updated) throw new TenantDomainError(404, 'STRATEGY_NOT_FOUND', 'Customer campaign strategy not found.');
      return updated;
    }

    const db = getDb();
    const res = db
      .prepare(
        `UPDATE campaign_customer_strategies
         SET human_edited_body = ?, requires_human_edit = 0, updated_by = ?, updated_at = ?
         WHERE organization_id = ? AND campaign_id = ? AND customer_id = ?`
      )
      .run(humanEditedBody.trim(), actor, now, ctx.organizationId, campaignId, customerId);
    if (res.changes === 0) throw new TenantDomainError(404, 'STRATEGY_NOT_FOUND', 'Customer campaign strategy not found.');
    return { campaignId, customerId, humanEditedBody: humanEditedBody.trim(), updatedAt: now };
  },

  // ==========================================================================
  // BOUNDED CAMPAIGN JOURNEYS
  // ==========================================================================

  async listJourneys(ctx: ScopeContext) {
    assertStaffContext(ctx);
    const mapJ = (r: any) => ({
      id: r.id,
      campaignId: r.campaign_id || null,
      name: r.name,
      objective: r.objective,
      status: r.status,
      entryCriteria: parseJson(r.entry_criteria_json, {}),
      exitCriteria: parseJson(r.exit_criteria_json, {}),
      steps: parseJson<JourneyStepDefinition[]>(r.steps_json, []),
      maxMessagesPerCustomer: Number(r.max_messages_per_customer || 3),
      minHoursBetweenMessages: Number(r.min_hours_between_messages || 48),
      maxRetries: Number(r.max_retries || 2),
      humanEscalationEnabled: Boolean(r.human_escalation_enabled),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    });
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async pg => {
        const res = await pg.query<any>(`SELECT * FROM campaign_journeys WHERE organization_id = $1 ORDER BY created_at DESC`, [ctx.organizationId]);
        return res.rows.map(mapJ);
      });
    }
    const db = getDb();
    return (db.prepare(`SELECT * FROM campaign_journeys WHERE organization_id = ? ORDER BY created_at DESC`).all(ctx.organizationId) as any[]).map(mapJ);
  },

  async createJourney(
    ctx: ScopeContext,
    input: {
      campaignId?: string | null;
      name: string;
      objective: string;
      entryCriteria?: Record<string, unknown>;
      exitCriteria?: Record<string, unknown>;
      steps: JourneyStepDefinition[];
      maxMessagesPerCustomer?: number;
      minHoursBetweenMessages?: number;
      maxRetries?: number;
      humanEscalationEnabled?: boolean;
    }
  ) {
    assertStaffContext(ctx);
    if (!input.steps || input.steps.length === 0) {
      throw new TenantDomainError(400, 'INVALID_JOURNEY_STEPS', 'Journey must define at least one bounded step.');
    }
    const id = `jrny_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const maxMsgs = Math.max(1, Math.min(10, Number(input.maxMessagesPerCustomer ?? 3)));
    const minHrs = Math.max(1, Math.min(720, Number(input.minHoursBetweenMessages ?? 48)));
    const maxRetries = Math.max(0, Math.min(5, Number(input.maxRetries ?? 2)));
    const actor = ctx.userId || 'system';
    const now = new Date().toISOString();

    const normalizedSteps = input.steps.map((s, idx) => ({ ...s, stepIndex: idx }));

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async pg => {
        await pg.query(
          `INSERT INTO campaign_journeys (
             id, organization_id, campaign_id, name, objective, status,
             entry_criteria_json, exit_criteria_json, steps_json,
             max_messages_per_customer, min_hours_between_messages, max_retries,
             human_escalation_enabled, created_by, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,'ACTIVE',$6::jsonb,$7::jsonb,$8::jsonb,$9,$10,$11,$12,$13,NOW(),NOW())`,
          [
            id, ctx.organizationId, input.campaignId || null, input.name.trim(), input.objective,
            JSON.stringify(input.entryCriteria || {}), JSON.stringify(input.exitCriteria || { exitOnOptOut: true, exitOnReply: true }),
            JSON.stringify(normalizedSteps), maxMsgs, minHrs, maxRetries, input.humanEscalationEnabled !== false, actor,
          ]
        );
      });
    } else {
      const db = getDb();
      db.prepare(
        `INSERT INTO campaign_journeys (
           id, organization_id, campaign_id, name, objective, status,
           entry_criteria_json, exit_criteria_json, steps_json,
           max_messages_per_customer, min_hours_between_messages, max_retries,
           human_escalation_enabled, created_by, created_at, updated_at
         ) VALUES (?,?,?,?,?,'ACTIVE',?,?,?,?,?,?,?,?,?,?)`
      ).run(
        id, ctx.organizationId, input.campaignId || null, input.name.trim(), input.objective,
        JSON.stringify(input.entryCriteria || {}), JSON.stringify(input.exitCriteria || { exitOnOptOut: true, exitOnReply: true }),
        JSON.stringify(normalizedSteps), maxMsgs, minHrs, maxRetries, input.humanEscalationEnabled !== false ? 1 : 0, actor, now, now
      );
    }

    await auditRepository.recordAuditLog(ctx, {
      entityType: 'CONFIG',
      entityId: id,
      action: 'CREATE_JOURNEY',
      newValues: { name: input.name, maxMessagesPerCustomer: maxMsgs, minHoursBetweenMessages: minHrs, stepCount: normalizedSteps.length },
    }).catch(() => {});

    return { id, name: input.name.trim(), objective: input.objective, status: 'ACTIVE', maxMessagesPerCustomer: maxMsgs, minHoursBetweenMessages: minHrs, maxRetries, steps: normalizedSteps };
  },

  async enrollCustomer(ctx: ScopeContext, journeyId: string, customerId: string) {
    assertStaffContext(ctx);
    const id = `jenr_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();
    const c360 = await customerRepository.getCustomer360(ctx, customerId);
    if (!c360?.customer) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async pg => {
        const j = await pg.query(`SELECT id FROM campaign_journeys WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, journeyId]);
        if (!j.rows[0]) throw new TenantDomainError(404, 'JOURNEY_NOT_FOUND', 'Journey not found.');
        await pg.query(
          `INSERT INTO campaign_journey_enrollments (
             id, organization_id, journey_id, customer_id, state, current_step_index, messages_sent_count, retries_used, history_json, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,'ACTIVE',0,0,0,'[]'::jsonb,NOW(),NOW())
           ON CONFLICT (organization_id, journey_id, customer_id) DO NOTHING`,
          [id, ctx.organizationId, journeyId, customerId]
        );
      });
    } else {
      const db = getDb();
      const j = db.prepare(`SELECT id FROM campaign_journeys WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, journeyId);
      if (!j) throw new TenantDomainError(404, 'JOURNEY_NOT_FOUND', 'Journey not found.');
      db.prepare(
        `INSERT OR IGNORE INTO campaign_journey_enrollments (
           id, organization_id, journey_id, customer_id, state, current_step_index, messages_sent_count, retries_used, history_json, created_at, updated_at
         ) VALUES (?,?,?,?,'ACTIVE',0,0,0,'[]',?,?)`
      ).run(id, ctx.organizationId, journeyId, customerId, now, now);
    }

    return { id, journeyId, customerId, state: 'ACTIVE' };
  },

  async tickJourney(ctx: ScopeContext, journeyId: string, simulatedNowIso?: string) {
    assertStaffContext(ctx);
    const now = simulatedNowIso ? new Date(simulatedNowIso) : new Date();
    const journeys = await this.listJourneys(ctx);
    const journey = journeys.find(j => j.id === journeyId);
    if (!journey) throw new TenantDomainError(404, 'JOURNEY_NOT_FOUND', 'Journey not found in organization.');

    const db = !isPostgresEnabled() ? getDb() : null;
    const enrollments: any[] = isPostgresEnabled()
      ? await runScopedRead(ctx, async pg => (await pg.query<any>(`SELECT * FROM campaign_journey_enrollments WHERE organization_id = $1 AND journey_id = $2`, [ctx.organizationId, journeyId])).rows)
      : (db!.prepare(`SELECT * FROM campaign_journey_enrollments WHERE organization_id = ? AND journey_id = ?`).all(ctx.organizationId, journeyId) as any[]);

    const outcomes: any[] = [];
    for (const enr of enrollments) {
      if (enr.state !== 'ACTIVE') continue;
      const c360 = await customerRepository.getCustomer360(ctx, enr.customer_id);
      const currentStep = journey.steps[Number(enr.current_step_index || 0)];
      const stepChannel = currentStep?.channelType || 'WHATSAPP_OFFICIAL';
      const consent = (c360?.consents || []).find((co: any) => co.channel_type === stepChannel);
      let isSuppressed = consent?.consent_status === 'OPTED_OUT';
      if (!isSuppressed && db) {
        try {
          const sup = db.prepare(`SELECT 1 FROM comm_suppressions WHERE organization_id = ? AND customer_id = ? AND channel_type = ? LIMIT 1`).get(ctx.organizationId, enr.customer_id, stepChannel);
          if (sup) isSuppressed = true;
        } catch {}
      }
      const hasReplied = (c360?.inboundReplies || []).some((r: any) => {
        if (!enr.last_message_at) return false;
        return Date.parse(r.received_at || r.created_at || '') > Date.parse(enr.last_message_at);
      });

      const decision = evaluateJourneyStepTransition({
        enrollment: {
          state: enr.state,
          currentStepIndex: Number(enr.current_step_index || 0),
          messagesSentCount: Number(enr.messages_sent_count || 0),
          retriesUsed: Number(enr.retries_used || 0),
          lastMessageAt: enr.last_message_at || null,
          nextActionAt: enr.next_action_at || null,
          exitReason: enr.exit_reason || null,
        },
        steps: journey.steps,
        bounds: {
          maxMessagesPerCustomer: journey.maxMessagesPerCustomer,
          minHoursBetweenMessages: journey.minHoursBetweenMessages,
          maxRetries: journey.maxRetries,
          humanEscalationEnabled: journey.humanEscalationEnabled,
        },
        hasOptedOutOrSuppressed: isSuppressed,
        hasRepliedSinceLastStep: hasReplied,
        now,
      });

      const history = parseJson<any[]>(enr.history_json, []);
      history.push({ at: now.toISOString(), action: decision.action, reason: decision.reason });

      if (isPostgresEnabled()) {
        await runScopedWrite(ctx, async pg => {
          await pg.query(
            `UPDATE campaign_journey_enrollments
             SET state=$1, current_step_index=$2, messages_sent_count=$3, last_message_at=$4, next_action_at=$5, exit_reason=$6, history_json=$7::jsonb, updated_at=NOW()
             WHERE organization_id=$8 AND id=$9`,
            [
              decision.nextState.state, decision.nextState.currentStepIndex, decision.nextState.messagesSentCount,
              decision.nextState.lastMessageAt, decision.nextState.nextActionAt, decision.nextState.exitReason,
              JSON.stringify(history), ctx.organizationId, enr.id,
            ]
          );
        });
      } else if (db) {
        db.prepare(
          `UPDATE campaign_journey_enrollments
           SET state=?, current_step_index=?, messages_sent_count=?, last_message_at=?, next_action_at=?, exit_reason=?, history_json=?, updated_at=?
           WHERE organization_id=? AND id=?`
        ).run(
          decision.nextState.state, decision.nextState.currentStepIndex, decision.nextState.messagesSentCount,
          decision.nextState.lastMessageAt, decision.nextState.nextActionAt, decision.nextState.exitReason,
          JSON.stringify(history), now.toISOString(), ctx.organizationId, enr.id
        );
      }

      outcomes.push({ enrollmentId: enr.id, customerId: enr.customer_id, action: decision.action, state: decision.nextState.state, reason: decision.reason });
    }

    return { journeyId, processed: outcomes.length, outcomes };
  },
};

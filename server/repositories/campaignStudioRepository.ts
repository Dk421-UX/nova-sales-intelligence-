import crypto from 'crypto';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import {
  AudienceCandidateInput,
  CampaignChannelType,
  CampaignStudioStatus,
  DEFAULT_CAMPAIGN_POLICY,
  DEFAULT_CAMPAIGN_TYPES,
  DEFAULT_TONE_PRESETS,
  OrganizationCampaignPolicy,
  PERSONALIZATION_VARIABLE_CATALOG,
  SUPPORTED_LANGUAGES,
  assertValidCampaignTransition,
  evaluateCampaignAudience,
  extractTemplateVariables,
  renderPersonalizedTemplate,
  validateCampaignForApproval,
} from '../services/campaigns/campaignStudioEngine.ts';
import {
  GroqContentAction,
  generateGroundedCampaignContentWithGroq,
} from '../services/campaigns/groqCampaignStudio.ts';
import { evaluateSegmentConditions } from '../services/retention/lifecycleAndRetentionEngine.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { aiBiRepository } from './aiBiRepository.ts';
import { auditRepository } from './auditRepository.ts';
import { communicationRepository } from './communicationRepository.ts';
import { customerRepository } from './customerRepository.ts';
import { intelligenceRepository } from './intelligenceRepository.ts';
import { retentionRepository } from './retentionRepository.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from './types.ts';

function parseJsonSafe<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function getActor(ctx: ScopeContext): string {
  return ctx.source === 'staff' ? ctx.userId : 'system';
}

function assertPermissions(
  ctx: ScopeContext,
  required: Array<'org:read' | 'org:manage' | 'projects:read' | 'properties:read' | 'properties:write'>
): void {
  assertStaffContext(ctx);
  if (ctx.source !== 'staff') return;
  const perms = new Set(ctx.permissions || []);
  for (const perm of required) {
    if (!perms.has(perm)) {
      throw new TenantDomainError(
        403,
        'PERMISSION_DENIED',
        `Authorization failed: missing '${perm}' permission.`
      );
    }
  }
}

async function recordStudioAudit(
  ctx: ScopeContext,
  entry: { entityId: string; action: string; newValues?: Record<string, unknown> },
  pgDb?: any
) {
  if (isPostgresEnabled()) {
    await auditRepository.recordAuditLog(
      ctx,
      { entityType: 'CONFIG', entityId: entry.entityId, projectId: null, action: entry.action, newValues: entry.newValues },
      pgDb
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
        getActor(ctx),
        ctx.source === 'staff' ? ctx.roleKeys?.[0] || 'ADMIN' : 'SYSTEM',
        new Date().toISOString()
      );
  } catch {
    // Non-blocking audit insert in local SQLite
  }
}

export interface AudienceCriteriaInput {
  segmentId?: string | null;
  customerIds?: string[];
  lifecycleStages?: string[];
  cities?: string[];
  targetProjectId?: string | null;
  requirePurchaseHistory?: boolean;
  usePropertyMatching?: boolean;
  minMatchScore?: number | null;
}

function hydrateCampaignRow(r: any) {
  if (!r) return null;
  return {
    ...r,
    selected_channels: parseJsonSafe<CampaignChannelType[]>(r.selected_channels, [r.primary_channel || 'WHATSAPP_OFFICIAL']),
    audience_config: parseJsonSafe<AudienceCriteriaInput>(r.audience_config, {}),
    personalization_config: parseJsonSafe<Record<string, unknown>>(r.personalization_config, {}),
    validation_summary: parseJsonSafe<any>(r.validation_summary, null),
  };
}

function hydrateSnapshotRow(r: any) {
  if (!r) return null;
  return {
    ...r,
    audience_criteria: parseJsonSafe<AudienceCriteriaInput>(r.audience_criteria, {}),
    members_snapshot: parseJsonSafe<any[]>(r.members_snapshot, []),
  };
}

export const campaignStudioRepository = {
  // =========================================================================
  // 1. ORGANIZATION CAMPAIGN POLICY & CATALOGS
  // =========================================================================

  async getPolicy(ctx: ScopeContext): Promise<OrganizationCampaignPolicy> {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM organization_campaign_policies WHERE organization_id = $1`,
          [ctx.organizationId]
        );
        const r = res.rows[0];
        if (!r) return { ...DEFAULT_CAMPAIGN_POLICY };
        return {
          customCampaignTypes: parseJsonSafe<string[]>(r.custom_campaign_types, []),
          customTonePresets: parseJsonSafe<string[]>(r.custom_tone_presets, []),
          allowSelfApproval: Boolean(r.allow_self_approval),
          requireOptOutNotice: r.require_opt_out_notice !== false,
          maxAudienceSize: Number(r.max_audience_size || DEFAULT_CAMPAIGN_POLICY.maxAudienceSize),
          allowedChannels: parseJsonSafe<CampaignChannelType[]>(r.allowed_channels, DEFAULT_CAMPAIGN_POLICY.allowedChannels),
        };
      });
    }

    const r = getDb()
      .prepare(`SELECT * FROM organization_campaign_policies WHERE organization_id = ?`)
      .get(ctx.organizationId) as any;
    if (!r) return { ...DEFAULT_CAMPAIGN_POLICY };
    return {
      customCampaignTypes: parseJsonSafe<string[]>(r.custom_campaign_types, []),
      customTonePresets: parseJsonSafe<string[]>(r.custom_tone_presets, []),
      allowSelfApproval: Boolean(r.allow_self_approval),
      requireOptOutNotice: r.require_opt_out_notice !== 0,
      maxAudienceSize: Number(r.max_audience_size || DEFAULT_CAMPAIGN_POLICY.maxAudienceSize),
      allowedChannels: parseJsonSafe<CampaignChannelType[]>(r.allowed_channels, DEFAULT_CAMPAIGN_POLICY.allowedChannels),
    };
  },

  async updatePolicy(
    ctx: ScopeContext,
    patch: Partial<OrganizationCampaignPolicy>
  ): Promise<OrganizationCampaignPolicy> {
    assertPermissions(ctx, ['org:manage']);
    const cur = await this.getPolicy(ctx);
    const next: OrganizationCampaignPolicy = {
      customCampaignTypes: Array.isArray(patch.customCampaignTypes)
        ? Array.from(new Set(patch.customCampaignTypes.map(s => s.trim().toUpperCase()).filter(Boolean))).slice(0, 30)
        : cur.customCampaignTypes,
      customTonePresets: Array.isArray(patch.customTonePresets)
        ? Array.from(new Set(patch.customTonePresets.map(s => s.trim().toUpperCase()).filter(Boolean))).slice(0, 20)
        : cur.customTonePresets,
      allowSelfApproval:
        patch.allowSelfApproval !== undefined ? Boolean(patch.allowSelfApproval) : cur.allowSelfApproval,
      requireOptOutNotice:
        patch.requireOptOutNotice !== undefined ? Boolean(patch.requireOptOutNotice) : cur.requireOptOutNotice,
      maxAudienceSize: Math.max(1, Math.min(500000, Math.round(Number(patch.maxAudienceSize ?? cur.maxAudienceSize)))),
      allowedChannels:
        Array.isArray(patch.allowedChannels) && patch.allowedChannels.length > 0
          ? Array.from(new Set(patch.allowedChannels))
          : cur.allowedChannels,
    };
    const now = new Date().toISOString();
    const actor = getActor(ctx);

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO organization_campaign_policies (
             organization_id, custom_campaign_types, custom_tone_presets, allow_self_approval,
             require_opt_out_notice, max_audience_size, allowed_channels, updated_by, created_at, updated_at
           ) VALUES ($1, $2::jsonb, $3::jsonb, $4, $5, $6, $7::jsonb, $8, $9::timestamptz, $9::timestamptz)
           ON CONFLICT (organization_id) DO UPDATE SET
             custom_campaign_types = EXCLUDED.custom_campaign_types,
             custom_tone_presets = EXCLUDED.custom_tone_presets,
             allow_self_approval = EXCLUDED.allow_self_approval,
             require_opt_out_notice = EXCLUDED.require_opt_out_notice,
             max_audience_size = EXCLUDED.max_audience_size,
             allowed_channels = EXCLUDED.allowed_channels,
             updated_by = EXCLUDED.updated_by,
             updated_at = EXCLUDED.updated_at`,
          [
            ctx.organizationId,
            JSON.stringify(next.customCampaignTypes),
            JSON.stringify(next.customTonePresets),
            next.allowSelfApproval,
            next.requireOptOutNotice,
            next.maxAudienceSize,
            JSON.stringify(next.allowedChannels),
            actor,
            now,
          ]
        );
        await recordStudioAudit(ctx, { entityId: ctx.organizationId, action: 'CAMPAIGN_POLICY_UPDATED', newValues: next as any }, db);
      });
    } else {
      getDb()
        .prepare(
          `INSERT INTO organization_campaign_policies (
             organization_id, custom_campaign_types, custom_tone_presets, allow_self_approval,
             require_opt_out_notice, max_audience_size, allowed_channels, updated_by, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(organization_id) DO UPDATE SET
             custom_campaign_types = excluded.custom_campaign_types,
             custom_tone_presets = excluded.custom_tone_presets,
             allow_self_approval = excluded.allow_self_approval,
             require_opt_out_notice = excluded.require_opt_out_notice,
             max_audience_size = excluded.max_audience_size,
             allowed_channels = excluded.allowed_channels,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at`
        )
        .run(
          ctx.organizationId,
          JSON.stringify(next.customCampaignTypes),
          JSON.stringify(next.customTonePresets),
          next.allowSelfApproval ? 1 : 0,
          next.requireOptOutNotice ? 1 : 0,
          next.maxAudienceSize,
          JSON.stringify(next.allowedChannels),
          actor,
          now,
          now
        );
      await recordStudioAudit(ctx, { entityId: ctx.organizationId, action: 'CAMPAIGN_POLICY_UPDATED', newValues: next as any });
    }
    return next;
  },

  async getOrganizationName(ctx: ScopeContext): Promise<string> {
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const res = await db.query<any>(`SELECT display_name FROM organizations WHERE id = $1`, [ctx.organizationId]);
        return res.rows[0]?.display_name || 'Your Organization';
      });
    }
    const row = getDb().prepare(`SELECT display_name FROM saas_organizations WHERE id = ?`).get(ctx.organizationId) as any;
    return row?.display_name || 'Your Organization';
  },

  // =========================================================================
  // 2. CAMPAIGN PLANNING CRUD & LIFECYCLE
  // =========================================================================

  async listCampaigns(ctx: ScopeContext, filters: { status?: string; limit?: number } = {}) {
    assertPermissions(ctx, ['org:read']);
    const limit = Math.max(1, Math.min(200, filters.limit || 60));
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const clauses = ['organization_id = $1'];
        const params: unknown[] = [ctx.organizationId];
        if (filters.status) {
          params.push(filters.status);
          clauses.push(`status = $${params.length}`);
        }
        params.push(limit);
        const res = await db.query<any>(
          `SELECT * FROM campaign_studio_campaigns WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT $${params.length}`,
          params
        );
        return res.rows.map(hydrateCampaignRow);
      });
    }

    const db = getDb();
    const clauses = ['organization_id = ?'];
    const params: unknown[] = [ctx.organizationId];
    if (filters.status) {
      clauses.push('status = ?');
      params.push(filters.status);
    }
    params.push(limit);
    return (
      db
        .prepare(`SELECT * FROM campaign_studio_campaigns WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`)
        .all(...params) as any[]
    ).map(hydrateCampaignRow);
  },

  async getCampaignDetail(ctx: ScopeContext, campaignId: string) {
    assertPermissions(ctx, ['org:read']);
    let campaign: any = null;
    let snapshots: any[] = [];
    let approvalHistory: any[] = [];

    if (isPostgresEnabled()) {
      await runScopedRead(ctx, async db => {
        const [cRes, sRes, aRes] = await Promise.all([
          db.query<any>(`SELECT * FROM campaign_studio_campaigns WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, campaignId]),
          db.query<any>(`SELECT * FROM campaign_audience_snapshots WHERE organization_id = $1 AND campaign_id = $2 ORDER BY created_at DESC LIMIT 10`, [ctx.organizationId, campaignId]),
          db.query<any>(`SELECT * FROM campaign_approval_history WHERE organization_id = $1 AND campaign_id = $2 ORDER BY created_at DESC LIMIT 30`, [ctx.organizationId, campaignId]),
        ]);
        campaign = hydrateCampaignRow(cRes.rows[0]);
        snapshots = sRes.rows.map(hydrateSnapshotRow);
        approvalHistory = aRes.rows;
      });
    } else {
      const db = getDb();
      campaign = hydrateCampaignRow(
        db.prepare(`SELECT * FROM campaign_studio_campaigns WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, campaignId)
      );
      snapshots = (
        db
          .prepare(`SELECT * FROM campaign_audience_snapshots WHERE organization_id = ? AND campaign_id = ? ORDER BY created_at DESC LIMIT 10`)
          .all(ctx.organizationId, campaignId) as any[]
      ).map(hydrateSnapshotRow);
      approvalHistory = db
        .prepare(`SELECT * FROM campaign_approval_history WHERE organization_id = ? AND campaign_id = ? ORDER BY created_at DESC LIMIT 30`)
        .all(ctx.organizationId, campaignId) as any[];
    }

    if (!campaign) {
      throw new TenantDomainError(404, 'CAMPAIGN_NOT_FOUND', 'Campaign not found in this organization.');
    }
    return {
      campaign,
      latestSnapshot: snapshots[0] || null,
      snapshots,
      approvalHistory,
    };
  },

  async createCampaign(
    ctx: ScopeContext,
    input: {
      name: string;
      objective: string;
      campaignType: string;
      description?: string | null;
      primaryChannel: CampaignChannelType;
      selectedChannels?: CampaignChannelType[];
      targetProjectId?: string | null;
      templateId?: string | null;
      templateVersion?: number | null;
      languageCode?: 'en' | 'ta';
      toneStyle?: string;
      subjectTemplate?: string | null;
      bodyTemplate?: string;
      approvedFactualNotes?: string | null;
      audienceConfig?: AudienceCriteriaInput;
      personalizationConfig?: Record<string, unknown>;
    }
  ) {
    assertPermissions(ctx, ['properties:write']);
    const id = `cmp55_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const actor = getActor(ctx);
    const channels = input.selectedChannels && input.selectedChannels.length > 0 ? Array.from(new Set(input.selectedChannels)) : [input.primaryChannel];

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `INSERT INTO campaign_studio_campaigns (
             id, organization_id, name, objective, campaign_type, description,
             selected_channels, primary_channel, audience_config, template_id, template_version,
             language_code, tone_style, subject_template, body_template, approved_factual_notes,
             personalization_config, target_project_id, status, validation_summary,
             created_by, updated_by, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7::jsonb, $8, $9::jsonb, $10, $11,
             $12, $13, $14, $15, $16,
             $17::jsonb, $18, 'DRAFT', '{}'::jsonb,
             $19, $19, $20::timestamptz, $20::timestamptz
           ) RETURNING *`,
          [
            id,
            ctx.organizationId,
            input.name.trim(),
            input.objective.trim(),
            input.campaignType.trim().toUpperCase(),
            input.description?.trim() || null,
            JSON.stringify(channels),
            input.primaryChannel,
            JSON.stringify(input.audienceConfig || {}),
            input.templateId || null,
            input.templateVersion ?? null,
            input.languageCode || 'en',
            (input.toneStyle || 'PROFESSIONAL').trim().toUpperCase(),
            input.subjectTemplate?.trim() || null,
            input.bodyTemplate || '',
            input.approvedFactualNotes?.trim() || null,
            JSON.stringify(input.personalizationConfig || {}),
            input.targetProjectId || null,
            actor,
            now,
          ]
        );
        await recordStudioAudit(ctx, { entityId: id, action: 'CAMPAIGN_STUDIO_CREATED', newValues: { name: input.name, campaignType: input.campaignType, primaryChannel: input.primaryChannel } }, db);
        return hydrateCampaignRow(res.rows[0]);
      });
    }

    getDb()
      .prepare(
        `INSERT INTO campaign_studio_campaigns (
           id, organization_id, name, objective, campaign_type, description,
           selected_channels, primary_channel, audience_config, template_id, template_version,
           language_code, tone_style, subject_template, body_template, approved_factual_notes,
           personalization_config, target_project_id, status, validation_summary,
           created_by, updated_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', '{}', ?, ?, ?, ?)`
      )
      .run(
        id,
        ctx.organizationId,
        input.name.trim(),
        input.objective.trim(),
        input.campaignType.trim().toUpperCase(),
        input.description?.trim() || null,
        JSON.stringify(channels),
        input.primaryChannel,
        JSON.stringify(input.audienceConfig || {}),
        input.templateId || null,
        input.templateVersion ?? null,
        input.languageCode || 'en',
        (input.toneStyle || 'PROFESSIONAL').trim().toUpperCase(),
        input.subjectTemplate?.trim() || null,
        input.bodyTemplate || '',
        input.approvedFactualNotes?.trim() || null,
        JSON.stringify(input.personalizationConfig || {}),
        input.targetProjectId || null,
        actor,
        actor,
        now,
        now
      );
    await recordStudioAudit(ctx, { entityId: id, action: 'CAMPAIGN_STUDIO_CREATED', newValues: { name: input.name, campaignType: input.campaignType, primaryChannel: input.primaryChannel } });
    return (await this.getCampaignDetail(ctx, id)).campaign;
  },

  async updateCampaign(
    ctx: ScopeContext,
    campaignId: string,
    patch: {
      name?: string;
      objective?: string;
      campaignType?: string;
      description?: string | null;
      primaryChannel?: CampaignChannelType;
      selectedChannels?: CampaignChannelType[];
      targetProjectId?: string | null;
      templateId?: string | null;
      templateVersion?: number | null;
      languageCode?: 'en' | 'ta';
      toneStyle?: string;
      subjectTemplate?: string | null;
      bodyTemplate?: string;
      approvedFactualNotes?: string | null;
      audienceConfig?: AudienceCriteriaInput;
      personalizationConfig?: Record<string, unknown>;
      nextStatus?: CampaignStudioStatus;
    }
  ) {
    assertPermissions(ctx, ['properties:write']);
    const { campaign: cur } = await this.getCampaignDetail(ctx, campaignId);
    if (cur.status === 'READY_FOR_EXECUTION' || cur.status === 'ARCHIVED') {
      throw new TenantDomainError(
        409,
        'CAMPAIGN_LOCKED',
        `Campaign in status '${cur.status}' cannot be edited directly.`
      );
    }

    let nextStatus: CampaignStudioStatus = cur.status;
    if (patch.nextStatus) {
      assertValidCampaignTransition(cur.status as CampaignStudioStatus, patch.nextStatus);
      nextStatus = patch.nextStatus;
    } else if (
      patch.bodyTemplate !== undefined &&
      patch.bodyTemplate.trim().length >= 10 &&
      (cur.status === 'DRAFT' || cur.status === 'AUDIENCE_CONFIGURED')
    ) {
      nextStatus = 'CONTENT_READY';
    }

    const now = new Date().toISOString();
    const actor = getActor(ctx);
    const nextName = patch.name !== undefined ? patch.name.trim() : cur.name;
    const nextObj = patch.objective !== undefined ? patch.objective.trim() : cur.objective;
    const nextType = patch.campaignType !== undefined ? patch.campaignType.trim().toUpperCase() : cur.campaign_type;
    const nextDesc = patch.description !== undefined ? (patch.description?.trim() || null) : cur.description;
    const nextPrimary = patch.primaryChannel || cur.primary_channel;
    const nextChannels = patch.selectedChannels && patch.selectedChannels.length > 0 ? Array.from(new Set(patch.selectedChannels)) : cur.selected_channels;
    const nextAudience = patch.audienceConfig !== undefined ? patch.audienceConfig : cur.audience_config;
    const nextTplId = patch.templateId !== undefined ? patch.templateId : cur.template_id;
    const nextTplVer = patch.templateVersion !== undefined ? patch.templateVersion : cur.template_version;
    const nextLang = patch.languageCode || cur.language_code;
    const nextTone = patch.toneStyle ? patch.toneStyle.trim().toUpperCase() : cur.tone_style;
    const nextSubject = patch.subjectTemplate !== undefined ? (patch.subjectTemplate?.trim() || null) : cur.subject_template;
    const nextBody = patch.bodyTemplate !== undefined ? patch.bodyTemplate : cur.body_template;
    const nextNotes = patch.approvedFactualNotes !== undefined ? (patch.approvedFactualNotes?.trim() || null) : cur.approved_factual_notes;
    const nextPers = patch.personalizationConfig !== undefined ? patch.personalizationConfig : cur.personalization_config;
    const nextProj = patch.targetProjectId !== undefined ? patch.targetProjectId : cur.target_project_id;

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `UPDATE campaign_studio_campaigns
           SET name = $3, objective = $4, campaign_type = $5, description = $6,
               selected_channels = $7::jsonb, primary_channel = $8, audience_config = $9::jsonb,
               template_id = $10, template_version = $11, language_code = $12, tone_style = $13,
               subject_template = $14, body_template = $15, approved_factual_notes = $16,
               personalization_config = $17::jsonb, target_project_id = $18, status = $19,
               updated_by = $20, updated_at = $21::timestamptz
           WHERE organization_id = $1 AND id = $2`,
          [
            ctx.organizationId,
            campaignId,
            nextName,
            nextObj,
            nextType,
            nextDesc,
            JSON.stringify(nextChannels),
            nextPrimary,
            JSON.stringify(nextAudience),
            nextTplId,
            nextTplVer,
            nextLang,
            nextTone,
            nextSubject,
            nextBody,
            nextNotes,
            JSON.stringify(nextPers),
            nextProj,
            nextStatus,
            actor,
            now,
          ]
        );
      });
    } else {
      getDb()
        .prepare(
          `UPDATE campaign_studio_campaigns
           SET name = ?, objective = ?, campaign_type = ?, description = ?,
               selected_channels = ?, primary_channel = ?, audience_config = ?,
               template_id = ?, template_version = ?, language_code = ?, tone_style = ?,
               subject_template = ?, body_template = ?, approved_factual_notes = ?,
               personalization_config = ?, target_project_id = ?, status = ?,
               updated_by = ?, updated_at = ?
           WHERE organization_id = ? AND id = ?`
        )
        .run(
          nextName,
          nextObj,
          nextType,
          nextDesc,
          JSON.stringify(nextChannels),
          nextPrimary,
          JSON.stringify(nextAudience),
          nextTplId,
          nextTplVer,
          nextLang,
          nextTone,
          nextSubject,
          nextBody,
          nextNotes,
          JSON.stringify(nextPers),
          nextProj,
          nextStatus,
          actor,
          now,
          ctx.organizationId,
          campaignId
        );
    }

    return (await this.getCampaignDetail(ctx, campaignId)).campaign;
  },

  // =========================================================================
  // 3. INTELLIGENT AUDIENCE BUILDER & IMMUTABLE SNAPSHOTS (MODULE B)
  // =========================================================================

  async previewAudience(
    ctx: ScopeContext,
    input: { channelType: CampaignChannelType; criteria?: AudienceCriteriaInput }
  ) {
    // Independent customer + property authorization check
    assertPermissions(ctx, ['org:read', 'projects:read', 'properties:read']);
    const criteria = input.criteria || {};
    const [snapshots, segments, consentsRaw, matchCfg] = await Promise.all([
      retentionRepository.loadCustomerSnapshots(ctx),
      retentionRepository.listSegments(ctx),
      communicationRepository.listConsents(ctx, input.channelType),
      intelligenceRepository.getMatchingConfig(ctx),
    ]);

    const consentByCust = new Map<string, any>();
    for (const c of consentsRaw as any[]) {
      consentByCust.set(String(c.customer_id), c);
    }

    let pool = snapshots;
    const reasonsByCust = new Map<string, string[]>();
    const sourcesByCust = new Map<string, string[]>();
    const addReason = (cid: string, reason: string, src: string) => {
      const r = reasonsByCust.get(cid) || [];
      r.push(reason);
      reasonsByCust.set(cid, r);
      const s = sourcesByCust.get(cid) || [];
      if (!s.includes(src)) s.push(src);
      sourcesByCust.set(cid, s);
    };

    // 1. Saved CRM Segment integration (reuse Stage 4.4 / 5.3 segmentation engine — no competing engine!)
    if (criteria.segmentId) {
      const seg = segments.find((s: any) => s.id === criteria.segmentId);
      if (!seg) {
        throw new TenantDomainError(404, 'SEGMENT_NOT_FOUND', 'Selected customer segment not found in this organization.');
      }
      const logic = seg.logic_operator === 'OR' ? 'OR' : 'AND';
      const conds = Array.isArray(seg.conditions) ? seg.conditions : [];
      pool = evaluateSegmentConditions(pool, logic, conds);
      for (const snap of pool) {
        addReason(snap.id, `Matched saved segment "${seg.name}" (${logic})`, `Segment:${seg.id}`);
      }
    }

    // 2. Explicit customer IDs filter
    if (criteria.customerIds && criteria.customerIds.length > 0) {
      const wanted = new Set(criteria.customerIds);
      pool = pool.filter(snap => {
        const hit = wanted.has(snap.id);
        if (hit) addReason(snap.id, 'Explicitly selected in campaign audience', 'Manual Selection');
        return hit;
      });
    }

    // 3. Lifecycle stage filter
    if (criteria.lifecycleStages && criteria.lifecycleStages.length > 0) {
      const stages = new Set(criteria.lifecycleStages.map(s => s.trim().toUpperCase()));
      pool = pool.filter(snap => {
        const hit = stages.has(String(snap.lifecycleStage || '').toUpperCase());
        if (hit) addReason(snap.id, `Lifecycle stage is ${snap.lifecycleStage}`, 'Lifecycle Engine');
        return hit;
      });
    }

    // 4. Geographic city filter
    if (criteria.cities && criteria.cities.length > 0) {
      const citySet = new Set(criteria.cities.map(c => c.trim().toLowerCase()));
      pool = pool.filter(snap => {
        const hit = Boolean(snap.city && citySet.has(snap.city.trim().toLowerCase()));
        if (hit) addReason(snap.id, `Customer city is ${snap.city}`, 'Customer Profile');
        return hit;
      });
    }

    // 5. Purchase history filter
    if (criteria.requirePurchaseHistory) {
      pool = pool.filter(snap => {
        const hit = snap.purchases.length > 0;
        if (hit) addReason(snap.id, `Has ${snap.purchases.length} recorded purchase(s)`, 'Purchase History');
        return hit;
      });
    }

    // 6. Optional Stage 5.4 deterministic customer-property matching filter
    if (criteria.usePropertyMatching) {
      const minScore = Number(criteria.minMatchScore ?? 50);
      const matchedPool: typeof pool = [];
      for (const snap of pool.slice(0, 60)) {
        try {
          const mr = await intelligenceRepository.runCustomerPropertyMatching(ctx, {
            customerId: snap.id,
            projectScopeId: criteria.targetProjectId || null,
            saveHistory: false,
          });
          const top = mr.result.matches[0];
          if (top && top.compatibilityScore >= minScore) {
            addReason(
              snap.id,
              `Matched available unit ${top.property.propertyNumber} in ${top.property.projectName} (ranking aid ${top.compatibilityScore}/100)`,
              `Stage54Matching:v${mr.result.configVersion}`
            );
            matchedPool.push(snap);
          }
        } catch {
          // Skip unmatchable record cleanly
        }
      }
      pool = matchedPool;
    }

    const candidates: AudienceCandidateInput[] = pool.map(snap => {
      const consentRow = consentByCust.get(snap.id);
      const rawStatus = String(consentRow?.consent_status || 'UNSPECIFIED').toUpperCase();
      const consentStatus: 'OPTED_IN' | 'OPTED_OUT' | 'UNSPECIFIED' =
        rawStatus === 'OPTED_IN' ? 'OPTED_IN' : rawStatus === 'OPTED_OUT' ? 'OPTED_OUT' : 'UNSPECIFIED';
      return {
        customerId: snap.id,
        customerName: snap.customerName,
        city: snap.city,
        lifecycleStage: snap.lifecycleStage,
        customerStatus: snap.customerStatus,
        inclusionReasons: reasonsByCust.get(snap.id) || ['Included from organization customer directory'],
        supportingSources: sourcesByCust.get(snap.id) || ['CRM Customer Master'],
        contacts: snap.contacts,
        channelConsent: consentRow
          ? {
              status: consentStatus,
              updatedAt: consentRow.updated_at || null,
              source: consentRow.consent_source || null,
            }
          : null,
      };
    });

    const evaluation = evaluateCampaignAudience({
      channelType: input.channelType,
      candidates,
    });

    return {
      matchingConfigVersion: matchCfg.configVersion,
      evaluation,
    };
  },

  async saveAudienceSnapshot(
    ctx: ScopeContext,
    campaignId: string,
    criteriaOverride?: AudienceCriteriaInput
  ) {
    assertPermissions(ctx, ['org:read', 'projects:read', 'properties:read', 'properties:write']);
    const { campaign } = await this.getCampaignDetail(ctx, campaignId);
    if (campaign.status === 'READY_FOR_EXECUTION' || campaign.status === 'ARCHIVED') {
      throw new TenantDomainError(409, 'CAMPAIGN_LOCKED', `Cannot modify audience for a '${campaign.status}' campaign.`);
    }

    const criteria = criteriaOverride || campaign.audience_config || {};
    const { matchingConfigVersion, evaluation } = await this.previewAudience(ctx, {
      channelType: campaign.primary_channel,
      criteria,
    });

    const snapId = `asnap_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const actor = getActor(ctx);
    const nextStatus: CampaignStudioStatus =
      campaign.status === 'DRAFT' ? 'AUDIENCE_CONFIGURED' : (campaign.status as CampaignStudioStatus);

    // Store minimal PII immutable snapshot (no raw phone/email — only masked contact + consent audit + reasons)
    const membersSnapshot = evaluation.members.map(m => ({
      customerId: m.customerId,
      customerName: m.customerName,
      city: m.city,
      lifecycleStage: m.lifecycleStage,
      eligible: m.eligible,
      consentState: m.consentState,
      consentUpdatedAt: m.consentUpdatedAt,
      contactValid: m.contactValid,
      maskedContact: m.maskedContact,
      duplicateContact: m.duplicateContact,
      inclusionReasons: m.inclusionReasons,
      supportingSources: m.supportingSources,
      exclusionCodes: m.exclusionCodes,
      exclusionReasons: m.exclusionReasons,
    }));

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO campaign_audience_snapshots (
             id, organization_id, campaign_id, channel_type, segment_id, audience_criteria,
             matching_config_version, total_matched_crm, eligible_count, excluded_count,
             opted_out_count, unspecified_consent_count, invalid_contact_count, duplicate_contact_count,
             members_snapshot, created_by, created_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6::jsonb,
             $7, $8, $9, $10,
             $11, $12, $13, $14,
             $15::jsonb, $16, $17::timestamptz
           )`,
          [
            snapId,
            ctx.organizationId,
            campaignId,
            campaign.primary_channel,
            criteria.segmentId || null,
            JSON.stringify(criteria),
            matchingConfigVersion,
            evaluation.totalMatchedCrm,
            evaluation.eligibleCount,
            evaluation.excludedCount,
            evaluation.optedOutCount,
            evaluation.unspecifiedConsentCount,
            evaluation.invalidContactCount,
            evaluation.duplicateContactCount,
            JSON.stringify(membersSnapshot),
            actor,
            now,
          ]
        );
        await db.query(
          `UPDATE campaign_studio_campaigns
           SET audience_config = $3::jsonb, latest_snapshot_id = $4, status = $5, updated_by = $6, updated_at = $7::timestamptz
           WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, campaignId, JSON.stringify(criteria), snapId, nextStatus, actor, now]
        );
        await recordStudioAudit(
          ctx,
          {
            entityId: snapId,
            action: 'CAMPAIGN_AUDIENCE_SNAPSHOT_CREATED',
            newValues: {
              campaignId,
              totalMatchedCrm: evaluation.totalMatchedCrm,
              eligibleCount: evaluation.eligibleCount,
              excludedCount: evaluation.excludedCount,
            },
          },
          db
        );
      });
    } else {
      const db = getDb();
      db.transaction(() => {
        db.prepare(
          `INSERT INTO campaign_audience_snapshots (
             id, organization_id, campaign_id, channel_type, segment_id, audience_criteria,
             matching_config_version, total_matched_crm, eligible_count, excluded_count,
             opted_out_count, unspecified_consent_count, invalid_contact_count, duplicate_contact_count,
             members_snapshot, created_by, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          snapId,
          ctx.organizationId,
          campaignId,
          campaign.primary_channel,
          criteria.segmentId || null,
          JSON.stringify(criteria),
          matchingConfigVersion,
          evaluation.totalMatchedCrm,
          evaluation.eligibleCount,
          evaluation.excludedCount,
          evaluation.optedOutCount,
          evaluation.unspecifiedConsentCount,
          evaluation.invalidContactCount,
          evaluation.duplicateContactCount,
          JSON.stringify(membersSnapshot),
          actor,
          now
        );
        db.prepare(
          `UPDATE campaign_studio_campaigns
           SET audience_config = ?, latest_snapshot_id = ?, status = ?, updated_by = ?, updated_at = ?
           WHERE organization_id = ? AND id = ?`
        ).run(JSON.stringify(criteria), snapId, nextStatus, actor, now, ctx.organizationId, campaignId);
      })();
      await recordStudioAudit(ctx, {
        entityId: snapId,
        action: 'CAMPAIGN_AUDIENCE_SNAPSHOT_CREATED',
        newValues: {
          campaignId,
          totalMatchedCrm: evaluation.totalMatchedCrm,
          eligibleCount: evaluation.eligibleCount,
          excludedCount: evaluation.excludedCount,
        },
      });
    }

    const detail = await this.getCampaignDetail(ctx, campaignId);
    return { snapshot: detail.latestSnapshot, campaign: detail.campaign, evaluation };
  },

  // =========================================================================
  // 4. PERSONALIZATION ENGINE PREVIEW (MODULE C)
  // =========================================================================

  async previewCustomerPersonalization(
    ctx: ScopeContext,
    input: {
      campaignId?: string | null;
      customerIds?: string[];
      subjectTemplate?: string | null;
      bodyTemplate?: string;
      targetProjectId?: string | null;
      primaryChannel?: CampaignChannelType;
    }
  ) {
    assertPermissions(ctx, ['org:read', 'projects:read', 'properties:read']);
    const orgName = await this.getOrganizationName(ctx);
    let subjectTpl = input.subjectTemplate ?? null;
    let bodyTpl = input.bodyTemplate ?? '';
    let targetProjectId = input.targetProjectId ?? null;
    let channel: CampaignChannelType = input.primaryChannel || 'WHATSAPP_OFFICIAL';
    let targetCustomerIds = input.customerIds || [];

    if (input.campaignId) {
      const det = await this.getCampaignDetail(ctx, input.campaignId);
      if (subjectTpl === null) subjectTpl = det.campaign.subject_template || null;
      if (!bodyTpl) bodyTpl = det.campaign.body_template || '';
      if (!targetProjectId) targetProjectId = det.campaign.target_project_id || null;
      channel = det.campaign.primary_channel || channel;
      if (targetCustomerIds.length === 0 && det.latestSnapshot) {
        targetCustomerIds = (det.latestSnapshot.members_snapshot || [])
          .filter((m: any) => m.eligible)
          .slice(0, 5)
          .map((m: any) => m.customerId);
      }
    }

    let targetProject: { name: string; location: string; city: string } | null = null;
    if (targetProjectId) {
      const { projects } = await intelligenceRepository.loadProjectsAndProperties(ctx);
      const found = projects.find(p => p.id === targetProjectId);
      if (found) targetProject = { name: found.name, location: found.location, city: found.city };
    }

    const previews: Array<{ customerId: string; customerName: string; preview: ReturnType<typeof renderPersonalizedTemplate> }> = [];
    for (const cid of targetCustomerIds.slice(0, 10)) {
      const c360 = await customerRepository.getCustomer360(ctx, cid);
      if (!c360) continue;
      const pref = c360.preferences;
      const customPrefs = parseJsonSafe<Record<string, unknown>>(pref?.custom_preferences, {});
      const firstName = String(c360.customer.first_name || c360.customer.customer_name || '').trim().split(/\s+/)[0] || null;
      const prevProj = c360.purchases?.[0]?.project_name || c360.purchases?.[0]?.project_name_raw || null;
      const prefCats = parseJsonSafe<string[]>(pref?.preferred_categories, []);

      // Optional Stage 5.4 top matched property (only if template references real-estate match variables!)
      const usedVars = extractTemplateVariables(`${subjectTpl || ''}\n${bodyTpl}`).variables;
      let topMatch: any = null;
      if (usedVars.some(v => ['matched_project', 'matched_property', 'verified_area_sqft', 'verified_price', 'verified_facing', 'availability_status', 'availability_freshness'].includes(v))) {
        try {
          const mr = await intelligenceRepository.runCustomerPropertyMatching(ctx, {
            customerId: cid,
            projectScopeId: targetProjectId,
            saveHistory: false,
          });
          topMatch = mr.result.matches[0] || null;
        } catch {
          topMatch = null;
        }
      }

      const rendered = renderPersonalizedTemplate({
        subjectTemplate: subjectTpl,
        bodyTemplate: bodyTpl,
        values: {
          customer_name: c360.customer.customer_name,
          first_name: firstName,
          preferred_name: typeof customPrefs.preferredName === 'string' ? customPrefs.preferredName : null,
          previous_project: prevProj,
          purchase_count: String(c360.purchases?.length || 0),
          relationship_owner: null, // uses safe fallback unless explicitly mapped
          last_interaction_date: c360.customer.last_interaction_at ? String(c360.customer.last_interaction_at).slice(0, 10) : null,
          preferred_property_type: prefCats.length > 0 ? prefCats.join(', ') : null,
          project_name: targetProject?.name || null,
          project_location: targetProject ? [targetProject.location, targetProject.city].filter(Boolean).join(', ') : null,
          matched_project: topMatch?.property?.projectName || null,
          matched_property: topMatch?.property?.propertyNumber || null,
          verified_area_sqft: topMatch?.property?.areaSqft ? `${Number(topMatch.property.areaSqft).toLocaleString()} sq.ft.` : null,
          verified_price: topMatch?.property?.price ? `₹${Number(topMatch.property.price).toLocaleString()}` : null,
          verified_facing: topMatch?.property?.facing || null,
          availability_status: topMatch?.property?.availabilityStatus || null,
          availability_freshness: topMatch?.property?.freshness?.tier ? `${topMatch.property.freshness.tier} (${topMatch.property.freshness.note})` : null,
          organization_name: orgName,
          company_name: orgName,
          approved_channel: channel === 'WHATSAPP_OFFICIAL' ? 'WhatsApp' : 'Email',
          employee_contact: null,
        },
      });

      previews.push({
        customerId: cid,
        customerName: c360.customer.customer_name,
        preview: rendered,
      });
    }

    return {
      organizationName: orgName,
      variableCatalog: PERSONALIZATION_VARIABLE_CATALOG,
      previews,
    };
  },

  // =========================================================================
  // 5. GROQ-POWERED CAMPAIGN CONTENT STUDIO (MODULE D)
  // =========================================================================

  async generateContentWithGroq(
    ctx: ScopeContext,
    input: {
      campaignId?: string | null;
      action: GroqContentAction;
      campaignName?: string;
      objective?: string;
      campaignType?: string;
      channelType?: CampaignChannelType;
      toneStyle?: string;
      languageCode?: 'en' | 'ta';
      existingSubject?: string | null;
      existingBody?: string | null;
      approvedFactualNotes?: string | null;
      targetProjectId?: string | null;
      fetchImpl?: typeof fetch;
    }
  ) {
    assertPermissions(ctx, ['org:read', 'properties:write']);
    const [orgName, aiSettings] = await Promise.all([
      this.getOrganizationName(ctx),
      aiBiRepository.getAiSettings(ctx),
    ]);

    let camp: any = null;
    if (input.campaignId) {
      camp = (await this.getCampaignDetail(ctx, input.campaignId)).campaign;
    }

    const targetProjectId = input.targetProjectId ?? camp?.target_project_id ?? null;
    let projectFacts: { name: string; location?: string | null; city?: string | null } | null = null;
    if (targetProjectId) {
      const { projects } = await intelligenceRepository.loadProjectsAndProperties(ctx);
      const found = projects.find(p => p.id === targetProjectId);
      if (found) projectFacts = { name: found.name, location: found.location, city: found.city };
    }

    const res = await generateGroundedCampaignContentWithGroq({
      action: input.action,
      organizationName: orgName,
      campaignName: input.campaignName || camp?.name || 'Untitled Campaign',
      objective: input.objective || camp?.objective || 'Share verified customer update',
      campaignType: input.campaignType || camp?.campaign_type || 'RELATIONSHIP_UPDATE',
      channelType: input.channelType || camp?.primary_channel || 'WHATSAPP_OFFICIAL',
      toneStyle: input.toneStyle || camp?.tone_style || 'PROFESSIONAL',
      languageCode: input.languageCode || (camp?.language_code === 'ta' ? 'ta' : 'en'),
      existingSubject: input.existingSubject !== undefined ? input.existingSubject : camp?.subject_template,
      existingBody: input.existingBody !== undefined ? input.existingBody : camp?.body_template,
      approvedFactualNotes: input.approvedFactualNotes !== undefined ? input.approvedFactualNotes : camp?.approved_factual_notes,
      projectFacts,
      settings: aiSettings,
      fetchImpl: input.fetchImpl,
    });

    await recordStudioAudit(ctx, {
      entityId: input.campaignId || ctx.organizationId,
      action: res.generated ? 'CAMPAIGN_GROQ_CONTENT_GENERATED' : 'CAMPAIGN_GROQ_CONTENT_UNAVAILABLE',
      newValues: { action: input.action, providerUsed: res.providerUsed, errorCode: res.errorCode || null },
    });

    return res;
  },

  // =========================================================================
  // 6. VERSIONED TEMPLATE LIBRARY (MODULE E — REUSES comm_templates)
  // =========================================================================

  async listVersionedTemplates(ctx: ScopeContext, includeArchived = false) {
    assertPermissions(ctx, ['org:read']);
    const baseTemplates = await communicationRepository.listTemplates(ctx);

    let versions: any[] = [];
    if (isPostgresEnabled()) {
      versions = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM campaign_template_versions WHERE organization_id = $1 ORDER BY template_id ASC, version_number DESC`,
          [ctx.organizationId]
        );
        return res.rows;
      });
    } else {
      versions = getDb()
        .prepare(`SELECT * FROM campaign_template_versions WHERE organization_id = ? ORDER BY template_id ASC, version_number DESC`)
        .all(ctx.organizationId) as any[];
    }

    const byTpl = new Map<string, any[]>();
    for (const v of versions) {
      const arr = byTpl.get(v.template_id) || [];
      arr.push({ ...v, is_archived: Boolean(v.is_archived), variables_used: parseJsonSafe<string[]>(v.variables_used, []) });
      byTpl.set(v.template_id, arr);
    }

    return (baseTemplates as any[])
      .map(t => {
        const hist = byTpl.get(t.id) || [];
        const latest = hist[0] || null;
        const isArchived = latest ? Boolean(latest.is_archived) : false;
        const varInfo = extractTemplateVariables(`${t.subject_template || ''}\n${t.body_template || ''}`);
        return {
          ...t,
          currentVersion: latest ? Number(latest.version_number) : 1,
          isArchived,
          variablesUsed: varInfo.variables,
          unknownVariables: varInfo.unknownVariables,
          versionsCount: Math.max(1, hist.length),
          versions: hist,
        };
      })
      .filter(t => includeArchived || !t.isArchived);
  },

  async createVersionedTemplate(
    ctx: ScopeContext,
    input: {
      channelType: CampaignChannelType;
      purpose?: string;
      name: string;
      languageCode?: 'en' | 'ta';
      subjectTemplate?: string | null;
      bodyTemplate: string;
      changeNote?: string;
    }
  ) {
    assertPermissions(ctx, ['properties:write']);
    const varCheck = extractTemplateVariables(`${input.subjectTemplate || ''}\n${input.bodyTemplate}`);
    if (varCheck.hasUnsafeSyntax) {
      throw new TenantDomainError(400, 'UNSAFE_TEMPLATE_SYNTAX', 'Template contains unsafe script or injection syntax.');
    }

    const tpl = await communicationRepository.createTemplate(ctx, {
      channelType: input.channelType,
      purpose: (input.purpose as any) || 'RELATIONSHIP_MAINTENANCE',
      name: input.name,
      languageCode: input.languageCode || 'en',
      subjectTemplate: input.subjectTemplate ?? null,
      bodyTemplate: input.bodyTemplate,
    });

    const verId = `tplv_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const actor = getActor(ctx);

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO campaign_template_versions (
             id, organization_id, template_id, version_number, channel_type, language_code,
             name, subject_template, body_template, variables_used, is_archived, change_note, created_by, created_at
           ) VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8, $9::jsonb, false, $10, $11, $12::timestamptz)`,
          [
            verId,
            ctx.organizationId,
            tpl.id,
            input.channelType,
            input.languageCode || 'en',
            input.name.trim(),
            input.subjectTemplate?.trim() || null,
            input.bodyTemplate.trim(),
            JSON.stringify(varCheck.variables),
            input.changeNote?.trim() || 'Initial version',
            actor,
            now,
          ]
        );
      });
    } else {
      getDb()
        .prepare(
          `INSERT INTO campaign_template_versions (
             id, organization_id, template_id, version_number, channel_type, language_code,
             name, subject_template, body_template, variables_used, is_archived, change_note, created_by, created_at
           ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
        )
        .run(
          verId,
          ctx.organizationId,
          tpl.id,
          input.channelType,
          input.languageCode || 'en',
          input.name.trim(),
          input.subjectTemplate?.trim() || null,
          input.bodyTemplate.trim(),
          JSON.stringify(varCheck.variables),
          input.changeNote?.trim() || 'Initial version',
          actor,
          now
        );
    }

    const list = await this.listVersionedTemplates(ctx, true);
    return list.find(t => t.id === tpl.id);
  },

  async updateVersionedTemplate(
    ctx: ScopeContext,
    templateId: string,
    patch: {
      name?: string;
      languageCode?: 'en' | 'ta';
      subjectTemplate?: string | null;
      bodyTemplate?: string;
      changeNote?: string;
      isArchived?: boolean;
    }
  ) {
    assertPermissions(ctx, ['properties:write']);
    const list = await this.listVersionedTemplates(ctx, true);
    const cur = list.find(t => t.id === templateId);
    if (!cur) throw new TenantDomainError(404, 'TEMPLATE_NOT_FOUND', 'Message template not found in this organization.');

    const nextName = patch.name !== undefined ? patch.name.trim() : cur.name;
    const nextLang = patch.languageCode || cur.language_code || 'en';
    const nextSubject = patch.subjectTemplate !== undefined ? (patch.subjectTemplate?.trim() || null) : cur.subject_template;
    const nextBody = patch.bodyTemplate !== undefined ? patch.bodyTemplate.trim() : cur.body_template;
    const nextArchived = patch.isArchived !== undefined ? Boolean(patch.isArchived) : cur.isArchived;

    const varCheck = extractTemplateVariables(`${nextSubject || ''}\n${nextBody}`);
    if (varCheck.hasUnsafeSyntax) {
      throw new TenantDomainError(400, 'UNSAFE_TEMPLATE_SYNTAX', 'Template contains unsafe script or injection syntax.');
    }

    const nextVersion = (cur.versions?.length ? cur.currentVersion : 0) + 1;
    const verId = `tplv_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const actor = getActor(ctx);

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `UPDATE comm_templates
           SET name = $3, language_code = $4, subject_template = $5, body_template = $6, updated_at = $7::timestamptz
           WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, templateId, nextName, nextLang, nextSubject, nextBody, now]
        );
        await db.query(
          `INSERT INTO campaign_template_versions (
             id, organization_id, template_id, version_number, channel_type, language_code,
             name, subject_template, body_template, variables_used, is_archived, change_note, created_by, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14::timestamptz)`,
          [
            verId,
            ctx.organizationId,
            templateId,
            nextVersion,
            cur.channel_type,
            nextLang,
            nextName,
            nextSubject,
            nextBody,
            JSON.stringify(varCheck.variables),
            nextArchived,
            patch.changeNote?.trim() || (patch.isArchived !== undefined ? (nextArchived ? 'Archived' : 'Restored') : `Updated to v${nextVersion}`),
            actor,
            now,
          ]
        );
      });
    } else {
      const db = getDb();
      db.transaction(() => {
        db.prepare(
          `UPDATE comm_templates SET name = ?, language_code = ?, subject_template = ?, body_template = ?, updated_at = ?
           WHERE organization_id = ? AND id = ?`
        ).run(nextName, nextLang, nextSubject, nextBody, now, ctx.organizationId, templateId);
        db.prepare(
          `INSERT INTO campaign_template_versions (
             id, organization_id, template_id, version_number, channel_type, language_code,
             name, subject_template, body_template, variables_used, is_archived, change_note, created_by, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          verId,
          ctx.organizationId,
          templateId,
          nextVersion,
          cur.channel_type,
          nextLang,
          nextName,
          nextSubject,
          nextBody,
          JSON.stringify(varCheck.variables),
          nextArchived ? 1 : 0,
          patch.changeNote?.trim() || (patch.isArchived !== undefined ? (nextArchived ? 'Archived' : 'Restored') : `Updated to v${nextVersion}`),
          actor,
          now
        );
      })();
    }

    const updated = await this.listVersionedTemplates(ctx, true);
    return updated.find(t => t.id === templateId);
  },

  async duplicateVersionedTemplate(ctx: ScopeContext, templateId: string, newName?: string) {
    assertPermissions(ctx, ['properties:write']);
    const list = await this.listVersionedTemplates(ctx, true);
    const cur = list.find(t => t.id === templateId);
    if (!cur) throw new TenantDomainError(404, 'TEMPLATE_NOT_FOUND', 'Message template not found.');
    return this.createVersionedTemplate(ctx, {
      channelType: cur.channel_type,
      purpose: cur.purpose,
      name: newName?.trim() || `${cur.name} (Copy)`,
      languageCode: cur.language_code === 'ta' ? 'ta' : 'en',
      subjectTemplate: cur.subject_template,
      bodyTemplate: cur.body_template,
      changeNote: `Duplicated from template ${cur.id} (v${cur.currentVersion})`,
    });
  },

  // =========================================================================
  // 7. DETERMINISTIC CAMPAIGN VALIDATION (MODULE F)
  // =========================================================================

  async validateCampaign(ctx: ScopeContext, campaignId: string) {
    assertPermissions(ctx, ['org:read', 'projects:read', 'properties:read']);
    const [detail, policy, channels] = await Promise.all([
      this.getCampaignDetail(ctx, campaignId),
      this.getPolicy(ctx),
      communicationRepository.listChannels(ctx),
    ]);
    const camp = detail.campaign;
    const snap = detail.latestSnapshot;
    const chanInfo = channels.find(c => c.channelType === camp.primary_channel);

    const eligibleMembers = snap ? (snap.members_snapshot || []).filter((m: any) => m.eligible) : [];
    const optedOutInEligible = eligibleMembers.filter((m: any) => m.consentState === 'OPTED_OUT').length;
    const unspecifiedInEligible = eligibleMembers.filter((m: any) => m.consentState !== 'OPTED_IN').length;
    const dupInEligible = eligibleMembers.filter((m: any) => m.duplicateContact).length;

    let samplePreviews: ReturnType<typeof renderPersonalizedTemplate>[] = [];
    if (eligibleMembers.length > 0 && camp.body_template) {
      const prevRes = await this.previewCustomerPersonalization(ctx, {
        campaignId,
        customerIds: eligibleMembers.slice(0, 5).map((m: any) => m.customerId),
      });
      samplePreviews = prevRes.previews.map(p => p.preview);
    }

    const report = validateCampaignForApproval({
      objective: camp.objective,
      campaignType: camp.campaign_type,
      primaryChannel: camp.primary_channel,
      channelConfigured: Boolean(chanInfo?.isEnabled),
      hasAudienceSnapshot: Boolean(snap),
      eligibleCount: snap ? Number(snap.eligible_count || 0) : 0,
      optedOutInEligibleCount: optedOutInEligible,
      unspecifiedConsentInEligibleCount: unspecifiedInEligible,
      duplicateContactsInEligibleCount: dupInEligible,
      subjectTemplate: camp.subject_template,
      bodyTemplate: camp.body_template,
      languageCode: camp.language_code || 'en',
      approvedFactualNotes: camp.approved_factual_notes,
      policy,
      samplePreviews,
    });

    const nextStatus: CampaignStudioStatus =
      camp.status === 'CONTENT_READY' || camp.status === 'AUDIENCE_CONFIGURED'
        ? 'VALIDATION_REQUIRED'
        : (camp.status as CampaignStudioStatus);
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `UPDATE campaign_studio_campaigns
           SET validation_summary = $3::jsonb, status = $4, updated_at = $5::timestamptz
           WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, campaignId, JSON.stringify(report), nextStatus, now]
        );
      });
    } else {
      getDb()
        .prepare(
          `UPDATE campaign_studio_campaigns SET validation_summary = ?, status = ?, updated_at = ?
           WHERE organization_id = ? AND id = ?`
        )
        .run(JSON.stringify(report), nextStatus, now, ctx.organizationId, campaignId);
    }

    return { report, status: nextStatus };
  },

  // =========================================================================
  // 8. CAMPAIGN APPROVAL WORKFLOW & AUDIT TRAIL (MODULE G)
  // =========================================================================

  async executeApprovalAction(
    ctx: ScopeContext,
    campaignId: string,
    input: {
      action: 'SUBMIT' | 'APPROVE' | 'REJECT' | 'REQUEST_CHANGES' | 'WITHDRAW' | 'MARK_READY' | 'ARCHIVE';
      reason?: string | null;
    }
  ) {
    const isApproverAction = input.action === 'APPROVE' || input.action === 'REJECT' || input.action === 'REQUEST_CHANGES' || input.action === 'MARK_READY';
    assertPermissions(ctx, isApproverAction ? ['org:manage'] : ['properties:write']);

    const { campaign: cur } = await this.getCampaignDetail(ctx, campaignId);
    const policy = await this.getPolicy(ctx);
    const actor = getActor(ctx);
    const prevStatus = cur.status as CampaignStudioStatus;
    let nextStatus: CampaignStudioStatus = prevStatus;
    let validationStatusAtAction: string | null = cur.validation_summary?.status || null;

    if (input.action === 'SUBMIT') {
      const { report } = await this.validateCampaign(ctx, campaignId);
      validationStatusAtAction = report.status;
      if (report.status === 'BLOCKED') {
        throw new TenantDomainError(
          400,
          'CAMPAIGN_VALIDATION_BLOCKED',
          `Campaign cannot be submitted for approval while blocked: ${report.blockingIssues.map(i => i.message).join(' ')}`
        );
      }
      assertValidCampaignTransition(
        prevStatus === 'CONTENT_READY' || prevStatus === 'AUDIENCE_CONFIGURED' ? 'VALIDATION_REQUIRED' : prevStatus,
        'PENDING_APPROVAL'
      );
      nextStatus = 'PENDING_APPROVAL';
    } else if (input.action === 'APPROVE') {
      if (prevStatus !== 'PENDING_APPROVAL') {
        assertValidCampaignTransition(prevStatus, 'APPROVED');
      }
      if (!policy.allowSelfApproval && cur.created_by && cur.created_by === actor) {
        throw new TenantDomainError(
          403,
          'SELF_APPROVAL_NOT_PERMITTED',
          'Campaign creator cannot self-approve this campaign under organization policy. Another authorized manager must approve.'
        );
      }
      const { report } = await this.validateCampaign(ctx, campaignId);
      validationStatusAtAction = report.status;
      if (report.status === 'BLOCKED') {
        throw new TenantDomainError(
          400,
          'CAMPAIGN_VALIDATION_BLOCKED',
          `Blocked campaign cannot be approved: ${report.blockingIssues.map(i => i.message).join(' ')}`
        );
      }
      nextStatus = 'APPROVED';
    } else if (input.action === 'REJECT' || input.action === 'REQUEST_CHANGES') {
      assertValidCampaignTransition(prevStatus, 'CONTENT_READY');
      nextStatus = 'CONTENT_READY';
    } else if (input.action === 'WITHDRAW') {
      if (prevStatus !== 'PENDING_APPROVAL') {
        throw new TenantDomainError(409, 'INVALID_CAMPAIGN_TRANSITION', 'Only campaigns in PENDING_APPROVAL can be withdrawn.');
      }
      nextStatus = 'VALIDATION_REQUIRED';
    } else if (input.action === 'MARK_READY') {
      assertValidCampaignTransition(prevStatus, 'READY_FOR_EXECUTION');
      const { report } = await this.validateCampaign(ctx, campaignId);
      validationStatusAtAction = report.status;
      if (report.status === 'BLOCKED') {
        throw new TenantDomainError(400, 'CAMPAIGN_VALIDATION_BLOCKED', 'Cannot mark a blocked campaign READY_FOR_EXECUTION.');
      }
      nextStatus = 'READY_FOR_EXECUTION';
    } else if (input.action === 'ARCHIVE') {
      assertValidCampaignTransition(prevStatus, 'ARCHIVED');
      nextStatus = 'ARCHIVED';
    }

    const histId = `cappr_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `UPDATE campaign_studio_campaigns
           SET status = $3,
               approved_by = CASE WHEN $4 = 'APPROVE' THEN $5 ELSE approved_by END,
               approved_at = CASE WHEN $4 = 'APPROVE' THEN $6::timestamptz ELSE approved_at END,
               updated_by = $5,
               updated_at = $6::timestamptz
           WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, campaignId, nextStatus, input.action, actor, now]
        );
        await db.query(
          `INSERT INTO campaign_approval_history (
             id, organization_id, campaign_id, action, previous_status, new_status,
             actor_id, reason, validation_status_at_action, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz)`,
          [histId, ctx.organizationId, campaignId, input.action, prevStatus, nextStatus, actor, input.reason?.trim() || null, validationStatusAtAction, now]
        );
        await recordStudioAudit(
          ctx,
          { entityId: campaignId, action: `CAMPAIGN_${input.action}`, newValues: { previousStatus: prevStatus, newStatus: nextStatus, reason: input.reason || null } },
          db
        );
      });
    } else {
      const db = getDb();
      db.transaction(() => {
        db.prepare(
          `UPDATE campaign_studio_campaigns
           SET status = ?,
               approved_by = CASE WHEN ? = 'APPROVE' THEN ? ELSE approved_by END,
               approved_at = CASE WHEN ? = 'APPROVE' THEN ? ELSE approved_at END,
               updated_by = ?,
               updated_at = ?
           WHERE organization_id = ? AND id = ?`
        ).run(nextStatus, input.action, actor, input.action, now, actor, now, ctx.organizationId, campaignId);
        db.prepare(
          `INSERT INTO campaign_approval_history (
             id, organization_id, campaign_id, action, previous_status, new_status,
             actor_id, reason, validation_status_at_action, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(histId, ctx.organizationId, campaignId, input.action, prevStatus, nextStatus, actor, input.reason?.trim() || null, validationStatusAtAction, now);
      })();
      await recordStudioAudit(ctx, {
        entityId: campaignId,
        action: `CAMPAIGN_${input.action}`,
        newValues: { previousStatus: prevStatus, newStatus: nextStatus, reason: input.reason || null },
      });
    }

    return this.getCampaignDetail(ctx, campaignId);
  },

  // =========================================================================
  // 9. CAMPAIGN PLANNING ANALYTICS PREPARATION (MODULE H — NO FABRICATED DELIVERY METRICS!)
  // =========================================================================

  async getStudioOverview(ctx: ScopeContext) {
    assertPermissions(ctx, ['org:read']);
    const [campaigns, policy, templates, segments] = await Promise.all([
      this.listCampaigns(ctx, { limit: 200 }),
      this.getPolicy(ctx),
      this.listVersionedTemplates(ctx, false),
      retentionRepository.listSegments(ctx),
    ]);

    let snapshots: any[] = [];
    if (isPostgresEnabled()) {
      snapshots = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT id, campaign_id, channel_type, total_matched_crm, eligible_count, excluded_count, opted_out_count, unspecified_consent_count
           FROM campaign_audience_snapshots WHERE organization_id = $1`,
          [ctx.organizationId]
        );
        return res.rows;
      });
    } else {
      snapshots = getDb()
        .prepare(
          `SELECT id, campaign_id, channel_type, total_matched_crm, eligible_count, excluded_count, opted_out_count, unspecified_consent_count
           FROM campaign_audience_snapshots WHERE organization_id = ?`
        )
        .all(ctx.organizationId) as any[];
    }

    const latestSnapById = new Map<string, any>();
    for (const s of snapshots) latestSnapById.set(s.id, s);

    const byStatus: Record<string, number> = {};
    const plannedChannelDistribution: Record<string, number> = {};
    let totalMatchedAudience = 0;
    let totalEligibleAudience = 0;
    let totalExcludedAudience = 0;
    let coverageSum = 0;
    let coverageCount = 0;
    let approvalLatencyHoursSum = 0;
    let approvedCount = 0;

    for (const c of campaigns) {
      byStatus[c.status] = (byStatus[c.status] || 0) + 1;
      plannedChannelDistribution[c.primary_channel] = (plannedChannelDistribution[c.primary_channel] || 0) + 1;
      if (c.latest_snapshot_id && latestSnapById.has(c.latest_snapshot_id)) {
        const s = latestSnapById.get(c.latest_snapshot_id);
        totalMatchedAudience += Number(s.total_matched_crm || 0);
        totalEligibleAudience += Number(s.eligible_count || 0);
        totalExcludedAudience += Number(s.excluded_count || 0);
      }
      if (c.validation_summary && typeof c.validation_summary.personalizationCoveragePct === 'number') {
        coverageSum += c.validation_summary.personalizationCoveragePct;
        coverageCount++;
      }
      if (c.approved_at && c.created_at) {
        const hrs = (Date.parse(c.approved_at) - Date.parse(c.created_at)) / 3600_000;
        if (Number.isFinite(hrs) && hrs >= 0) {
          approvalLatencyHoursSum += hrs;
          approvedCount++;
        }
      }
    }

    return {
      planningMetrics: {
        totalCampaigns: campaigns.length,
        pendingApprovalCount: byStatus['PENDING_APPROVAL'] || 0,
        approvedCount: byStatus['APPROVED'] || 0,
        readyForExecutionCount: byStatus['READY_FOR_EXECUTION'] || 0,
        byStatus,
        plannedChannelDistribution,
        totalMatchedAudience,
        totalEligibleAudience,
        totalExcludedAudience,
        averagePersonalizationCoveragePct: coverageCount > 0 ? Math.round(coverageSum / coverageCount) : null,
        averageApprovalTimeHours: approvedCount > 0 ? Number((approvalLatencyHoursSum / approvedCount).toFixed(2)) : null,
        activeTemplatesCount: templates.length,
        savedSegmentsCount: segments.length,
        metricsNotice:
          'Stage 5.5 tracks campaign planning, eligibility, validation, and approval metrics only. Delivery, reply, conversion, and revenue metrics require Stage 5.6 execution data and are never fabricated.',
      },
      policy,
      catalogs: {
        campaignTypes: Array.from(new Set([...DEFAULT_CAMPAIGN_TYPES, ...policy.customCampaignTypes])),
        tonePresets: Array.from(new Set([...DEFAULT_TONE_PRESETS, ...policy.customTonePresets])),
        languages: SUPPORTED_LANGUAGES,
        personalizationVariables: PERSONALIZATION_VARIABLE_CATALOG,
      },
    };
  },
};

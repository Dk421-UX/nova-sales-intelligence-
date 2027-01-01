import crypto from 'crypto';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import { recordAuditLog } from '../services/auditService.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { auditRepository } from './auditRepository.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from './types.ts';
import {
  CommChannelType,
  isChannelLiveConfigured,
} from '../services/communications/channelAdapters.ts';
import { universalCommEngine, UniversalCommChannel } from '../services/communications/universalCommEngine.ts';
import {
  CommunicationPurpose,
  generateGroundedPersonalizedMessage,
} from '../services/communications/personalizer.ts';
import {
  assertValidTemplateContent,
  buildSampleTemplateRenderValues,
  renderStrictTemplateText,
  SUPPORTED_TEMPLATE_VARIABLES,
  validateTemplateContent,
} from '../services/communications/templateRegistry.ts';

function parseJsonSafe<T>(val: unknown, fallback: T): T {
  if (val && typeof val === 'object') return val as T;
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

async function auditCommAction(
  ctx: ScopeContext,
  payload: { entityId: string; action: string; newValues?: Record<string, unknown> },
  pgDb?: any
) {
  if (isPostgresEnabled()) {
    await auditRepository.recordAuditLog(
      ctx,
      { entityType: 'CONFIG', entityId: payload.entityId, projectId: null, action: payload.action, newValues: payload.newValues },
      pgDb
    );
    return;
  }
  recordAuditLog({
    organization_id: ctx.organizationId,
    entity_type: 'CONFIG',
    entity_id: payload.entityId,
    project_id: null,
    action: payload.action,
    new_values: payload.newValues,
    performed_by: getActor(ctx),
    user_role: ctx.source === 'staff' ? ctx.roleKeys[0] || 'ADMIN' : 'SYSTEM',
  });
}

export const communicationRepository = {
  async listChannels(ctx: ScopeContext) {
    assertStaffContext(ctx);
    const defaults: Array<{ channel_type: CommChannelType; display_label: string; provider_name: string }> = [
      { channel_type: 'WHATSAPP_OFFICIAL', display_label: 'WhatsApp Business Platform (Official)', provider_name: 'meta_cloud_api' },
      { channel_type: 'EMAIL_SMTP', display_label: 'Company Email Channel', provider_name: 'email_relay' },
    ];

    let rows: any[] = [];
    if (isPostgresEnabled()) {
      rows = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM organization_comm_channels WHERE organization_id = $1 ORDER BY channel_type ASC`,
          [ctx.organizationId]
        );
        return res.rows;
      });
    } else {
      rows = getDb()
        .prepare(`SELECT * FROM organization_comm_channels WHERE organization_id = ? ORDER BY channel_type ASC`)
        .all(ctx.organizationId) as any[];
    }

    const byType = new Map<string, any>();
    for (const r of rows) byType.set(r.channel_type, r);

    return defaults.map(d => {
      const r = byType.get(d.channel_type);
      const isEnabled = Boolean(r?.is_enabled);
      const senderIdentifier = r?.sender_identifier || null;
      const businessAccountId = r?.business_account_id || null;
      const liveConfigured = isChannelLiveConfigured({
        channelType: d.channel_type,
        senderIdentifier,
        businessAccountId,
        isEnabled,
      });
      return {
        id: r?.id || null,
        channelType: d.channel_type,
        displayLabel: r?.display_label || d.display_label,
        providerName: r?.provider_name || d.provider_name,
        senderIdentifier,
        businessAccountId,
        isEnabled,
        liveConfigured,
        statusLabel: !isEnabled ? 'Disabled' : liveConfigured ? 'Configured (Live Ready)' : 'Enabled (Server Credentials Required)',
        updatedAt: r?.updated_at || null,
      };
    });
  },

  async upsertChannel(
    ctx: ScopeContext,
    input: {
      channelType: CommChannelType;
      displayLabel?: string;
      providerName?: string;
      senderIdentifier?: string | null;
      businessAccountId?: string | null;
      isEnabled?: boolean;
    }
  ) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const id = `ch_${crypto.randomBytes(6).toString('hex')}`;
    const displayLabel =
      input.displayLabel?.trim() ||
      (input.channelType === 'WHATSAPP_OFFICIAL' ? 'WhatsApp Business Platform (Official)' : 'Company Email Channel');
    const providerName = input.providerName?.trim() || (input.channelType === 'WHATSAPP_OFFICIAL' ? 'meta_cloud_api' : 'email_relay');

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO organization_comm_channels (
             id, organization_id, channel_type, display_label, provider_name,
             sender_identifier, business_account_id, is_enabled, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), now())
           ON CONFLICT (organization_id, channel_type) DO UPDATE SET
             display_label = EXCLUDED.display_label,
             provider_name = EXCLUDED.provider_name,
             sender_identifier = EXCLUDED.sender_identifier,
             business_account_id = EXCLUDED.business_account_id,
             is_enabled = EXCLUDED.is_enabled,
             updated_at = now()`,
          [
            id,
            ctx.organizationId,
            input.channelType,
            displayLabel,
            providerName,
            input.senderIdentifier?.trim() || null,
            input.businessAccountId?.trim() || null,
            Boolean(input.isEnabled),
          ]
        );
        await auditCommAction(ctx, { entityId: input.channelType, action: 'COMM_CHANNEL_UPDATED', newValues: { channelType: input.channelType, isEnabled: Boolean(input.isEnabled) } }, db);
      });
    } else {
      const db = getDb();
      const existing = db
        .prepare(`SELECT id FROM organization_comm_channels WHERE organization_id = ? AND channel_type = ?`)
        .get(ctx.organizationId, input.channelType) as any;
      if (existing) {
        db.prepare(
          `UPDATE organization_comm_channels
           SET display_label = ?, provider_name = ?, sender_identifier = ?, business_account_id = ?, is_enabled = ?, updated_at = ?
           WHERE organization_id = ? AND channel_type = ?`
        ).run(
          displayLabel,
          providerName,
          input.senderIdentifier?.trim() || null,
          input.businessAccountId?.trim() || null,
          input.isEnabled ? 1 : 0,
          now,
          ctx.organizationId,
          input.channelType
        );
      } else {
        db.prepare(
          `INSERT INTO organization_comm_channels (
             id, organization_id, channel_type, display_label, provider_name,
             sender_identifier, business_account_id, is_enabled, config_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)`
        ).run(
          id,
          ctx.organizationId,
          input.channelType,
          displayLabel,
          providerName,
          input.senderIdentifier?.trim() || null,
          input.businessAccountId?.trim() || null,
          input.isEnabled ? 1 : 0,
          now,
          now
        );
      }
      await auditCommAction(ctx, { entityId: input.channelType, action: 'COMM_CHANNEL_UPDATED', newValues: { channelType: input.channelType, isEnabled: Boolean(input.isEnabled) } });
    }

    const channels = await this.listChannels(ctx);
    return channels.find(c => c.channelType === input.channelType);
  },

  async listConsents(ctx: ScopeContext, channelType?: CommChannelType) {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT c.id AS customer_id, c.customer_name, c.city,
                  cc.channel_type, COALESCE(cc.consent_status, 'UNSPECIFIED') AS consent_status,
                  cc.consent_source, cc.consent_notes, cc.updated_at
           FROM customers c
           LEFT JOIN customer_comm_consents cc
             ON cc.organization_id = c.organization_id AND cc.customer_id = c.id
             ${channelType ? 'AND cc.channel_type = $2' : ''}
           WHERE c.organization_id = $1 AND c.customer_status <> 'ARCHIVED'
           ORDER BY c.customer_name ASC
           LIMIT 200`,
          channelType ? [ctx.organizationId, channelType] : [ctx.organizationId]
        );
        return res.rows;
      });
    }

    const db = getDb();
    const sql = channelType
      ? `SELECT c.id AS customer_id, c.customer_name, c.city,
                COALESCE(cc.channel_type, ?) AS channel_type,
                COALESCE(cc.consent_status, 'UNSPECIFIED') AS consent_status,
                cc.consent_source, cc.consent_notes, cc.updated_at
         FROM customers c
         LEFT JOIN customer_comm_consents cc
           ON cc.organization_id = c.organization_id AND cc.customer_id = c.id AND cc.channel_type = ?
         WHERE c.organization_id = ? AND c.customer_status <> 'ARCHIVED'
         ORDER BY c.customer_name ASC
         LIMIT 200`
      : `SELECT c.id AS customer_id, c.customer_name, c.city,
                cc.channel_type,
                COALESCE(cc.consent_status, 'UNSPECIFIED') AS consent_status,
                cc.consent_source, cc.consent_notes, cc.updated_at
         FROM customers c
         LEFT JOIN customer_comm_consents cc
           ON cc.organization_id = c.organization_id AND cc.customer_id = c.id
         WHERE c.organization_id = ? AND c.customer_status <> 'ARCHIVED'
         ORDER BY c.customer_name ASC
         LIMIT 200`;
    return channelType ? db.prepare(sql).all(channelType, channelType, ctx.organizationId) : db.prepare(sql).all(ctx.organizationId);
  },

  async setCustomerConsent(
    ctx: ScopeContext,
    customerId: string,
    input: {
      channelType: CommChannelType;
      consentStatus: 'OPTED_IN' | 'OPTED_OUT' | 'UNSPECIFIED';
      consentSource?: string;
      consentNotes?: string | null;
    }
  ) {
    assertStaffContext(ctx);
    const actor = getActor(ctx);
    const now = new Date().toISOString();
    const id = `cns_${crypto.randomBytes(6).toString('hex')}`;

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const cust = await db.query(`SELECT 1 FROM customers WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, customerId]);
        if (!cust.rows[0]) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');

        const res = await db.query<any>(
          `INSERT INTO customer_comm_consents (
             id, organization_id, customer_id, channel_type, consent_status, consent_source, consent_notes, updated_by, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), now())
           ON CONFLICT (organization_id, customer_id, channel_type) DO UPDATE SET
             consent_status = EXCLUDED.consent_status,
             consent_source = EXCLUDED.consent_source,
             consent_notes = EXCLUDED.consent_notes,
             updated_by = EXCLUDED.updated_by,
             updated_at = now()
           RETURNING *`,
          [id, ctx.organizationId, customerId, input.channelType, input.consentStatus, input.consentSource || 'ADMIN_RECORD', input.consentNotes || null, actor]
        );
        await auditCommAction(ctx, { entityId: customerId, action: 'COMM_CONSENT_UPDATED', newValues: { channelType: input.channelType, consentStatus: input.consentStatus } }, db);
        return res.rows[0];
      });
    }

    const db = getDb();
    const cust = db.prepare(`SELECT 1 FROM customers WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, customerId);
    if (!cust) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');

    const existing = db
      .prepare(`SELECT id FROM customer_comm_consents WHERE organization_id = ? AND customer_id = ? AND channel_type = ?`)
      .get(ctx.organizationId, customerId, input.channelType) as any;
    if (existing) {
      db.prepare(
        `UPDATE customer_comm_consents SET consent_status = ?, consent_source = ?, consent_notes = ?, updated_by = ?, updated_at = ?
         WHERE organization_id = ? AND id = ?`
      ).run(input.consentStatus, input.consentSource || 'ADMIN_RECORD', input.consentNotes || null, actor, now, ctx.organizationId, existing.id);
    } else {
      db.prepare(
        `INSERT INTO customer_comm_consents (
           id, organization_id, customer_id, channel_type, consent_status, consent_source, consent_notes, updated_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(id, ctx.organizationId, customerId, input.channelType, input.consentStatus, input.consentSource || 'ADMIN_RECORD', input.consentNotes || null, actor, now, now);
    }
    await auditCommAction(ctx, { entityId: customerId, action: 'COMM_CONSENT_UPDATED', newValues: { channelType: input.channelType, consentStatus: input.consentStatus } });
    return db
      .prepare(`SELECT * FROM customer_comm_consents WHERE organization_id = ? AND customer_id = ? AND channel_type = ?`)
      .get(ctx.organizationId, customerId, input.channelType);
  },

  async listTemplates(ctx: ScopeContext, opts: { includeArchived?: boolean; channelType?: string; templateScope?: string } = {}) {
    assertStaffContext(ctx);
    const includeArchived = Boolean(opts.includeArchived);
    let rows: any[] = [];
    if (isPostgresEnabled()) {
      rows = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM comm_templates WHERE organization_id = $1 ORDER BY updated_at DESC`,
          [ctx.organizationId]
        );
        return res.rows;
      });
    } else {
      rows = getDb()
        .prepare(`SELECT * FROM comm_templates WHERE organization_id = ? ORDER BY updated_at DESC`)
        .all(ctx.organizationId) as any[];
    }
    return rows
      .map(r => {
        const validation = validateTemplateContent({
          subject: r.subject_template || null,
          body: String(r.body_template || ''),
        });
        const scope =
          r.template_scope ||
          (r.channel_type === 'WHATSAPP_OFFICIAL' && r.provider_template_name
            ? 'WHATSAPP_PROVIDER_TEMPLATE'
            : 'INTERNAL_CRM');
        return {
          ...r,
          template_scope: scope,
          is_archived: Boolean(r.is_archived),
          archived_at: r.archived_at ?? null,
          variables_used: validation.variablesUsed,
          provider_send_eligible:
            scope === 'WHATSAPP_PROVIDER_TEMPLATE' &&
            String(r.approval_status || '').toUpperCase() === 'APPROVED' &&
            Boolean(String(r.provider_template_name || '').trim()),
        };
      })
      .filter(r => {
        if (!includeArchived && r.is_archived) return false;
        if (opts.channelType && String(r.channel_type) !== opts.channelType) return false;
        if (opts.templateScope && String(r.template_scope) !== opts.templateScope) return false;
        return true;
      });
  },

  async createTemplate(
    ctx: ScopeContext,
    input: {
      channelType: CommChannelType | 'BULK_UPDATE' | 'SMS_DLT';
      purpose: CommunicationPurpose;
      name: string;
      templateScope?: 'INTERNAL_CRM' | 'WHATSAPP_PROVIDER_TEMPLATE';
      providerTemplateName?: string | null;
      languageCode?: string;
      approvalStatus?: 'DRAFT' | 'APPROVED' | 'REJECTED';
      subjectTemplate?: string | null;
      bodyTemplate: string;
    }
  ) {
    assertStaffContext(ctx);
    assertValidTemplateContent({
      subject: input.subjectTemplate ?? null,
      body: input.bodyTemplate,
    });

    const id = `tpl_${crypto.randomBytes(6).toString('hex')}`;
    const actor = getActor(ctx);
    const now = new Date().toISOString();
    const templateScope: 'INTERNAL_CRM' | 'WHATSAPP_PROVIDER_TEMPLATE' =
      input.templateScope === 'WHATSAPP_PROVIDER_TEMPLATE' ||
      (input.channelType === 'WHATSAPP_OFFICIAL' && Boolean(input.providerTemplateName?.trim()))
        ? 'WHATSAPP_PROVIDER_TEMPLATE'
        : 'INTERNAL_CRM';
    // Never treat an internal CRM template as provider-approved for WhatsApp Cloud API.
    // A WhatsApp provider template requires an explicit providerTemplateName to be marked APPROVED.
    const requestedStatus = input.approvalStatus || 'DRAFT';
    const status =
      templateScope === 'WHATSAPP_PROVIDER_TEMPLATE' && requestedStatus === 'APPROVED' && !input.providerTemplateName?.trim()
        ? 'DRAFT'
        : requestedStatus;

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        try {
          await db.query(`SAVEPOINT sp_tpl_create_p6`);
          const res = await db.query<any>(
            `INSERT INTO comm_templates (
               id, organization_id, channel_type, purpose, name, template_scope, provider_template_name,
               language_code, approval_status, subject_template, body_template, is_archived, created_by, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, false, $12, now(), now())
             RETURNING *`,
            [
              id,
              ctx.organizationId,
              input.channelType,
              input.purpose,
              input.name.trim(),
              templateScope,
              input.providerTemplateName?.trim() || null,
              input.languageCode || 'en',
              status,
              input.subjectTemplate?.trim() || null,
              input.bodyTemplate.trim(),
              actor,
            ]
          );
          await db.query(`RELEASE SAVEPOINT sp_tpl_create_p6`);
          return res.rows[0];
        } catch (err: any) {
          if (err?.code !== '42703' && err?.code !== '23514') throw err;
          await db.query(`ROLLBACK TO SAVEPOINT sp_tpl_create_p6`);
          const fallbackChannel =
            input.channelType === 'WHATSAPP_OFFICIAL' || input.channelType === 'EMAIL_SMTP'
              ? input.channelType
              : 'EMAIL_SMTP';
          const res = await db.query<any>(
            `INSERT INTO comm_templates (
               id, organization_id, channel_type, purpose, name, provider_template_name,
               language_code, approval_status, subject_template, body_template, created_by, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now(), now())
             RETURNING *`,
            [
              id,
              ctx.organizationId,
              fallbackChannel,
              input.purpose,
              input.name.trim(),
              input.providerTemplateName?.trim() || null,
              input.languageCode || 'en',
              status,
              input.subjectTemplate?.trim() || null,
              input.bodyTemplate.trim(),
              actor,
            ]
          );
          return { ...res.rows[0], template_scope: templateScope, is_archived: false };
        }
      });
    }

    const db = getDb();
    try {
      db.prepare(
        `INSERT INTO comm_templates (
           id, organization_id, channel_type, purpose, name, template_scope, provider_template_name,
           language_code, approval_status, subject_template, body_template, is_archived, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
      ).run(
        id,
        ctx.organizationId,
        input.channelType,
        input.purpose,
        input.name.trim(),
        templateScope,
        input.providerTemplateName?.trim() || null,
        input.languageCode || 'en',
        status,
        input.subjectTemplate?.trim() || null,
        input.bodyTemplate.trim(),
        actor,
        now,
        now
      );
    } catch {
      db.prepare(
        `INSERT INTO comm_templates (
           id, organization_id, channel_type, purpose, name, provider_template_name,
           language_code, approval_status, subject_template, body_template, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        ctx.organizationId,
        input.channelType,
        input.purpose,
        input.name.trim(),
        input.providerTemplateName?.trim() || null,
        input.languageCode || 'en',
        status,
        input.subjectTemplate?.trim() || null,
        input.bodyTemplate.trim(),
        actor,
        now,
        now
      );
    }
    return db.prepare(`SELECT * FROM comm_templates WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, id);
  },

  async updateTemplate(
    ctx: ScopeContext,
    templateId: string,
    patch: {
      name?: string;
      purpose?: CommunicationPurpose;
      templateScope?: 'INTERNAL_CRM' | 'WHATSAPP_PROVIDER_TEMPLATE';
      providerTemplateName?: string | null;
      languageCode?: string;
      approvalStatus?: 'DRAFT' | 'APPROVED' | 'REJECTED';
      subjectTemplate?: string | null;
      bodyTemplate?: string;
    }
  ) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();

    const loadExisting = async (): Promise<any> => {
      if (isPostgresEnabled()) {
        return runScopedRead(ctx, async db => {
          const r = await db.query<any>(
            `SELECT * FROM comm_templates WHERE organization_id = $1 AND id = $2 LIMIT 1`,
            [ctx.organizationId, templateId]
          );
          return r.rows[0] || null;
        });
      }
      return getDb()
        .prepare(`SELECT * FROM comm_templates WHERE organization_id = ? AND id = ?`)
        .get(ctx.organizationId, templateId);
    };

    const existing = await loadExisting();
    if (!existing) throw new TenantDomainError(404, 'TEMPLATE_NOT_FOUND', 'Template not found.');

    const nextSubject = patch.subjectTemplate !== undefined ? patch.subjectTemplate : existing.subject_template;
    const nextBody = patch.bodyTemplate !== undefined ? patch.bodyTemplate : String(existing.body_template || '');
    assertValidTemplateContent({ subject: nextSubject, body: nextBody });

    const nextName = patch.name !== undefined ? patch.name.trim() : String(existing.name);
    const nextPurpose = patch.purpose ?? existing.purpose;
    const nextProviderName =
      patch.providerTemplateName !== undefined ? patch.providerTemplateName?.trim() || null : existing.provider_template_name;
    const nextLang = patch.languageCode ?? existing.language_code ?? 'en';
    const nextScope: 'INTERNAL_CRM' | 'WHATSAPP_PROVIDER_TEMPLATE' =
      patch.templateScope ?? existing.template_scope ?? (nextProviderName ? 'WHATSAPP_PROVIDER_TEMPLATE' : 'INTERNAL_CRM');
    const nextStatus = patch.approvalStatus ?? existing.approval_status ?? 'DRAFT';
    if (nextScope === 'WHATSAPP_PROVIDER_TEMPLATE' && nextStatus === 'APPROVED' && !nextProviderName) {
      throw new TenantDomainError(
        400,
        'PROVIDER_TEMPLATE_NAME_REQUIRED',
        'A verified Meta/BSP provider template name is required before marking a WhatsApp template APPROVED.'
      );
    }

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        try {
          await db.query(`SAVEPOINT sp_tpl_upd_p6`);
          const res = await db.query<any>(
            `UPDATE comm_templates
                SET name = $3, purpose = $4, template_scope = $5, provider_template_name = $6,
                    language_code = $7, approval_status = $8, subject_template = $9, body_template = $10, updated_at = now()
              WHERE organization_id = $1 AND id = $2 RETURNING *`,
            [ctx.organizationId, templateId, nextName, nextPurpose, nextScope, nextProviderName, nextLang, nextStatus, nextSubject?.trim() || null, nextBody.trim()]
          );
          await db.query(`RELEASE SAVEPOINT sp_tpl_upd_p6`);
          return res.rows[0];
        } catch (err: any) {
          if (err?.code !== '42703') throw err;
          await db.query(`ROLLBACK TO SAVEPOINT sp_tpl_upd_p6`);
          const res = await db.query<any>(
            `UPDATE comm_templates
                SET name = $3, purpose = $4, provider_template_name = $5,
                    language_code = $6, approval_status = $7, subject_template = $8, body_template = $9, updated_at = now()
              WHERE organization_id = $1 AND id = $2 RETURNING *`,
            [ctx.organizationId, templateId, nextName, nextPurpose, nextProviderName, nextLang, nextStatus, nextSubject?.trim() || null, nextBody.trim()]
          );
          return { ...res.rows[0], template_scope: nextScope };
        }
      });
    }

    const db = getDb();
    try {
      db.prepare(
        `UPDATE comm_templates
            SET name = ?, purpose = ?, template_scope = ?, provider_template_name = ?,
                language_code = ?, approval_status = ?, subject_template = ?, body_template = ?, updated_at = ?
          WHERE organization_id = ? AND id = ?`
      ).run(nextName, nextPurpose, nextScope, nextProviderName, nextLang, nextStatus, nextSubject?.trim() || null, nextBody.trim(), now, ctx.organizationId, templateId);
    } catch {
      db.prepare(
        `UPDATE comm_templates
            SET name = ?, purpose = ?, provider_template_name = ?,
                language_code = ?, approval_status = ?, subject_template = ?, body_template = ?, updated_at = ?
          WHERE organization_id = ? AND id = ?`
      ).run(nextName, nextPurpose, nextProviderName, nextLang, nextStatus, nextSubject?.trim() || null, nextBody.trim(), now, ctx.organizationId, templateId);
    }
    return db.prepare(`SELECT * FROM comm_templates WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, templateId);
  },

  async duplicateTemplate(ctx: ScopeContext, templateId: string, customName?: string) {
    assertStaffContext(ctx);
    const list = await this.listTemplates(ctx, { includeArchived: true });
    const src = list.find(t => String(t.id) === templateId);
    if (!src) throw new TenantDomainError(404, 'TEMPLATE_NOT_FOUND', 'Source template not found.');
    const copyName = (customName?.trim() || `${src.name} (Copy)`).slice(0, 140);
    return this.createTemplate(ctx, {
      channelType: src.channel_type,
      purpose: src.purpose,
      name: copyName,
      templateScope: src.template_scope || 'INTERNAL_CRM',
      providerTemplateName: null, // Cloned template always resets provider approval to DRAFT
      languageCode: src.language_code || 'en',
      approvalStatus: 'DRAFT',
      subjectTemplate: src.subject_template || null,
      bodyTemplate: String(src.body_template || ''),
    });
  },

  async setTemplateArchived(ctx: ScopeContext, templateId: string, archived: boolean) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        try {
          await db.query(`SAVEPOINT sp_tpl_arch_p6`);
          const res = await db.query<any>(
            `UPDATE comm_templates
                SET is_archived = $3, archived_at = $4::timestamptz, updated_at = now()
              WHERE organization_id = $1 AND id = $2 RETURNING *`,
            [ctx.organizationId, templateId, archived, archived ? now : null]
          );
          await db.query(`RELEASE SAVEPOINT sp_tpl_arch_p6`);
          if (!res.rows[0]) throw new TenantDomainError(404, 'TEMPLATE_NOT_FOUND', 'Template not found.');
          return res.rows[0];
        } catch (err: any) {
          if (err?.code !== '42703') throw err;
          await db.query(`ROLLBACK TO SAVEPOINT sp_tpl_arch_p6`);
          throw new TenantDomainError(503, 'SCHEMA_MIGRATION_PENDING', 'Template archival requires migration 0047.');
        }
      });
    }
    const db = getDb();
    const info = db
      .prepare(`UPDATE comm_templates SET is_archived = ?, archived_at = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
      .run(archived ? 1 : 0, archived ? now : null, now, ctx.organizationId, templateId);
    if (!info.changes) throw new TenantDomainError(404, 'TEMPLATE_NOT_FOUND', 'Template not found.');
    return db.prepare(`SELECT * FROM comm_templates WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, templateId);
  },

  async previewTemplate(
    ctx: ScopeContext,
    input: { subjectTemplate?: string | null; bodyTemplate: string; sampleValues?: Record<string, string | null> }
  ) {
    assertStaffContext(ctx);
    const validation = validateTemplateContent({
      subject: input.subjectTemplate ?? null,
      body: input.bodyTemplate,
    });
    let companyName = 'Your Company';
    if (isPostgresEnabled()) {
      companyName = await runScopedRead(ctx, async db => {
        const r = await db.query<{ display_name: string }>(`SELECT display_name FROM organizations WHERE id = $1::uuid`, [ctx.organizationId]);
        return String(r.rows[0]?.display_name || 'Your Company');
      });
    } else {
      const r = getDb().prepare(`SELECT display_name FROM saas_organizations WHERE id = ?`).get(ctx.organizationId) as any;
      companyName = String(r?.display_name || 'Your Company');
    }

    const baseSample = buildSampleTemplateRenderValues(companyName);
    const mergedValues = {
      ...baseSample,
      ...(input.sampleValues?.customer_name ? { customerName: input.sampleValues.customer_name } : {}),
      ...(input.sampleValues?.project_name ? { projectName: input.sampleValues.project_name } : {}),
      ...(input.sampleValues?.booking_reference ? { bookingReference: input.sampleValues.booking_reference } : {}),
      ...(input.sampleValues?.customer_portal_url ? { customerPortalUrl: input.sampleValues.customer_portal_url } : {}),
    };

    const renderedSubject = input.subjectTemplate
      ? renderStrictTemplateText(input.subjectTemplate, mergedValues, { strict: false }).rendered
      : null;
    const renderedBodyRes = renderStrictTemplateText(input.bodyTemplate, mergedValues, { strict: false });

    return {
      validation,
      renderedSubject,
      renderedBody: renderedBodyRes.rendered,
      missingVariables: renderedBodyRes.missingVariables,
      supportedVariables: SUPPORTED_TEMPLATE_VARIABLES,
    };
  },

  async updateTemplateStatus(ctx: ScopeContext, templateId: string, approvalStatus: 'DRAFT' | 'APPROVED' | 'REJECTED') {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `UPDATE comm_templates SET approval_status = $3, updated_at = now()
           WHERE organization_id = $1 AND id = $2 RETURNING *`,
          [ctx.organizationId, templateId, approvalStatus]
        );
        if (!res.rows[0]) throw new TenantDomainError(404, 'TEMPLATE_NOT_FOUND', 'Template not found.');
        return res.rows[0];
      });
    }
    const db = getDb();
    const r = db
      .prepare(`UPDATE comm_templates SET approval_status = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
      .run(approvalStatus, now, ctx.organizationId, templateId);
    if (!r.changes) throw new TenantDomainError(404, 'TEMPLATE_NOT_FOUND', 'Template not found.');
    return db.prepare(`SELECT * FROM comm_templates WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, templateId);
  },

  async listCampaigns(ctx: ScopeContext) {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM comm_campaigns WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 100`,
          [ctx.organizationId]
        );
        return res.rows;
      });
    }
    return getDb()
      .prepare(`SELECT * FROM comm_campaigns WHERE organization_id = ? ORDER BY created_at DESC LIMIT 100`)
      .all(ctx.organizationId);
  },

  async createCampaignWithPersonalizedDrafts(
    ctx: ScopeContext,
    input: {
      name: string;
      channelType: CommChannelType;
      purpose: CommunicationPurpose;
      customerIds?: string[];
      segmentId?: string | null;
      templateId?: string | null;
      targetProjectId?: string | null;
    }
  ) {
    assertStaffContext(ctx);
    const campaignId = `cmp_${crypto.randomBytes(6).toString('hex')}`;
    const actor = getActor(ctx);
    const now = new Date().toISOString();

    const loadContextAndCreate = async (
      queryCustomers: () => Promise<any[]>,
      queryOrgName: () => Promise<string>,
      queryTemplate: () => Promise<any | null>,
      queryTargetProject: () => Promise<any | null>,
      queryCustomerContacts: (cid: string) => Promise<any[]>,
      queryCustomerPurchases: (cid: string) => Promise<any[]>,
      queryConsent: (cid: string) => Promise<string>,
      persist: (campaign: any, messages: any[]) => Promise<void>
    ) => {
      const [companyName, template, targetProj, rawCustomers] = await Promise.all([
        queryOrgName(),
        queryTemplate(),
        queryTargetProject(),
        queryCustomers(),
      ]);

      if (input.channelType === 'WHATSAPP_OFFICIAL' && template && template.approval_status !== 'APPROVED') {
        throw new TenantDomainError(400, 'TEMPLATE_NOT_APPROVED', 'WhatsApp campaigns require an APPROVED template.');
      }

      // Deduplicate customer IDs strictly within the campaign
      const uniqueCustomers: any[] = [];
      const seen = new Set<string>();
      for (const c of rawCustomers) {
        if (!seen.has(c.id)) {
          seen.add(c.id);
          uniqueCustomers.push(c);
        }
      }

      const messages: any[] = [];
      let eligibleCount = 0;
      let blockedConsentCount = 0;

      for (const c of uniqueCustomers) {
        const [contacts, purchases, consentStatus] = await Promise.all([
          queryCustomerContacts(c.id),
          queryCustomerPurchases(c.id),
          queryConsent(c.id),
        ]);

        const recipientContact =
          input.channelType === 'WHATSAPP_OFFICIAL'
            ? contacts.find((ct: any) => ct.contact_type === 'PHONE' || ct.contact_type === 'ALTERNATE_PHONE')
            : contacts.find((ct: any) => ct.contact_type === 'EMAIL' || ct.contact_type === 'ALTERNATE_EMAIL');
        const recipientAddress = recipientContact?.normalized_value || recipientContact?.raw_value || null;

        const prevProjects = Array.from(
          new Set(purchases.map((p: any) => p.project_name_raw || p.project_name).filter(Boolean))
        ) as string[];

        const draft = generateGroundedPersonalizedMessage({
          companyName,
          customerName: c.customer_name,
          previousProjects: prevProjects,
          purchaseCount: purchases.length,
          targetProjectName: targetProj?.name || null,
          targetProjectLocation: targetProj?.location || targetProj?.city || null,
          templateBody: template?.body_template || null,
          templateSubject: template?.subject_template || null,
          purpose: input.purpose,
        });

        // Strict Consent Enforcement: ONLY OPTED_IN with a valid channel address is eligible!
        // OPTED_OUT or UNSPECIFIED is ALWAYS blocked (even for OWNER).
        const isEligible = consentStatus === 'OPTED_IN' && Boolean(recipientAddress);
        if (isEligible) {
          eligibleCount++;
        } else {
          blockedConsentCount++;
        }

        messages.push({
          id: `cmsg_${crypto.randomBytes(6).toString('hex')}`,
          campaign_id: campaignId,
          customer_id: c.id,
          channel_type: input.channelType,
          recipient_address: recipientAddress,
          subject_text: draft.subject,
          personalized_body: draft.body,
          grounding_context: draft.groundingFacts,
          consent_snapshot: consentStatus,
          delivery_status: isEligible ? 'DRAFT' : 'BLOCKED_CONSENT',
          error_message:
            consentStatus === 'OPTED_OUT'
              ? 'Customer has opted out of this channel.'
              : consentStatus !== 'OPTED_IN'
                ? 'Explicit opt-in consent is required before messaging.'
                : !recipientAddress
                  ? `No ${input.channelType === 'WHATSAPP_OFFICIAL' ? 'phone number' : 'email address'} on record.`
                  : null,
        });
      }

      const campaignRecord = {
        id: campaignId,
        organization_id: ctx.organizationId,
        name: input.name.trim(),
        channel_type: input.channelType,
        purpose: input.purpose,
        segment_id: input.segmentId || null,
        template_id: input.templateId || null,
        target_project_id: input.targetProjectId || null,
        status: 'DRAFT',
        total_recipients: uniqueCustomers.length,
        eligible_count: eligibleCount,
        blocked_consent_count: blockedConsentCount,
        sent_count: 0,
        delivered_count: 0,
        failed_count: 0,
        replied_count: 0,
        created_by: actor,
        created_at: now,
        updated_at: now,
      };

      await persist(campaignRecord, messages);
      return { campaign: campaignRecord, messages };
    };

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        return loadContextAndCreate(
          async () => {
            if (input.customerIds && input.customerIds.length > 0) {
              const r = await db.query<any>(
                `SELECT * FROM customers WHERE organization_id = $1 AND id = ANY($2::text[]) AND customer_status <> 'ARCHIVED'`,
                [ctx.organizationId, input.customerIds]
              );
              return r.rows;
            }
            const r = await db.query<any>(
              `SELECT * FROM customers WHERE organization_id = $1 AND customer_status <> 'ARCHIVED' ORDER BY created_at DESC LIMIT 100`,
              [ctx.organizationId]
            );
            return r.rows;
          },
          async () => {
            const r = await db.query<any>(`SELECT display_name FROM organizations WHERE id = $1`, [ctx.organizationId]);
            return r.rows[0]?.display_name || 'Our Company';
          },
          async () => {
            if (!input.templateId) return null;
            const r = await db.query<any>(`SELECT * FROM comm_templates WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, input.templateId]);
            return r.rows[0] || null;
          },
          async () => {
            if (!input.targetProjectId) return null;
            const r = await db.query<any>(`SELECT id, name, location, city FROM projects WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, input.targetProjectId]);
            return r.rows[0] || null;
          },
          async cid => (await db.query<any>(`SELECT * FROM customer_contacts WHERE organization_id = $1 AND customer_id = $2`, [ctx.organizationId, cid])).rows,
          async cid => (await db.query<any>(`SELECT * FROM customer_purchases WHERE organization_id = $1 AND customer_id = $2`, [ctx.organizationId, cid])).rows,
          async cid => {
            const r = await db.query<any>(
              `SELECT consent_status FROM customer_comm_consents WHERE organization_id = $1 AND customer_id = $2 AND channel_type = $3`,
              [ctx.organizationId, cid, input.channelType]
            );
            return r.rows[0]?.consent_status || 'UNSPECIFIED';
          },
          async (campaign, msgs) => {
            await db.query(
              `INSERT INTO comm_campaigns (
                 id, organization_id, name, channel_type, purpose, segment_id, template_id, target_project_id,
                 status, total_recipients, eligible_count, blocked_consent_count, created_by
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'DRAFT', $9, $10, $11, $12)`,
              [
                campaign.id,
                ctx.organizationId,
                campaign.name,
                campaign.channel_type,
                campaign.purpose,
                campaign.segment_id,
                campaign.template_id,
                campaign.target_project_id,
                campaign.total_recipients,
                campaign.eligible_count,
                campaign.blocked_consent_count,
                actor,
              ]
            );
            for (const m of msgs) {
              await db.query(
                `INSERT INTO comm_messages (
                   id, organization_id, campaign_id, customer_id, channel_type, recipient_address,
                   subject_text, personalized_body, grounding_context, consent_snapshot, delivery_status, error_message
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12)`,
                [
                  m.id,
                  ctx.organizationId,
                  campaign.id,
                  m.customer_id,
                  m.channel_type,
                  m.recipient_address,
                  m.subject_text,
                  m.personalized_body,
                  JSON.stringify(m.grounding_context),
                  m.consent_snapshot,
                  m.delivery_status,
                  m.error_message,
                ]
              );
            }
            await auditCommAction(ctx, { entityId: campaign.id, action: 'COMM_CAMPAIGN_CREATED', newValues: { name: campaign.name, eligibleCount: campaign.eligible_count, blockedConsentCount: campaign.blocked_consent_count } }, db);
          }
        );
      });
    }

    const db = getDb();
    return loadContextAndCreate(
      async () => {
        if (input.customerIds && input.customerIds.length > 0) {
          const ph = input.customerIds.map(() => '?').join(',');
          return db
            .prepare(`SELECT * FROM customers WHERE organization_id = ? AND id IN (${ph}) AND customer_status <> 'ARCHIVED'`)
            .all(ctx.organizationId, ...input.customerIds) as any[];
        }
        return db
          .prepare(`SELECT * FROM customers WHERE organization_id = ? AND customer_status <> 'ARCHIVED' ORDER BY created_at DESC LIMIT 100`)
          .all(ctx.organizationId) as any[];
      },
      async () => {
        const org = db.prepare(`SELECT display_name FROM saas_organizations WHERE id = ?`).get(ctx.organizationId) as any;
        return org?.display_name || 'Our Company';
      },
      async () => (input.templateId ? db.prepare(`SELECT * FROM comm_templates WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, input.templateId) : null),
      async () => (input.targetProjectId ? db.prepare(`SELECT id, name, location, city FROM projects WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, input.targetProjectId) : null),
      async cid => db.prepare(`SELECT * FROM customer_contacts WHERE organization_id = ? AND customer_id = ?`).all(ctx.organizationId, cid) as any[],
      async cid => db.prepare(`SELECT * FROM customer_purchases WHERE organization_id = ? AND customer_id = ?`).all(ctx.organizationId, cid) as any[],
      async cid => {
        const r = db
          .prepare(`SELECT consent_status FROM customer_comm_consents WHERE organization_id = ? AND customer_id = ? AND channel_type = ?`)
          .get(ctx.organizationId, cid, input.channelType) as any;
        return r?.consent_status || 'UNSPECIFIED';
      },
      async (campaign, msgs) => {
        db.transaction(() => {
          db.prepare(
            `INSERT INTO comm_campaigns (
               id, organization_id, name, channel_type, purpose, segment_id, template_id, target_project_id,
               status, total_recipients, eligible_count, blocked_consent_count, created_by, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?, ?, ?, ?)`
          ).run(
            campaign.id,
            ctx.organizationId,
            campaign.name,
            campaign.channel_type,
            campaign.purpose,
            campaign.segment_id,
            campaign.template_id,
            campaign.target_project_id,
            campaign.total_recipients,
            campaign.eligible_count,
            campaign.blocked_consent_count,
            actor,
            now,
            now
          );
          const insMsg = db.prepare(
            `INSERT INTO comm_messages (
               id, organization_id, campaign_id, customer_id, channel_type, recipient_address,
               subject_text, personalized_body, grounding_context, consent_snapshot, delivery_status, error_message, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          );
          for (const m of msgs) {
            insMsg.run(
              m.id,
              ctx.organizationId,
              campaign.id,
              m.customer_id,
              m.channel_type,
              m.recipient_address,
              m.subject_text,
              m.personalized_body,
              JSON.stringify(m.grounding_context),
              m.consent_snapshot,
              m.delivery_status,
              m.error_message,
              now,
              now
            );
          }
        })();
        await auditCommAction(ctx, { entityId: campaign.id, action: 'COMM_CAMPAIGN_CREATED', newValues: { name: campaign.name, eligibleCount: campaign.eligible_count, blockedConsentCount: campaign.blocked_consent_count } });
      }
    );
  },

  async getCampaignDetail(ctx: ScopeContext, campaignId: string) {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const cRes = await db.query<any>(`SELECT * FROM comm_campaigns WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, campaignId]);
        if (!cRes.rows[0]) throw new TenantDomainError(404, 'CAMPAIGN_NOT_FOUND', 'Campaign not found.');
        const mRes = await db.query<any>(
          `SELECT m.*, c.customer_name
           FROM comm_messages m
           JOIN customers c ON c.organization_id = m.organization_id AND c.id = m.customer_id
           WHERE m.organization_id = $1 AND m.campaign_id = $2
           ORDER BY m.created_at ASC`,
          [ctx.organizationId, campaignId]
        );
        return { campaign: cRes.rows[0], messages: mRes.rows };
      });
    }
    const db = getDb();
    const campaign = db.prepare(`SELECT * FROM comm_campaigns WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, campaignId) as any;
    if (!campaign) throw new TenantDomainError(404, 'CAMPAIGN_NOT_FOUND', 'Campaign not found.');
    const messages = (db
      .prepare(
        `SELECT m.*, c.customer_name
         FROM comm_messages m
         JOIN customers c ON c.organization_id = m.organization_id AND c.id = m.customer_id
         WHERE m.organization_id = ? AND m.campaign_id = ?
         ORDER BY m.created_at ASC`
      )
      .all(ctx.organizationId, campaignId) as any[]).map(m => ({
      ...m,
      grounding_context: parseJsonSafe(m.grounding_context, {}),
    }));
    return { campaign, messages };
  },

  async updateMessageDraft(ctx: ScopeContext, messageId: string, input: { subjectText?: string; personalizedBody: string }) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `UPDATE comm_messages
           SET subject_text = COALESCE($3, subject_text), personalized_body = $4, updated_at = now()
           WHERE organization_id = $1 AND id = $2 AND delivery_status = 'DRAFT'
           RETURNING *`,
          [ctx.organizationId, messageId, input.subjectText ?? null, input.personalizedBody.trim()]
        );
        if (!res.rows[0]) throw new TenantDomainError(404, 'MESSAGE_NOT_EDITABLE', 'Draft message not found or already sent.');
        return res.rows[0];
      });
    }
    const db = getDb();
    const r = db
      .prepare(
        `UPDATE comm_messages SET subject_text = COALESCE(?, subject_text), personalized_body = ?, updated_at = ?
         WHERE organization_id = ? AND id = ? AND delivery_status = 'DRAFT'`
      )
      .run(input.subjectText ?? null, input.personalizedBody.trim(), now, ctx.organizationId, messageId);
    if (!r.changes) throw new TenantDomainError(404, 'MESSAGE_NOT_EDITABLE', 'Draft message not found or already sent.');
    return db.prepare(`SELECT * FROM comm_messages WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, messageId);
  },

  async approveCampaign(ctx: ScopeContext, campaignId: string) {
    assertStaffContext(ctx);
    const actor = getActor(ctx);
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `UPDATE comm_campaigns SET status = 'APPROVED', approved_by = $3, approved_at = now(), updated_at = now()
           WHERE organization_id = $1 AND id = $2 AND status = 'DRAFT'
           RETURNING *`,
          [ctx.organizationId, campaignId, actor]
        );
        if (!res.rows[0]) throw new TenantDomainError(409, 'CAMPAIGN_NOT_DRAFT', 'Only DRAFT campaigns can be approved.');
        await auditCommAction(ctx, { entityId: campaignId, action: 'COMM_CAMPAIGN_APPROVED' }, db);
        return res.rows[0];
      });
    }
    const db = getDb();
    const r = db
      .prepare(`UPDATE comm_campaigns SET status = 'APPROVED', approved_by = ?, approved_at = ?, updated_at = ? WHERE organization_id = ? AND id = ? AND status = 'DRAFT'`)
      .run(actor, now, now, ctx.organizationId, campaignId);
    if (!r.changes) throw new TenantDomainError(409, 'CAMPAIGN_NOT_DRAFT', 'Only DRAFT campaigns can be approved.');
    await auditCommAction(ctx, { entityId: campaignId, action: 'COMM_CAMPAIGN_APPROVED' });
    return db.prepare(`SELECT * FROM comm_campaigns WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, campaignId);
  },

  async cancelCampaign(ctx: ScopeContext, campaignId: string) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `UPDATE comm_campaigns SET status = 'CANCELLED', cancelled_at = now(), updated_at = now()
           WHERE organization_id = $1 AND id = $2 AND status IN ('DRAFT', 'APPROVED')
           RETURNING *`,
          [ctx.organizationId, campaignId]
        );
        if (!res.rows[0]) throw new TenantDomainError(409, 'CAMPAIGN_CANNOT_CANCEL', 'Campaign cannot be cancelled in its current state.');
        await db.query(
          `UPDATE comm_messages SET delivery_status = 'CANCELLED', updated_at = now()
           WHERE organization_id = $1 AND campaign_id = $2 AND delivery_status = 'DRAFT'`,
          [ctx.organizationId, campaignId]
        );
        await auditCommAction(ctx, { entityId: campaignId, action: 'COMM_CAMPAIGN_CANCELLED' }, db);
        return res.rows[0];
      });
    }
    const db = getDb();
    const r = db
      .prepare(`UPDATE comm_campaigns SET status = 'CANCELLED', cancelled_at = ?, updated_at = ? WHERE organization_id = ? AND id = ? AND status IN ('DRAFT', 'APPROVED')`)
      .run(now, now, ctx.organizationId, campaignId);
    if (!r.changes) throw new TenantDomainError(409, 'CAMPAIGN_CANNOT_CANCEL', 'Campaign cannot be cancelled in its current state.');
    db.prepare(`UPDATE comm_messages SET delivery_status = 'CANCELLED', updated_at = ? WHERE organization_id = ? AND campaign_id = ? AND delivery_status = 'DRAFT'`).run(now, ctx.organizationId, campaignId);
    await auditCommAction(ctx, { entityId: campaignId, action: 'COMM_CAMPAIGN_CANCELLED' });
    return db.prepare(`SELECT * FROM comm_campaigns WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, campaignId);
  },

  async executeCampaign(ctx: ScopeContext, campaignId: string, options: { confirmed: boolean; fetchImpl?: typeof fetch }) {
    assertStaffContext(ctx);
    if (!options.confirmed) {
      throw new TenantDomainError(400, 'CONFIRMATION_REQUIRED', 'Explicit confirmation is required before executing a campaign.');
    }

    const detail = await this.getCampaignDetail(ctx, campaignId);
    const campaign = detail.campaign;
    if (campaign.status === 'COMPLETED') {
      return { campaign, idempotentReplay: true, sentCount: campaign.sent_count, failedCount: campaign.failed_count, blockedCount: campaign.blocked_consent_count };
    }
    if (campaign.status !== 'APPROVED') {
      throw new TenantDomainError(409, 'CAMPAIGN_NOT_APPROVED', 'Campaign must be explicitly APPROVED before execution.');
    }

    const channels = await this.listChannels(ctx);
    const channel = channels.find(c => c.channelType === campaign.channel_type) || {
      channelType: campaign.channel_type as CommChannelType,
      isEnabled: false,
      senderIdentifier: null,
      businessAccountId: null,
    };

    const templates = await this.listTemplates(ctx);
    const template = campaign.template_id ? templates.find((t: any) => t.id === campaign.template_id) : null;

    let sentCount = 0;
    let failedCount = 0;
    let blockedCount = 0;
    const now = new Date().toISOString();

    for (const msg of detail.messages) {
      if (msg.delivery_status !== 'DRAFT') {
        if (msg.delivery_status === 'BLOCKED_CONSENT') blockedCount++;
        continue;
      }

      // Re-verify live consent right before dispatch (prevents sending if customer opted out after draft creation!)
      let currentConsent = 'UNSPECIFIED';
      if (isPostgresEnabled()) {
        currentConsent = await runScopedRead(ctx, async db => {
          const r = await db.query<any>(
            `SELECT consent_status FROM customer_comm_consents WHERE organization_id = $1 AND customer_id = $2 AND channel_type = $3`,
            [ctx.organizationId, msg.customer_id, campaign.channel_type]
          );
          return r.rows[0]?.consent_status || 'UNSPECIFIED';
        });
      } else {
        const r = getDb()
          .prepare(`SELECT consent_status FROM customer_comm_consents WHERE organization_id = ? AND customer_id = ? AND channel_type = ?`)
          .get(ctx.organizationId, msg.customer_id, campaign.channel_type) as any;
        currentConsent = r?.consent_status || 'UNSPECIFIED';
      }

      if (currentConsent !== 'OPTED_IN' || !msg.recipient_address) {
        blockedCount++;
        await this._updateMessageDispatchStatus(ctx, msg.id, 'BLOCKED_CONSENT', null, 'Blocked at send time: active opt-in consent missing or customer opted out.');
        continue;
      }

      const universalChannel: UniversalCommChannel =
        campaign.channel_type === 'EMAIL_SMTP'
          ? 'EMAIL'
          : campaign.channel_type === 'SMS_DLT'
            ? 'SMS'
            : campaign.channel_type === 'TELEGRAM_BOT'
              ? 'TELEGRAM'
              : 'WHATSAPP';

      const enq = await universalCommEngine.enqueueMessage(ctx, {
        customerId: msg.customer_id,
        campaignId,
        channel: universalChannel,
        messageCategory: 'CAMPAIGN',
        recipientAddress: msg.recipient_address,
        templateId: template?.provider_template_name || null,
        subject: msg.subject_text,
        bodyText: msg.personalized_body,
        payload: {
          campaignId,
          legacyCommMessageId: msg.id,
          languageCode: template?.language_code || 'en',
        },
        idempotencyKey: `legacy_cmp:${campaignId}:${msg.id}`,
      });

      if (enq.suppressed) {
        blockedCount++;
        await this._updateMessageDispatchStatus(
          ctx,
          msg.id,
          'BLOCKED_CONSENT',
          null,
          enq.message.errorMessage || 'Blocked by communication policy or opt-out.'
        );
        continue;
      }

      const dispatchRes = await universalCommEngine.dispatchClaimedMessage(enq.message, {
        fetchImpl: options.fetchImpl,
      });

      if (dispatchRes.finalStatus === 'SENT') {
        sentCount++;
        await this._updateMessageDispatchStatus(ctx, msg.id, 'SENT', dispatchRes.providerMessageId, null);
      } else {
        failedCount++;
        await this._updateMessageDispatchStatus(
          ctx,
          msg.id,
          'FAILED',
          null,
          enq.message.errorMessage || 'Provider rejected or failed campaign dispatch'
        );
      }
    }

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `UPDATE comm_campaigns
           SET status = 'COMPLETED', sent_count = $3, failed_count = $4, blocked_consent_count = $5, executed_at = now(), updated_at = now()
           WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, campaignId, sentCount, failedCount, blockedCount]
        );
        await auditCommAction(ctx, { entityId: campaignId, action: 'COMM_CAMPAIGN_EXECUTED', newValues: { sentCount, failedCount, blockedCount } }, db);
      });
    } else {
      getDb()
        .prepare(
          `UPDATE comm_campaigns
           SET status = 'COMPLETED', sent_count = ?, failed_count = ?, blocked_consent_count = ?, executed_at = ?, updated_at = ?
           WHERE organization_id = ? AND id = ?`
        )
        .run(sentCount, failedCount, blockedCount, now, now, ctx.organizationId, campaignId);
      await auditCommAction(ctx, { entityId: campaignId, action: 'COMM_CAMPAIGN_EXECUTED', newValues: { sentCount, failedCount, blockedCount } });
    }

    const updated = await this.getCampaignDetail(ctx, campaignId);
    return { campaign: updated.campaign, messages: updated.messages, idempotentReplay: false, sentCount, failedCount, blockedCount };
  },

  async _updateMessageDispatchStatus(
    ctx: ScopeContext,
    messageId: string,
    deliveryStatus: string,
    providerMessageId: string | null,
    errorMessage: string | null
  ) {
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `UPDATE comm_messages
           SET delivery_status = $3, provider_message_id = COALESCE($4, provider_message_id),
               error_message = $5, sent_at = CASE WHEN $3 = 'SENT' THEN now() ELSE sent_at END, updated_at = now()
           WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, messageId, deliveryStatus, providerMessageId, errorMessage]
        );
      });
      return;
    }
    getDb()
      .prepare(
        `UPDATE comm_messages
         SET delivery_status = ?, provider_message_id = COALESCE(?, provider_message_id),
             error_message = ?, sent_at = CASE WHEN ? = 'SENT' THEN ? ELSE sent_at END, updated_at = ?
         WHERE organization_id = ? AND id = ?`
      )
      .run(deliveryStatus, providerMessageId, errorMessage, deliveryStatus, now, now, ctx.organizationId, messageId);
  },

  async recordDeliveryOrReplyEvent(
    ctx: ScopeContext,
    input: {
      providerMessageId: string;
      status?: 'DELIVERED' | 'READ' | 'FAILED';
      replyText?: string;
      errorMessage?: string | null;
    }
  ) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const mRes = await db.query<any>(
          `SELECT * FROM comm_messages WHERE organization_id = $1 AND provider_message_id = $2 LIMIT 1`,
          [ctx.organizationId, input.providerMessageId]
        );
        const msg = mRes.rows[0];
        if (!msg) throw new TenantDomainError(404, 'MESSAGE_NOT_FOUND', 'Provider message ID not found in organization.');

        const nextStatus = input.status || msg.delivery_status;
        await db.query(
          `UPDATE comm_messages
           SET delivery_status = $3,
               error_message = COALESCE($4, error_message),
               reply_text = COALESCE($5, reply_text),
               replied_at = CASE WHEN $5 IS NOT NULL THEN now() ELSE replied_at END,
               updated_at = now()
           WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, msg.id, nextStatus, input.errorMessage ?? null, input.replyText?.trim() || null]
        );

        // Refresh campaign delivered/replied/failed counts accurately
        await db.query(
          `UPDATE comm_campaigns c
           SET delivered_count = (SELECT COUNT(*)::int FROM comm_messages m WHERE m.organization_id = c.organization_id AND m.campaign_id = c.id AND m.delivery_status IN ('DELIVERED', 'READ')),
               failed_count = (SELECT COUNT(*)::int FROM comm_messages m WHERE m.organization_id = c.organization_id AND m.campaign_id = c.id AND m.delivery_status = 'FAILED'),
               replied_count = (SELECT COUNT(*)::int FROM comm_messages m WHERE m.organization_id = c.organization_id AND m.campaign_id = c.id AND m.reply_text IS NOT NULL),
               updated_at = now()
           WHERE c.organization_id = $1 AND c.id = $2`,
          [ctx.organizationId, msg.campaign_id]
        );

        // Auto-honor STOP / UNSUBSCRIBE / OPT OUT reply immediately
        let autoOptedOut = false;
        if (input.replyText && /\b(stop|unsubscribe|opt[\s-]*out)\b/i.test(input.replyText)) {
          autoOptedOut = true;
          await db.query(
            `INSERT INTO customer_comm_consents (id, organization_id, customer_id, channel_type, consent_status, consent_source, updated_at, created_at)
             VALUES ($1, $2, $3, $4, 'OPTED_OUT', 'CUSTOMER_STOP_REPLY', now(), now())
             ON CONFLICT (organization_id, customer_id, channel_type) DO UPDATE SET consent_status = 'OPTED_OUT', consent_source = 'CUSTOMER_STOP_REPLY', updated_at = now()`,
            [`cns_${crypto.randomBytes(6).toString('hex')}`, ctx.organizationId, msg.customer_id, msg.channel_type]
          );
        }

        return { updated: true, messageId: msg.id, campaignId: msg.campaign_id, autoOptedOut };
      });
    }

    const db = getDb();
    const msg = db
      .prepare(`SELECT * FROM comm_messages WHERE organization_id = ? AND provider_message_id = ? LIMIT 1`)
      .get(ctx.organizationId, input.providerMessageId) as any;
    if (!msg) throw new TenantDomainError(404, 'MESSAGE_NOT_FOUND', 'Provider message ID not found in organization.');

    const nextStatus = input.status || msg.delivery_status;
    let autoOptedOut = false;
    db.transaction(() => {
      db.prepare(
        `UPDATE comm_messages
         SET delivery_status = ?, error_message = COALESCE(?, error_message),
             reply_text = COALESCE(?, reply_text), replied_at = CASE WHEN ? IS NOT NULL THEN ? ELSE replied_at END, updated_at = ?
         WHERE organization_id = ? AND id = ?`
      ).run(nextStatus, input.errorMessage ?? null, input.replyText?.trim() || null, input.replyText?.trim() || null, now, now, ctx.organizationId, msg.id);

      const delivered = Number((db.prepare(`SELECT COUNT(*) AS c FROM comm_messages WHERE organization_id = ? AND campaign_id = ? AND delivery_status IN ('DELIVERED', 'READ')`).get(ctx.organizationId, msg.campaign_id) as any)?.c || 0);
      const failed = Number((db.prepare(`SELECT COUNT(*) AS c FROM comm_messages WHERE organization_id = ? AND campaign_id = ? AND delivery_status = 'FAILED'`).get(ctx.organizationId, msg.campaign_id) as any)?.c || 0);
      const replied = Number((db.prepare(`SELECT COUNT(*) AS c FROM comm_messages WHERE organization_id = ? AND campaign_id = ? AND reply_text IS NOT NULL`).get(ctx.organizationId, msg.campaign_id) as any)?.c || 0);
      db.prepare(`UPDATE comm_campaigns SET delivered_count = ?, failed_count = ?, replied_count = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
        .run(delivered, failed, replied, now, ctx.organizationId, msg.campaign_id);

      if (input.replyText && /\b(stop|unsubscribe|opt[\s-]*out)\b/i.test(input.replyText)) {
        autoOptedOut = true;
        const ex = db.prepare(`SELECT id FROM customer_comm_consents WHERE organization_id = ? AND customer_id = ? AND channel_type = ?`).get(ctx.organizationId, msg.customer_id, msg.channel_type) as any;
        if (ex) {
          db.prepare(`UPDATE customer_comm_consents SET consent_status = 'OPTED_OUT', consent_source = 'CUSTOMER_STOP_REPLY', updated_at = ? WHERE id = ?`).run(now, ex.id);
        } else {
          db.prepare(`INSERT INTO customer_comm_consents (id, organization_id, customer_id, channel_type, consent_status, consent_source, created_at, updated_at) VALUES (?, ?, ?, ?, 'OPTED_OUT', 'CUSTOMER_STOP_REPLY', ?, ?)`)
            .run(`cns_${crypto.randomBytes(6).toString('hex')}`, ctx.organizationId, msg.customer_id, msg.channel_type, now, now);
        }
      }
    })();

    return { updated: true, messageId: msg.id, campaignId: msg.campaign_id, autoOptedOut };
  },

  async getOverview(ctx: ScopeContext) {
    assertStaffContext(ctx);
    const [channels, recentCampaigns] = await Promise.all([
      this.listChannels(ctx),
      this.listCampaigns(ctx),
    ]);

    if (isPostgresEnabled()) {
      const stats = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT
             (SELECT COUNT(*)::int FROM customer_comm_consents WHERE organization_id = $1 AND consent_status = 'OPTED_IN') AS opted_in_consents,
             (SELECT COUNT(*)::int FROM customer_comm_consents WHERE organization_id = $1 AND consent_status = 'OPTED_OUT') AS opted_out_consents,
             (SELECT COUNT(*)::int FROM comm_templates WHERE organization_id = $1 AND approval_status = 'APPROVED') AS approved_templates,
             (SELECT COUNT(*)::int FROM comm_campaigns WHERE organization_id = $1) AS total_campaigns,
             (SELECT COALESCE(SUM(sent_count), 0)::int FROM comm_campaigns WHERE organization_id = $1) AS total_sent,
             (SELECT COALESCE(SUM(delivered_count), 0)::int FROM comm_campaigns WHERE organization_id = $1) AS total_delivered,
             (SELECT COALESCE(SUM(failed_count), 0)::int FROM comm_campaigns WHERE organization_id = $1) AS total_failed,
             (SELECT COALESCE(SUM(replied_count), 0)::int FROM comm_campaigns WHERE organization_id = $1) AS total_replies`,
          [ctx.organizationId]
        );
        return res.rows[0];
      });
      return { channels, stats, recentCampaigns };
    }

    const db = getDb();
    const q = (sql: string, ...args: unknown[]) => Number((db.prepare(sql).get(...args) as any)?.c || 0);
    return {
      channels,
      recentCampaigns,
      stats: {
        opted_in_consents: q(`SELECT COUNT(*) AS c FROM customer_comm_consents WHERE organization_id = ? AND consent_status = 'OPTED_IN'`, ctx.organizationId),
        opted_out_consents: q(`SELECT COUNT(*) AS c FROM customer_comm_consents WHERE organization_id = ? AND consent_status = 'OPTED_OUT'`, ctx.organizationId),
        approved_templates: q(`SELECT COUNT(*) AS c FROM comm_templates WHERE organization_id = ? AND approval_status = 'APPROVED'`, ctx.organizationId),
        total_campaigns: q(`SELECT COUNT(*) AS c FROM comm_campaigns WHERE organization_id = ?`, ctx.organizationId),
        total_sent: q(`SELECT COALESCE(SUM(sent_count), 0) AS c FROM comm_campaigns WHERE organization_id = ?`, ctx.organizationId),
        total_delivered: q(`SELECT COALESCE(SUM(delivered_count), 0) AS c FROM comm_campaigns WHERE organization_id = ?`, ctx.organizationId),
        total_failed: q(`SELECT COALESCE(SUM(failed_count), 0) AS c FROM comm_campaigns WHERE organization_id = ?`, ctx.organizationId),
        total_replies: q(`SELECT COALESCE(SUM(replied_count), 0) AS c FROM comm_campaigns WHERE organization_id = ?`, ctx.organizationId),
      },
    };
  },
};

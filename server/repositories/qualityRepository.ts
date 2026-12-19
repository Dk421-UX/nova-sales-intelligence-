import crypto from 'crypto';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import {
  DEFAULT_CLEANING_CONFIG,
  OrganizationCleaningConfig,
  assessCustomerRecordQuality,
  cleanRegionalPhone,
  cleanEmailAddress,
  normalizeCustomerName,
} from '../services/quality/dataCleaningEngine.ts';
import {
  ResolutionCustomerNode,
  discoverDuplicateCustomers,
} from '../services/quality/entityResolutionEngine.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { auditRepository } from './auditRepository.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from './types.ts';

function parseJsonSafe<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try { return JSON.parse(val) as T; } catch { return fallback; }
  }
  return fallback;
}

function isUuid(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

async function recordQualityAudit(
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
    const db = getDb();
    db.prepare(
      `INSERT INTO audit_logs (id, entity_type, entity_id, project_id, action, new_values, performed_by, user_role, created_at)
       VALUES (?, 'CONFIG', ?, NULL, ?, ?, ?, ?, ?)`
    ).run(
      `aud_${crypto.randomUUID().slice(0, 12)}`,
      entry.entityId,
      entry.action,
      JSON.stringify(entry.newValues ?? {}),
      'userId' in ctx && ctx.userId ? ctx.userId : 'system',
      'roleKeys' in ctx && ctx.roleKeys?.[0] ? ctx.roleKeys[0] : 'ADMIN',
      new Date().toISOString()
    );
  } catch {
    // Non-blocking audit insert on local SQLite test schema
  }
}

export const qualityRepository = {
  async getCleaningRules(ctx: ScopeContext): Promise<OrganizationCleaningConfig> {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM organization_cleaning_rules WHERE organization_id = $1`,
          [ctx.organizationId]
        );
        const r = res.rows[0];
        if (!r) return { ...DEFAULT_CLEANING_CONFIG };
        const th = parseJsonSafe(r.thresholds, DEFAULT_CLEANING_CONFIG.thresholds);
        return {
          defaultCountryCode: r.default_country_code || 'IN',
          phoneDialCode: r.phone_dial_code || '+91',
          defaultCurrency: r.default_currency || 'INR',
          dateFormat: (r.date_format === 'MDY' || r.date_format === 'YMD' ? r.date_format : 'DMY'),
          thresholds: {
            exact: Number(th.exact ?? 90),
            strongProbable: Number(th.strongProbable ?? 70),
            possible: Number(th.possible ?? 48),
          },
          customRules: parseJsonSafe(r.custom_rules, {}),
        };
      });
    }

    const db = getDb();
    const r = db.prepare(`SELECT * FROM organization_cleaning_rules WHERE organization_id = ?`).get(ctx.organizationId) as any;
    if (!r) return { ...DEFAULT_CLEANING_CONFIG };
    const th = parseJsonSafe(r.thresholds, DEFAULT_CLEANING_CONFIG.thresholds);
    return {
      defaultCountryCode: r.default_country_code || 'IN',
      phoneDialCode: r.phone_dial_code || '+91',
      defaultCurrency: r.default_currency || 'INR',
      dateFormat: (r.date_format === 'MDY' || r.date_format === 'YMD' ? r.date_format : 'DMY'),
      thresholds: {
        exact: Number(th.exact ?? 90),
        strongProbable: Number(th.strongProbable ?? 70),
        possible: Number(th.possible ?? 48),
      },
      customRules: parseJsonSafe(r.custom_rules, {}),
    };
  },

  async updateCleaningRules(
    ctx: ScopeContext,
    patch: Partial<OrganizationCleaningConfig>
  ): Promise<OrganizationCleaningConfig> {
    assertStaffContext(ctx);
    const current = await this.getCleaningRules(ctx);
    const merged: OrganizationCleaningConfig = {
      defaultCountryCode: (patch.defaultCountryCode || current.defaultCountryCode).toUpperCase().slice(0, 4),
      phoneDialCode: (patch.phoneDialCode || current.phoneDialCode).trim().slice(0, 8),
      defaultCurrency: (patch.defaultCurrency || current.defaultCurrency).toUpperCase().slice(0, 6),
      dateFormat: patch.dateFormat === 'MDY' || patch.dateFormat === 'YMD' || patch.dateFormat === 'DMY'
        ? patch.dateFormat
        : current.dateFormat,
      thresholds: {
        exact: Math.max(60, Math.min(100, Number(patch.thresholds?.exact ?? current.thresholds.exact))),
        strongProbable: Math.max(40, Math.min(95, Number(patch.thresholds?.strongProbable ?? current.thresholds.strongProbable))),
        possible: Math.max(25, Math.min(85, Number(patch.thresholds?.possible ?? current.thresholds.possible))),
      },
      customRules: patch.customRules ?? current.customRules ?? {},
    };
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO organization_cleaning_rules (
             organization_id, default_country_code, phone_dial_code, default_currency,
             date_format, thresholds, custom_rules, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::timestamptz, $8::timestamptz)
           ON CONFLICT (organization_id) DO UPDATE SET
             default_country_code = EXCLUDED.default_country_code,
             phone_dial_code = EXCLUDED.phone_dial_code,
             default_currency = EXCLUDED.default_currency,
             date_format = EXCLUDED.date_format,
             thresholds = EXCLUDED.thresholds,
             custom_rules = EXCLUDED.custom_rules,
             updated_at = EXCLUDED.updated_at`,
          [
            ctx.organizationId,
            merged.defaultCountryCode,
            merged.phoneDialCode,
            merged.defaultCurrency,
            merged.dateFormat,
            JSON.stringify(merged.thresholds),
            JSON.stringify(merged.customRules || {}),
            now,
          ]
        );
      });
      return merged;
    }

    const db = getDb();
    db.prepare(
      `INSERT INTO organization_cleaning_rules (
         organization_id, default_country_code, phone_dial_code, default_currency,
         date_format, thresholds, custom_rules, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(organization_id) DO UPDATE SET
         default_country_code = excluded.default_country_code,
         phone_dial_code = excluded.phone_dial_code,
         default_currency = excluded.default_currency,
         date_format = excluded.date_format,
         thresholds = excluded.thresholds,
         custom_rules = excluded.custom_rules,
         updated_at = excluded.updated_at`
    ).run(
      ctx.organizationId,
      merged.defaultCountryCode,
      merged.phoneDialCode,
      merged.defaultCurrency,
      merged.dateFormat,
      JSON.stringify(merged.thresholds),
      JSON.stringify(merged.customRules || {}),
      now,
      now
    );
    return merged;
  },

  async runRecordQualityAssessment(ctx: ScopeContext) {
    assertStaffContext(ctx);
    const rules = await this.getCleaningRules(ctx);
    const now = new Date().toISOString();

    const processNodes = async (
      customers: any[],
      contactsByCustomer: Map<string, any[]>,
      purchasesByCustomer: Map<string, any[]>,
      persist: {
        updateCustomerScore: (id: string, normalizedName: string | null, score: number) => Promise<void>;
        upsertIssue: (issue: {
          id: string;
          entityId: string;
          fieldName: string;
          issueType: string;
          severity: string;
          rawValue: string | null;
          normalizedValue: string | null;
          ruleApplied: string;
          explanation: string;
        }) => Promise<void>;
        upsertCandidate: (c: {
          id: string;
          leftCustomerId: string;
          rightCustomerId: string;
          matchTier: string;
          confidenceScore: number;
          matchingSignals: unknown;
          conflictingSignals: unknown;
          explanation: string;
          recommendedAction: string;
        }) => Promise<string>;
        upsertConflict: (cf: {
          id: string;
          entityId: string;
          relatedEntityId: string;
          candidateId: string;
          fieldName: string;
          leftRawValue: string | null;
          leftNormalizedValue: string | null;
          leftSourceRef: string | null;
          rightRawValue: string | null;
          rightNormalizedValue: string | null;
          rightSourceRef: string | null;
        }) => Promise<void>;
      }
    ) => {
      const nodes: ResolutionCustomerNode[] = [];
      let issuesDetected = 0;

      for (const c of customers) {
        if (c.customer_status === 'MERGED' || c.merged_into_customer_id) continue;
        const contacts = contactsByCustomer.get(c.id) || [];
        const purchases = purchasesByCustomer.get(c.id) || [];

        const quality = assessCustomerRecordQuality(
          {
            id: c.id,
            customer_name: c.customer_name,
            address: c.address,
            city: c.city,
            customer_status: c.customer_status,
            contacts: contacts.map(ct => ({
              id: ct.id,
              contactType: ct.contact_type,
              rawValue: ct.raw_value,
              normalizedValue: ct.normalized_value,
            })),
          },
          rules
        );

        await persist.updateCustomerScore(c.id, quality.normalizedName, quality.qualityScore);

        for (const a of quality.assessments) {
          if (!a.issue) continue;
          issuesDetected++;
          await persist.upsertIssue({
            id: `dqi_${crypto.randomUUID().slice(0, 12)}`,
            entityId: c.id,
            fieldName: a.fieldName,
            issueType: a.issue.issueType,
            severity: a.issue.severity,
            rawValue: a.rawValue,
            normalizedValue: a.normalizedValue,
            ruleApplied: a.ruleApplied,
            explanation: a.issue.explanation,
          });
        }

        const phones: string[] = [];
        const rawPhones: string[] = [];
        const emails: string[] = [];
        const rawEmails: string[] = [];
        for (const ct of contacts) {
          if (ct.contact_type === 'PHONE' || ct.contact_type === 'ALTERNATE_PHONE') {
            rawPhones.push(ct.raw_value);
            const cleaned = ct.normalized_value || cleanRegionalPhone(ct.raw_value, rules).normalizedValue;
            if (cleaned) phones.push(cleaned);
          } else if (ct.contact_type === 'EMAIL' || ct.contact_type === 'ALTERNATE_EMAIL') {
            rawEmails.push(ct.raw_value);
            const cleaned = ct.normalized_value || cleanEmailAddress(ct.raw_value).normalizedValue;
            if (cleaned) emails.push(cleaned);
          }
        }

        const projectRefs = Array.from(
          new Set(
            purchases
              .map(p => (p.project_id || p.project_name_raw || '').trim().toLowerCase())
              .filter(Boolean)
          )
        );
        const purchaseRefs = Array.from(
          new Set(
            purchases
              .map(p => (p.purchase_reference || '').trim().toLowerCase())
              .filter(Boolean)
          )
        );

        nodes.push({
          id: c.id,
          customerName: c.customer_name,
          normalizedName: quality.normalizedName || normalizeCustomerName(c.customer_name).normalizedValue || '',
          externalCustomerCode: c.external_customer_code,
          address: c.address,
          city: c.city,
          state: c.state,
          customerStatus: c.customer_status || 'ACTIVE',
          sourceImportId: c.source_import_id,
          sourceRowIndex: c.source_row_index,
          phones: Array.from(new Set(phones)),
          rawPhones,
          emails: Array.from(new Set(emails)),
          rawEmails,
          projectRefs,
          purchaseRefs,
        });
      }

      const { candidates, conflicts } = discoverDuplicateCustomers(nodes, rules);
      const candidateIdByPair = new Map<string, string>();

      for (const cand of candidates) {
        const persistedId = await persist.upsertCandidate({
          id: `cand_${crypto.randomUUID().slice(0, 12)}`,
          leftCustomerId: cand.leftCustomerId,
          rightCustomerId: cand.rightCustomerId,
          matchTier: cand.matchTier,
          confidenceScore: cand.confidenceScore,
          matchingSignals: cand.matchingSignals,
          conflictingSignals: cand.conflictingSignals,
          explanation: cand.explanation,
          recommendedAction: cand.recommendedAction,
        });
        candidateIdByPair.set(`${cand.leftCustomerId}::${cand.rightCustomerId}`, persistedId);
      }

      for (const cf of conflicts) {
        const pairKey = cf.entityId < cf.relatedEntityId
          ? `${cf.entityId}::${cf.relatedEntityId}`
          : `${cf.relatedEntityId}::${cf.entityId}`;
        const candidateId = candidateIdByPair.get(pairKey);
        if (!candidateId) continue;
        await persist.upsertConflict({
          id: `conf_${crypto.randomUUID().slice(0, 12)}`,
          entityId: cf.entityId,
          relatedEntityId: cf.relatedEntityId,
          candidateId,
          fieldName: cf.fieldName,
          leftRawValue: cf.leftRawValue,
          leftNormalizedValue: cf.leftNormalizedValue,
          leftSourceRef: cf.leftSourceRef,
          rightRawValue: cf.rightRawValue,
          rightNormalizedValue: cf.rightNormalizedValue,
          rightSourceRef: cf.rightSourceRef,
        });
      }

      return {
        assessedCustomers: nodes.length,
        issuesDetected,
        candidatesDetected: candidates.length,
        conflictsDetected: conflicts.length,
        assessedAt: now,
      };
    };

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const [cRes, ctRes, pRes] = await Promise.all([
          db.query<any>(`SELECT * FROM customers WHERE organization_id = $1 AND customer_status <> 'MERGED'`, [ctx.organizationId]),
          db.query<any>(`SELECT * FROM customer_contacts WHERE organization_id = $1`, [ctx.organizationId]),
          db.query<any>(`SELECT * FROM customer_purchases WHERE organization_id = $1`, [ctx.organizationId]),
        ]);
        const contactsMap = new Map<string, any[]>();
        for (const ct of ctRes.rows) {
          const arr = contactsMap.get(ct.customer_id) || [];
          arr.push(ct);
          contactsMap.set(ct.customer_id, arr);
        }
        const purchasesMap = new Map<string, any[]>();
        for (const p of pRes.rows) {
          const arr = purchasesMap.get(p.customer_id) || [];
          arr.push(p);
          purchasesMap.set(p.customer_id, arr);
        }

        const result = await processNodes(cRes.rows, contactsMap, purchasesMap, {
          updateCustomerScore: async (id, normalizedName, score) => {
            await db.query(
              `UPDATE customers SET normalized_name = $3, quality_score = $4, updated_at = $5::timestamptz
               WHERE organization_id = $1 AND id = $2`,
              [ctx.organizationId, id, normalizedName, score, now]
            );
          },
          upsertIssue: async issue => {
            await db.query(
              `INSERT INTO data_quality_issues (
                 id, organization_id, entity_type, entity_id, field_name, issue_type, severity,
                 raw_value, normalized_value, rule_applied, explanation, status, created_at, updated_at
               ) VALUES ($1, $2, 'CUSTOMER', $3, $4, $5, $6, $7, $8, $9, $10, 'OPEN', $11::timestamptz, $11::timestamptz)
               ON CONFLICT (organization_id, entity_type, entity_id, field_name, issue_type) DO UPDATE SET
                 severity = EXCLUDED.severity,
                 raw_value = EXCLUDED.raw_value,
                 normalized_value = EXCLUDED.normalized_value,
                 rule_applied = EXCLUDED.rule_applied,
                 explanation = EXCLUDED.explanation,
                 updated_at = EXCLUDED.updated_at`,
              [
                issue.id, ctx.organizationId, issue.entityId, issue.fieldName, issue.issueType,
                issue.severity, issue.rawValue, issue.normalizedValue, issue.ruleApplied, issue.explanation, now,
              ]
            );
          },
          upsertCandidate: async c => {
            const r = await db.query<{ id: string }>(
              `INSERT INTO entity_match_candidates (
                 id, organization_id, entity_type, left_customer_id, right_customer_id,
                 match_tier, confidence_score, matching_signals, conflicting_signals,
                 explanation, recommended_action, status, created_at, updated_at
               ) VALUES ($1, $2, 'CUSTOMER', $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, 'PENDING_REVIEW', $11::timestamptz, $11::timestamptz)
               ON CONFLICT (organization_id, left_customer_id, right_customer_id) DO UPDATE SET
                 match_tier = EXCLUDED.match_tier,
                 confidence_score = EXCLUDED.confidence_score,
                 matching_signals = EXCLUDED.matching_signals,
                 conflicting_signals = EXCLUDED.conflicting_signals,
                 explanation = EXCLUDED.explanation,
                 recommended_action = EXCLUDED.recommended_action,
                 updated_at = EXCLUDED.updated_at
               RETURNING id`,
              [
                c.id, ctx.organizationId, c.leftCustomerId, c.rightCustomerId, c.matchTier,
                c.confidenceScore, JSON.stringify(c.matchingSignals), JSON.stringify(c.conflictingSignals),
                c.explanation, c.recommendedAction, now,
              ]
            );
            return r.rows[0].id;
          },
          upsertConflict: async cf => {
            await db.query(
              `INSERT INTO field_conflicts (
                 id, organization_id, entity_type, entity_id, related_entity_id, candidate_id,
                 field_name, left_raw_value, left_normalized_value, left_source_ref,
                 right_raw_value, right_normalized_value, right_source_ref, status, created_at, updated_at
               ) VALUES ($1, $2, 'CUSTOMER', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'OPEN', $13::timestamptz, $13::timestamptz)
               ON CONFLICT (organization_id, entity_id, related_entity_id, field_name) DO UPDATE SET
                 candidate_id = EXCLUDED.candidate_id,
                 left_raw_value = EXCLUDED.left_raw_value,
                 left_normalized_value = EXCLUDED.left_normalized_value,
                 right_raw_value = EXCLUDED.right_raw_value,
                 right_normalized_value = EXCLUDED.right_normalized_value,
                 updated_at = EXCLUDED.updated_at`,
              [
                cf.id, ctx.organizationId, cf.entityId, cf.relatedEntityId, cf.candidateId,
                cf.fieldName, cf.leftRawValue, cf.leftNormalizedValue, cf.leftSourceRef,
                cf.rightRawValue, cf.rightNormalizedValue, cf.rightSourceRef, now,
              ]
            );
          },
        });

        await recordQualityAudit(
          ctx,
          { entityId: ctx.organizationId, action: 'QUALITY_ASSESSMENT_RUN', newValues: result },
          db
        );
        return result;
      });
    }

    const db = getDb();
    const customers = db.prepare(`SELECT * FROM customers WHERE organization_id = ? AND customer_status <> 'MERGED'`).all(ctx.organizationId) as any[];
    const contacts = db.prepare(`SELECT * FROM customer_contacts WHERE organization_id = ?`).all(ctx.organizationId) as any[];
    const purchases = db.prepare(`SELECT * FROM customer_purchases WHERE organization_id = ?`).all(ctx.organizationId) as any[];

    const contactsMap = new Map<string, any[]>();
    for (const ct of contacts) {
      const arr = contactsMap.get(ct.customer_id) || [];
      arr.push(ct);
      contactsMap.set(ct.customer_id, arr);
    }
    const purchasesMap = new Map<string, any[]>();
    for (const p of purchases) {
      const arr = purchasesMap.get(p.customer_id) || [];
      arr.push(p);
      purchasesMap.set(p.customer_id, arr);
    }

    const result = await processNodes(customers, contactsMap, purchasesMap, {
      updateCustomerScore: async (id, normalizedName, score) => {
        db.prepare(`UPDATE customers SET normalized_name = ?, quality_score = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
          .run(normalizedName, score, now, ctx.organizationId, id);
      },
      upsertIssue: async issue => {
        db.prepare(
          `INSERT INTO data_quality_issues (
             id, organization_id, entity_type, entity_id, field_name, issue_type, severity,
             raw_value, normalized_value, rule_applied, explanation, status, created_at, updated_at
           ) VALUES (?, ?, 'CUSTOMER', ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)
           ON CONFLICT(organization_id, entity_type, entity_id, field_name, issue_type) DO UPDATE SET
             severity = excluded.severity,
             raw_value = excluded.raw_value,
             normalized_value = excluded.normalized_value,
             rule_applied = excluded.rule_applied,
             explanation = excluded.explanation,
             updated_at = excluded.updated_at`
        ).run(
          issue.id, ctx.organizationId, issue.entityId, issue.fieldName, issue.issueType,
          issue.severity, issue.rawValue, issue.normalizedValue, issue.ruleApplied, issue.explanation, now, now
        );
      },
      upsertCandidate: async c => {
        db.prepare(
          `INSERT INTO entity_match_candidates (
             id, organization_id, entity_type, left_customer_id, right_customer_id,
             match_tier, confidence_score, matching_signals, conflicting_signals,
             explanation, recommended_action, status, created_at, updated_at
           ) VALUES (?, ?, 'CUSTOMER', ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_REVIEW', ?, ?)
           ON CONFLICT(organization_id, left_customer_id, right_customer_id) DO UPDATE SET
             match_tier = excluded.match_tier,
             confidence_score = excluded.confidence_score,
             matching_signals = excluded.matching_signals,
             conflicting_signals = excluded.conflicting_signals,
             explanation = excluded.explanation,
             recommended_action = excluded.recommended_action,
             updated_at = excluded.updated_at`
        ).run(
          c.id, ctx.organizationId, c.leftCustomerId, c.rightCustomerId, c.matchTier,
          c.confidenceScore, JSON.stringify(c.matchingSignals), JSON.stringify(c.conflictingSignals),
          c.explanation, c.recommendedAction, now, now
        );
        const row = db
          .prepare(`SELECT id FROM entity_match_candidates WHERE organization_id = ? AND left_customer_id = ? AND right_customer_id = ?`)
          .get(ctx.organizationId, c.leftCustomerId, c.rightCustomerId) as { id: string };
        return row.id;
      },
      upsertConflict: async cf => {
        db.prepare(
          `INSERT INTO field_conflicts (
             id, organization_id, entity_type, entity_id, related_entity_id, candidate_id,
             field_name, left_raw_value, left_normalized_value, left_source_ref,
             right_raw_value, right_normalized_value, right_source_ref, status, created_at, updated_at
           ) VALUES (?, ?, 'CUSTOMER', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)
           ON CONFLICT(organization_id, entity_id, related_entity_id, field_name) DO UPDATE SET
             candidate_id = excluded.candidate_id,
             left_raw_value = excluded.left_raw_value,
             left_normalized_value = excluded.left_normalized_value,
             right_raw_value = excluded.right_raw_value,
             right_normalized_value = excluded.right_normalized_value,
             updated_at = excluded.updated_at`
        ).run(
          cf.id, ctx.organizationId, cf.entityId, cf.relatedEntityId, cf.candidateId,
          cf.fieldName, cf.leftRawValue, cf.leftNormalizedValue, cf.leftSourceRef,
          cf.rightRawValue, cf.rightNormalizedValue, cf.rightSourceRef, now, now
        );
      },
    });

    await recordQualityAudit(ctx, {
      entityId: ctx.organizationId,
      action: 'QUALITY_ASSESSMENT_RUN',
      newValues: result,
    });
    return result;
  },

  async getQualityOverview(ctx: ScopeContext) {
    assertStaffContext(ctx);
    const rules = await this.getCleaningRules(ctx);

    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const [custStats, candStats, conflictStats, issueStats, mergeStats] = await Promise.all([
          db.query<any>(
            `SELECT
               COUNT(*) FILTER (WHERE customer_status <> 'MERGED')::int AS active_customers,
               COALESCE(ROUND(AVG(quality_score) FILTER (WHERE customer_status <> 'MERGED')), 100)::int AS average_quality_score
             FROM customers WHERE organization_id = $1`,
            [ctx.organizationId]
          ),
          db.query<any>(
            `SELECT
               COUNT(*) FILTER (WHERE status IN ('DETECTED', 'PENDING_REVIEW', 'DEFERRED'))::int AS potential_duplicates,
               COUNT(*) FILTER (WHERE status = 'APPROVED')::int AS approved_duplicates,
               COUNT(*) FILTER (WHERE status = 'MERGED')::int AS merged_duplicates,
               COUNT(*) FILTER (WHERE status = 'REJECTED')::int AS rejected_duplicates
             FROM entity_match_candidates WHERE organization_id = $1`,
            [ctx.organizationId]
          ),
          db.query<any>(
            `SELECT
               COUNT(*) FILTER (WHERE status = 'OPEN')::int AS open_conflicts,
               COUNT(*) FILTER (WHERE status <> 'OPEN')::int AS resolved_conflicts
             FROM field_conflicts WHERE organization_id = $1`,
            [ctx.organizationId]
          ),
          db.query<any>(
            `SELECT
               COUNT(*) FILTER (WHERE status = 'OPEN')::int AS open_issues,
               COUNT(*) FILTER (WHERE status = 'OPEN' AND severity = 'HIGH')::int AS high_severity_issues,
               COUNT(*) FILTER (WHERE status = 'RESOLVED')::int AS resolved_issues
             FROM data_quality_issues WHERE organization_id = $1`,
            [ctx.organizationId]
          ),
          db.query<any>(
            `SELECT
               COUNT(*) FILTER (WHERE status = 'COMPLETED')::int AS completed_merges,
               COUNT(*) FILTER (WHERE status = 'REMEDIATED')::int AS remediated_merges
             FROM entity_merge_history WHERE organization_id = $1`,
            [ctx.organizationId]
          ),
        ]);

        const c = custStats.rows[0] || {};
        const d = candStats.rows[0] || {};
        const cf = conflictStats.rows[0] || {};
        const i = issueStats.rows[0] || {};
        const m = mergeStats.rows[0] || {};

        return {
          totalRecordsAssessed: c.active_customers || 0,
          averageQualityScore: c.average_quality_score ?? 100,
          potentialDuplicates: d.potential_duplicates || 0,
          confirmedDuplicates: (d.approved_duplicates || 0) + (d.merged_duplicates || 0),
          mergedDuplicates: m.completed_merges || 0,
          remediatedMerges: m.remediated_merges || 0,
          conflictingInformation: cf.open_conflicts || 0,
          resolvedConflicts: cf.resolved_conflicts || 0,
          invalidOrSuspiciousRecords: i.open_issues || 0,
          highSeverityIssues: i.high_severity_issues || 0,
          pendingReviews: (d.potential_duplicates || 0) + (cf.open_conflicts || 0) + (i.open_issues || 0),
          cleaningRules: rules,
        };
      });
    }

    const db = getDb();
    const c = db.prepare(`SELECT COUNT(*) AS active_customers, COALESCE(ROUND(AVG(quality_score)), 100) AS avg_score FROM customers WHERE organization_id = ? AND customer_status <> 'MERGED'`).get(ctx.organizationId) as any;
    const potDup = (db.prepare(`SELECT COUNT(*) AS cnt FROM entity_match_candidates WHERE organization_id = ? AND status IN ('DETECTED', 'PENDING_REVIEW', 'DEFERRED')`).get(ctx.organizationId) as any)?.cnt || 0;
    const appDup = (db.prepare(`SELECT COUNT(*) AS cnt FROM entity_match_candidates WHERE organization_id = ? AND status IN ('APPROVED', 'MERGED')`).get(ctx.organizationId) as any)?.cnt || 0;
    const openConf = (db.prepare(`SELECT COUNT(*) AS cnt FROM field_conflicts WHERE organization_id = ? AND status = 'OPEN'`).get(ctx.organizationId) as any)?.cnt || 0;
    const resConf = (db.prepare(`SELECT COUNT(*) AS cnt FROM field_conflicts WHERE organization_id = ? AND status <> 'OPEN'`).get(ctx.organizationId) as any)?.cnt || 0;
    const openIss = (db.prepare(`SELECT COUNT(*) AS cnt FROM data_quality_issues WHERE organization_id = ? AND status = 'OPEN'`).get(ctx.organizationId) as any)?.cnt || 0;
    const highIss = (db.prepare(`SELECT COUNT(*) AS cnt FROM data_quality_issues WHERE organization_id = ? AND status = 'OPEN' AND severity = 'HIGH'`).get(ctx.organizationId) as any)?.cnt || 0;
    const compMerges = (db.prepare(`SELECT COUNT(*) AS cnt FROM entity_merge_history WHERE organization_id = ? AND status = 'COMPLETED'`).get(ctx.organizationId) as any)?.cnt || 0;
    const remMerges = (db.prepare(`SELECT COUNT(*) AS cnt FROM entity_merge_history WHERE organization_id = ? AND status = 'REMEDIATED'`).get(ctx.organizationId) as any)?.cnt || 0;

    return {
      totalRecordsAssessed: c?.active_customers || 0,
      averageQualityScore: Math.round(c?.avg_score ?? 100),
      potentialDuplicates: potDup,
      confirmedDuplicates: appDup,
      mergedDuplicates: compMerges,
      remediatedMerges: remMerges,
      conflictingInformation: openConf,
      resolvedConflicts: resConf,
      invalidOrSuspiciousRecords: openIss,
      highSeverityIssues: highIss,
      pendingReviews: potDup + openConf + openIss,
      cleaningRules: rules,
    };
  },

  async listQualityIssues(ctx: ScopeContext, filters: { status?: string; severity?: string; limit?: number } = {}) {
    assertStaffContext(ctx);
    const limit = Math.max(1, Math.min(200, filters.limit || 100));
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const clauses = ['i.organization_id = $1'];
        const params: unknown[] = [ctx.organizationId];
        if (filters.status) {
          params.push(filters.status);
          clauses.push(`i.status = $${params.length}`);
        }
        if (filters.severity) {
          params.push(filters.severity);
          clauses.push(`i.severity = $${params.length}`);
        }
        params.push(limit);
        const res = await db.query<any>(
          `SELECT i.*, c.customer_name
           FROM data_quality_issues i
           LEFT JOIN customers c ON c.organization_id = i.organization_id AND c.id = i.entity_id
           WHERE ${clauses.join(' AND ')}
           ORDER BY CASE i.severity WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END, i.created_at DESC
           LIMIT $${params.length}`,
          params
        );
        return res.rows;
      });
    }

    const db = getDb();
    const clauses = ['i.organization_id = ?'];
    const params: unknown[] = [ctx.organizationId];
    if (filters.status) { clauses.push('i.status = ?'); params.push(filters.status); }
    if (filters.severity) { clauses.push('i.severity = ?'); params.push(filters.severity); }
    params.push(limit);
    return db
      .prepare(
        `SELECT i.*, c.customer_name
         FROM data_quality_issues i
         LEFT JOIN customers c ON c.organization_id = i.organization_id AND c.id = i.entity_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY CASE i.severity WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END, i.created_at DESC
         LIMIT ?`
      )
      .all(...params);
  },

  async updateQualityIssueStatus(ctx: ScopeContext, issueId: string, status: 'OPEN' | 'RESOLVED' | 'DISMISSED') {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const resolvedBy = isUuid(ctx.userId) ? ctx.userId : null;
    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `UPDATE data_quality_issues
           SET status = $3, resolved_by = $4, resolved_at = CASE WHEN $3 = 'OPEN' THEN NULL ELSE $5::timestamptz END, updated_at = $5::timestamptz
           WHERE organization_id = $1 AND id = $2
           RETURNING *`,
          [ctx.organizationId, issueId, status, resolvedBy, now]
        );
        if (!res.rows[0]) throw new TenantDomainError(404, 'ISSUE_NOT_FOUND', 'Quality issue not found.');
        return res.rows[0];
      });
    }

    const db = getDb();
    const res = db
      .prepare(`UPDATE data_quality_issues SET status = ?, resolved_by = ?, resolved_at = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
      .run(status, ctx.userId || null, status === 'OPEN' ? null : now, now, ctx.organizationId, issueId);
    if (!res.changes) throw new TenantDomainError(404, 'ISSUE_NOT_FOUND', 'Quality issue not found.');
    return db.prepare(`SELECT * FROM data_quality_issues WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, issueId);
  },

  async listMatchCandidates(ctx: ScopeContext, filters: { status?: string; limit?: number } = {}) {
    assertStaffContext(ctx);
    const limit = Math.max(1, Math.min(100, filters.limit || 50));

    const hydrate = async (
      rows: any[],
      fetchProfile: (customerId: string) => Promise<any>
    ) => {
      const out = [];
      for (const r of rows) {
        const [leftCustomer, rightCustomer] = await Promise.all([
          fetchProfile(r.left_customer_id),
          fetchProfile(r.right_customer_id),
        ]);
        out.push({
          ...r,
          matching_signals: parseJsonSafe(r.matching_signals, []),
          conflicting_signals: parseJsonSafe(r.conflicting_signals, []),
          leftCustomer,
          rightCustomer,
        });
      }
      return out;
    };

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
          `SELECT * FROM entity_match_candidates
           WHERE ${clauses.join(' AND ')}
           ORDER BY confidence_score DESC, created_at DESC
           LIMIT $${params.length}`,
          params
        );
        return hydrate(res.rows, async cid => {
          const [cRes, ctRes, pRes] = await Promise.all([
            db.query<any>(`SELECT * FROM customers WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, cid]),
            db.query<any>(`SELECT * FROM customer_contacts WHERE organization_id = $1 AND customer_id = $2`, [ctx.organizationId, cid]),
            db.query<any>(`SELECT id, purchase_reference, project_name_raw, property_number_raw, purchase_date, amount, currency FROM customer_purchases WHERE organization_id = $1 AND customer_id = $2`, [ctx.organizationId, cid]),
          ]);
          if (!cRes.rows[0]) return null;
          return { ...cRes.rows[0], contacts: ctRes.rows, purchases: pRes.rows };
        });
      });
    }

    const db = getDb();
    const clauses = ['organization_id = ?'];
    const params: unknown[] = [ctx.organizationId];
    if (filters.status) { clauses.push('status = ?'); params.push(filters.status); }
    params.push(limit);
    const rows = db
      .prepare(`SELECT * FROM entity_match_candidates WHERE ${clauses.join(' AND ')} ORDER BY confidence_score DESC, created_at DESC LIMIT ?`)
      .all(...params) as any[];

    return hydrate(rows, async cid => {
      const c = db.prepare(`SELECT * FROM customers WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, cid) as any;
      if (!c) return null;
      const contacts = db.prepare(`SELECT * FROM customer_contacts WHERE organization_id = ? AND customer_id = ?`).all(ctx.organizationId, cid);
      const purchases = db.prepare(`SELECT id, purchase_reference, project_name_raw, property_number_raw, purchase_date, amount, currency FROM customer_purchases WHERE organization_id = ? AND customer_id = ?`).all(ctx.organizationId, cid);
      return { ...c, contacts, purchases };
    });
  },

  async updateCandidateDecision(
    ctx: ScopeContext,
    candidateId: string,
    decision: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'DEFERRED' | 'CLOSED',
    reviewNotes?: string
  ) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const reviewedBy = isUuid(ctx.userId) ? ctx.userId : null;

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `UPDATE entity_match_candidates
           SET status = $3, reviewed_by = $4, reviewed_at = $5::timestamptz, review_notes = COALESCE($6, review_notes), updated_at = $5::timestamptz
           WHERE organization_id = $1 AND id = $2
           RETURNING *`,
          [ctx.organizationId, candidateId, decision, reviewedBy, now, reviewNotes ?? null]
        );
        if (!res.rows[0]) throw new TenantDomainError(404, 'CANDIDATE_NOT_FOUND', 'Duplicate candidate not found.');
        await recordQualityAudit(
          ctx,
          { entityId: candidateId, action: `CANDIDATE_${decision}`, newValues: { decision, reviewNotes } },
          db
        );
        return res.rows[0];
      });
    }

    const db = getDb();
    const res = db
      .prepare(`UPDATE entity_match_candidates SET status = ?, reviewed_by = ?, reviewed_at = ?, review_notes = COALESCE(?, review_notes), updated_at = ? WHERE organization_id = ? AND id = ?`)
      .run(decision, ctx.userId || null, now, reviewNotes ?? null, now, ctx.organizationId, candidateId);
    if (!res.changes) throw new TenantDomainError(404, 'CANDIDATE_NOT_FOUND', 'Duplicate candidate not found.');
    await recordQualityAudit(ctx, {
      entityId: candidateId,
      action: `CANDIDATE_${decision}`,
      newValues: { decision, reviewNotes },
    });
    return db.prepare(`SELECT * FROM entity_match_candidates WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, candidateId);
  },

  async listFieldConflicts(ctx: ScopeContext, filters: { status?: string; limit?: number } = {}) {
    assertStaffContext(ctx);
    const limit = Math.max(1, Math.min(200, filters.limit || 100));
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const clauses = ['fc.organization_id = $1'];
        const params: unknown[] = [ctx.organizationId];
        if (filters.status) {
          params.push(filters.status);
          clauses.push(`fc.status = $${params.length}`);
        }
        params.push(limit);
        const res = await db.query<any>(
          `SELECT fc.*, c1.customer_name AS left_customer_name, c2.customer_name AS right_customer_name
           FROM field_conflicts fc
           LEFT JOIN customers c1 ON c1.organization_id = fc.organization_id AND c1.id = fc.entity_id
           LEFT JOIN customers c2 ON c2.organization_id = fc.organization_id AND c2.id = fc.related_entity_id
           WHERE ${clauses.join(' AND ')}
           ORDER BY fc.created_at DESC
           LIMIT $${params.length}`,
          params
        );
        return res.rows;
      });
    }

    const db = getDb();
    const clauses = ['fc.organization_id = ?'];
    const params: unknown[] = [ctx.organizationId];
    if (filters.status) { clauses.push('fc.status = ?'); params.push(filters.status); }
    params.push(limit);
    return db
      .prepare(
        `SELECT fc.*, c1.customer_name AS left_customer_name, c2.customer_name AS right_customer_name
         FROM field_conflicts fc
         LEFT JOIN customers c1 ON c1.organization_id = fc.organization_id AND c1.id = fc.entity_id
         LEFT JOIN customers c2 ON c2.organization_id = fc.organization_id AND c2.id = fc.related_entity_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY fc.created_at DESC
         LIMIT ?`
      )
      .all(...params);
  },

  async resolveFieldConflict(
    ctx: ScopeContext,
    conflictId: string,
    input: { resolution: 'RESOLVED_LEFT' | 'RESOLVED_RIGHT' | 'RESOLVED_CUSTOM' | 'DISMISSED'; customValue?: string; resolutionNotes?: string }
  ) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const resolvedBy = isUuid(ctx.userId) ? ctx.userId : null;

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const existing = await db.query<any>(
          `SELECT * FROM field_conflicts WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
          [ctx.organizationId, conflictId]
        );
        const cf = existing.rows[0];
        if (!cf) throw new TenantDomainError(404, 'CONFLICT_NOT_FOUND', 'Field conflict not found.');

        const chosenValue =
          input.resolution === 'RESOLVED_LEFT'
            ? cf.left_raw_value
            : input.resolution === 'RESOLVED_RIGHT'
              ? cf.right_raw_value
              : input.resolution === 'RESOLVED_CUSTOM'
                ? (input.customValue || '').trim()
                : null;

        const res = await db.query<any>(
          `UPDATE field_conflicts
           SET status = $3, chosen_value = $4, resolved_by = $5, resolved_at = $6::timestamptz, resolution_notes = $7, updated_at = $6::timestamptz
           WHERE organization_id = $1 AND id = $2
           RETURNING *`,
          [ctx.organizationId, conflictId, input.resolution, chosenValue, resolvedBy, now, input.resolutionNotes || null]
        );
        await recordQualityAudit(
          ctx,
          { entityId: conflictId, action: `CONFLICT_${input.resolution}`, newValues: { chosenValue, resolutionNotes: input.resolutionNotes } },
          db
        );
        return res.rows[0];
      });
    }

    const db = getDb();
    const cf = db.prepare(`SELECT * FROM field_conflicts WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, conflictId) as any;
    if (!cf) throw new TenantDomainError(404, 'CONFLICT_NOT_FOUND', 'Field conflict not found.');
    const chosenValue =
      input.resolution === 'RESOLVED_LEFT'
        ? cf.left_raw_value
        : input.resolution === 'RESOLVED_RIGHT'
          ? cf.right_raw_value
          : input.resolution === 'RESOLVED_CUSTOM'
            ? (input.customValue || '').trim()
            : null;
    db.prepare(
      `UPDATE field_conflicts SET status = ?, chosen_value = ?, resolved_by = ?, resolved_at = ?, resolution_notes = ?, updated_at = ?
       WHERE organization_id = ? AND id = ?`
    ).run(input.resolution, chosenValue, ctx.userId || null, now, input.resolutionNotes || null, now, ctx.organizationId, conflictId);
    await recordQualityAudit(ctx, {
      entityId: conflictId,
      action: `CONFLICT_${input.resolution}`,
      newValues: { chosenValue, resolutionNotes: input.resolutionNotes },
    });
    return db.prepare(`SELECT * FROM field_conflicts WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, conflictId);
  },

  /**
   * Transactional, idempotent, lock-safe customer merge preserving all contacts,
   * purchases, provenance, aliases, and full snapshot for controlled remediation.
   */
  async executeCustomerMerge(
    ctx: ScopeContext,
    input: {
      survivingCustomerId: string;
      mergedCustomerId: string;
      candidateId?: string | null;
      idempotencyKey?: string;
      preferredFields?: { customerName?: string; city?: string; address?: string };
      notes?: string;
    }
  ) {
    assertStaffContext(ctx);
    if (!input.survivingCustomerId || !input.mergedCustomerId || input.survivingCustomerId === input.mergedCustomerId) {
      throw new TenantDomainError(400, 'INVALID_MERGE_REQUEST', 'Surviving and merged customers must be two distinct records.');
    }
    const idempotencyKey =
      input.idempotencyKey?.trim() ||
      `merge:${ctx.organizationId}:${input.survivingCustomerId}:${input.mergedCustomerId}`;
    const mergeId = `mrg_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const mergedBy = isUuid(ctx.userId) ? ctx.userId : null;

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        // Idempotent replay check
        const existingMerge = await db.query<any>(
          `SELECT * FROM entity_merge_history WHERE organization_id = $1 AND idempotency_key = $2`,
          [ctx.organizationId, idempotencyKey]
        );
        if (existingMerge.rows[0]) {
          return { ...existingMerge.rows[0], idempotentReplay: true };
        }

        // Deterministic lock order to prevent deadlocks under concurrent merge attempts
        const [firstId, secondId] =
          input.survivingCustomerId < input.mergedCustomerId
            ? [input.survivingCustomerId, input.mergedCustomerId]
            : [input.mergedCustomerId, input.survivingCustomerId];

        const locked = await db.query<any>(
          `SELECT * FROM customers WHERE organization_id = $1 AND id IN ($2, $3) ORDER BY id ASC FOR UPDATE`,
          [ctx.organizationId, firstId, secondId]
        );
        const surviving = locked.rows.find(r => r.id === input.survivingCustomerId);
        const merged = locked.rows.find(r => r.id === input.mergedCustomerId);

        if (!surviving || !merged) {
          throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'One or both customer records were not found in this workspace.');
        }
        if (surviving.customer_status === 'MERGED' || surviving.merged_into_customer_id) {
          throw new TenantDomainError(409, 'SURVIVING_ALREADY_MERGED', 'The target surviving customer has already been merged into another record.');
        }
        if (merged.customer_status === 'MERGED' || merged.merged_into_customer_id) {
          throw new TenantDomainError(409, 'ALREADY_MERGED', 'This customer record has already been merged.');
        }

        const [contactsRes, purchasesRes, provRes] = await Promise.all([
          db.query<any>(`SELECT id FROM customer_contacts WHERE organization_id = $1 AND customer_id = $2`, [ctx.organizationId, merged.id]),
          db.query<any>(`SELECT id FROM customer_purchases WHERE organization_id = $1 AND customer_id = $2`, [ctx.organizationId, merged.id]),
          db.query<any>(`SELECT id FROM source_provenance WHERE organization_id = $1 AND entity_type = 'CUSTOMER' AND entity_id = $2`, [ctx.organizationId, merged.id]),
        ]);

        const contactIds = contactsRes.rows.map(r => r.id);
        const purchaseIds = purchasesRes.rows.map(r => r.id);
        const provenanceIds = provRes.rows.map(r => r.id);

        const snapshotBefore = {
          survivingBefore: {
            customer_name: surviving.customer_name,
            city: surviving.city,
            address: surviving.address,
          },
          mergedBefore: {
            customer_name: merged.customer_name,
            customer_status: merged.customer_status,
            external_customer_code: merged.external_customer_code,
            city: merged.city,
            address: merged.address,
          },
          reassignedContactIds: contactIds,
          reassignedPurchaseIds: purchaseIds,
          reassignedProvenanceIds: provenanceIds,
        };

        // Reassign child records cleanly to surviving customer
        await db.query(
          `UPDATE customer_contacts SET customer_id = $3, is_primary = false WHERE organization_id = $1 AND customer_id = $2`,
          [ctx.organizationId, merged.id, surviving.id]
        );
        await db.query(
          `UPDATE customer_purchases SET customer_id = $3, updated_at = $4::timestamptz WHERE organization_id = $1 AND customer_id = $2`,
          [ctx.organizationId, merged.id, surviving.id, now]
        );
        await db.query(
          `UPDATE source_provenance SET entity_id = $3 WHERE organization_id = $1 AND entity_type = 'CUSTOMER' AND entity_id = $2`,
          [ctx.organizationId, merged.id, surviving.id]
        );

        // Apply optional preferred surviving fields (never discarding missing fields)
        const nextName = input.preferredFields?.customerName?.trim() || surviving.customer_name;
        const nextCity = input.preferredFields?.city?.trim() || surviving.city || merged.city || null;
        const nextAddress = input.preferredFields?.address?.trim() || surviving.address || merged.address || null;

        await db.query(
          `UPDATE customers SET customer_name = $3, city = $4, address = $5, updated_at = $6::timestamptz
           WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, surviving.id, nextName, nextCity, nextAddress, now]
        );

        await db.query(
          `UPDATE customers SET customer_status = 'MERGED', merged_into_customer_id = $3, updated_at = $4::timestamptz
           WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, merged.id, surviving.id, now]
        );

        const mergeRow = await db.query<any>(
          `INSERT INTO entity_merge_history (
             id, organization_id, surviving_customer_id, merged_customer_id, candidate_id,
             idempotency_key, merge_strategy, snapshot_before,
             reassigned_contacts_count, reassigned_purchases_count, reassigned_provenance_count,
             status, merged_by, merged_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11, 'COMPLETED', $12, $13::timestamptz)
           RETURNING *`,
          [
            mergeId, ctx.organizationId, surviving.id, merged.id, input.candidateId || null,
            idempotencyKey, JSON.stringify({ preferredFields: input.preferredFields || {}, notes: input.notes || null }),
            JSON.stringify(snapshotBefore), contactIds.length, purchaseIds.length, provenanceIds.length,
            mergedBy, now,
          ]
        );

        // Preserve aliases (merged ID, external code, alternate name)
        await db.query(
          `INSERT INTO customer_aliases (id, organization_id, customer_id, alias_type, raw_value, normalized_value, source_merge_id, created_at)
           VALUES ($1, $2, $3, 'MERGED_CUSTOMER_ID', $4, $4, $5, $6::timestamptz)`,
          [`ali_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, surviving.id, merged.id, mergeId, now]
        );
        if (merged.customer_name && merged.customer_name.toLowerCase() !== nextName.toLowerCase()) {
          await db.query(
            `INSERT INTO customer_aliases (id, organization_id, customer_id, alias_type, raw_value, normalized_value, source_merge_id, created_at)
             VALUES ($1, $2, $3, 'ALTERNATE_NAME', $4, $5, $6, $7::timestamptz)`,
            [
              `ali_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, surviving.id,
              merged.customer_name, normalizeCustomerName(merged.customer_name).normalizedValue, mergeId, now,
            ]
          );
        }
        if (merged.external_customer_code) {
          await db.query(
            `INSERT INTO customer_aliases (id, organization_id, customer_id, alias_type, raw_value, normalized_value, source_merge_id, created_at)
             VALUES ($1, $2, $3, 'EXTERNAL_CODE', $4, $5, $6, $7::timestamptz)`,
            [
              `ali_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, surviving.id,
              merged.external_customer_code, merged.external_customer_code.trim().toLowerCase(), mergeId, now,
            ]
          );
        }

        if (input.candidateId) {
          await db.query(
            `UPDATE entity_match_candidates SET status = 'MERGED', reviewed_by = $3, reviewed_at = $4::timestamptz, updated_at = $4::timestamptz
             WHERE organization_id = $1 AND id = $2`,
            [ctx.organizationId, input.candidateId, mergedBy, now]
          );
        }

        await recordQualityAudit(
          ctx,
          {
            entityId: mergeId,
            action: 'CUSTOMERS_MERGED',
            newValues: {
              survivingCustomerId: surviving.id,
              mergedCustomerId: merged.id,
              reassignedContacts: contactIds.length,
              reassignedPurchases: purchaseIds.length,
              reassignedProvenance: provenanceIds.length,
            },
          },
          db
        );

        return { ...mergeRow.rows[0], idempotentReplay: false };
      });
    }

    // SQLite atomic transaction
    const db = getDb();
    const existingMerge = db
      .prepare(`SELECT * FROM entity_merge_history WHERE organization_id = ? AND idempotency_key = ?`)
      .get(ctx.organizationId, idempotencyKey) as any;
    if (existingMerge) {
      return { ...existingMerge, idempotentReplay: true };
    }

    const tx = db.transaction(() => {
      const surviving = db.prepare(`SELECT * FROM customers WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, input.survivingCustomerId) as any;
      const merged = db.prepare(`SELECT * FROM customers WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, input.mergedCustomerId) as any;
      if (!surviving || !merged) {
        throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'One or both customer records were not found in this workspace.');
      }
      if (surviving.customer_status === 'MERGED' || surviving.merged_into_customer_id) {
        throw new TenantDomainError(409, 'SURVIVING_ALREADY_MERGED', 'The target surviving customer has already been merged.');
      }
      if (merged.customer_status === 'MERGED' || merged.merged_into_customer_id) {
        throw new TenantDomainError(409, 'ALREADY_MERGED', 'This customer record has already been merged.');
      }

      const contactIds = (db.prepare(`SELECT id FROM customer_contacts WHERE organization_id = ? AND customer_id = ?`).all(ctx.organizationId, merged.id) as Array<{ id: string }>).map(r => r.id);
      const purchaseIds = (db.prepare(`SELECT id FROM customer_purchases WHERE organization_id = ? AND customer_id = ?`).all(ctx.organizationId, merged.id) as Array<{ id: string }>).map(r => r.id);
      const provenanceIds = (db.prepare(`SELECT id FROM source_provenance WHERE organization_id = ? AND entity_type = 'CUSTOMER' AND entity_id = ?`).all(ctx.organizationId, merged.id) as Array<{ id: string }>).map(r => r.id);

      const snapshotBefore = {
        survivingBefore: { customer_name: surviving.customer_name, city: surviving.city, address: surviving.address },
        mergedBefore: {
          customer_name: merged.customer_name,
          customer_status: merged.customer_status,
          external_customer_code: merged.external_customer_code,
          city: merged.city,
          address: merged.address,
        },
        reassignedContactIds: contactIds,
        reassignedPurchaseIds: purchaseIds,
        reassignedProvenanceIds: provenanceIds,
      };

      db.prepare(`UPDATE customer_contacts SET customer_id = ?, is_primary = 0 WHERE organization_id = ? AND customer_id = ?`).run(surviving.id, ctx.organizationId, merged.id);
      db.prepare(`UPDATE customer_purchases SET customer_id = ?, updated_at = ? WHERE organization_id = ? AND customer_id = ?`).run(surviving.id, now, ctx.organizationId, merged.id);
      db.prepare(`UPDATE source_provenance SET entity_id = ? WHERE organization_id = ? AND entity_type = 'CUSTOMER' AND entity_id = ?`).run(surviving.id, ctx.organizationId, merged.id);

      const nextName = input.preferredFields?.customerName?.trim() || surviving.customer_name;
      const nextCity = input.preferredFields?.city?.trim() || surviving.city || merged.city || null;
      const nextAddress = input.preferredFields?.address?.trim() || surviving.address || merged.address || null;

      db.prepare(`UPDATE customers SET customer_name = ?, city = ?, address = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
        .run(nextName, nextCity, nextAddress, now, ctx.organizationId, surviving.id);
      db.prepare(`UPDATE customers SET customer_status = 'MERGED', merged_into_customer_id = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
        .run(surviving.id, now, ctx.organizationId, merged.id);

      db.prepare(
        `INSERT INTO entity_merge_history (
           id, organization_id, surviving_customer_id, merged_customer_id, candidate_id,
           idempotency_key, merge_strategy, snapshot_before,
           reassigned_contacts_count, reassigned_purchases_count, reassigned_provenance_count,
           status, merged_by, merged_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'COMPLETED', ?, ?)`
      ).run(
        mergeId, ctx.organizationId, surviving.id, merged.id, input.candidateId || null,
        idempotencyKey, JSON.stringify({ preferredFields: input.preferredFields || {}, notes: input.notes || null }),
        JSON.stringify(snapshotBefore), contactIds.length, purchaseIds.length, provenanceIds.length,
        ctx.userId || null, now
      );

      db.prepare(`INSERT INTO customer_aliases (id, organization_id, customer_id, alias_type, raw_value, normalized_value, source_merge_id, created_at) VALUES (?, ?, ?, 'MERGED_CUSTOMER_ID', ?, ?, ?, ?)`)
        .run(`ali_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, surviving.id, merged.id, merged.id, mergeId, now);
      if (merged.customer_name && merged.customer_name.toLowerCase() !== nextName.toLowerCase()) {
        db.prepare(`INSERT INTO customer_aliases (id, organization_id, customer_id, alias_type, raw_value, normalized_value, source_merge_id, created_at) VALUES (?, ?, ?, 'ALTERNATE_NAME', ?, ?, ?, ?)`)
          .run(`ali_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, surviving.id, merged.customer_name, normalizeCustomerName(merged.customer_name).normalizedValue, mergeId, now);
      }
      if (merged.external_customer_code) {
        db.prepare(`INSERT INTO customer_aliases (id, organization_id, customer_id, alias_type, raw_value, normalized_value, source_merge_id, created_at) VALUES (?, ?, ?, 'EXTERNAL_CODE', ?, ?, ?, ?)`)
          .run(`ali_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, surviving.id, merged.external_customer_code, merged.external_customer_code.trim().toLowerCase(), mergeId, now);
      }

      if (input.candidateId) {
        db.prepare(`UPDATE entity_match_candidates SET status = 'MERGED', reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
          .run(ctx.userId || null, now, now, ctx.organizationId, input.candidateId);
      }

      return db.prepare(`SELECT * FROM entity_merge_history WHERE id = ?`).get(mergeId) as any;
    });

    const record = tx();
    await recordQualityAudit(ctx, {
      entityId: mergeId,
      action: 'CUSTOMERS_MERGED',
      newValues: {
        survivingCustomerId: input.survivingCustomerId,
        mergedCustomerId: input.mergedCustomerId,
        reassignedContacts: record.reassigned_contacts_count,
        reassignedPurchases: record.reassigned_purchases_count,
      },
    });
    return { ...record, idempotentReplay: false };
  },

  /**
   * Controlled remediation (undo/restore) of an incorrect merge using snapshot_before.
   */
  async remediateCustomerMerge(ctx: ScopeContext, mergeId: string, notes?: string) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const remediatedBy = isUuid(ctx.userId) ? ctx.userId : null;

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const mRes = await db.query<any>(
          `SELECT * FROM entity_merge_history WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
          [ctx.organizationId, mergeId]
        );
        const m = mRes.rows[0];
        if (!m) throw new TenantDomainError(404, 'MERGE_NOT_FOUND', 'Merge history record not found.');
        if (m.status === 'REMEDIATED') {
          throw new TenantDomainError(409, 'ALREADY_REMEDIATED', 'This merge has already been remediated.');
        }

        const snap = parseJsonSafe<any>(m.snapshot_before, {});
        const mergedStatus = snap?.mergedBefore?.customer_status || 'ACTIVE';
        const contactIds: string[] = Array.isArray(snap.reassignedContactIds) ? snap.reassignedContactIds : [];
        const purchaseIds: string[] = Array.isArray(snap.reassignedPurchaseIds) ? snap.reassignedPurchaseIds : [];
        const provenanceIds: string[] = Array.isArray(snap.reassignedProvenanceIds) ? snap.reassignedProvenanceIds : [];

        // Restore merged customer record
        await db.query(
          `UPDATE customers SET customer_status = $3, merged_into_customer_id = NULL, updated_at = $4::timestamptz
           WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, m.merged_customer_id, mergedStatus, now]
        );

        // Restore surviving customer fields if captured
        if (snap?.survivingBefore?.customer_name) {
          await db.query(
            `UPDATE customers SET customer_name = $3, city = $4, address = $5, updated_at = $6::timestamptz
             WHERE organization_id = $1 AND id = $2`,
            [ctx.organizationId, m.surviving_customer_id, snap.survivingBefore.customer_name, snap.survivingBefore.city ?? null, snap.survivingBefore.address ?? null, now]
          );
        }

        if (contactIds.length > 0) {
          await db.query(
            `UPDATE customer_contacts SET customer_id = $2 WHERE organization_id = $1 AND id = ANY($3::text[])`,
            [ctx.organizationId, m.merged_customer_id, contactIds]
          );
        }
        if (purchaseIds.length > 0) {
          await db.query(
            `UPDATE customer_purchases SET customer_id = $2, updated_at = $4::timestamptz WHERE organization_id = $1 AND id = ANY($3::text[])`,
            [ctx.organizationId, m.merged_customer_id, purchaseIds, now]
          );
        }
        if (provenanceIds.length > 0) {
          await db.query(
            `UPDATE source_provenance SET entity_id = $2 WHERE organization_id = $1 AND id = ANY($3::text[])`,
            [ctx.organizationId, m.merged_customer_id, provenanceIds]
          );
        }

        await db.query(
          `DELETE FROM customer_aliases WHERE organization_id = $1 AND source_merge_id = $2`,
          [ctx.organizationId, mergeId]
        );

        if (m.candidate_id) {
          await db.query(
            `UPDATE entity_match_candidates SET status = 'PENDING_REVIEW', updated_at = $3::timestamptz WHERE organization_id = $1 AND id = $2`,
            [ctx.organizationId, m.candidate_id, now]
          );
        }

        const updated = await db.query<any>(
          `UPDATE entity_merge_history
           SET status = 'REMEDIATED', remediated_by = $3, remediated_at = $4::timestamptz, remediation_notes = $5
           WHERE organization_id = $1 AND id = $2
           RETURNING *`,
          [ctx.organizationId, mergeId, remediatedBy, now, notes || 'Restored via controlled merge remediation']
        );

        await recordQualityAudit(
          ctx,
          { entityId: mergeId, action: 'MERGE_REMEDIATED', newValues: { notes, restoredContacts: contactIds.length, restoredPurchases: purchaseIds.length } },
          db
        );
        return updated.rows[0];
      });
    }

    const db = getDb();
    const tx = db.transaction(() => {
      const m = db.prepare(`SELECT * FROM entity_merge_history WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, mergeId) as any;
      if (!m) throw new TenantDomainError(404, 'MERGE_NOT_FOUND', 'Merge history record not found.');
      if (m.status === 'REMEDIATED') throw new TenantDomainError(409, 'ALREADY_REMEDIATED', 'This merge has already been remediated.');

      const snap = parseJsonSafe<any>(m.snapshot_before, {});
      const mergedStatus = snap?.mergedBefore?.customer_status || 'ACTIVE';
      const contactIds: string[] = Array.isArray(snap.reassignedContactIds) ? snap.reassignedContactIds : [];
      const purchaseIds: string[] = Array.isArray(snap.reassignedPurchaseIds) ? snap.reassignedPurchaseIds : [];
      const provenanceIds: string[] = Array.isArray(snap.reassignedProvenanceIds) ? snap.reassignedProvenanceIds : [];

      db.prepare(`UPDATE customers SET customer_status = ?, merged_into_customer_id = NULL, updated_at = ? WHERE organization_id = ? AND id = ?`)
        .run(mergedStatus, now, ctx.organizationId, m.merged_customer_id);
      if (snap?.survivingBefore?.customer_name) {
        db.prepare(`UPDATE customers SET customer_name = ?, city = ?, address = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
          .run(snap.survivingBefore.customer_name, snap.survivingBefore.city ?? null, snap.survivingBefore.address ?? null, now, ctx.organizationId, m.surviving_customer_id);
      }

      for (const cid of contactIds) {
        db.prepare(`UPDATE customer_contacts SET customer_id = ? WHERE organization_id = ? AND id = ?`).run(m.merged_customer_id, ctx.organizationId, cid);
      }
      for (const pid of purchaseIds) {
        db.prepare(`UPDATE customer_purchases SET customer_id = ?, updated_at = ? WHERE organization_id = ? AND id = ?`).run(m.merged_customer_id, now, ctx.organizationId, pid);
      }
      for (const prid of provenanceIds) {
        db.prepare(`UPDATE source_provenance SET entity_id = ? WHERE organization_id = ? AND id = ?`).run(m.merged_customer_id, ctx.organizationId, prid);
      }

      db.prepare(`DELETE FROM customer_aliases WHERE organization_id = ? AND source_merge_id = ?`).run(ctx.organizationId, mergeId);
      if (m.candidate_id) {
        db.prepare(`UPDATE entity_match_candidates SET status = 'PENDING_REVIEW', updated_at = ? WHERE organization_id = ? AND id = ?`).run(now, ctx.organizationId, m.candidate_id);
      }
      db.prepare(`UPDATE entity_merge_history SET status = 'REMEDIATED', remediated_by = ?, remediated_at = ?, remediation_notes = ? WHERE organization_id = ? AND id = ?`)
        .run(ctx.userId || null, now, notes || 'Restored via controlled merge remediation', ctx.organizationId, mergeId);

      return db.prepare(`SELECT * FROM entity_merge_history WHERE id = ?`).get(mergeId);
    });

    const record = tx();
    await recordQualityAudit(ctx, {
      entityId: mergeId,
      action: 'MERGE_REMEDIATED',
      newValues: { notes },
    });
    return record;
  },

  async listMergeHistory(ctx: ScopeContext, limit = 50) {
    assertStaffContext(ctx);
    const safeLimit = Math.max(1, Math.min(200, limit));
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT mh.*, c1.customer_name AS surviving_customer_name, c2.customer_name AS merged_customer_name
           FROM entity_merge_history mh
           LEFT JOIN customers c1 ON c1.organization_id = mh.organization_id AND c1.id = mh.surviving_customer_id
           LEFT JOIN customers c2 ON c2.organization_id = mh.organization_id AND c2.id = mh.merged_customer_id
           WHERE mh.organization_id = $1
           ORDER BY mh.merged_at DESC
           LIMIT $2`,
          [ctx.organizationId, safeLimit]
        );
        return res.rows;
      });
    }

    const db = getDb();
    return db
      .prepare(
        `SELECT mh.*, c1.customer_name AS surviving_customer_name, c2.customer_name AS merged_customer_name
         FROM entity_merge_history mh
         LEFT JOIN customers c1 ON c1.organization_id = mh.organization_id AND c1.id = mh.surviving_customer_id
         LEFT JOIN customers c2 ON c2.organization_id = mh.organization_id AND c2.id = mh.merged_customer_id
         WHERE mh.organization_id = ?
         ORDER BY mh.merged_at DESC
         LIMIT ?`
      )
      .all(ctx.organizationId, safeLimit);
  },
};

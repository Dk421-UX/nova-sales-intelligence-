import crypto from 'crypto';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import {
  CustomerRetentionSnapshot,
  OrganizationLifecycleConfig,
  SegmentCondition,
  evaluateCustomerLifecycle,
  evaluateSegmentConditions,
  generateRetentionRecommendations,
  getDefaultLifecycleConfig,
} from '../services/retention/lifecycleAndRetentionEngine.ts';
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

function normalizePhoneDigits(raw?: string | null): string {
  if (!raw) return '';
  const digits = raw.replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function computeFollowupDisplayStatus(row: { status: string; due_at: string }): 'PENDING' | 'DUE' | 'OVERDUE' | 'COMPLETED' | 'CANCELLED' {
  if (row.status === 'COMPLETED' || row.status === 'CANCELLED') return row.status;
  const dueMs = Date.parse(row.due_at);
  if (Number.isNaN(dueMs)) return 'PENDING';
  const nowMs = Date.now();
  if (dueMs < nowMs) return 'OVERDUE';
  if (dueMs <= nowMs + 24 * 3600_000) return 'DUE';
  return 'PENDING';
}

async function recordRetentionAudit(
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
        'userId' in ctx && ctx.userId ? ctx.userId : 'system',
        'roleKeys' in ctx && ctx.roleKeys?.[0] ? ctx.roleKeys[0] : 'ADMIN',
        new Date().toISOString()
      );
  } catch {
    // Non-blocking audit insert in local SQLite
  }
}

export const retentionRepository = {
  async getLifecycleConfig(ctx: ScopeContext): Promise<OrganizationLifecycleConfig> {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const [cfgRes, setRes] = await Promise.all([
          db.query<any>(`SELECT * FROM organization_lifecycle_config WHERE organization_id = $1`, [ctx.organizationId]),
          db.query<any>(`SELECT business_category FROM organization_settings WHERE organization_id = $1`, [ctx.organizationId]),
        ]);
        const defaults = getDefaultLifecycleConfig(setRes.rows[0]?.business_category);
        const r = cfgRes.rows[0];
        if (!r) return defaults;
        const stages = parseJsonSafe(r.stages, []);
        return {
          industryAdapter: r.industry_adapter === 'real_estate' ? 'real_estate' : 'universal',
          stages: Array.isArray(stages) && stages.length > 0 ? stages : defaults.stages,
          inactivityDays: Number(r.inactivity_days || defaults.inactivityDays),
          followupCategories: parseJsonSafe(r.followup_categories, defaults.followupCategories),
        };
      });
    }

    const db = getDb();
    const sRow = db.prepare(`SELECT business_category FROM saas_organization_settings WHERE organization_id = ?`).get(ctx.organizationId) as any;
    const defaults = getDefaultLifecycleConfig(sRow?.business_category);
    const r = db.prepare(`SELECT * FROM organization_lifecycle_config WHERE organization_id = ?`).get(ctx.organizationId) as any;
    if (!r) return defaults;
    const stages = parseJsonSafe(r.stages, []);
    return {
      industryAdapter: r.industry_adapter === 'real_estate' ? 'real_estate' : 'universal',
      stages: Array.isArray(stages) && stages.length > 0 ? stages : defaults.stages,
      inactivityDays: Number(r.inactivity_days || defaults.inactivityDays),
      followupCategories: parseJsonSafe(r.followup_categories, defaults.followupCategories),
    };
  },

  async updateLifecycleConfig(ctx: ScopeContext, patch: Partial<OrganizationLifecycleConfig>): Promise<OrganizationLifecycleConfig> {
    assertStaffContext(ctx);
    const current = await this.getLifecycleConfig(ctx);
    const adapter = patch.industryAdapter === 'real_estate' || patch.industryAdapter === 'universal'
      ? patch.industryAdapter
      : current.industryAdapter;
    const defaultsForAdapter = getDefaultLifecycleConfig(adapter === 'real_estate' ? 'real_estate' : 'other');
    const next: OrganizationLifecycleConfig = {
      industryAdapter: adapter,
      stages: Array.isArray(patch.stages) && patch.stages.length > 0
        ? patch.stages
        : (patch.industryAdapter && patch.industryAdapter !== current.industryAdapter ? defaultsForAdapter.stages : current.stages),
      inactivityDays: Math.max(7, Math.min(730, Number(patch.inactivityDays ?? current.inactivityDays))),
      followupCategories: Array.isArray(patch.followupCategories) && patch.followupCategories.length > 0
        ? patch.followupCategories
        : current.followupCategories,
    };
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO organization_lifecycle_config (organization_id, industry_adapter, stages, inactivity_days, followup_categories, created_at, updated_at)
           VALUES ($1, $2, $3::jsonb, $4, $5::jsonb, $6::timestamptz, $6::timestamptz)
           ON CONFLICT (organization_id) DO UPDATE SET
             industry_adapter = EXCLUDED.industry_adapter,
             stages = EXCLUDED.stages,
             inactivity_days = EXCLUDED.inactivity_days,
             followup_categories = EXCLUDED.followup_categories,
             updated_at = EXCLUDED.updated_at`,
          [ctx.organizationId, next.industryAdapter, JSON.stringify(next.stages), next.inactivityDays, JSON.stringify(next.followupCategories), now]
        );
      });
      return next;
    }

    getDb()
      .prepare(
        `INSERT INTO organization_lifecycle_config (organization_id, industry_adapter, stages, inactivity_days, followup_categories, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(organization_id) DO UPDATE SET
           industry_adapter = excluded.industry_adapter,
           stages = excluded.stages,
           inactivity_days = excluded.inactivity_days,
           followup_categories = excluded.followup_categories,
           updated_at = excluded.updated_at`
      )
      .run(ctx.organizationId, next.industryAdapter, JSON.stringify(next.stages), next.inactivityDays, JSON.stringify(next.followupCategories), now, now);
    return next;
  },

  async loadCustomerSnapshots(ctx: ScopeContext): Promise<CustomerRetentionSnapshot[]> {
    assertStaffContext(ctx);
    const buildSnapshots = (
      customers: any[],
      contacts: any[],
      purchases: any[],
      enquiries: any[],
      activities: any[],
      followups: any[]
    ): CustomerRetentionSnapshot[] => {
      const contactsByCust = new Map<string, any[]>();
      const phoneToCustIds = new Map<string, Set<string>>();
      const emailToCustIds = new Map<string, Set<string>>();

      for (const ct of contacts) {
        const arr = contactsByCust.get(ct.customer_id) || [];
        arr.push(ct);
        contactsByCust.set(ct.customer_id, arr);
        if (ct.contact_type?.includes('PHONE')) {
          const d = normalizePhoneDigits(ct.normalized_value || ct.raw_value);
          if (d) {
            const set = phoneToCustIds.get(d) || new Set();
            set.add(ct.customer_id);
            phoneToCustIds.set(d, set);
          }
        } else if (ct.contact_type?.includes('EMAIL')) {
          const em = (ct.normalized_value || ct.raw_value || '').trim().toLowerCase();
          if (em) {
            const set = emailToCustIds.get(em) || new Set();
            set.add(ct.customer_id);
            emailToCustIds.set(em, set);
          }
        }
      }

      const purchasesByCust = new Map<string, any[]>();
      for (const p of purchases) {
        const arr = purchasesByCust.get(p.customer_id) || [];
        arr.push(p);
        purchasesByCust.set(p.customer_id, arr);
      }

      const enquiriesByCust = new Map<string, any[]>();
      for (const e of enquiries) {
        const matchedIds = new Set<string>();
        const pd = normalizePhoneDigits(e.customer_phone);
        if (pd && phoneToCustIds.has(pd)) {
          for (const cid of phoneToCustIds.get(pd)!) matchedIds.add(cid);
        }
        const em = (e.customer_email || '').trim().toLowerCase();
        if (em && emailToCustIds.has(em)) {
          for (const cid of emailToCustIds.get(em)!) matchedIds.add(cid);
        }
        for (const cid of matchedIds) {
          const arr = enquiriesByCust.get(cid) || [];
          arr.push(e);
          enquiriesByCust.set(cid, arr);
        }
      }

      const activitiesByCust = new Map<string, any[]>();
      for (const a of activities) {
        const arr = activitiesByCust.get(a.customer_id) || [];
        arr.push(a);
        activitiesByCust.set(a.customer_id, arr);
      }

      const openFollowupsByCust = new Map<string, number>();
      for (const f of followups) {
        if (f.status === 'PENDING') {
          openFollowupsByCust.set(f.customer_id, (openFollowupsByCust.get(f.customer_id) || 0) + 1);
        }
      }

      return customers
        .filter(c => c.customer_status !== 'MERGED' && !c.merged_into_customer_id)
        .map(c => ({
          id: c.id,
          customerName: c.customer_name,
          city: c.city || null,
          customerStatus: c.customer_status || 'ACTIVE',
          verificationStatus: c.verification_status || 'UNVERIFIED',
          lifecycleStage: c.lifecycle_stage || 'NEW_CUSTOMER',
          createdAt: c.created_at,
          lastInteractionAt: c.last_interaction_at || null,
          contacts: (contactsByCust.get(c.id) || []).map(ct => ({
            id: ct.id,
            contactType: ct.contact_type,
            rawValue: ct.raw_value,
            normalizedValue: ct.normalized_value || null,
            verificationStatus: ct.verification_status || 'UNVERIFIED',
          })),
          purchases: (purchasesByCust.get(c.id) || []).map(p => ({
            id: p.id,
            projectId: p.project_id || null,
            projectName: p.project_name || p.project_name_raw || null,
            propertyId: p.property_id || null,
            propertyNumber: p.property_number || p.property_number_raw || null,
            purchaseDate: p.purchase_date || null,
            amount: p.amount !== null && p.amount !== undefined ? Number(p.amount) : null,
            transactionStatus: p.transaction_status || 'RECORDED',
            createdAt: p.created_at,
          })),
          enquiries: (enquiriesByCust.get(c.id) || []).map(e => ({
            id: e.id,
            projectId: e.project_id || null,
            projectName: e.project_name || null,
            status: e.status || 'NEW',
            message: e.message || null,
            createdAt: e.created_at,
          })),
          activities: (activitiesByCust.get(c.id) || []).map(a => ({
            id: a.id,
            activityType: a.activity_type,
            title: a.title,
            occurredAt: a.occurred_at,
          })),
          openFollowupsCount: openFollowupsByCust.get(c.id) || 0,
        }));
    };

    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const [cRes, ctRes, pRes, eRes, aRes, fRes] = await Promise.all([
          db.query<any>(`SELECT * FROM customers WHERE organization_id = $1 AND COALESCE(customer_status, 'ACTIVE') <> 'MERGED'`, [ctx.organizationId]),
          db.query<any>(`SELECT * FROM customer_contacts WHERE organization_id = $1`, [ctx.organizationId]),
          db.query<any>(
            `SELECT cp.*, p.name AS project_name, pr.property_number
             FROM customer_purchases cp
             LEFT JOIN projects p ON p.organization_id = cp.organization_id AND p.id = cp.project_id
             LEFT JOIN properties pr ON pr.organization_id = cp.organization_id AND pr.id = cp.property_id
             WHERE cp.organization_id = $1`,
            [ctx.organizationId]
          ),
          db.query<any>(
            `SELECT e.*, p.name AS project_name
             FROM enquiries e
             LEFT JOIN projects p ON p.organization_id = e.organization_id AND p.id = e.project_id
             WHERE e.organization_id = $1`,
            [ctx.organizationId]
          ),
          db.query<any>(`SELECT * FROM customer_activities WHERE organization_id = $1 ORDER BY occurred_at DESC`, [ctx.organizationId]),
          db.query<any>(`SELECT * FROM customer_followups WHERE organization_id = $1`, [ctx.organizationId]),
        ]);
        return buildSnapshots(cRes.rows, ctRes.rows, pRes.rows, eRes.rows, aRes.rows, fRes.rows);
      });
    }

    const db = getDb();
    const customers = db.prepare(`SELECT * FROM customers WHERE organization_id = ? AND COALESCE(customer_status, 'ACTIVE') <> 'MERGED'`).all(ctx.organizationId) as any[];
    const contacts = db.prepare(`SELECT * FROM customer_contacts WHERE organization_id = ?`).all(ctx.organizationId) as any[];
    const purchases = db
      .prepare(
        `SELECT cp.*, p.name AS project_name, pr.property_number
         FROM customer_purchases cp
         LEFT JOIN projects p ON p.id = cp.project_id
         LEFT JOIN properties pr ON pr.id = cp.property_id
         WHERE cp.organization_id = ?`
      )
      .all(ctx.organizationId) as any[];
    // Scope enquiries universally via their owning project's organization_id (zero hardcoded pilot UUIDs)
    const enquiries = db
      .prepare(
        `SELECT e.*, p.name AS project_name
         FROM enquiries e
         INNER JOIN projects p ON p.id = e.project_id
         WHERE p.organization_id = ?`
      )
      .all(ctx.organizationId) as any[];
    const activities = db.prepare(`SELECT * FROM customer_activities WHERE organization_id = ? ORDER BY occurred_at DESC`).all(ctx.organizationId) as any[];
    const followups = db.prepare(`SELECT * FROM customer_followups WHERE organization_id = ?`).all(ctx.organizationId) as any[];

    return buildSnapshots(customers, contacts, purchases, enquiries, activities, followups);
  },

  async refreshRetentionIntelligence(ctx: ScopeContext) {
    assertStaffContext(ctx);
    const [config, snapshots] = await Promise.all([
      this.getLifecycleConfig(ctx),
      this.loadCustomerSnapshots(ctx),
    ]);
    const now = new Date().toISOString();
    const actorUuid = isUuid(ctx.userId) ? ctx.userId : null;
    let transitionsRecorded = 0;
    let activitiesSynced = 0;
    let recommendationsGenerated = 0;

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        for (const snap of snapshots) {
          const evalRes = evaluateCustomerLifecycle(snap, config);
          if (evalRes.stage !== snap.lifecycleStage) {
            transitionsRecorded++;
            await db.query(
              `INSERT INTO customer_lifecycle_events (id, organization_id, customer_id, from_stage, to_stage, reason, evidence, source, recorded_by, occurred_at, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'SYSTEM_RULE', $8, $9::timestamptz, $9::timestamptz)`,
              [`lce_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, snap.id, snap.lifecycleStage, evalRes.stage, evalRes.reason, JSON.stringify(evalRes.evidence), actorUuid, now]
            );
          }
          await db.query(
            `UPDATE customers SET lifecycle_stage = $3, last_interaction_at = COALESCE($4::timestamptz, last_interaction_at), updated_at = $5::timestamptz
             WHERE organization_id = $1 AND id = $2`,
            [ctx.organizationId, snap.id, evalRes.stage, evalRes.lastInteractionAt, now]
          );

          // Deduplicated baseline activities from verified purchases & enquiries
          for (const p of snap.purchases) {
            const ins = await db.query(
              `INSERT INTO customer_activities (id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, occurred_at, created_at)
               VALUES ($1, $2, $3, 'PURCHASE', $4, $5::jsonb, 'PURCHASE_LEDGER', $6, $7::timestamptz, $8::timestamptz)
               ON CONFLICT (organization_id, dedupe_key) DO NOTHING`,
              [
                `act_${crypto.randomUUID().slice(0, 12)}`,
                ctx.organizationId,
                snap.id,
                `Purchase recorded${p.projectName ? ` — ${p.projectName}` : ''}`,
                JSON.stringify({ purchaseId: p.id, projectName: p.projectName, propertyNumber: p.propertyNumber, amount: p.amount }),
                `purchase:${p.id}`,
                p.purchaseDate || p.createdAt,
                now,
              ]
            );
            if ((ins.rowCount || 0) > 0) activitiesSynced++;
          }
          for (const e of snap.enquiries) {
            const ins = await db.query(
              `INSERT INTO customer_activities (id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, occurred_at, created_at)
               VALUES ($1, $2, $3, 'ENQUIRY', $4, $5::jsonb, 'ENQUIRY', $6, $7::timestamptz, $8::timestamptz)
               ON CONFLICT (organization_id, dedupe_key) DO NOTHING`,
              [
                `act_${crypto.randomUUID().slice(0, 12)}`,
                ctx.organizationId,
                snap.id,
                `Customer enquiry${e.projectName ? ` — ${e.projectName}` : ''}`,
                JSON.stringify({ enquiryId: e.id, projectName: e.projectName, status: e.status }),
                `enquiry:${e.id}`,
                e.createdAt,
                now,
              ]
            );
            if ((ins.rowCount || 0) > 0) activitiesSynced++;
          }

          const recs = generateRetentionRecommendations({ ...snap, lifecycleStage: evalRes.stage, lastInteractionAt: evalRes.lastInteractionAt }, config);
          for (const rec of recs) {
            recommendationsGenerated++;
            await db.query(
              `INSERT INTO retention_recommendations (
                 id, organization_id, customer_id, recommendation_key, category, title, explanation,
                 supporting_evidence, evidence_strength, suggested_action, relevant_date, status, created_at, updated_at
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11::timestamptz, 'OPEN', $12::timestamptz, $12::timestamptz)
               ON CONFLICT (organization_id, customer_id, recommendation_key) DO UPDATE SET
                 title = EXCLUDED.title,
                 explanation = EXCLUDED.explanation,
                 supporting_evidence = EXCLUDED.supporting_evidence,
                 evidence_strength = EXCLUDED.evidence_strength,
                 suggested_action = EXCLUDED.suggested_action,
                 relevant_date = EXCLUDED.relevant_date,
                 updated_at = EXCLUDED.updated_at`,
              [
                `rec_${crypto.randomUUID().slice(0, 12)}`,
                ctx.organizationId,
                snap.id,
                rec.recommendationKey,
                rec.category,
                rec.title,
                rec.explanation,
                JSON.stringify(rec.supportingEvidence),
                rec.evidenceStrength,
                rec.suggestedAction,
                rec.relevantDate,
                now,
              ]
            );
          }
        }
        await recordRetentionAudit(ctx, { entityId: ctx.organizationId, action: 'RETENTION_REFRESH', newValues: { customersEvaluated: snapshots.length, transitionsRecorded, recommendationsGenerated } }, db);
      });
    } else {
      const db = getDb();
      db.transaction(() => {
        for (const snap of snapshots) {
          const evalRes = evaluateCustomerLifecycle(snap, config);
          if (evalRes.stage !== snap.lifecycleStage) {
            transitionsRecorded++;
            db.prepare(
              `INSERT INTO customer_lifecycle_events (id, organization_id, customer_id, from_stage, to_stage, reason, evidence, source, recorded_by, occurred_at, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'SYSTEM_RULE', ?, ?, ?)`
            ).run(`lce_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, snap.id, snap.lifecycleStage, evalRes.stage, evalRes.reason, JSON.stringify(evalRes.evidence), ctx.userId || null, now, now);
          }
          db.prepare(`UPDATE customers SET lifecycle_stage = ?, last_interaction_at = COALESCE(?, last_interaction_at), updated_at = ? WHERE organization_id = ? AND id = ?`)
            .run(evalRes.stage, evalRes.lastInteractionAt, now, ctx.organizationId, snap.id);

          for (const p of snap.purchases) {
            const r = db.prepare(
              `INSERT OR IGNORE INTO customer_activities (id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, occurred_at, created_at)
               VALUES (?, ?, ?, 'PURCHASE', ?, ?, 'PURCHASE_LEDGER', ?, ?, ?)`
            ).run(
              `act_${crypto.randomUUID().slice(0, 12)}`,
              ctx.organizationId,
              snap.id,
              `Purchase recorded${p.projectName ? ` — ${p.projectName}` : ''}`,
              JSON.stringify({ purchaseId: p.id, projectName: p.projectName, propertyNumber: p.propertyNumber, amount: p.amount }),
              `purchase:${p.id}`,
              p.purchaseDate || p.createdAt,
              now
            );
            if (r.changes > 0) activitiesSynced++;
          }
          for (const e of snap.enquiries) {
            const r = db.prepare(
              `INSERT OR IGNORE INTO customer_activities (id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, occurred_at, created_at)
               VALUES (?, ?, ?, 'ENQUIRY', ?, ?, 'ENQUIRY', ?, ?, ?)`
            ).run(
              `act_${crypto.randomUUID().slice(0, 12)}`,
              ctx.organizationId,
              snap.id,
              `Customer enquiry${e.projectName ? ` — ${e.projectName}` : ''}`,
              JSON.stringify({ enquiryId: e.id, projectName: e.projectName, status: e.status }),
              `enquiry:${e.id}`,
              e.createdAt,
              now
            );
            if (r.changes > 0) activitiesSynced++;
          }

          const recs = generateRetentionRecommendations({ ...snap, lifecycleStage: evalRes.stage, lastInteractionAt: evalRes.lastInteractionAt }, config);
          for (const rec of recs) {
            recommendationsGenerated++;
            db.prepare(
              `INSERT INTO retention_recommendations (
                 id, organization_id, customer_id, recommendation_key, category, title, explanation,
                 supporting_evidence, evidence_strength, suggested_action, relevant_date, status, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)
               ON CONFLICT(organization_id, customer_id, recommendation_key) DO UPDATE SET
                 title = excluded.title,
                 explanation = excluded.explanation,
                 supporting_evidence = excluded.supporting_evidence,
                 evidence_strength = excluded.evidence_strength,
                 suggested_action = excluded.suggested_action,
                 relevant_date = excluded.relevant_date,
                 updated_at = excluded.updated_at`
            ).run(
              `rec_${crypto.randomUUID().slice(0, 12)}`,
              ctx.organizationId,
              snap.id,
              rec.recommendationKey,
              rec.category,
              rec.title,
              rec.explanation,
              JSON.stringify(rec.supportingEvidence),
              rec.evidenceStrength,
              rec.suggestedAction,
              rec.relevantDate,
              now,
              now
            );
          }
        }
      })();
      await recordRetentionAudit(ctx, { entityId: ctx.organizationId, action: 'RETENTION_REFRESH', newValues: { customersEvaluated: snapshots.length, transitionsRecorded, recommendationsGenerated } });
    }

    return {
      customersEvaluated: snapshots.length,
      transitionsRecorded,
      activitiesSynced,
      recommendationsGenerated,
      refreshedAt: now,
    };
  },

  async getRetentionDashboard(ctx: ScopeContext) {
    assertStaffContext(ctx);
    const [config, snapshots, followups, recommendations, segments] = await Promise.all([
      this.getLifecycleConfig(ctx),
      this.loadCustomerSnapshots(ctx),
      this.listFollowups(ctx),
      this.listRecommendations(ctx, { status: 'OPEN' }),
      this.listSegments(ctx),
    ]);

    const stageCounts: Record<string, number> = {};
    let newCustomers = 0;
    let activeCustomers = 0;
    let repeatCustomers = 0;
    let inactiveCustomers = 0;
    let unresolvedEnquiries = 0;

    for (const s of snapshots) {
      const stage = s.lifecycleStage || 'NEW_CUSTOMER';
      stageCounts[stage] = (stageCounts[stage] || 0) + 1;
      if (stage === 'NEW_CUSTOMER' || stage === 'NEW_ENQUIRY') newCustomers++;
      if (stage === 'REPEAT_CUSTOMER' || s.purchases.length >= 2) repeatCustomers++;
      if (stage === 'INACTIVE' || stage === 'REENGAGEMENT_OPPORTUNITY') inactiveCustomers++;
      else activeCustomers++;
      unresolvedEnquiries += s.enquiries.filter(e => e.status === 'NEW' || e.status === 'OPEN').length;
    }

    const pendingFollowups = followups.filter(f => f.displayStatus === 'PENDING' || f.displayStatus === 'DUE').length;
    const overdueFollowups = followups.filter(f => f.displayStatus === 'OVERDUE').length;
    const completedFollowups = followups.filter(f => f.displayStatus === 'COMPLETED').length;
    const customersRequiringFollowup = new Set(recommendations.map(r => r.customer_id)).size;

    return {
      metrics: {
        totalCustomers: snapshots.length,
        newCustomers,
        activeCustomers,
        repeatCustomers,
        inactiveCustomers,
        customersRequiringFollowup,
        pendingFollowups,
        overdueFollowups,
        completedFollowups,
        unresolvedEnquiries,
        savedSegmentsCount: segments.length,
        openRecommendationsCount: recommendations.length,
      },
      lifecycleBreakdown: stageCounts,
      config,
    };
  },

  async updateCustomerLifecycleManual(
    ctx: ScopeContext,
    customerId: string,
    input: { toStage: string; reason: string; evidence?: Record<string, unknown> }
  ) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const actorUuid = isUuid(ctx.userId) ? ctx.userId : null;
    const eventId = `lce_${crypto.randomUUID().slice(0, 12)}`;

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const cur = await db.query<any>(`SELECT id, lifecycle_stage FROM customers WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, customerId]);
        if (!cur.rows[0]) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in this company workspace.');
        const fromStage = cur.rows[0].lifecycle_stage;
        await db.query(
          `UPDATE customers SET lifecycle_stage = $3, last_interaction_at = $4::timestamptz, updated_at = $4::timestamptz WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, customerId, input.toStage, now]
        );
        const ev = await db.query<any>(
          `INSERT INTO customer_lifecycle_events (id, organization_id, customer_id, from_stage, to_stage, reason, evidence, source, recorded_by, occurred_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'MANUAL', $8, $9::timestamptz, $9::timestamptz) RETURNING *`,
          [eventId, ctx.organizationId, customerId, fromStage, input.toStage, input.reason, JSON.stringify(input.evidence || {}), actorUuid, now]
        );
        await recordRetentionAudit(ctx, { entityId: customerId, action: 'LIFECYCLE_UPDATED', newValues: { fromStage, toStage: input.toStage, reason: input.reason } }, db);
        return ev.rows[0];
      });
    }

    const db = getDb();
    const cur = db.prepare(`SELECT id, lifecycle_stage FROM customers WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, customerId) as any;
    if (!cur) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in this company workspace.');
    db.transaction(() => {
      db.prepare(`UPDATE customers SET lifecycle_stage = ?, last_interaction_at = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
        .run(input.toStage, now, now, ctx.organizationId, customerId);
      db.prepare(
        `INSERT INTO customer_lifecycle_events (id, organization_id, customer_id, from_stage, to_stage, reason, evidence, source, recorded_by, occurred_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'MANUAL', ?, ?, ?)`
      ).run(eventId, ctx.organizationId, customerId, cur.lifecycle_stage, input.toStage, input.reason, JSON.stringify(input.evidence || {}), ctx.userId || null, now, now);
    })();
    await recordRetentionAudit(ctx, { entityId: customerId, action: 'LIFECYCLE_UPDATED', newValues: { fromStage: cur.lifecycle_stage, toStage: input.toStage } });
    return db.prepare(`SELECT * FROM customer_lifecycle_events WHERE id = ?`).get(eventId);
  },

  async listActivities(ctx: ScopeContext, filters: { customerId?: string; limit?: number } = {}) {
    assertStaffContext(ctx);
    const limit = Math.max(1, Math.min(200, filters.limit || 80));
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const clauses = ['a.organization_id = $1'];
        const params: unknown[] = [ctx.organizationId];
        if (filters.customerId) {
          params.push(filters.customerId);
          clauses.push(`a.customer_id = $${params.length}`);
        }
        params.push(limit);
        const res = await db.query<any>(
          `SELECT a.*, c.customer_name
           FROM customer_activities a
           LEFT JOIN customers c ON c.organization_id = a.organization_id AND c.id = a.customer_id
           WHERE ${clauses.join(' AND ')}
           ORDER BY a.occurred_at DESC
           LIMIT $${params.length}`,
          params
        );
        return res.rows;
      });
    }

    const db = getDb();
    const clauses = ['a.organization_id = ?'];
    const params: unknown[] = [ctx.organizationId];
    if (filters.customerId) { clauses.push('a.customer_id = ?'); params.push(filters.customerId); }
    params.push(limit);
    return (db
      .prepare(
        `SELECT a.*, c.customer_name
         FROM customer_activities a
         LEFT JOIN customers c ON c.organization_id = a.organization_id AND c.id = a.customer_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY a.occurred_at DESC
         LIMIT ?`
      )
      .all(...params) as any[]).map(r => ({ ...r, details: parseJsonSafe(r.details, {}) }));
  },

  async logActivity(
    ctx: ScopeContext,
    input: {
      customerId: string;
      activityType: string;
      title: string;
      details?: Record<string, unknown>;
      source?: string;
      dedupeKey?: string;
      occurredAt?: string;
    }
  ) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const occurredAt = input.occurredAt || now;
    const actId = `act_${crypto.randomUUID().slice(0, 12)}`;
    const actorUuid = isUuid(ctx.userId) ? ctx.userId : null;

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const cCheck = await db.query(`SELECT 1 FROM customers WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, input.customerId]);
        if (!cCheck.rows[0]) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found.');
        const res = await db.query<any>(
          `INSERT INTO customer_activities (id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10::timestamptz, $11::timestamptz)
           ON CONFLICT (organization_id, dedupe_key) DO UPDATE SET title = EXCLUDED.title
           RETURNING *`,
          [actId, ctx.organizationId, input.customerId, input.activityType, input.title, JSON.stringify(input.details || {}), input.source || 'EMPLOYEE', input.dedupeKey || null, actorUuid, occurredAt, now]
        );
        await db.query(
          `UPDATE customers SET last_interaction_at = GREATEST(COALESCE(last_interaction_at, $3::timestamptz), $3::timestamptz), updated_at = $4::timestamptz WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, input.customerId, occurredAt, now]
        );
        return res.rows[0];
      });
    }

    const db = getDb();
    const cCheck = db.prepare(`SELECT 1 FROM customers WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, input.customerId);
    if (!cCheck) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found.');
    db.prepare(
      `INSERT OR IGNORE INTO customer_activities (id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(actId, ctx.organizationId, input.customerId, input.activityType, input.title, JSON.stringify(input.details || {}), input.source || 'EMPLOYEE', input.dedupeKey || null, ctx.userId || null, occurredAt, now);
    db.prepare(`UPDATE customers SET last_interaction_at = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
      .run(occurredAt, now, ctx.organizationId, input.customerId);
    return db.prepare(`SELECT * FROM customer_activities WHERE organization_id = ? AND (id = ? OR (dedupe_key IS NOT NULL AND dedupe_key = ?)) LIMIT 1`)
      .get(ctx.organizationId, actId, input.dedupeKey || '');
  },

  async previewSegment(ctx: ScopeContext, input: { logicOperator: 'AND' | 'OR'; conditions: SegmentCondition[] }) {
    assertStaffContext(ctx);
    const snapshots = await this.loadCustomerSnapshots(ctx);
    const matched = evaluateSegmentConditions(snapshots, input.logicOperator, input.conditions);
    const matchedIds = new Set(matched.map(m => m.id));

    // Stage 5.3F: Compute explicit consent summary so CRM segments are NEVER conflated with marketing audiences
    let optedIn = 0;
    let optedOut = 0;
    const seenConsentCust = new Set<string>();
    try {
      if (isPostgresEnabled()) {
        await runScopedRead(ctx, async db => {
          const res = await db.query<{ customer_id: string; consent_status: string }>(
            `SELECT customer_id, consent_status FROM customer_comm_consents WHERE organization_id = $1`,
            [ctx.organizationId]
          );
          for (const row of res.rows) {
            if (!matchedIds.has(row.customer_id)) continue;
            if (row.consent_status === 'OPTED_IN' && !seenConsentCust.has(`${row.customer_id}:IN`)) {
              seenConsentCust.add(`${row.customer_id}:IN`);
              optedIn++;
            } else if (row.consent_status === 'OPTED_OUT' && !seenConsentCust.has(`${row.customer_id}:OUT`)) {
              seenConsentCust.add(`${row.customer_id}:OUT`);
              optedOut++;
            }
          }
        });
      } else {
        const rows = getDb()
          .prepare(`SELECT customer_id, consent_status FROM customer_comm_consents WHERE organization_id = ?`)
          .all(ctx.organizationId) as Array<{ customer_id: string; consent_status: string }>;
        for (const row of rows) {
          if (!matchedIds.has(row.customer_id)) continue;
          if (row.consent_status === 'OPTED_IN' && !seenConsentCust.has(`${row.customer_id}:IN`)) {
            seenConsentCust.add(`${row.customer_id}:IN`);
            optedIn++;
          } else if (row.consent_status === 'OPTED_OUT' && !seenConsentCust.has(`${row.customer_id}:OUT`)) {
            seenConsentCust.add(`${row.customer_id}:OUT`);
            optedOut++;
          }
        }
      }
    } catch {
      // Non-blocking if consent table not initialized
    }

    const unspecified = Math.max(0, matched.length - optedIn);
    return {
      totalEvaluated: snapshots.length,
      memberCount: matched.length,
      consentSummary: {
        optedIn,
        optedOut,
        unspecified,
        notice: 'CRM segment membership does not grant marketing permission. Explicit channel-specific consent is enforced at campaign creation and send time.',
      },
      members: matched.slice(0, 100).map(m => ({
        id: m.id,
        customerName: m.customerName,
        city: m.city,
        lifecycleStage: m.lifecycleStage,
        purchaseCount: m.purchases.length,
        enquiryCount: m.enquiries.length,
        contactsCount: m.contacts.length,
        lastInteractionAt: m.lastInteractionAt,
      })),
    };
  },

  async listSegments(ctx: ScopeContext) {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const res = await db.query<any>(`SELECT * FROM customer_segments WHERE organization_id = $1 ORDER BY updated_at DESC`, [ctx.organizationId]);
        return res.rows.map(r => ({ ...r, conditions: parseJsonSafe(r.conditions, []) }));
      });
    }
    return (getDb().prepare(`SELECT * FROM customer_segments WHERE organization_id = ? ORDER BY updated_at DESC`).all(ctx.organizationId) as any[])
      .map(r => ({ ...r, conditions: parseJsonSafe(r.conditions, []) }));
  },

  async createSegment(ctx: ScopeContext, input: { name: string; description?: string; logicOperator: 'AND' | 'OR'; conditions: SegmentCondition[] }) {
    assertStaffContext(ctx);
    const preview = await this.previewSegment(ctx, { logicOperator: input.logicOperator, conditions: input.conditions });
    const id = `seg_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const actorUuid = isUuid(ctx.userId) ? ctx.userId : null;

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `INSERT INTO customer_segments (id, organization_id, name, description, logic_operator, conditions, last_member_count, last_evaluated_at, created_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::timestamptz, $9, $8::timestamptz, $8::timestamptz) RETURNING *`,
          [id, ctx.organizationId, input.name.trim(), input.description?.trim() || null, input.logicOperator, JSON.stringify(input.conditions), preview.memberCount, now, actorUuid]
        );
        await recordRetentionAudit(ctx, { entityId: id, action: 'SEGMENT_CREATED', newValues: { name: input.name, memberCount: preview.memberCount } }, db);
        return { ...res.rows[0], conditions: parseJsonSafe(res.rows[0].conditions, []) };
      });
    }

    const db = getDb();
    db.prepare(
      `INSERT INTO customer_segments (id, organization_id, name, description, logic_operator, conditions, last_member_count, last_evaluated_at, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, ctx.organizationId, input.name.trim(), input.description?.trim() || null, input.logicOperator, JSON.stringify(input.conditions), preview.memberCount, now, ctx.userId || null, now, now);
    await recordRetentionAudit(ctx, { entityId: id, action: 'SEGMENT_CREATED', newValues: { name: input.name, memberCount: preview.memberCount } });
    const row = db.prepare(`SELECT * FROM customer_segments WHERE id = ?`).get(id) as any;
    return { ...row, conditions: parseJsonSafe(row.conditions, []) };
  },

  async updateSegment(ctx: ScopeContext, segmentId: string, patch: { name?: string; description?: string; logicOperator?: 'AND' | 'OR'; conditions?: SegmentCondition[] }) {
    assertStaffContext(ctx);
    const existingList = await this.listSegments(ctx);
    const existing = existingList.find(s => s.id === segmentId);
    if (!existing) throw new TenantDomainError(404, 'SEGMENT_NOT_FOUND', 'Customer segment not found.');

    const nextLogic = patch.logicOperator || existing.logic_operator || 'AND';
    const nextConditions = patch.conditions || existing.conditions || [];
    const preview = await this.previewSegment(ctx, { logicOperator: nextLogic, conditions: nextConditions });
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `UPDATE customer_segments
           SET name = COALESCE($3, name), description = COALESCE($4, description), logic_operator = $5,
               conditions = $6::jsonb, last_member_count = $7, last_evaluated_at = $8::timestamptz, updated_at = $8::timestamptz
           WHERE organization_id = $1 AND id = $2 RETURNING *`,
          [ctx.organizationId, segmentId, patch.name?.trim() || null, patch.description?.trim() ?? null, nextLogic, JSON.stringify(nextConditions), preview.memberCount, now]
        );
        return { ...res.rows[0], conditions: parseJsonSafe(res.rows[0].conditions, []) };
      });
    }

    const db = getDb();
    db.prepare(
      `UPDATE customer_segments SET name = ?, description = ?, logic_operator = ?, conditions = ?, last_member_count = ?, last_evaluated_at = ?, updated_at = ?
       WHERE organization_id = ? AND id = ?`
    ).run(patch.name?.trim() || existing.name, patch.description !== undefined ? patch.description : existing.description, nextLogic, JSON.stringify(nextConditions), preview.memberCount, now, now, ctx.organizationId, segmentId);
    const row = db.prepare(`SELECT * FROM customer_segments WHERE id = ?`).get(segmentId) as any;
    return { ...row, conditions: parseJsonSafe(row.conditions, []) };
  },

  async deleteSegment(ctx: ScopeContext, segmentId: string) {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query(`DELETE FROM customer_segments WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, segmentId]);
        if (!res.rowCount) throw new TenantDomainError(404, 'SEGMENT_NOT_FOUND', 'Customer segment not found.');
        return { deleted: true };
      });
    }
    const r = getDb().prepare(`DELETE FROM customer_segments WHERE organization_id = ? AND id = ?`).run(ctx.organizationId, segmentId);
    if (!r.changes) throw new TenantDomainError(404, 'SEGMENT_NOT_FOUND', 'Customer segment not found.');
    return { deleted: true };
  },

  async evaluateSavedSegmentMembers(ctx: ScopeContext, segmentId: string) {
    assertStaffContext(ctx);
    const segments = await this.listSegments(ctx);
    const seg = segments.find(s => s.id === segmentId);
    if (!seg) throw new TenantDomainError(404, 'SEGMENT_NOT_FOUND', 'Customer segment not found.');
    const preview = await this.previewSegment(ctx, { logicOperator: seg.logic_operator, conditions: seg.conditions });
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(`UPDATE customer_segments SET last_member_count = $3, last_evaluated_at = $4::timestamptz WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, segmentId, preview.memberCount, now]);
      });
    } else {
      getDb().prepare(`UPDATE customer_segments SET last_member_count = ?, last_evaluated_at = ? WHERE organization_id = ? AND id = ?`).run(preview.memberCount, now, ctx.organizationId, segmentId);
    }
    return { segment: { ...seg, last_member_count: preview.memberCount, last_evaluated_at: now }, ...preview };
  },

  async listRecommendations(ctx: ScopeContext, filters: { status?: string; customerId?: string; limit?: number } = {}) {
    assertStaffContext(ctx);
    const limit = Math.max(1, Math.min(200, filters.limit || 100));
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const clauses = ['r.organization_id = $1'];
        const params: unknown[] = [ctx.organizationId];
        if (filters.status) { params.push(filters.status); clauses.push(`r.status = $${params.length}`); }
        if (filters.customerId) { params.push(filters.customerId); clauses.push(`r.customer_id = $${params.length}`); }
        params.push(limit);
        const res = await db.query<any>(
          `SELECT r.*, c.customer_name, c.lifecycle_stage
           FROM retention_recommendations r
           LEFT JOIN customers c ON c.organization_id = r.organization_id AND c.id = r.customer_id
           WHERE ${clauses.join(' AND ')}
           ORDER BY r.created_at DESC LIMIT $${params.length}`,
          params
        );
        return res.rows;
      });
    }
    const db = getDb();
    const clauses = ['r.organization_id = ?'];
    const params: unknown[] = [ctx.organizationId];
    if (filters.status) { clauses.push('r.status = ?'); params.push(filters.status); }
    if (filters.customerId) { clauses.push('r.customer_id = ?'); params.push(filters.customerId); }
    params.push(limit);
    return (db
      .prepare(
        `SELECT r.*, c.customer_name, c.lifecycle_stage
         FROM retention_recommendations r
         LEFT JOIN customers c ON c.organization_id = r.organization_id AND c.id = r.customer_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY r.created_at DESC LIMIT ?`
      )
      .all(...params) as any[]).map(r => ({ ...r, supporting_evidence: parseJsonSafe(r.supporting_evidence, {}) }));
  },

  async updateRecommendationStatus(ctx: ScopeContext, recId: string, status: 'OPEN' | 'ACTIONED' | 'DISMISSED') {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const actorUuid = isUuid(ctx.userId) ? ctx.userId : null;
    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `UPDATE retention_recommendations SET status = $3, acted_by = $4, acted_at = $5::timestamptz, updated_at = $5::timestamptz
           WHERE organization_id = $1 AND id = $2 RETURNING *`,
          [ctx.organizationId, recId, status, actorUuid, now]
        );
        if (!res.rows[0]) throw new TenantDomainError(404, 'RECOMMENDATION_NOT_FOUND', 'Recommendation not found.');
        return res.rows[0];
      });
    }
    const db = getDb();
    const r = db.prepare(`UPDATE retention_recommendations SET status = ?, acted_by = ?, acted_at = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
      .run(status, ctx.userId || null, now, now, ctx.organizationId, recId);
    if (!r.changes) throw new TenantDomainError(404, 'RECOMMENDATION_NOT_FOUND', 'Recommendation not found.');
    return db.prepare(`SELECT * FROM retention_recommendations WHERE id = ?`).get(recId);
  },

  async listFollowups(ctx: ScopeContext, filters: { status?: string; customerId?: string; limit?: number } = {}) {
    assertStaffContext(ctx);
    const limit = Math.max(1, Math.min(200, filters.limit || 100));
    let rows: any[];
    if (isPostgresEnabled()) {
      rows = await runScopedRead(ctx, async db => {
        const clauses = ['f.organization_id = $1'];
        const params: unknown[] = [ctx.organizationId];
        if (filters.customerId) { params.push(filters.customerId); clauses.push(`f.customer_id = $${params.length}`); }
        params.push(limit);
        const res = await db.query<any>(
          `SELECT f.*, c.customer_name, u.display_name AS assigned_to_name, u.email AS assigned_to_email
           FROM customer_followups f
           LEFT JOIN customers c ON c.organization_id = f.organization_id AND c.id = f.customer_id
           LEFT JOIN platform_users u ON u.id = f.assigned_to_user_id
           WHERE ${clauses.join(' AND ')}
           ORDER BY f.due_at ASC LIMIT $${params.length}`,
          params
        );
        return res.rows;
      });
    } else {
      const db = getDb();
      const clauses = ['f.organization_id = ?'];
      const params: unknown[] = [ctx.organizationId];
      if (filters.customerId) { clauses.push('f.customer_id = ?'); params.push(filters.customerId); }
      params.push(limit);
      rows = db
        .prepare(
          `SELECT f.*, c.customer_name, u.display_name AS assigned_to_name, u.email AS assigned_to_email
           FROM customer_followups f
           LEFT JOIN customers c ON c.organization_id = f.organization_id AND c.id = f.customer_id
           LEFT JOIN saas_users u ON u.id = f.assigned_to_user_id
           WHERE ${clauses.join(' AND ')}
           ORDER BY f.due_at ASC LIMIT ?`
        )
        .all(...params) as any[];
    }

    const enriched = rows.map(r => ({ ...r, displayStatus: computeFollowupDisplayStatus(r) }));
    if (filters.status) {
      return enriched.filter(r => r.displayStatus === filters.status || r.status === filters.status);
    }
    return enriched;
  },

  async createFollowup(
    ctx: ScopeContext,
    input: {
      customerId: string;
      assignedToUserId?: string | null;
      category?: string;
      title: string;
      notes?: string;
      dueAt: string;
      idempotencyKey?: string;
    }
  ) {
    assertStaffContext(ctx);
    const id = `fup_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const actorUuid = isUuid(ctx.userId) ? ctx.userId : null;
    const assigneeId = input.assignedToUserId || ctx.userId || null;

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        if (input.idempotencyKey) {
          const dup = await db.query<any>(`SELECT * FROM customer_followups WHERE organization_id = $1 AND idempotency_key = $2`, [ctx.organizationId, input.idempotencyKey]);
          if (dup.rows[0]) return { ...dup.rows[0], displayStatus: computeFollowupDisplayStatus(dup.rows[0]), idempotentReplay: true };
        }
        const cCheck = await db.query(`SELECT 1 FROM customers WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, input.customerId]);
        if (!cCheck.rows[0]) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in this company workspace.');

        let validAssignee: string | null = null;
        if (assigneeId && isUuid(assigneeId)) {
          const mCheck = await db.query(
            `SELECT 1 FROM organization_memberships WHERE organization_id = $1 AND user_id = $2 AND status = 'ACTIVE'`,
            [ctx.organizationId, assigneeId]
          );
          if (!mCheck.rows[0]) {
            throw new TenantDomainError(403, 'ASSIGNEE_NOT_AUTHORIZED', 'Assigned employee is not an active member of this company.');
          }
          validAssignee = assigneeId;
        }

        const res = await db.query<any>(
          `INSERT INTO customer_followups (id, organization_id, customer_id, assigned_to_user_id, category, title, notes, due_at, status, idempotency_key, created_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, 'PENDING', $9, $10, $11::timestamptz, $11::timestamptz) RETURNING *`,
          [id, ctx.organizationId, input.customerId, validAssignee, input.category || 'General Follow-up', input.title.trim(), input.notes?.trim() || null, input.dueAt, input.idempotencyKey || null, actorUuid, now]
        );
        await recordRetentionAudit(ctx, { entityId: id, action: 'FOLLOWUP_CREATED', newValues: { customerId: input.customerId, dueAt: input.dueAt } }, db);
        return { ...res.rows[0], displayStatus: computeFollowupDisplayStatus(res.rows[0]), idempotentReplay: false };
      });
    }

    const db = getDb();
    if (input.idempotencyKey) {
      const dup = db.prepare(`SELECT * FROM customer_followups WHERE organization_id = ? AND idempotency_key = ?`).get(ctx.organizationId, input.idempotencyKey) as any;
      if (dup) return { ...dup, displayStatus: computeFollowupDisplayStatus(dup), idempotentReplay: true };
    }
    const cCheck = db.prepare(`SELECT 1 FROM customers WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, input.customerId);
    if (!cCheck) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in this company workspace.');

    if (input.assignedToUserId) {
      const mCheck = db
        .prepare(`SELECT 1 FROM saas_memberships WHERE organization_id = ? AND user_id = ? AND status = 'ACTIVE'`)
        .get(ctx.organizationId, input.assignedToUserId);
      if (!mCheck) {
        throw new TenantDomainError(403, 'ASSIGNEE_NOT_AUTHORIZED', 'Assigned employee is not an active member of this company.');
      }
    }

    db.prepare(
      `INSERT INTO customer_followups (id, organization_id, customer_id, assigned_to_user_id, category, title, notes, due_at, status, idempotency_key, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?)`
    ).run(id, ctx.organizationId, input.customerId, assigneeId, input.category || 'General Follow-up', input.title.trim(), input.notes?.trim() || null, input.dueAt, input.idempotencyKey || null, ctx.userId || null, now, now);
    await recordRetentionAudit(ctx, { entityId: id, action: 'FOLLOWUP_CREATED', newValues: { customerId: input.customerId, dueAt: input.dueAt } });
    const row = db.prepare(`SELECT * FROM customer_followups WHERE id = ?`).get(id) as any;
    return { ...row, displayStatus: computeFollowupDisplayStatus(row), idempotentReplay: false };
  },

  async updateFollowup(
    ctx: ScopeContext,
    followupId: string,
    patch: { status?: 'PENDING' | 'COMPLETED' | 'CANCELLED'; dueAt?: string; notes?: string; title?: string }
  ) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const cur = await db.query<any>(`SELECT * FROM customer_followups WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, followupId]);
        const row = cur.rows[0];
        if (!row) throw new TenantDomainError(404, 'FOLLOWUP_NOT_FOUND', 'Follow-up not found.');

        const nextStatus = patch.status || row.status;
        const completedAt = nextStatus === 'COMPLETED' ? now : row.completed_at;
        const cancelledAt = nextStatus === 'CANCELLED' ? now : row.cancelled_at;
        const res = await db.query<any>(
          `UPDATE customer_followups
           SET status = $3, due_at = COALESCE($4::timestamptz, due_at), notes = COALESCE($5, notes), title = COALESCE($6, title),
               completed_at = $7::timestamptz, cancelled_at = $8::timestamptz, updated_at = $9::timestamptz
           WHERE organization_id = $1 AND id = $2 RETURNING *`,
          [ctx.organizationId, followupId, nextStatus, patch.dueAt || null, patch.notes ?? null, patch.title ?? null, completedAt, cancelledAt, now]
        );
        if (nextStatus === 'COMPLETED' && row.status !== 'COMPLETED') {
          await db.query(
            `INSERT INTO customer_activities (id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, occurred_at, created_at)
             VALUES ($1, $2, $3, 'FOLLOWUP_COMPLETED', $4, $5::jsonb, 'EMPLOYEE', $6, $7::timestamptz, $7::timestamptz)
             ON CONFLICT (organization_id, dedupe_key) DO NOTHING`,
            [`act_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, row.customer_id, `Completed follow-up: ${res.rows[0].title}`, JSON.stringify({ followupId, notes: res.rows[0].notes }), `followup_done:${followupId}`, now]
          );
          await db.query(`UPDATE customers SET last_interaction_at = $3::timestamptz, updated_at = $3::timestamptz WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, row.customer_id, now]);
        }
        await recordRetentionAudit(ctx, { entityId: followupId, action: `FOLLOWUP_${nextStatus}`, newValues: patch }, db);
        return { ...res.rows[0], displayStatus: computeFollowupDisplayStatus(res.rows[0]) };
      });
    }

    const db = getDb();
    const row = db.prepare(`SELECT * FROM customer_followups WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, followupId) as any;
    if (!row) throw new TenantDomainError(404, 'FOLLOWUP_NOT_FOUND', 'Follow-up not found.');
    const nextStatus = patch.status || row.status;
    const completedAt = nextStatus === 'COMPLETED' ? now : row.completed_at;
    const cancelledAt = nextStatus === 'CANCELLED' ? now : row.cancelled_at;
    db.transaction(() => {
      db.prepare(
        `UPDATE customer_followups SET status = ?, due_at = ?, notes = ?, title = ?, completed_at = ?, cancelled_at = ?, updated_at = ?
         WHERE organization_id = ? AND id = ?`
      ).run(nextStatus, patch.dueAt || row.due_at, patch.notes !== undefined ? patch.notes : row.notes, patch.title || row.title, completedAt, cancelledAt, now, ctx.organizationId, followupId);
      if (nextStatus === 'COMPLETED' && row.status !== 'COMPLETED') {
        db.prepare(
          `INSERT OR IGNORE INTO customer_activities (id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, occurred_at, created_at)
           VALUES (?, ?, ?, 'FOLLOWUP_COMPLETED', ?, ?, 'EMPLOYEE', ?, ?, ?)`
        ).run(`act_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, row.customer_id, `Completed follow-up: ${patch.title || row.title}`, JSON.stringify({ followupId, notes: patch.notes ?? row.notes }), `followup_done:${followupId}`, now, now);
        db.prepare(`UPDATE customers SET last_interaction_at = ?, updated_at = ? WHERE organization_id = ? AND id = ?`).run(now, now, ctx.organizationId, row.customer_id);
      }
    })();
    await recordRetentionAudit(ctx, { entityId: followupId, action: `FOLLOWUP_${nextStatus}`, newValues: patch });
    const updated = db.prepare(`SELECT * FROM customer_followups WHERE id = ?`).get(followupId) as any;
    return { ...updated, displayStatus: computeFollowupDisplayStatus(updated) };
  },
};

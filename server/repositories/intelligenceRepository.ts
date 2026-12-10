import crypto from 'crypto';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import {
  IntelligenceLabels,
  RawProjectNode,
  RawPropertyNode,
  assessInventoryAndProjects,
  discoverBusinessOpportunities,
  getDefaultIntelligenceLabels,
} from '../services/intelligence/inventoryAndOpportunityEngine.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { auditRepository } from './auditRepository.ts';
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

function isUuid(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

async function recordIntelAudit(
  ctx: ScopeContext,
  entry: { entityId: string; projectId?: string | null; action: string; newValues?: unknown },
  tx?: any
) {
  if (isPostgresEnabled()) {
    await auditRepository.recordAuditLog(
      ctx,
      { entityType: 'CONFIG', entityId: entry.entityId, projectId: entry.projectId ?? null, action: entry.action, newValues: entry.newValues },
      tx
    );
    return;
  }
  try {
    getDb()
      .prepare(
        `INSERT INTO audit_logs (id, entity_type, entity_id, project_id, action, new_values, performed_by, user_role, created_at)
         VALUES (?, 'CONFIG', ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        `aud_${crypto.randomUUID().slice(0, 12)}`,
        entry.entityId,
        entry.projectId ?? null,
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

export const intelligenceRepository = {
  async getIntelligenceLabels(ctx: ScopeContext): Promise<IntelligenceLabels> {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const [lblRes, setRes] = await Promise.all([
          db.query<any>(`SELECT * FROM organization_intelligence_labels WHERE organization_id = $1`, [ctx.organizationId]),
          db.query<any>(`SELECT business_category FROM organization_settings WHERE organization_id = $1`, [ctx.organizationId]),
        ]);
        const defaults = getDefaultIntelligenceLabels(setRes.rows[0]?.business_category);
        const r = lblRes.rows[0];
        if (!r) return defaults;
        return {
          industryType: r.industry_type || defaults.industryType,
          projectLabel: r.project_label || defaults.projectLabel,
          inventoryLabel: r.inventory_label || defaults.inventoryLabel,
          unitLabel: r.unit_label || defaults.unitLabel,
        };
      });
    }

    const db = getDb();
    const sRow = db.prepare(`SELECT business_category FROM saas_organization_settings WHERE organization_id = ?`).get(ctx.organizationId) as any;
    const defaults = getDefaultIntelligenceLabels(sRow?.business_category);
    const r = db.prepare(`SELECT * FROM organization_intelligence_labels WHERE organization_id = ?`).get(ctx.organizationId) as any;
    if (!r) return defaults;
    return {
      industryType: r.industry_type || defaults.industryType,
      projectLabel: r.project_label || defaults.projectLabel,
      inventoryLabel: r.inventory_label || defaults.inventoryLabel,
      unitLabel: r.unit_label || defaults.unitLabel,
    };
  },

  async updateIntelligenceLabels(ctx: ScopeContext, patch: Partial<IntelligenceLabels>): Promise<IntelligenceLabels> {
    assertStaffContext(ctx);
    const current = await this.getIntelligenceLabels(ctx);
    const next: IntelligenceLabels = {
      industryType: (patch.industryType || current.industryType).trim().slice(0, 60),
      projectLabel: (patch.projectLabel || current.projectLabel).trim().slice(0, 60),
      inventoryLabel: (patch.inventoryLabel || current.inventoryLabel).trim().slice(0, 60),
      unitLabel: (patch.unitLabel || current.unitLabel).trim().slice(0, 60),
    };
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO organization_intelligence_labels (organization_id, industry_type, project_label, inventory_label, unit_label, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $6::timestamptz)
           ON CONFLICT (organization_id) DO UPDATE SET
             industry_type = EXCLUDED.industry_type,
             project_label = EXCLUDED.project_label,
             inventory_label = EXCLUDED.inventory_label,
             unit_label = EXCLUDED.unit_label,
             updated_at = EXCLUDED.updated_at`,
          [ctx.organizationId, next.industryType, next.projectLabel, next.inventoryLabel, next.unitLabel, now]
        );
      });
      return next;
    }

    getDb()
      .prepare(
        `INSERT INTO organization_intelligence_labels (organization_id, industry_type, project_label, inventory_label, unit_label, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(organization_id) DO UPDATE SET
           industry_type = excluded.industry_type,
           project_label = excluded.project_label,
           inventory_label = excluded.inventory_label,
           unit_label = excluded.unit_label,
           updated_at = excluded.updated_at`
      )
      .run(ctx.organizationId, next.industryType, next.projectLabel, next.inventoryLabel, next.unitLabel, now, now);
    return next;
  },

  async loadProjectsAndProperties(ctx: ScopeContext): Promise<{ projects: RawProjectNode[]; properties: RawPropertyNode[] }> {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const [projRes, propRes] = await Promise.all([
          db.query<any>(`SELECT id, slug, name, project_type, location, city, status, updated_at FROM projects WHERE organization_id = $1 ORDER BY name ASC`, [ctx.organizationId]),
          db.query<any>(`SELECT id, project_id, property_number, property_type, status, area_sqft, facing, price, is_archived, updated_at FROM properties WHERE organization_id = $1 ORDER BY property_number ASC`, [ctx.organizationId]),
        ]);
        return {
          projects: projRes.rows.map(r => ({
            id: r.id,
            slug: r.slug,
            name: r.name,
            projectType: r.project_type || 'PLOT',
            location: r.location || '',
            city: r.city || '',
            status: r.status || 'ACTIVE',
            updatedAt: r.updated_at,
          })),
          properties: propRes.rows.map(r => ({
            id: r.id,
            projectId: r.project_id,
            propertyNumber: r.property_number,
            propertyType: r.property_type || 'PLOT',
            status: r.status || 'AVAILABLE',
            areaSqft: r.area_sqft !== null && r.area_sqft !== undefined ? Number(r.area_sqft) : null,
            facing: r.facing || null,
            price: r.price !== null && r.price !== undefined ? Number(r.price) : null,
            isArchived: Boolean(r.is_archived),
            updatedAt: r.updated_at,
          })),
        };
      });
    }

    const db = getDb();
    const projRows = db
      .prepare(`SELECT id, slug, name, project_type, location, city, status, updated_at FROM projects WHERE organization_id = ? ORDER BY name ASC`)
      .all(ctx.organizationId) as any[];
    const propRows = db
      .prepare(`SELECT id, project_id, property_number, property_type, status, area_sqft, facing, price, is_archived, updated_at FROM properties WHERE organization_id = ? ORDER BY property_number ASC`)
      .all(ctx.organizationId) as any[];

    return {
      projects: projRows.map(r => ({
        id: r.id,
        slug: r.slug,
        name: r.name,
        projectType: r.project_type || 'PLOT',
        location: r.location || '',
        city: r.city || '',
        status: r.status || 'ACTIVE',
        updatedAt: r.updated_at,
      })),
      properties: propRows.map(r => ({
        id: r.id,
        projectId: r.project_id,
        propertyNumber: r.property_number,
        propertyType: r.property_type || 'PLOT',
        status: r.status || 'AVAILABLE',
        areaSqft: r.area_sqft !== null && r.area_sqft !== undefined ? Number(r.area_sqft) : null,
        facing: r.facing || null,
        price: r.price !== null && r.price !== undefined ? Number(r.price) : null,
        isArchived: Boolean(r.is_archived),
        updatedAt: r.updated_at,
      })),
    };
  },

  async listRecentStatusHistory(ctx: ScopeContext, filters: { propertyId?: string; projectId?: string; limit?: number } = {}) {
    assertStaffContext(ctx);
    const limit = Math.max(1, Math.min(200, filters.limit || 30));
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const clauses = ['h.organization_id = $1'];
        const params: unknown[] = [ctx.organizationId];
        if (filters.propertyId) { params.push(filters.propertyId); clauses.push(`h.property_id = $${params.length}`); }
        if (filters.projectId) { params.push(filters.projectId); clauses.push(`h.project_id = $${params.length}`); }
        params.push(limit);
        const res = await db.query<any>(
          `SELECT h.*, p.name AS project_name, pr.property_number
           FROM inventory_status_history h
           LEFT JOIN projects p ON p.organization_id = h.organization_id AND p.id = h.project_id
           LEFT JOIN properties pr ON pr.organization_id = h.organization_id AND pr.id = h.property_id
           WHERE ${clauses.join(' AND ')}
           ORDER BY h.occurred_at DESC LIMIT $${params.length}`,
          params
        );
        return res.rows;
      });
    }

    const db = getDb();
    const clauses = ['h.organization_id = ?'];
    const params: unknown[] = [ctx.organizationId];
    if (filters.propertyId) { clauses.push('h.property_id = ?'); params.push(filters.propertyId); }
    if (filters.projectId) { clauses.push('h.project_id = ?'); params.push(filters.projectId); }
    params.push(limit);
    return db
      .prepare(
        `SELECT h.*, p.name AS project_name, pr.property_number
         FROM inventory_status_history h
         LEFT JOIN projects p ON p.id = h.project_id
         LEFT JOIN properties pr ON pr.id = h.property_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY h.occurred_at DESC LIMIT ?`
      )
      .all(...params);
  },

  async updateInventoryStatusWithHistory(
    ctx: ScopeContext,
    propertyId: string,
    input: { newStatus: string; newPrice?: number | null; ownerCustomerId?: string | null; reason?: string }
  ) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const histId = `invh_${crypto.randomUUID().slice(0, 12)}`;
    const actorUuid = isUuid(ctx.userId) ? ctx.userId : null;

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const curRes = await db.query<any>(
          `SELECT id, project_id, status, price FROM properties WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
          [ctx.organizationId, propertyId]
        );
        const cur = curRes.rows[0];
        if (!cur) throw new TenantDomainError(404, 'PROPERTY_NOT_FOUND', 'Inventory item not found in this company workspace.');

        const nextPrice = input.newPrice !== undefined ? input.newPrice : cur.price;
        await db.query(
          `UPDATE properties SET status = $3, price = $4, updated_at = $5::timestamptz WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, propertyId, input.newStatus, nextPrice, now]
        );

        const histRes = await db.query<any>(
          `INSERT INTO inventory_status_history (
             id, organization_id, project_id, property_id, previous_status, new_status,
             previous_price, new_price, new_owner_customer_id, change_source, reason, recorded_by, occurred_at, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'MANUAL', $10, $11, $12::timestamptz, $12::timestamptz) RETURNING *`,
          [
            histId, ctx.organizationId, cur.project_id, propertyId, cur.status, input.newStatus,
            cur.price ?? null, nextPrice ?? null, input.ownerCustomerId || null,
            input.reason?.trim() || 'Updated via Inventory Intelligence', actorUuid, now,
          ]
        );
        await recordIntelAudit(ctx, { entityId: propertyId, projectId: cur.project_id, action: 'INVENTORY_STATUS_CHANGED', newValues: { previousStatus: cur.status, newStatus: input.newStatus, newPrice: nextPrice } }, db);
        return histRes.rows[0];
      });
    }

    const db = getDb();
    const cur = db.prepare(`SELECT id, project_id, status, price FROM properties WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, propertyId) as any;
    if (!cur) throw new TenantDomainError(404, 'PROPERTY_NOT_FOUND', 'Inventory item not found in this company workspace.');
    const nextPrice = input.newPrice !== undefined ? input.newPrice : cur.price;
    db.transaction(() => {
      db.prepare(`UPDATE properties SET status = ?, price = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
        .run(input.newStatus, nextPrice, now, ctx.organizationId, propertyId);
      db.prepare(
        `INSERT INTO inventory_status_history (
           id, organization_id, project_id, property_id, previous_status, new_status,
           previous_price, new_price, new_owner_customer_id, change_source, reason, recorded_by, occurred_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'MANUAL', ?, ?, ?, ?)`
      ).run(
        histId, ctx.organizationId, cur.project_id, propertyId, cur.status, input.newStatus,
        cur.price ?? null, nextPrice ?? null, input.ownerCustomerId || null,
        input.reason?.trim() || 'Updated via Inventory Intelligence', ctx.userId || null, now, now
      );
    })();
    await recordIntelAudit(ctx, { entityId: propertyId, projectId: cur.project_id, action: 'INVENTORY_STATUS_CHANGED', newValues: { previousStatus: cur.status, newStatus: input.newStatus, newPrice: nextPrice } });
    return db.prepare(`SELECT * FROM inventory_status_history WHERE id = ?`).get(histId);
  },

  async discoverAndPersistOpportunities(ctx: ScopeContext) {
    assertStaffContext(ctx);
    const [{ projects, properties }, customers, lifecycleCfg, followups] = await Promise.all([
      this.loadProjectsAndProperties(ctx),
      retentionRepository.loadCustomerSnapshots(ctx),
      retentionRepository.getLifecycleConfig(ctx),
      retentionRepository.listFollowups(ctx, { status: 'OVERDUE' }),
    ]);

    const { projectSummaries, inventoryAssessments } = assessInventoryAndProjects({ projects, properties, customers });
    const discovered = discoverBusinessOpportunities({
      projects,
      projectSummaries,
      inventoryAssessments,
      customers,
      overdueFollowups: followups.map(f => ({
        id: f.id,
        customerId: f.customer_id,
        customerName: f.customer_name || f.customer_id,
        title: f.title,
        dueAt: f.due_at,
      })),
      inactivityDays: lifecycleCfg.inactivityDays,
    });

    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        for (const opp of discovered) {
          await db.query(
            `INSERT INTO business_opportunities (
               id, organization_id, opportunity_key, opportunity_type, priority, title, explanation,
               customer_id, project_id, property_id, supporting_evidence, source_records,
               evidence_strength, recommended_action, status, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13, $14, 'NEW', $15::timestamptz, $15::timestamptz)
             ON CONFLICT (organization_id, opportunity_key) DO UPDATE SET
               priority = EXCLUDED.priority,
               title = EXCLUDED.title,
               explanation = EXCLUDED.explanation,
               supporting_evidence = EXCLUDED.supporting_evidence,
               source_records = EXCLUDED.source_records,
               evidence_strength = EXCLUDED.evidence_strength,
               recommended_action = EXCLUDED.recommended_action,
               updated_at = EXCLUDED.updated_at`,
            [
              `opp_${crypto.randomUUID().slice(0, 12)}`,
              ctx.organizationId,
              opp.opportunityKey,
              opp.opportunityType,
              opp.priority,
              opp.title,
              opp.explanation,
              opp.customerId,
              opp.projectId,
              opp.propertyId,
              JSON.stringify(opp.supportingEvidence),
              JSON.stringify(opp.sourceRecords),
              opp.evidenceStrength,
              opp.recommendedAction,
              now,
            ]
          );
        }
        await recordIntelAudit(ctx, { entityId: ctx.organizationId, action: 'OPPORTUNITIES_DISCOVERED', newValues: { discoveredCount: discovered.length } }, db);
      });
    } else {
      const db = getDb();
      db.transaction(() => {
        for (const opp of discovered) {
          db.prepare(
            `INSERT INTO business_opportunities (
               id, organization_id, opportunity_key, opportunity_type, priority, title, explanation,
               customer_id, project_id, property_id, supporting_evidence, source_records,
               evidence_strength, recommended_action, status, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'NEW', ?, ?)
             ON CONFLICT(organization_id, opportunity_key) DO UPDATE SET
               priority = excluded.priority,
               title = excluded.title,
               explanation = excluded.explanation,
               supporting_evidence = excluded.supporting_evidence,
               source_records = excluded.source_records,
               evidence_strength = excluded.evidence_strength,
               recommended_action = excluded.recommended_action,
               updated_at = excluded.updated_at`
          ).run(
            `opp_${crypto.randomUUID().slice(0, 12)}`,
            ctx.organizationId,
            opp.opportunityKey,
            opp.opportunityType,
            opp.priority,
            opp.title,
            opp.explanation,
            opp.customerId,
            opp.projectId,
            opp.propertyId,
            JSON.stringify(opp.supportingEvidence),
            JSON.stringify(opp.sourceRecords),
            opp.evidenceStrength,
            opp.recommendedAction,
            now,
            now
          );
        }
      })();
      await recordIntelAudit(ctx, { entityId: ctx.organizationId, action: 'OPPORTUNITIES_DISCOVERED', newValues: { discoveredCount: discovered.length } });
    }

    return {
      discoveredCount: discovered.length,
      highPriorityCount: discovered.filter(o => o.priority === 'HIGH').length,
      discoveredAt: now,
    };
  },

  async listOpportunities(ctx: ScopeContext, filters: { status?: string; priority?: string; opportunityType?: string; limit?: number } = {}) {
    assertStaffContext(ctx);
    const limit = Math.max(1, Math.min(200, filters.limit || 100));
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const clauses = ['o.organization_id = $1'];
        const params: unknown[] = [ctx.organizationId];
        if (filters.status) { params.push(filters.status); clauses.push(`o.status = $${params.length}`); }
        if (filters.priority) { params.push(filters.priority); clauses.push(`o.priority = $${params.length}`); }
        if (filters.opportunityType) { params.push(filters.opportunityType); clauses.push(`o.opportunity_type = $${params.length}`); }
        params.push(limit);
        const res = await db.query<any>(
          `SELECT o.*, c.customer_name, p.name AS project_name, pr.property_number
           FROM business_opportunities o
           LEFT JOIN customers c ON c.organization_id = o.organization_id AND c.id = o.customer_id
           LEFT JOIN projects p ON p.organization_id = o.organization_id AND p.id = o.project_id
           LEFT JOIN properties pr ON pr.organization_id = o.organization_id AND pr.id = o.property_id
           WHERE ${clauses.join(' AND ')}
           ORDER BY CASE o.priority WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END, o.updated_at DESC
           LIMIT $${params.length}`,
          params
        );
        return res.rows;
      });
    }

    const db = getDb();
    const clauses = ['o.organization_id = ?'];
    const params: unknown[] = [ctx.organizationId];
    if (filters.status) { clauses.push('o.status = ?'); params.push(filters.status); }
    if (filters.priority) { clauses.push('o.priority = ?'); params.push(filters.priority); }
    if (filters.opportunityType) { clauses.push('o.opportunity_type = ?'); params.push(filters.opportunityType); }
    params.push(limit);
    return (db
      .prepare(
        `SELECT o.*, c.customer_name, p.name AS project_name, pr.property_number
         FROM business_opportunities o
         LEFT JOIN customers c ON c.organization_id = o.organization_id AND c.id = o.customer_id
         LEFT JOIN projects p ON p.id = o.project_id
         LEFT JOIN properties pr ON pr.id = o.property_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY CASE o.priority WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END, o.updated_at DESC
         LIMIT ?`
      )
      .all(...params) as any[]).map(r => ({
      ...r,
      supporting_evidence: parseJsonSafe(r.supporting_evidence, {}),
      source_records: parseJsonSafe(r.source_records, []),
    }));
  },

  async reviewOpportunity(
    ctx: ScopeContext,
    opportunityId: string,
    input: { status: 'NEW' | 'REVIEWED' | 'ACTIONED' | 'DISMISSED'; reviewNotes?: string }
  ) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const actorUuid = isUuid(ctx.userId) ? ctx.userId : null;
    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `UPDATE business_opportunities
           SET status = $3, reviewed_by = $4, reviewed_at = $5::timestamptz, review_notes = COALESCE($6, review_notes), updated_at = $5::timestamptz
           WHERE organization_id = $1 AND id = $2 RETURNING *`,
          [ctx.organizationId, opportunityId, input.status, actorUuid, now, input.reviewNotes ?? null]
        );
        if (!res.rows[0]) throw new TenantDomainError(404, 'OPPORTUNITY_NOT_FOUND', 'Business opportunity not found.');
        await recordIntelAudit(ctx, { entityId: opportunityId, action: `OPPORTUNITY_${input.status}`, newValues: input }, db);
        return res.rows[0];
      });
    }

    const db = getDb();
    const r = db
      .prepare(`UPDATE business_opportunities SET status = ?, reviewed_by = ?, reviewed_at = ?, review_notes = COALESCE(?, review_notes), updated_at = ? WHERE organization_id = ? AND id = ?`)
      .run(input.status, ctx.userId || null, now, input.reviewNotes ?? null, now, ctx.organizationId, opportunityId);
    if (!r.changes) throw new TenantDomainError(404, 'OPPORTUNITY_NOT_FOUND', 'Business opportunity not found.');
    await recordIntelAudit(ctx, { entityId: opportunityId, action: `OPPORTUNITY_${input.status}`, newValues: input });
    const row = db.prepare(`SELECT * FROM business_opportunities WHERE id = ?`).get(opportunityId) as any;
    return { ...row, supporting_evidence: parseJsonSafe(row.supporting_evidence, {}), source_records: parseJsonSafe(row.source_records, []) };
  },

  async getIntelligenceOverview(ctx: ScopeContext) {
    assertStaffContext(ctx);
    const [labels, { projects, properties }, customers, recentChanges, opportunities] = await Promise.all([
      this.getIntelligenceLabels(ctx),
      this.loadProjectsAndProperties(ctx),
      retentionRepository.loadCustomerSnapshots(ctx),
      this.listRecentStatusHistory(ctx, { limit: 15 }),
      this.listOpportunities(ctx, { limit: 50 }),
    ]);

    const { overview, projectSummaries, inventoryAssessments } = assessInventoryAndProjects({ projects, properties, customers });
    const openOpportunities = opportunities.filter(o => o.status === 'NEW' || o.status === 'REVIEWED');

    return {
      labels,
      inventoryOverview: overview,
      projectSummaries,
      recentChanges,
      opportunitiesSummary: {
        totalOpen: openOpportunities.length,
        highPriority: openOpportunities.filter(o => o.priority === 'HIGH').length,
        actioned: opportunities.filter(o => o.status === 'ACTIONED').length,
        topOpportunities: openOpportunities.slice(0, 8),
      },
      dataGapsCount: inventoryAssessments.filter(a => a.completenessState === 'INCOMPLETE' || a.completenessState === 'CONFLICT').length,
    };
  },

  async searchInventoryExplorer(
    ctx: ScopeContext,
    filters: { projectId?: string; status?: string; propertyType?: string; completeness?: string; q?: string; limit?: number; offset?: number } = {}
  ) {
    assertStaffContext(ctx);
    const [{ projects, properties }, customers] = await Promise.all([
      this.loadProjectsAndProperties(ctx),
      retentionRepository.loadCustomerSnapshots(ctx),
    ]);
    const { inventoryAssessments } = assessInventoryAndProjects({ projects, properties, customers });

    let filtered = inventoryAssessments;
    if (filters.projectId) filtered = filtered.filter(i => i.property.projectId === filters.projectId);
    if (filters.status) filtered = filtered.filter(i => i.property.status.toUpperCase() === filters.status!.toUpperCase());
    if (filters.propertyType) filtered = filtered.filter(i => i.property.propertyType.toUpperCase() === filters.propertyType!.toUpperCase());
    if (filters.completeness) filtered = filtered.filter(i => i.completenessState === filters.completeness!.toUpperCase());
    if (filters.q?.trim()) {
      const needle = filters.q.trim().toLowerCase();
      filtered = filtered.filter(
        i =>
          i.property.propertyNumber.toLowerCase().includes(needle) ||
          i.projectName.toLowerCase().includes(needle) ||
          i.projectCity.toLowerCase().includes(needle)
      );
    }

    const total = filtered.length;
    const offset = Math.max(0, filters.offset || 0);
    const limit = Math.max(1, Math.min(200, filters.limit || 50));
    return { total, items: filtered.slice(offset, offset + limit) };
  },

  async getInventoryDetail(ctx: ScopeContext, propertyId: string) {
    assertStaffContext(ctx);
    const [{ projects, properties }, customers, history] = await Promise.all([
      this.loadProjectsAndProperties(ctx),
      retentionRepository.loadCustomerSnapshots(ctx),
      this.listRecentStatusHistory(ctx, { propertyId, limit: 30 }),
    ]);
    const { inventoryAssessments } = assessInventoryAndProjects({ projects, properties, customers });
    const item = inventoryAssessments.find(i => i.property.id === propertyId);
    if (!item) throw new TenantDomainError(404, 'PROPERTY_NOT_FOUND', 'Inventory item not found.');

    const linkedCustomers = customers
      .filter(c => item.linkedCustomerIds.includes(c.id))
      .map(c => ({ id: c.id, customerName: c.customerName, lifecycleStage: c.lifecycleStage, city: c.city }));

    return { item, history, linkedCustomers };
  },
};

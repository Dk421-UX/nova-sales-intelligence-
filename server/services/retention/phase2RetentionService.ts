// Phase 2 — Scalable SQL-Backed Retention Summary & Paginated Attention Queue Service
// Avoids loading full customer tables into Node.js heap on every request.
// Uses indexed SQL aggregation (PostgreSQL with FORCE RLS + SQLite parity) and evaluates only the requested page.

import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { assertStaffContext, runScopedRead, ScopeContext } from '../../repositories/types.ts';
import { retentionRepository } from '../../repositories/retentionRepository.ts';
import {
  evaluateCustomerAttentionItem,
  HistoricalRelationshipCohort,
  Phase2AttentionItem,
  Phase2CustomerRecordInput,
  Phase2LifecycleClass,
} from './phase2LifecycleEngine.ts';

function safeQuerySqlite(db: any, sql: string, params: unknown[]): any[] {
  try {
    return db.prepare(sql).all(...params) as any[];
  } catch {
    return [];
  }
}

async function safeQueryPg(pg: any, sql: string, params: unknown[]): Promise<any[]> {
  try {
    await pg.query('SAVEPOINT sp_p2_ret');
    const res = await pg.query(sql, params);
    await pg.query('RELEASE SAVEPOINT sp_p2_ret');
    return res.rows || [];
  } catch {
    try { await pg.query('ROLLBACK TO SAVEPOINT sp_p2_ret'); } catch {}
    return [];
  }
}

export interface Phase2RetentionSummary {
  totalCustomers: number;
  withPurchases: number;
  repeatBuyers: number;
  overdueFollowups: number;
  openQualityIssues: number;
  suppressedOrOptedOut: number;
  optedInPermitted: number;
  inactivityThresholdDays: number;
  lifecycleDistribution: Record<string, number>;
  historicalCohortCounts: {
    VERY_OLD: number;
    OLD: number;
    RECENT: number;
    UNKNOWN_DATE: number;
  };
  computedVia: 'postgresql-sql' | 'sqlite-sql';
}

export const phase2RetentionService = {
  /**
   * Computes workspace-wide retention KPIs directly in SQL without loading customer rows into JS memory.
   */
  async getSqlRetentionSummary(ctx: ScopeContext): Promise<Phase2RetentionSummary> {
    assertStaffContext(ctx);
    const cfg = await retentionRepository.getLifecycleConfig(ctx);
    const orgId = ctx.organizationId;

    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async pg => {
        const totalsRow = (
          await pg.query<any>(
            `SELECT COUNT(*)::int AS total_customers
             FROM customers WHERE organization_id = $1 AND customer_status <> 'MERGED'`,
            [orgId]
          )
        ).rows[0] || { total_customers: 0 };

        const purchStats = (
          await pg.query<any>(
            `SELECT
               COUNT(*)::int AS with_purchases,
               COUNT(*) FILTER (WHERE cnt >= 2)::int AS repeat_buyers,
               COUNT(*) FILTER (WHERE min_yr IS NOT NULL AND (EXTRACT(YEAR FROM CURRENT_DATE) - min_yr) >= 5)::int AS very_old,
               COUNT(*) FILTER (WHERE min_yr IS NOT NULL AND (EXTRACT(YEAR FROM CURRENT_DATE) - min_yr) >= 2 AND (EXTRACT(YEAR FROM CURRENT_DATE) - min_yr) < 5)::int AS old_rel,
               COUNT(*) FILTER (WHERE min_yr IS NOT NULL AND (EXTRACT(YEAR FROM CURRENT_DATE) - min_yr) < 2)::int AS recent_rel
             FROM (
               SELECT customer_id, COUNT(*)::int AS cnt,
                      MIN(CASE WHEN purchase_date ~ '^[0-9]{4}' THEN SUBSTRING(purchase_date, 1, 4)::int ELSE NULL END) AS min_yr
               FROM customer_purchases
               WHERE organization_id = $1
               GROUP BY customer_id
             ) sub`,
            [orgId]
          )
        ).rows[0] || { with_purchases: 0, repeat_buyers: 0, very_old: 0, old_rel: 0, recent_rel: 0 };

        const lifecycleRows = (
          await pg.query<{ stage: string; c: number }>(
            `SELECT COALESCE(lifecycle_stage, 'NEW_CUSTOMER') AS stage, COUNT(*)::int AS c
             FROM customers WHERE organization_id = $1 AND customer_status <> 'MERGED'
             GROUP BY 1`,
            [orgId]
          )
        ).rows;
        const lifecycleDistribution: Record<string, number> = {};
        for (const r of lifecycleRows) lifecycleDistribution[r.stage] = Number(r.c || 0);

        const overdueRows = await safeQueryPg(
          pg,
          `SELECT COUNT(*)::int AS c FROM customer_followups WHERE organization_id = $1 AND status = 'PENDING' AND due_at < NOW()`,
          [orgId]
        );
        const issueRows = await safeQueryPg(
          pg,
          `SELECT COUNT(*)::int AS c FROM data_quality_issues WHERE organization_id = $1 AND status = 'OPEN'`,
          [orgId]
        );
        const consentRows = await safeQueryPg(
          pg,
          `SELECT
             COUNT(*) FILTER (WHERE consent_status IN ('OPTED_IN', 'EXPLICIT_OPT_IN'))::int AS opted_in,
             COUNT(*) FILTER (WHERE consent_status IN ('OPTED_OUT', 'SUPPRESSED'))::int AS suppressed
           FROM communication_consents WHERE organization_id = $1`,
          [orgId]
        );

        const total = Number(totalsRow.total_customers || 0);
        const veryOld = Number(purchStats.very_old || 0);
        const oldRel = Number(purchStats.old_rel || 0);
        const recentRel = Number(purchStats.recent_rel || 0);

        return {
          totalCustomers: total,
          withPurchases: Number(purchStats.with_purchases || 0),
          repeatBuyers: Number(purchStats.repeat_buyers || 0),
          overdueFollowups: Number(overdueRows[0]?.c || 0),
          openQualityIssues: Number(issueRows[0]?.c || 0),
          suppressedOrOptedOut: Number(consentRows[0]?.suppressed || 0),
          optedInPermitted: Number(consentRows[0]?.opted_in || 0),
          inactivityThresholdDays: cfg.inactivityDays,
          lifecycleDistribution,
          historicalCohortCounts: {
            VERY_OLD: veryOld,
            OLD: oldRel,
            RECENT: recentRel,
            UNKNOWN_DATE: Math.max(0, total - (veryOld + oldRel + recentRel)),
          },
          computedVia: 'postgresql-sql',
        };
      });
    }

    // SQLite indexed SQL aggregation path
    const db = getDb();
    const curYear = new Date().getUTCFullYear();
    const total = Number(
      (db.prepare(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ? AND customer_status <> 'MERGED'`).get(orgId) as any)?.c || 0
    );
    const purchStats = (db.prepare(
      `SELECT
         COUNT(*) AS with_purchases,
         SUM(CASE WHEN cnt >= 2 THEN 1 ELSE 0 END) AS repeat_buyers,
         SUM(CASE WHEN min_yr IS NOT NULL AND (? - min_yr) >= 5 THEN 1 ELSE 0 END) AS very_old,
         SUM(CASE WHEN min_yr IS NOT NULL AND (? - min_yr) >= 2 AND (? - min_yr) < 5 THEN 1 ELSE 0 END) AS old_rel,
         SUM(CASE WHEN min_yr IS NOT NULL AND (? - min_yr) < 2 THEN 1 ELSE 0 END) AS recent_rel
       FROM (
         SELECT customer_id, COUNT(*) AS cnt,
                MIN(CASE WHEN LENGTH(purchase_date) >= 4 AND CAST(SUBSTR(purchase_date, 1, 4) AS INTEGER) BETWEEN 1900 AND 2100
                         THEN CAST(SUBSTR(purchase_date, 1, 4) AS INTEGER) ELSE NULL END) AS min_yr
         FROM customer_purchases
         WHERE organization_id = ?
         GROUP BY customer_id
       )`
    ).get(curYear, curYear, curYear, curYear, orgId) as any) || {};

    const lcRows = db
      .prepare(
        `SELECT COALESCE(lifecycle_stage, 'NEW_CUSTOMER') AS stage, COUNT(*) AS c
         FROM customers WHERE organization_id = ? AND customer_status <> 'MERGED'
         GROUP BY 1`
      )
      .all(orgId) as Array<{ stage: string; c: number }>;
    const lifecycleDistribution: Record<string, number> = {};
    for (const r of lcRows) lifecycleDistribution[r.stage] = Number(r.c || 0);

    const nowIso = new Date().toISOString();
    const overdue = Number(
      safeQuerySqlite(db, `SELECT COUNT(*) AS c FROM customer_followups WHERE organization_id = ? AND status = 'PENDING' AND due_at < ?`, [orgId, nowIso])[0]?.c || 0
    );
    const issues = Number(
      safeQuerySqlite(db, `SELECT COUNT(*) AS c FROM data_quality_issues WHERE organization_id = ? AND status = 'OPEN'`, [orgId])[0]?.c || 0
    );
    const consent = safeQuerySqlite(
      db,
      `SELECT
         SUM(CASE WHEN consent_status IN ('OPTED_IN', 'EXPLICIT_OPT_IN') THEN 1 ELSE 0 END) AS opted_in,
         SUM(CASE WHEN consent_status IN ('OPTED_OUT', 'SUPPRESSED') THEN 1 ELSE 0 END) AS suppressed
       FROM communication_consents WHERE organization_id = ?`,
      [orgId]
    )[0] || {};

    const veryOld = Number(purchStats.very_old || 0);
    const oldRel = Number(purchStats.old_rel || 0);
    const recentRel = Number(purchStats.recent_rel || 0);

    return {
      totalCustomers: total,
      withPurchases: Number(purchStats.with_purchases || 0),
      repeatBuyers: Number(purchStats.repeat_buyers || 0),
      overdueFollowups: overdue,
      openQualityIssues: issues,
      suppressedOrOptedOut: Number(consent.suppressed || 0),
      optedInPermitted: Number(consent.opted_in || 0),
      inactivityThresholdDays: cfg.inactivityDays,
      lifecycleDistribution,
      historicalCohortCounts: {
        VERY_OLD: veryOld,
        OLD: oldRel,
        RECENT: recentRel,
        UNKNOWN_DATE: Math.max(0, total - (veryOld + oldRel + recentRel)),
      },
      computedVia: 'sqlite-sql',
    };
  },

  /**
   * Returns a SQL-paginated slice of customers enriched with deterministic Phase 2 lifecycle,
   * historical relationship cohort, explainable recommendation, and communication permission.
   */
  async getPaginatedAttentionQueue(
    ctx: ScopeContext,
    options: {
      limit?: number;
      offset?: number;
      lifecycle?: Phase2LifecycleClass;
      cohort?: HistoricalRelationshipCohort;
      onlyNeedsAttention?: boolean;
    } = {}
  ): Promise<{ items: Phase2AttentionItem[]; total: number; limit: number; offset: number }> {
    assertStaffContext(ctx);
    const cfg = await retentionRepository.getLifecycleConfig(ctx);
    const orgId = ctx.organizationId;
    const limit = Math.max(1, Math.min(100, Number(options.limit || 25)));
    const offset = Math.max(0, Number(options.offset || 0));
    const nowIso = new Date().toISOString();

    let total = 0;
    let rawInputs: Phase2CustomerRecordInput[] = [];

    if (isPostgresEnabled()) {
      await runScopedRead(ctx, async pg => {
        total = Number(
          (await pg.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM customers WHERE organization_id = $1 AND customer_status <> 'MERGED'`, [orgId])).rows[0]?.c || 0
        );
        const pageRows = (
          await pg.query<any>(
            `SELECT c.id, c.customer_name, c.city, c.customer_status, c.verification_status,
                    c.created_at, c.last_interaction_at,
                    COALESCE(p.cnt, 0)::int AS purchase_count,
                    p.min_date AS earliest_purchase_date,
                    p.max_date AS latest_purchase_date,
                    COALESCE(p.total_amt, 0)::double precision AS total_purchase_value,
                    COALESCE(p.proj_cnt, 0)::int AS project_count,
                    COALESCE(f.open_cnt, 0)::int AS open_followups,
                    COALESCE(f.overdue_cnt, 0)::int AS overdue_followups,
                    f.assigned_to AS assigned_to_user_id,
                    COALESCE(ct.has_phone, false) AS has_phone,
                    COALESCE(ct.has_email, false) AS has_email
             FROM customers c
             LEFT JOIN (
               SELECT customer_id, COUNT(*)::int AS cnt, MIN(purchase_date) AS min_date, MAX(purchase_date) AS max_date,
                      SUM(COALESCE(amount, 0)) AS total_amt, COUNT(DISTINCT project_id)::int AS proj_cnt
               FROM customer_purchases WHERE organization_id = $1 GROUP BY customer_id
             ) p ON p.customer_id = c.id
             LEFT JOIN (
               SELECT customer_id,
                      COUNT(*) FILTER (WHERE status = 'PENDING')::int AS open_cnt,
                      COUNT(*) FILTER (WHERE status = 'PENDING' AND due_at < NOW())::int AS overdue_cnt,
                      MAX(assigned_to_user_id) AS assigned_to
               FROM customer_followups WHERE organization_id = $1 GROUP BY customer_id
             ) f ON f.customer_id = c.id
             LEFT JOIN (
               SELECT customer_id,
                      BOOL_OR(contact_type IN ('PHONE', 'ALTERNATE_PHONE')) AS has_phone,
                      BOOL_OR(contact_type IN ('EMAIL', 'ALTERNATE_EMAIL')) AS has_email
               FROM customer_contacts WHERE organization_id = $1 GROUP BY customer_id
             ) ct ON ct.customer_id = c.id
             WHERE c.organization_id = $1 AND c.customer_status <> 'MERGED'
             ORDER BY COALESCE(f.overdue_cnt, 0) DESC, c.updated_at DESC
             LIMIT $2 OFFSET $3`,
            [orgId, limit, offset]
          )
        ).rows;

        const ids = pageRows.map(r => r.id);
        const consentMap = new Map<string, string>();
        const issueMap = new Map<string, number>();
        const provMap = new Map<string, number>();

        if (ids.length > 0) {
          for (const r of await safeQueryPg(pg, `SELECT customer_id, consent_status FROM communication_consents WHERE organization_id = $1 AND customer_id = ANY($2::text[])`, [orgId, ids])) {
            consentMap.set(r.customer_id, r.consent_status);
          }
          for (const r of await safeQueryPg(pg, `SELECT entity_id, COUNT(*)::int AS c FROM data_quality_issues WHERE organization_id = $1 AND status = 'OPEN' AND entity_id = ANY($2::text[]) GROUP BY entity_id`, [orgId, ids])) {
            issueMap.set(r.entity_id, Number(r.c || 0));
          }
          for (const r of await safeQueryPg(pg, `SELECT entity_id, COUNT(*)::int AS c FROM source_provenance WHERE organization_id = $1 AND entity_id = ANY($2::text[]) GROUP BY entity_id`, [orgId, ids])) {
            provMap.set(r.entity_id, Number(r.c || 0));
          }
        }

        rawInputs = pageRows.map(r => ({
          id: r.id,
          customerName: r.customer_name,
          city: r.city || null,
          customerStatus: r.customer_status,
          verificationStatus: r.verification_status || 'UNVERIFIED',
          createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
          lastInteractionAt: r.last_interaction_at ? new Date(r.last_interaction_at).toISOString() : null,
          purchaseCount: Number(r.purchase_count || 0),
          earliestPurchaseDate: r.earliest_purchase_date || null,
          latestPurchaseDate: r.latest_purchase_date || null,
          totalPurchaseValue: Number(r.total_purchase_value || 0),
          projectCount: Number(r.project_count || 0),
          openFollowupsCount: Number(r.open_followups || 0),
          overdueFollowupsCount: Number(r.overdue_followups || 0),
          assignedToUserId: r.assigned_to_user_id || null,
          hasPhone: Boolean(r.has_phone),
          hasEmail: Boolean(r.has_email),
          openIssuesCount: issueMap.get(r.id) || 0,
          sourceCoverageCount: provMap.get(r.id) || 0,
          consentStatus: consentMap.get(r.id) || null,
          isSuppressed: consentMap.get(r.id) === 'SUPPRESSED',
        }));
      });
    } else {
      const db = getDb();
      total = Number(
        (db.prepare(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ? AND customer_status <> 'MERGED'`).get(orgId) as any)?.c || 0
      );
      const pageRows = db
        .prepare(
          `SELECT c.id, c.customer_name, c.city, c.customer_status, c.verification_status,
                  c.created_at, c.last_interaction_at,
                  COALESCE(p.cnt, 0) AS purchase_count,
                  p.min_date AS earliest_purchase_date,
                  p.max_date AS latest_purchase_date,
                  COALESCE(p.total_amt, 0) AS total_purchase_value,
                  COALESCE(p.proj_cnt, 0) AS project_count,
                  COALESCE(f.open_cnt, 0) AS open_followups,
                  COALESCE(f.overdue_cnt, 0) AS overdue_followups,
                  f.assigned_to AS assigned_to_user_id,
                  COALESCE(ct.has_phone, 0) AS has_phone,
                  COALESCE(ct.has_email, 0) AS has_email
           FROM customers c
           LEFT JOIN (
             SELECT customer_id, COUNT(*) AS cnt, MIN(purchase_date) AS min_date, MAX(purchase_date) AS max_date,
                    SUM(COALESCE(amount, 0)) AS total_amt, COUNT(DISTINCT project_id) AS proj_cnt
             FROM customer_purchases WHERE organization_id = ? GROUP BY customer_id
           ) p ON p.customer_id = c.id
           LEFT JOIN (
             SELECT customer_id,
                    SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) AS open_cnt,
                    SUM(CASE WHEN status = 'PENDING' AND due_at < ? THEN 1 ELSE 0 END) AS overdue_cnt,
                    MAX(assigned_to_user_id) AS assigned_to
             FROM customer_followups WHERE organization_id = ? GROUP BY customer_id
           ) f ON f.customer_id = c.id
           LEFT JOIN (
             SELECT customer_id,
                    MAX(CASE WHEN contact_type IN ('PHONE', 'ALTERNATE_PHONE') THEN 1 ELSE 0 END) AS has_phone,
                    MAX(CASE WHEN contact_type IN ('EMAIL', 'ALTERNATE_EMAIL') THEN 1 ELSE 0 END) AS has_email
             FROM customer_contacts WHERE organization_id = ? GROUP BY customer_id
           ) ct ON ct.customer_id = c.id
           WHERE c.organization_id = ? AND c.customer_status <> 'MERGED'
           ORDER BY COALESCE(f.overdue_cnt, 0) DESC, c.updated_at DESC
           LIMIT ? OFFSET ?`
        )
        .all(orgId, nowIso, orgId, orgId, orgId, limit, offset) as any[];

      const ids = pageRows.map(r => r.id);
      const consentMap = new Map<string, string>();
      const issueMap = new Map<string, number>();
      const provMap = new Map<string, number>();

      if (ids.length > 0) {
        const ph = ids.map(() => '?').join(',');
        for (const r of safeQuerySqlite(db, `SELECT customer_id, consent_status FROM communication_consents WHERE organization_id = ? AND customer_id IN (${ph})`, [orgId, ...ids])) {
          consentMap.set(r.customer_id, r.consent_status);
        }
        for (const r of safeQuerySqlite(db, `SELECT entity_id, COUNT(*) AS c FROM data_quality_issues WHERE organization_id = ? AND status = 'OPEN' AND entity_id IN (${ph}) GROUP BY entity_id`, [orgId, ...ids])) {
          issueMap.set(r.entity_id, Number(r.c || 0));
        }
        for (const r of safeQuerySqlite(db, `SELECT entity_id, COUNT(*) AS c FROM source_provenance WHERE organization_id = ? AND entity_id IN (${ph}) GROUP BY entity_id`, [orgId, ...ids])) {
          provMap.set(r.entity_id, Number(r.c || 0));
        }
      }

      rawInputs = pageRows.map(r => ({
        id: r.id,
        customerName: r.customer_name,
        city: r.city || null,
        customerStatus: r.customer_status,
        verificationStatus: r.verification_status || 'UNVERIFIED',
        createdAt: r.created_at || null,
        lastInteractionAt: r.last_interaction_at || null,
        purchaseCount: Number(r.purchase_count || 0),
        earliestPurchaseDate: r.earliest_purchase_date || null,
        latestPurchaseDate: r.latest_purchase_date || null,
        totalPurchaseValue: Number(r.total_purchase_value || 0),
        projectCount: Number(r.project_count || 0),
        openFollowupsCount: Number(r.open_followups || 0),
        overdueFollowupsCount: Number(r.overdue_followups || 0),
        assignedToUserId: r.assigned_to_user_id || null,
        hasPhone: Boolean(r.has_phone),
        hasEmail: Boolean(r.has_email),
        openIssuesCount: issueMap.get(r.id) || 0,
        sourceCoverageCount: provMap.get(r.id) || 0,
        consentStatus: consentMap.get(r.id) || null,
        isSuppressed: consentMap.get(r.id) === 'SUPPRESSED',
      }));
    }

    const nowDate = new Date();
    let items = rawInputs.map(r => evaluateCustomerAttentionItem(r, cfg.inactivityDays, nowDate));

    if (options.lifecycle) items = items.filter(i => i.lifecycleClass === options.lifecycle);
    if (options.cohort) items = items.filter(i => i.historicalCohort === options.cohort);
    if (options.onlyNeedsAttention) items = items.filter(i => i.needsAttention);

    return { items, total, limit, offset };
  },
};

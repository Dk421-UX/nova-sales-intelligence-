/**
 * Milestone 5 (Stage 3G) — Deterministic Sales, Project, Inventory & Employee Intelligence Service
 *
 * Strictly tenant-scoped (PostgreSQL RLS + organization_id predicates), permission-checked,
 * and reconciled 1-to-1 with `METRIC_REGISTRY`.
 *
 * Never conflates Gross Booking Value with Recognized (COMPLETED) Revenue.
 * Never fabricates missing periods, attribution, or forecasts.
 */
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { assertStaffContext, runScopedRead, ScopeContext } from '../../repositories/types.ts';
import { TenantDomainError } from '../tenant/types.ts';
import {
  assessForecastEligibility,
  DetectedBusinessAnomaly,
  detectPeriodAnomalies,
  ForecastEligibilityResult,
  METRIC_REGISTRY,
  MonthlySalesPoint,
} from './metricRegistry.ts';

export interface SalesOverviewReport {
  generatedAt: string;
  reportingPeriod: { from: string | null; to: string | null };
  currency: string;
  recordsAnalyzed: {
    purchases: number;
    customers: number;
    enquiries: number;
    projects: number;
    properties: number;
  };
  metrics: {
    totalSalesCount: number;
    completedSalesCount: number;
    grossBookingValue: number | null;
    recognizedRevenue: number | null;
    missingAmountCount: number;
    averageBookingValue: number | null;
    averageTransactionValue: number | null;
    uniqueBuyersCount: number;
    repeatBuyersCount: number;
    repeatPurchaseRatePct: number | null;
    customerRetention90dPct: number | null;
    leadToBookingConversionPct: number | null;
    revenueConcentrationTop10Pct: number | null;
  };
  periodComparison: {
    mode: 'PREVIOUS_PERIOD' | 'YOY';
    currentPeriodLabel: string;
    previousPeriodLabel: string;
    currentBookingValue: number;
    previousBookingValue: number;
    bookingValueDeltaPct: number | null;
    currentSalesCount: number;
    previousSalesCount: number;
    salesCountDeltaPct: number | null;
  } | null;
  monthlySeries: MonthlySalesPoint[];
  quarterlySeries: Array<{ quarter: string; salesCount: number; grossBookingValue: number; recognizedRevenue: number }>;
  projectPerformance: Array<{
    projectId: string | null;
    projectName: string;
    salesCount: number;
    grossBookingValue: number;
    recognizedRevenue: number;
    totalUnits: number;
    availableUnits: number;
    bookedUnits: number;
    soldUnits: number;
    reservedUnits: number;
    unsoldRatePct: number | null;
    inventoryLastUpdatedAt: string | null;
  }>;
  acquisitionSources: Array<{
    source: string;
    enquiryCount: number;
    convertedCount: number;
    conversionRatePct: number | null;
  }>;
  inventorySummary: {
    totalUnits: number;
    availableUnits: number;
    bookedUnits: number;
    reservedUnits: number;
    soldUnits: number;
    blockedUnits: number;
    authoritativeSource: 'properties';
    lastUpdatedAt: string | null;
  };
  anomalies: DetectedBusinessAnomaly[];
  forecastEligibility: ForecastEligibilityResult;
  limitations: string[];
  metricDefinitionsUsed: string[];
}

export interface EmployeePerformanceReport {
  generatedAt: string;
  reportingPeriod: { from: string | null; to: string | null };
  employees: Array<{
    employeeId: string;
    employeeName: string;
    assignedFollowups: number;
    completedFollowups: number;
    overdueFollowups: number;
    pendingFollowups: number;
    followupDisciplinePct: number | null;
    loggedActivities: number;
    callsAndMeetings: number;
    attributedCustomersCount: number;
    attributedSalesCount: number;
    attributedBookingValue: number | null;
    sampleSizeNote: string | null;
  }>;
  unassignedFollowupsCount: number;
  unassignedOverdueCount: number;
  fairnessNotice: string;
}

function toMonthKey(isoOrDate: string | null | undefined): string | null {
  if (!isoOrDate) return null;
  const s = String(isoOrDate).trim();
  const m = s.match(/^(\d{4})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}`;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function toQuarterKey(monthKey: string): string {
  const [y, m] = monthKey.split('-').map(Number);
  const q = Math.floor((m - 1) / 3) + 1;
  return `${y}-Q${q}`;
}

function pct(num: number, denom: number): number | null {
  if (!denom || denom <= 0) return null;
  return Number(((num / denom) * 100).toFixed(1));
}

function deltaPct(curr: number, prev: number): number | null {
  if (prev <= 0) return null;
  return Number((((curr - prev) / prev) * 100).toFixed(1));
}

function normalizePhoneContact(val: string | null | undefined): string {
  return String(val || '').replace(/\D/g, '').slice(-10);
}

export const salesIntelligenceService = {
  async getSalesOverview(
    ctx: ScopeContext,
    opts: { from?: string | null; to?: string | null; compare?: 'previous_period' | 'yoy' } = {}
  ): Promise<SalesOverviewReport> {
    assertStaffContext(ctx);
    const orgId = ctx.organizationId;
    const now = new Date();
    const fromIso = opts.from && !Number.isNaN(Date.parse(opts.from)) ? new Date(opts.from).toISOString() : null;
    const toIso = opts.to && !Number.isNaN(Date.parse(opts.to)) ? new Date(opts.to).toISOString() : null;
    const ninetyDaysAgoMs = now.getTime() - 90 * 86_400_000;

    let purchases: any[] = [];
    let customers: any[] = [];
    let contacts: any[] = [];
    let enquiries: any[] = [];
    let projects: any[] = [];
    let properties: any[] = [];
    let activities: any[] = [];
    let followups: any[] = [];

    if (isPostgresEnabled()) {
      await runScopedRead(ctx, async db => {
        const safeOptionalQuery = async (spName: string, sql: string, params: unknown[]) => {
          try {
            await db.query(`SAVEPOINT ${spName}`);
            const res = await db.query<any>(sql, params);
            await db.query(`RELEASE SAVEPOINT ${spName}`);
            return res.rows;
          } catch {
            try { await db.query(`ROLLBACK TO SAVEPOINT ${spName}`); } catch {}
            return [];
          }
        };
        const pRes = await db.query<any>(
          `SELECT id, customer_id, project_id, project_name_raw, amount, currency, transaction_status,
                  COALESCE(purchase_date::text, created_at::text) AS effective_date,
                  purchase_date IS NULL AS missing_purchase_date
           FROM customer_purchases WHERE organization_id = $1::uuid`,
          [orgId]
        );
        const cRes = await db.query<any>(
          `SELECT id, customer_name, customer_status, created_at FROM customers
           WHERE organization_id = $1::uuid AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL`,
          [orgId]
        );
        const ccRes = await db.query<any>(
          `SELECT customer_id, contact_type, COALESCE(normalized_value, raw_value) AS val FROM customer_contacts WHERE organization_id = $1::uuid`,
          [orgId]
        );
        purchases = pRes.rows;
        customers = cRes.rows;
        contacts = ccRes.rows;
        enquiries = await safeOptionalQuery(
          'sp_si_enquiries',
          `SELECT id, customer_email, customer_phone, project_id, source, created_at FROM enquiries WHERE organization_id = $1::uuid`,
          [orgId]
        );
        projects = await safeOptionalQuery(
          'sp_si_projects',
          `SELECT id, name FROM projects WHERE organization_id = $1::uuid`,
          [orgId]
        );
        properties = await safeOptionalQuery(
          'sp_si_properties',
          `SELECT id, project_id, status, price, updated_at FROM properties WHERE organization_id = $1::uuid AND COALESCE(is_archived, FALSE) = FALSE`,
          [orgId]
        );
        activities = await safeOptionalQuery(
          'sp_si_activities',
          `SELECT customer_id, COALESCE(occurred_at, created_at) AS occurred_at FROM customer_activities WHERE organization_id = $1::uuid`,
          [orgId]
        );
        followups = await safeOptionalQuery(
          'sp_si_followups',
          `SELECT id, status, due_at FROM customer_followups WHERE organization_id = $1::uuid`,
          [orgId]
        );
      });
    } else {
      const db = getDb();
      purchases = db
        .prepare(
          `SELECT id, customer_id, project_id, project_name_raw, amount, currency, transaction_status,
                  COALESCE(purchase_date, created_at) AS effective_date,
                  CASE WHEN purchase_date IS NULL THEN 1 ELSE 0 END AS missing_purchase_date
           FROM customer_purchases WHERE organization_id = ?`
        )
        .all(orgId) as any[];
      customers = db
        .prepare(
          `SELECT id, customer_name, customer_status, created_at FROM customers
           WHERE organization_id = ? AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL`
        )
        .all(orgId) as any[];
      contacts = db
        .prepare(`SELECT customer_id, contact_type, COALESCE(normalized_value, raw_value) AS val FROM customer_contacts WHERE organization_id = ?`)
        .all(orgId) as any[];
      try {
        enquiries = db.prepare(`SELECT id, customer_email, customer_phone, project_id, source, created_at FROM enquiries WHERE organization_id = ?`).all(orgId) as any[];
      } catch {
        try {
          enquiries = db.prepare(`SELECT id, customer_email, customer_phone, project_id, NULL AS source, created_at FROM enquiries WHERE organization_id = ?`).all(orgId) as any[];
        } catch {}
      }
      try {
        projects = db.prepare(`SELECT id, name FROM projects WHERE organization_id = ?`).all(orgId) as any[];
      } catch {}
      try {
        properties = db
          .prepare(`SELECT id, project_id, status, price, updated_at FROM properties WHERE organization_id = ? AND COALESCE(is_archived, 0) = 0`)
          .all(orgId) as any[];
      } catch {
        try {
          properties = db.prepare(`SELECT id, project_id, status, price, updated_at FROM properties WHERE organization_id = ?`).all(orgId) as any[];
        } catch {}
      }
      try {
        activities = db
          .prepare(`SELECT customer_id, COALESCE(occurred_at, created_at) AS occurred_at FROM customer_activities WHERE organization_id = ?`)
          .all(orgId) as any[];
      } catch {}
      try {
        followups = db.prepare(`SELECT id, status, due_at FROM customer_followups WHERE organization_id = ?`).all(orgId) as any[];
      } catch {}
    }

    const nonCancelledAll = purchases.filter(p => String(p.transaction_status || 'RECORDED').toUpperCase() !== 'CANCELLED');
    const inPeriod = nonCancelledAll.filter(p => {
      const ms = Date.parse(String(p.effective_date || ''));
      if (Number.isNaN(ms)) return !fromIso && !toIso;
      if (fromIso && ms < Date.parse(fromIso)) return false;
      if (toIso && ms > Date.parse(toIso)) return false;
      return true;
    });

    const pricedBookings = inPeriod.filter(p => typeof Number(p.amount) === 'number' && Number.isFinite(Number(p.amount)) && Number(p.amount) > 0);
    const missingAmountCount = inPeriod.length - pricedBookings.length;
    const completedBookings = inPeriod.filter(p => String(p.transaction_status || '').toUpperCase() === 'COMPLETED');
    const pricedCompleted = completedBookings.filter(p => Number.isFinite(Number(p.amount)) && Number(p.amount) > 0);

    const grossBookingSum = pricedBookings.reduce((s, p) => s + Number(p.amount), 0);
    const recognizedSum = pricedCompleted.reduce((s, p) => s + Number(p.amount), 0);
    const grossBookingValue = inPeriod.length === 0 ? 0 : pricedBookings.length > 0 ? grossBookingSum : null;
    const recognizedRevenue = pricedCompleted.length > 0 ? recognizedSum : null;
    const averageBookingValue = pricedBookings.length > 0 ? Math.round(grossBookingSum / pricedBookings.length) : null;
    const averageTransactionValue = pricedCompleted.length > 0 ? Math.round(recognizedSum / pricedCompleted.length) : null;

    // Buyers, repeat purchase rate, and top-10% concentration
    const spendByCustomer = new Map<string, { count: number; value: number }>();
    for (const p of inPeriod) {
      const cid = String(p.customer_id);
      const cur = spendByCustomer.get(cid) || { count: 0, value: 0 };
      cur.count += 1;
      const amt = Number(p.amount);
      if (Number.isFinite(amt) && amt > 0) cur.value += amt;
      spendByCustomer.set(cid, cur);
    }
    const uniqueBuyersCount = spendByCustomer.size;
    const repeatBuyersCount = Array.from(spendByCustomer.values()).filter(v => v.count >= 2).length;
    const repeatPurchaseRatePct = pct(repeatBuyersCount, uniqueBuyersCount);

    let revenueConcentrationTop10Pct: number | null = null;
    const customerValues = Array.from(spendByCustomer.values())
      .map(v => v.value)
      .filter(v => v > 0)
      .sort((a, b) => b - a);
    if (customerValues.length >= 2 && grossBookingSum > 0) {
      const topN = Math.max(1, Math.ceil(customerValues.length * 0.1));
      const topSum = customerValues.slice(0, topN).reduce((s, v) => s + v, 0);
      revenueConcentrationTop10Pct = pct(topSum, grossBookingSum);
    }

    // 90-day active customer retention rate
    const activeCustIds = new Set(customers.map(c => String(c.id)));
    const recentInteractedIds = new Set<string>();
    for (const a of activities) {
      const ms = Date.parse(String(a.occurred_at || ''));
      if (!Number.isNaN(ms) && ms >= ninetyDaysAgoMs && activeCustIds.has(String(a.customer_id))) {
        recentInteractedIds.add(String(a.customer_id));
      }
    }
    for (const p of nonCancelledAll) {
      const ms = Date.parse(String(p.effective_date || ''));
      if (!Number.isNaN(ms) && ms >= ninetyDaysAgoMs && activeCustIds.has(String(p.customer_id))) {
        recentInteractedIds.add(String(p.customer_id));
      }
    }
    const customerRetention90dPct = pct(recentInteractedIds.size, activeCustIds.size);

    // Lead-to-booking conversion & acquisition source breakdown
    const allBuyerIds = new Set(nonCancelledAll.map(p => String(p.customer_id)));
    const buyerEmails = new Set<string>();
    const buyerPhones = new Set<string>();
    for (const cc of contacts) {
      if (!allBuyerIds.has(String(cc.customer_id))) continue;
      const t = String(cc.contact_type || '').toUpperCase();
      const v = String(cc.val || '').trim().toLowerCase();
      if (t.includes('EMAIL') && v) buyerEmails.add(v);
      if (t.includes('PHONE') && v) {
        const pNorm = normalizePhoneContact(v);
        if (pNorm.length >= 7) buyerPhones.add(pNorm);
      }
    }

    let convertedEnquiries = 0;
    const sourceStats = new Map<string, { enquiryCount: number; convertedCount: number }>();
    for (const e of enquiries) {
      const src = String(e.source || 'UNSPECIFIED').trim() || 'UNSPECIFIED';
      const entry = sourceStats.get(src) || { enquiryCount: 0, convertedCount: 0 };
      entry.enquiryCount += 1;
      const eEmail = String(e.customer_email || '').trim().toLowerCase();
      const ePhone = normalizePhoneContact(e.customer_phone);
      const isConverted = (eEmail && buyerEmails.has(eEmail)) || (ePhone.length >= 7 && buyerPhones.has(ePhone));
      if (isConverted) {
        convertedEnquiries += 1;
        entry.convertedCount += 1;
      }
      sourceStats.set(src, entry);
    }
    const leadToBookingConversionPct = pct(convertedEnquiries, enquiries.length);
    const acquisitionSources = Array.from(sourceStats.entries())
      .map(([source, s]) => ({
        source,
        enquiryCount: s.enquiryCount,
        convertedCount: s.convertedCount,
        conversionRatePct: pct(s.convertedCount, s.enquiryCount),
      }))
      .sort((a, b) => b.enquiryCount - a.enquiryCount);

    // Monthly & quarterly series (built across all non-cancelled purchases for trend/forecast continuity)
    const monthMap = new Map<string, MonthlySalesPoint>();
    for (const p of nonCancelledAll) {
      const mk = toMonthKey(p.effective_date);
      if (!mk) continue;
      const cur = monthMap.get(mk) || { month: mk, salesCount: 0, grossBookingValue: 0, recognizedRevenue: 0 };
      cur.salesCount += 1;
      const amt = Number(p.amount);
      if (Number.isFinite(amt) && amt > 0) {
        cur.grossBookingValue += amt;
        if (String(p.transaction_status || '').toUpperCase() === 'COMPLETED') {
          cur.recognizedRevenue += amt;
        }
      }
      monthMap.set(mk, cur);
    }
    const monthlySeries = Array.from(monthMap.values()).sort((a, b) => a.month.localeCompare(b.month));

    const quarterMap = new Map<string, { quarter: string; salesCount: number; grossBookingValue: number; recognizedRevenue: number }>();
    for (const m of monthlySeries) {
      const qk = toQuarterKey(m.month);
      const cur = quarterMap.get(qk) || { quarter: qk, salesCount: 0, grossBookingValue: 0, recognizedRevenue: 0 };
      cur.salesCount += m.salesCount;
      cur.grossBookingValue += m.grossBookingValue;
      cur.recognizedRevenue += m.recognizedRevenue;
      quarterMap.set(qk, cur);
    }
    const quarterlySeries = Array.from(quarterMap.values()).sort((a, b) => a.quarter.localeCompare(b.quarter));

    // Period comparison (YoY or Previous Month / Previous Window)
    let periodComparison: SalesOverviewReport['periodComparison'] = null;
    if (opts.compare === 'yoy' && monthlySeries.length >= 2) {
      const latest = monthlySeries[monthlySeries.length - 1];
      const [ly, lm] = latest.month.split('-').map(Number);
      const prevYearMonth = `${ly - 1}-${String(lm).padStart(2, '0')}`;
      const prior = monthMap.get(prevYearMonth) || { month: prevYearMonth, salesCount: 0, grossBookingValue: 0, recognizedRevenue: 0 };
      periodComparison = {
        mode: 'YOY',
        currentPeriodLabel: latest.month,
        previousPeriodLabel: prevYearMonth,
        currentBookingValue: latest.grossBookingValue,
        previousBookingValue: prior.grossBookingValue,
        bookingValueDeltaPct: deltaPct(latest.grossBookingValue, prior.grossBookingValue),
        currentSalesCount: latest.salesCount,
        previousSalesCount: prior.salesCount,
        salesCountDeltaPct: deltaPct(latest.salesCount, prior.salesCount),
      };
    } else if (monthlySeries.length >= 2) {
      const curr = monthlySeries[monthlySeries.length - 1];
      const prev = monthlySeries[monthlySeries.length - 2];
      periodComparison = {
        mode: 'PREVIOUS_PERIOD',
        currentPeriodLabel: curr.month,
        previousPeriodLabel: prev.month,
        currentBookingValue: curr.grossBookingValue,
        previousBookingValue: prev.grossBookingValue,
        bookingValueDeltaPct: deltaPct(curr.grossBookingValue, prev.grossBookingValue),
        currentSalesCount: curr.salesCount,
        previousSalesCount: prev.salesCount,
        salesCountDeltaPct: deltaPct(curr.salesCount, prev.salesCount),
      };
    }

    // Authoritative inventory & project-wise sales breakdown
    const projNameById = new Map<string, string>();
    for (const prj of projects) projNameById.set(String(prj.id), String(prj.name));

    const projStats = new Map<
      string,
      {
        projectId: string | null;
        projectName: string;
        salesCount: number;
        grossBookingValue: number;
        recognizedRevenue: number;
        totalUnits: number;
        availableUnits: number;
        bookedUnits: number;
        soldUnits: number;
        reservedUnits: number;
        inventoryLastUpdatedAt: string | null;
      }
    >();
    const ensureProj = (pid: string | null, rawName?: string | null) => {
      const key = pid ? `id:${pid}` : `name:${String(rawName || 'Unassigned Project').trim().toLowerCase()}`;
      let entry = projStats.get(key);
      if (!entry) {
        entry = {
          projectId: pid,
          projectName: (pid && projNameById.get(pid)) || String(rawName || 'Unassigned Project').trim() || 'Unassigned Project',
          salesCount: 0,
          grossBookingValue: 0,
          recognizedRevenue: 0,
          totalUnits: 0,
          availableUnits: 0,
          bookedUnits: 0,
          soldUnits: 0,
          reservedUnits: 0,
          inventoryLastUpdatedAt: null,
        };
        projStats.set(key, entry);
      }
      return entry;
    };

    for (const prj of projects) ensureProj(String(prj.id), String(prj.name));

    let invAvailable = 0;
    let invBooked = 0;
    let invReserved = 0;
    let invSold = 0;
    let invBlocked = 0;
    let latestInvUpdate: string | null = null;

    for (const prop of properties) {
      const entry = ensureProj(prop.project_id ? String(prop.project_id) : null, null);
      const st = String(prop.status || '').toUpperCase();
      entry.totalUnits += 1;
      if (st === 'AVAILABLE') {
        entry.availableUnits += 1;
        invAvailable += 1;
      } else if (st === 'BOOKED') {
        entry.bookedUnits += 1;
        invBooked += 1;
      } else if (st === 'RESERVED') {
        entry.reservedUnits += 1;
        invReserved += 1;
      } else if (st === 'SOLD' || st === 'REGISTERED') {
        entry.soldUnits += 1;
        invSold += 1;
      } else if (st === 'BLOCKED') {
        invBlocked += 1;
      }
      const upd = prop.updated_at ? String(prop.updated_at) : null;
      if (upd && (!entry.inventoryLastUpdatedAt || upd > entry.inventoryLastUpdatedAt)) {
        entry.inventoryLastUpdatedAt = upd;
      }
      if (upd && (!latestInvUpdate || upd > latestInvUpdate)) {
        latestInvUpdate = upd;
      }
    }

    for (const p of inPeriod) {
      const entry = ensureProj(p.project_id ? String(p.project_id) : null, p.project_name_raw);
      entry.salesCount += 1;
      const amt = Number(p.amount);
      if (Number.isFinite(amt) && amt > 0) {
        entry.grossBookingValue += amt;
        if (String(p.transaction_status || '').toUpperCase() === 'COMPLETED') {
          entry.recognizedRevenue += amt;
        }
      }
    }

    const projectPerformance = Array.from(projStats.values())
      .map(p => ({
        ...p,
        unsoldRatePct: p.totalUnits > 0 ? pct(p.availableUnits, p.totalUnits) : null,
      }))
      .sort((a, b) => b.grossBookingValue - a.grossBookingValue || b.salesCount - a.salesCount || b.totalUnits - a.totalUnits);

    const openFollowups = followups.filter(f => ['OPEN', 'PENDING'].includes(String(f.status || '').toUpperCase()));
    const overdueFollowupCount = openFollowups.filter(f => {
      const ms = Date.parse(String(f.due_at || ''));
      return !Number.isNaN(ms) && ms < now.getTime();
    }).length;

    const anomalies = detectPeriodAnomalies({
      monthlySeries,
      overdueFollowupCount,
      totalOpenFollowups: openFollowups.length,
      top10ConcentrationPct: revenueConcentrationTop10Pct,
    });
    const forecastEligibility = assessForecastEligibility(monthlySeries);

    const limitations: string[] = [];
    if (missingAmountCount > 0) {
      limitations.push(`${missingAmountCount} booking/purchase record(s) have missing monetary amounts and were excluded from value sums.`);
    }
    const missingDatesCount = inPeriod.filter(p => Boolean(p.missing_purchase_date)).length;
    if (missingDatesCount > 0) {
      limitations.push(`${missingDatesCount} purchase record(s) lacked purchase_date and used created_at for period grouping.`);
    }
    if (recognizedRevenue === null && inPeriod.length > 0) {
      limitations.push('No transactions are explicitly marked COMPLETED with a recorded amount; recognizedRevenue is reported as null rather than substituting booking value.');
    }
    if (enquiries.length === 0) {
      limitations.push('No enquiries recorded yet; lead-to-booking conversion rate is unavailable (null).');
    }

    const currency = String(inPeriod[0]?.currency || 'INR');

    return {
      generatedAt: now.toISOString(),
      reportingPeriod: { from: fromIso, to: toIso },
      currency,
      recordsAnalyzed: {
        purchases: inPeriod.length,
        customers: customers.length,
        enquiries: enquiries.length,
        projects: projects.length,
        properties: properties.length,
      },
      metrics: {
        totalSalesCount: inPeriod.length,
        completedSalesCount: completedBookings.length,
        grossBookingValue,
        recognizedRevenue,
        missingAmountCount,
        averageBookingValue,
        averageTransactionValue,
        uniqueBuyersCount,
        repeatBuyersCount,
        repeatPurchaseRatePct,
        customerRetention90dPct,
        leadToBookingConversionPct,
        revenueConcentrationTop10Pct,
      },
      periodComparison,
      monthlySeries,
      quarterlySeries,
      projectPerformance,
      acquisitionSources,
      inventorySummary: {
        totalUnits: properties.length,
        availableUnits: invAvailable,
        bookedUnits: invBooked,
        reservedUnits: invReserved,
        soldUnits: invSold,
        blockedUnits: invBlocked,
        authoritativeSource: 'properties',
        lastUpdatedAt: latestInvUpdate,
      },
      anomalies,
      forecastEligibility,
      limitations,
      metricDefinitionsUsed: Object.keys(METRIC_REGISTRY).filter(k => k !== 'employee_followup_discipline'),
    };
  },

  /**
   * Employee Performance Intelligence — strictly restricted to authorized managers (`org:manage`).
   */
  async getEmployeePerformance(
    ctx: ScopeContext,
    opts: { from?: string | null; to?: string | null } = {}
  ): Promise<EmployeePerformanceReport> {
    assertStaffContext(ctx);
    if (ctx.source === 'staff' && !(ctx.permissions || []).includes('org:manage')) {
      throw new TenantDomainError(
        403,
        'EMPLOYEE_ANALYTICS_FORBIDDEN',
        "Management permission ('org:manage') is required to inspect employee performance intelligence."
      );
    }

    const orgId = ctx.organizationId;
    const now = new Date();
    const fromMs = opts.from && !Number.isNaN(Date.parse(opts.from)) ? Date.parse(opts.from) : null;
    const toMs = opts.to && !Number.isNaN(Date.parse(opts.to)) ? Date.parse(opts.to) : null;

    let followups: any[] = [];
    let activities: any[] = [];
    let purchases: any[] = [];
    let users: Array<{ id: string; display_name: string | null; email: string | null }> = [];

    if (isPostgresEnabled()) {
      await runScopedRead(ctx, async db => {
        const fRes = await db.query<any>(
          `SELECT id, customer_id, assigned_to_user_id, status, due_at, created_at FROM customer_followups WHERE organization_id = $1::uuid`,
          [orgId]
        );
        const aRes = await db.query<any>(
          `SELECT id, customer_id, activity_type, performed_by, COALESCE(occurred_at, created_at) AS occurred_at FROM customer_activities WHERE organization_id = $1::uuid`,
          [orgId]
        );
        const pRes = await db.query<any>(
          `SELECT id, customer_id, amount, transaction_status, COALESCE(purchase_date::text, created_at::text) AS effective_date FROM customer_purchases WHERE organization_id = $1::uuid`,
          [orgId]
        );
        let uRows: any[] = [];
        try {
          await db.query(`SAVEPOINT sp_si_users`);
          const uRes = await db.query<any>(
            `SELECT u.id, u.full_name AS display_name, u.email FROM platform_users u
             JOIN organization_memberships m ON m.user_id = u.id
             WHERE m.organization_id = $1::uuid`,
            [orgId]
          );
          await db.query(`RELEASE SAVEPOINT sp_si_users`);
          uRows = uRes.rows;
        } catch {
          try { await db.query(`ROLLBACK TO SAVEPOINT sp_si_users`); } catch {}
          uRows = [];
        }
        followups = fRes.rows;
        activities = aRes.rows;
        purchases = pRes.rows;
        users = uRows;
      });
    } else {
      const db = getDb();
      followups = db
        .prepare(`SELECT id, customer_id, assigned_to_user_id, status, due_at, created_at FROM customer_followups WHERE organization_id = ?`)
        .all(orgId) as any[];
      activities = db
        .prepare(`SELECT id, customer_id, activity_type, performed_by, COALESCE(occurred_at, created_at) AS occurred_at FROM customer_activities WHERE organization_id = ?`)
        .all(orgId) as any[];
      purchases = db
        .prepare(`SELECT id, customer_id, amount, transaction_status, COALESCE(purchase_date, created_at) AS effective_date FROM customer_purchases WHERE organization_id = ?`)
        .all(orgId) as any[];
      try {
        users = db
          .prepare(
            `SELECT u.id, u.display_name, u.email FROM saas_users u
             JOIN saas_memberships m ON m.user_id = u.id
             WHERE m.organization_id = ?`
          )
          .all(orgId) as any[];
      } catch {}
    }

    const nameMap = new Map<string, string>();
    for (const u of users) nameMap.set(String(u.id), String(u.display_name || u.email || u.id));

    const stats = new Map<
      string,
      {
        employeeId: string;
        employeeName: string;
        assignedFollowups: number;
        completedFollowups: number;
        overdueFollowups: number;
        pendingFollowups: number;
        loggedActivities: number;
        callsAndMeetings: number;
        customersTouched: Set<string>;
      }
    >();

    const ensureEmp = (id: string) => {
      let e = stats.get(id);
      if (!e) {
        e = {
          employeeId: id,
          employeeName: nameMap.get(id) || `Staff (${id.slice(0, 8)})`,
          assignedFollowups: 0,
          completedFollowups: 0,
          overdueFollowups: 0,
          pendingFollowups: 0,
          loggedActivities: 0,
          callsAndMeetings: 0,
          customersTouched: new Set<string>(),
        };
        stats.set(id, e);
      }
      return e;
    };

    let unassignedFollowupsCount = 0;
    let unassignedOverdueCount = 0;
    const customerOwner = new Map<string, string>();

    for (const f of followups) {
      const fMs = Date.parse(String(f.created_at || f.due_at || ''));
      if (fromMs && !Number.isNaN(fMs) && fMs < fromMs) continue;
      if (toMs && !Number.isNaN(fMs) && fMs > toMs) continue;

      const st = String(f.status || 'PENDING').toUpperCase();
      const dueMs = Date.parse(String(f.due_at || ''));
      const isOverdue = ['OPEN', 'PENDING'].includes(st) && !Number.isNaN(dueMs) && dueMs < now.getTime();
      const assignee = f.assigned_to_user_id ? String(f.assigned_to_user_id) : '';
      if (!assignee || assignee === 'system') {
        unassignedFollowupsCount += 1;
        if (isOverdue) unassignedOverdueCount += 1;
        continue;
      }
      const emp = ensureEmp(assignee);
      emp.assignedFollowups += 1;
      if (f.customer_id) {
        emp.customersTouched.add(String(f.customer_id));
        if (!customerOwner.has(String(f.customer_id))) customerOwner.set(String(f.customer_id), assignee);
      }
      if (st === 'COMPLETED') emp.completedFollowups += 1;
      else if (isOverdue) emp.overdueFollowups += 1;
      else if (['OPEN', 'PENDING'].includes(st)) emp.pendingFollowups += 1;
    }

    for (const a of activities) {
      const aMs = Date.parse(String(a.occurred_at || ''));
      if (fromMs && !Number.isNaN(aMs) && aMs < fromMs) continue;
      if (toMs && !Number.isNaN(aMs) && aMs > toMs) continue;
      const actor = a.performed_by ? String(a.performed_by) : '';
      if (!actor || actor === 'system' || actor === 'automation' || actor === 'customer') continue;
      const emp = ensureEmp(actor);
      emp.loggedActivities += 1;
      const actType = String(a.activity_type || '').toUpperCase();
      if (actType.includes('CALL') || actType.includes('MEETING') || actType.includes('VISIT')) {
        emp.callsAndMeetings += 1;
      }
      if (a.customer_id) {
        emp.customersTouched.add(String(a.customer_id));
        if (!customerOwner.has(String(a.customer_id))) customerOwner.set(String(a.customer_id), actor);
      }
    }

    // Attribute non-cancelled purchases strictly to employees with recorded ownership/interaction (never guessing)
    const salesByEmp = new Map<string, { count: number; value: number; hasAmount: boolean }>();
    for (const p of purchases) {
      if (String(p.transaction_status || '').toUpperCase() === 'CANCELLED') continue;
      const pMs = Date.parse(String(p.effective_date || ''));
      if (fromMs && !Number.isNaN(pMs) && pMs < fromMs) continue;
      if (toMs && !Number.isNaN(pMs) && pMs > toMs) continue;
      const owner = customerOwner.get(String(p.customer_id));
      if (!owner) continue;
      const cur = salesByEmp.get(owner) || { count: 0, value: 0, hasAmount: false };
      cur.count += 1;
      const amt = Number(p.amount);
      if (Number.isFinite(amt) && amt > 0) {
        cur.value += amt;
        cur.hasAmount = true;
      }
      salesByEmp.set(owner, cur);
    }

    const employees = Array.from(stats.values())
      .map(e => {
        const dueOrDone = e.completedFollowups + e.overdueFollowups;
        const discPct = pct(e.completedFollowups, dueOrDone);
        const s = salesByEmp.get(e.employeeId);
        return {
          employeeId: e.employeeId,
          employeeName: e.employeeName,
          assignedFollowups: e.assignedFollowups,
          completedFollowups: e.completedFollowups,
          overdueFollowups: e.overdueFollowups,
          pendingFollowups: e.pendingFollowups,
          followupDisciplinePct: discPct,
          loggedActivities: e.loggedActivities,
          callsAndMeetings: e.callsAndMeetings,
          attributedCustomersCount: e.customersTouched.size,
          attributedSalesCount: s?.count || 0,
          attributedBookingValue: s?.hasAmount ? s.value : null,
          sampleSizeNote:
            dueOrDone < 5
              ? `Small follow-up sample (${dueOrDone} due/completed task(s)); interpret discipline rate with context.`
              : null,
        };
      })
      .sort((a, b) => b.overdueFollowups - a.overdueFollowups || b.assignedFollowups - a.assignedFollowups);

    return {
      generatedAt: now.toISOString(),
      reportingPeriod: {
        from: fromMs ? new Date(fromMs).toISOString() : null,
        to: toMs ? new Date(toMs).toISOString() : null,
      },
      employees,
      unassignedFollowupsCount,
      unassignedOverdueCount,
      fairnessNotice:
        'Employee metrics reflect recorded follow-ups, logged activities, and customer-attributed purchases only. Small sample sizes are explicitly flagged to avoid unfair rankings.',
    };
  },
};

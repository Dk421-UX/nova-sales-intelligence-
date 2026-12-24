/**
 * Milestone 5 (Stage 3G) — Centralized Deterministic Business Metric Registry
 *
 * Single source of truth for metric names, business definitions, formulas, source tables,
 * null handling, currency/timezone rules, and RBAC permissions across dashboards,
 * Excel intelligence exports, and AI Business Intelligence tools.
 *
 * Guarantees:
 * - Zero divergence between UI numbers, Excel exports, and AI assistant answers.
 * - Strict separation between Gross Booking Value and Recognized/Completed Revenue.
 * - Strict separation between unavailable data (`null`) and verified zero (`0`).
 * - Honest forecast eligibility gating (`INSUFFICIENT_DATA` when history is inadequate).
 */
import type { ScopeContext } from '../../repositories/types.ts';
import type { PermissionKey } from '../tenant/types.ts';

export interface MetricDefinition {
  key: string;
  name: string;
  category: 'SALES' | 'RETENTION' | 'INVENTORY' | 'EMPLOYEE' | 'CONVERSION';
  businessMeaning: string;
  formula: string;
  sourceTables: readonly string[];
  filters: string;
  timezone: 'UTC' | 'ORG_LOCAL';
  currencyHandling: string;
  aggregationMethod: 'COUNT' | 'SUM' | 'AVG' | 'RATIO' | 'PERCENTAGE' | 'DISTRIBUTION';
  nullBehavior: string;
  requiredPermissions: readonly PermissionKey[];
  limitations: string;
}

export const METRIC_REGISTRY: Record<string, MetricDefinition> = {
  total_sales_count: {
    key: 'total_sales_count',
    name: 'Total Recorded Sales & Bookings',
    category: 'SALES',
    businessMeaning: 'Total number of non-cancelled purchase/booking records in the selected reporting period.',
    formula: "COUNT(customer_purchases.id) WHERE transaction_status <> 'CANCELLED'",
    sourceTables: ['customer_purchases'],
    filters: "organization_id = current_org AND UPPER(COALESCE(transaction_status, 'RECORDED')) <> 'CANCELLED'",
    timezone: 'UTC',
    currencyHandling: 'Not applicable (count)',
    aggregationMethod: 'COUNT',
    nullBehavior: 'Returns 0 when zero non-cancelled purchase rows exist in the period.',
    requiredPermissions: ['org:read', 'projects:read'],
    limitations: 'Includes booked, agreement-signed, recorded, and completed transactions; see recognized_revenue for completed-only revenue.',
  },
  gross_booking_value: {
    key: 'gross_booking_value',
    name: 'Gross Booking Value',
    category: 'SALES',
    businessMeaning: 'Total monetary value of all non-cancelled bookings and purchases with recorded positive amounts.',
    formula: "SUM(customer_purchases.amount) WHERE transaction_status <> 'CANCELLED' AND amount > 0",
    sourceTables: ['customer_purchases'],
    filters: "organization_id = current_org AND UPPER(COALESCE(transaction_status, 'RECORDED')) <> 'CANCELLED' AND amount > 0",
    timezone: 'UTC',
    currencyHandling: 'Preserves workspace primary currency (default INR); records with missing/null amount are excluded and counted separately.',
    aggregationMethod: 'SUM',
    nullBehavior: 'Returns null when transactions exist but zero have recorded amounts; returns 0 when zero transactions exist.',
    requiredPermissions: ['org:read', 'projects:read'],
    limitations: 'Booking value is NOT collected cash or recognized accounting revenue.',
  },
  recognized_revenue: {
    key: 'recognized_revenue',
    name: 'Recognized (Completed) Revenue',
    category: 'SALES',
    businessMeaning: 'Monetary sum strictly of transactions explicitly marked COMPLETED with a recorded amount.',
    formula: "SUM(customer_purchases.amount) WHERE UPPER(transaction_status) = 'COMPLETED' AND amount > 0",
    sourceTables: ['customer_purchases'],
    filters: "organization_id = current_org AND UPPER(transaction_status) = 'COMPLETED' AND amount > 0",
    timezone: 'UTC',
    currencyHandling: 'Preserves workspace primary currency (default INR).',
    aggregationMethod: 'SUM',
    nullBehavior: 'Returns null if no COMPLETED transactions with recorded amounts exist so booking value is never mislabelled as realized revenue.',
    requiredPermissions: ['org:read', 'projects:read'],
    limitations: 'Requires disciplined transaction_status updates to COMPLETED; does not infer collected payment installments not recorded in the database.',
  },
  monthly_sales: {
    key: 'monthly_sales',
    name: 'Monthly Sales Trend',
    category: 'SALES',
    businessMeaning: 'Month-by-month count, gross booking value, and recognized revenue grouped by YYYY-MM.',
    formula: "GROUP BY strftime('%Y-%m', COALESCE(purchase_date, created_at))",
    sourceTables: ['customer_purchases'],
    filters: "organization_id = current_org AND transaction_status <> 'CANCELLED'",
    timezone: 'UTC',
    currencyHandling: 'Workspace primary currency (default INR).',
    aggregationMethod: 'SUM',
    nullBehavior: 'Missing calendar months are reported as zero-activity gaps rather than fabricated interpolations.',
    requiredPermissions: ['org:read', 'projects:read'],
    limitations: 'Rows missing purchase_date fall back to created_at and are flagged in data-quality notes.',
  },
  quarterly_sales: {
    key: 'quarterly_sales',
    name: 'Quarterly Sales Summary',
    category: 'SALES',
    businessMeaning: 'Calendar-quarter (YYYY-Q1..Q4) aggregation of sales count, booking value, and recognized revenue.',
    formula: 'SUM(amount), COUNT(id) grouped by calendar quarter of COALESCE(purchase_date, created_at)',
    sourceTables: ['customer_purchases'],
    filters: "organization_id = current_org AND transaction_status <> 'CANCELLED'",
    timezone: 'UTC',
    currencyHandling: 'Workspace primary currency (default INR).',
    aggregationMethod: 'SUM',
    nullBehavior: 'Quarters with no recorded purchases are omitted from actuals unless inside an explicit range.',
    requiredPermissions: ['org:read', 'projects:read'],
    limitations: 'Uses calendar quarters (Jan–Mar = Q1).',
  },
  yoy_sales_comparison: {
    key: 'yoy_sales_comparison',
    name: 'Year-over-Year (YoY) Sales Comparison',
    category: 'SALES',
    businessMeaning: 'Percentage and absolute change comparing the selected period against the exact same dates one year prior.',
    formula: '((current_value - prior_year_value) / prior_year_value) * 100',
    sourceTables: ['customer_purchases'],
    filters: 'Identical status/org filters across current and prior-year windows',
    timezone: 'UTC',
    currencyHandling: 'Workspace primary currency (default INR).',
    aggregationMethod: 'PERCENTAGE',
    nullBehavior: 'Returns null percentage change when prior_year_value is 0 or unavailable (never divides by zero or invents 100%).',
    requiredPermissions: ['org:read', 'projects:read'],
    limitations: 'Requires historical records in the prior-year window.',
  },
  average_transaction_value: {
    key: 'average_transaction_value',
    name: 'Average Completed Transaction Value (ATV)',
    category: 'SALES',
    businessMeaning: 'Mean monetary value across COMPLETED transactions that have a recorded positive amount.',
    formula: "SUM(amount WHERE COMPLETED & amount > 0) / COUNT(id WHERE COMPLETED & amount > 0)",
    sourceTables: ['customer_purchases'],
    filters: "organization_id = current_org AND UPPER(transaction_status) = 'COMPLETED' AND amount > 0",
    timezone: 'UTC',
    currencyHandling: 'Workspace primary currency (default INR).',
    aggregationMethod: 'AVG',
    nullBehavior: 'Returns null when 0 completed transactions with recorded amounts exist.',
    requiredPermissions: ['org:read', 'projects:read'],
    limitations: 'Sensitive to high-value luxury/commercial outliers; inspect revenue concentration alongside ATV.',
  },
  average_booking_value: {
    key: 'average_booking_value',
    name: 'Average Booking Value (ABV)',
    category: 'SALES',
    businessMeaning: 'Mean monetary value across all non-cancelled bookings/purchases with recorded positive amounts.',
    formula: "SUM(amount WHERE <> CANCELLED & amount > 0) / COUNT(id WHERE <> CANCELLED & amount > 0)",
    sourceTables: ['customer_purchases'],
    filters: "organization_id = current_org AND transaction_status <> 'CANCELLED' AND amount > 0",
    timezone: 'UTC',
    currencyHandling: 'Workspace primary currency (default INR).',
    aggregationMethod: 'AVG',
    nullBehavior: 'Returns null when 0 priced non-cancelled bookings exist.',
    requiredPermissions: ['org:read', 'projects:read'],
    limitations: 'Excludes bookings whose amount column is null or 0.',
  },
  lead_to_customer_conversion_rate: {
    key: 'lead_to_customer_conversion_rate',
    name: 'Lead-to-Booking Conversion Rate',
    category: 'CONVERSION',
    businessMeaning: 'Share of recorded leads/enquiries whose contact matches a customer with at least one non-cancelled booking/purchase.',
    formula: '(COUNT(DISTINCT converted_enquiries) / COUNT(enquiries)) * 100',
    sourceTables: ['enquiries', 'customer_contacts', 'customer_purchases'],
    filters: 'organization_id = current_org',
    timezone: 'UTC',
    currencyHandling: 'Percentage (0–100%)',
    aggregationMethod: 'PERCENTAGE',
    nullBehavior: 'Returns null when 0 enquiries are recorded (distinguishes unavailable funnel data from 0% conversion).',
    requiredPermissions: ['org:read', 'projects:read'],
    limitations: 'Matches enquiries via normalized email/phone; offline walk-ins not logged in enquiries are excluded.',
  },
  repeat_purchase_rate: {
    key: 'repeat_purchase_rate',
    name: 'Repeat Purchase Rate',
    category: 'RETENTION',
    businessMeaning: 'Percentage of unique buyers who have recorded 2 or more non-cancelled purchases.',
    formula: '(COUNT(customers with >= 2 non-cancelled purchases) / COUNT(customers with >= 1 non-cancelled purchase)) * 100',
    sourceTables: ['customer_purchases', 'customers'],
    filters: "organization_id = current_org AND customer_status NOT IN ('MERGED','DELETED') AND transaction_status <> 'CANCELLED'",
    timezone: 'UTC',
    currencyHandling: 'Percentage (0–100%)',
    aggregationMethod: 'PERCENTAGE',
    nullBehavior: 'Returns null when 0 unique buyers exist.',
    requiredPermissions: ['org:read', 'projects:read'],
    limitations: 'Unmerged duplicate customer records can understate repeat purchases until resolved in Record Quality.',
  },
  customer_retention_rate: {
    key: 'customer_retention_rate',
    name: 'Active Customer Engagement Rate (90-Day)',
    category: 'RETENTION',
    businessMeaning: 'Percentage of non-merged customers with at least one recorded activity, reply, or purchase within the last 90 days.',
    formula: '(COUNT(customers with recorded interaction in last 90d) / COUNT(active customers)) * 100',
    sourceTables: ['customers', 'customer_activities', 'customer_purchases', 'customer_reply_classifications'],
    filters: "organization_id = current_org AND customer_status NOT IN ('MERGED','DELETED') AND deleted_at IS NULL",
    timezone: 'UTC',
    currencyHandling: 'Percentage (0–100%)',
    aggregationMethod: 'PERCENTAGE',
    nullBehavior: 'Returns null when 0 active customers exist.',
    requiredPermissions: ['org:read', 'projects:read'],
    limitations: 'Reflects recorded workspace interactions; unlogged offline phone calls are not counted.',
  },
  revenue_concentration_top10_pct: {
    key: 'revenue_concentration_top10_pct',
    name: 'Top-10% Customer Revenue Concentration',
    category: 'SALES',
    businessMeaning: 'Share of gross booking value attributable to the top 10% (minimum 1) highest-spending customers.',
    formula: '(SUM(top ceil(0.10 * N) customers booking value) / total_gross_booking_value) * 100',
    sourceTables: ['customer_purchases', 'customers'],
    filters: "organization_id = current_org AND transaction_status <> 'CANCELLED' AND amount > 0",
    timezone: 'UTC',
    currencyHandling: 'Percentage (0–100%)',
    aggregationMethod: 'PERCENTAGE',
    nullBehavior: 'Returns null when fewer than 2 paying customers or zero total booking value exist.',
    requiredPermissions: ['org:read', 'projects:read'],
    limitations: 'High concentration highlights key-account dependency risk.',
  },
  acquisition_source_performance: {
    key: 'acquisition_source_performance',
    name: 'Acquisition Source Performance',
    category: 'CONVERSION',
    businessMeaning: 'Enquiry volume and booking conversion rate grouped by recorded acquisition source.',
    formula: 'GROUP BY COALESCE(enquiries.source, provenance.source_type, UNKNOWN)',
    sourceTables: ['enquiries', 'customer_contacts', 'customer_purchases'],
    filters: 'organization_id = current_org',
    timezone: 'UTC',
    currencyHandling: 'Count and percentage',
    aggregationMethod: 'DISTRIBUTION',
    nullBehavior: 'Records without source attribution are grouped explicitly under UNSPECIFIED.',
    requiredPermissions: ['org:read', 'projects:read'],
    limitations: 'Accuracy depends on consistent source tagging during lead capture or spreadsheet import.',
  },
  project_sales_performance: {
    key: 'project_sales_performance',
    name: 'Project-Wise Sales & Inventory Velocity',
    category: 'INVENTORY',
    businessMeaning: 'Per-project recorded bookings, booking value, available/booked/sold units, and unsold share.',
    formula: 'JOIN projects WITH properties + customer_purchases scoped to organization_id',
    sourceTables: ['projects', 'properties', 'customer_purchases'],
    filters: 'organization_id = current_org',
    timezone: 'UTC',
    currencyHandling: 'Workspace primary currency (default INR).',
    aggregationMethod: 'DISTRIBUTION',
    nullBehavior: 'Projects with 0 units report unsoldRatePct = null rather than 0%.',
    requiredPermissions: ['org:read', 'projects:read', 'properties:read'],
    limitations: 'Live inventory counts depend on the latest verified property status update timestamp.',
  },
  inventory_availability: {
    key: 'inventory_availability',
    name: 'Authoritative Inventory Availability',
    category: 'INVENTORY',
    businessMeaning: 'Current live counts of AVAILABLE, BOOKED, RESERVED, SOLD, and BLOCKED units from the properties table.',
    formula: "COUNT(properties.id) GROUP BY UPPER(status) WHERE archived_at IS NULL",
    sourceTables: ['properties', 'projects'],
    filters: 'organization_id = current_org AND is_archived = 0 / archived_at IS NULL',
    timezone: 'UTC',
    currencyHandling: 'Not applicable (count)',
    aggregationMethod: 'DISTRIBUTION',
    nullBehavior: 'Returns 0 per status when no active inventory exists; includes latest updated_at timestamp.',
    requiredPermissions: ['org:read', 'projects:read', 'properties:read'],
    limitations: 'Never inferred from historical spreadsheets; read strictly from authoritative properties records.',
  },
  employee_followup_discipline: {
    key: 'employee_followup_discipline',
    name: 'Employee Follow-up Discipline & Activity',
    category: 'EMPLOYEE',
    businessMeaning: 'Per-employee completed vs overdue follow-ups, logged interactions, and attributed customer activity in the measurement window.',
    formula: '(completed_followups / (completed_followups + overdue_followups)) * 100',
    sourceTables: ['customer_followups', 'customer_activities', 'customers', 'customer_purchases'],
    filters: 'organization_id = current_org; restricted to managers (org:manage)',
    timezone: 'UTC',
    currencyHandling: 'Percentage + counts',
    aggregationMethod: 'PERCENTAGE',
    nullBehavior: 'Returns null when an employee has 0 due/completed follow-ups in the period (never penalizes unassigned staff).',
    requiredPermissions: ['org:manage'],
    limitations: 'Unassigned follow-ups are tracked separately; small sample sizes (<5 tasks) are explicitly flagged to prevent unfair rankings.',
  },
};

export function listAuthorizedMetrics(ctx: ScopeContext): MetricDefinition[] {
  const perms = new Set(ctx.source === 'staff' ? ctx.permissions || [] : ['org:read', 'projects:read', 'properties:read', 'org:manage']);
  return Object.values(METRIC_REGISTRY).filter(m =>
    ctx.source !== 'staff' ? true : m.requiredPermissions.every(p => perms.has(p))
  );
}

export interface MonthlySalesPoint {
  month: string; // YYYY-MM
  salesCount: number;
  grossBookingValue: number;
  recognizedRevenue: number;
}

export interface ForecastEligibilityResult {
  eligible: boolean;
  status: 'INSUFFICIENT_DATA' | 'DETERMINISTIC_PROJECTION';
  dataClassification: 'INSUFFICIENT_DATA' | 'FORECAST';
  historicalMonthsCount: number;
  missingGapMonths: number;
  totalSampleTransactions: number;
  method: string | null;
  forecastPeriod: string | null;
  projectedGrossBookingValue: number | null;
  uncertaintyRange: { low: number; high: number } | null;
  assumptions: string[];
  missingRequirements: string[];
  limitations: string[];
}

/**
 * Strict deterministic forecast eligibility gate.
 * Never fabricates a forecast when history has fewer than 6 populated months,
 * more than 2 missing interior monthly gaps, or fewer than 5 total transactions.
 */
export function assessForecastEligibility(series: MonthlySalesPoint[]): ForecastEligibilityResult {
  const sorted = [...series]
    .filter(p => /^\d{4}-\d{2}$/.test(p.month) && (p.salesCount > 0 || p.grossBookingValue > 0))
    .sort((a, b) => a.month.localeCompare(b.month));

  const totalTx = sorted.reduce((s, p) => s + p.salesCount, 0);
  const missingReqs: string[] = [];

  // Count interior calendar-month gaps
  let gapMonths = 0;
  for (let i = 1; i < sorted.length; i++) {
    const [y1, m1] = sorted[i - 1].month.split('-').map(Number);
    const [y2, m2] = sorted[i].month.split('-').map(Number);
    const diff = (y2 - y1) * 12 + (m2 - m1);
    if (diff > 1) gapMonths += diff - 1;
  }

  if (sorted.length < 6) {
    missingReqs.push(`At least 6 distinct months of recorded sales history are required (currently ${sorted.length}).`);
  }
  if (totalTx < 5) {
    missingReqs.push(`At least 5 non-cancelled sales transactions are required (currently ${totalTx}).`);
  }
  if (gapMonths > 2) {
    missingReqs.push(`Too many missing interior monthly periods (${gapMonths} gap months; maximum allowed is 2).`);
  }

  if (missingReqs.length > 0) {
    return {
      eligible: false,
      status: 'INSUFFICIENT_DATA',
      dataClassification: 'INSUFFICIENT_DATA',
      historicalMonthsCount: sorted.length,
      missingGapMonths: gapMonths,
      totalSampleTransactions: totalTx,
      method: null,
      forecastPeriod: null,
      projectedGrossBookingValue: null,
      uncertaintyRange: null,
      assumptions: [],
      missingRequirements: missingReqs,
      limitations: [
        'Forecast intentionally withheld because historical coverage does not meet minimum statistical reliability thresholds.',
      ],
    };
  }

  // Deterministic Weighted 3-Month Moving Average (weights 0.5, 0.3, 0.2) with empirical std-dev band
  const last3 = sorted.slice(-3);
  const weighted = Math.round(last3[2].grossBookingValue * 0.5 + last3[1].grossBookingValue * 0.3 + last3[0].grossBookingValue * 0.2);
  const vals = sorted.slice(-6).map(p => p.grossBookingValue);
  const mean = vals.reduce((s, v) => s + v, 0) / vals.length;
  const variance = vals.reduce((s, v) => s + (v - mean) ** 2, 0) / vals.length;
  const stdDev = Math.round(Math.sqrt(variance));

  const [lastY, lastM] = sorted[sorted.length - 1].month.split('-').map(Number);
  const nextDate = new Date(Date.UTC(lastY, lastM, 1));
  const nextMonth = `${nextDate.getUTCFullYear()}-${String(nextDate.getUTCMonth() + 1).padStart(2, '0')}`;

  return {
    eligible: true,
    status: 'DETERMINISTIC_PROJECTION',
    dataClassification: 'FORECAST',
    historicalMonthsCount: sorted.length,
    missingGapMonths: gapMonths,
    totalSampleTransactions: totalTx,
    method: 'WEIGHTED_3M_MOVING_AVERAGE_WITH_1SIGMA_BAND',
    forecastPeriod: nextMonth,
    projectedGrossBookingValue: weighted,
    uncertaintyRange: {
      low: Math.max(0, weighted - stdDev),
      high: weighted + stdDev,
    },
    assumptions: [
      'Assumes continuation of recent 3-month booking velocity without major pricing, inventory launch, or seasonal shocks.',
      'Uses gross booking value from non-cancelled purchase records (not cash collection schedule).',
    ],
    missingRequirements: [],
    limitations: [
      'Deterministic trend projection based on workspace history — not a guaranteed revenue outcome or external macroeconomic model.',
    ],
  };
}

export interface DetectedBusinessAnomaly {
  id: string;
  classification: 'STATISTICAL_ANOMALY';
  severity: 'HIGH' | 'MEDIUM' | 'LOW';
  metricKey: string;
  title: string;
  observedDetail: string;
  baselineDetail: string;
  possibleHypotheses: string[];
  disclaimer: string;
}

/**
 * Detects statistically notable period shifts while strictly separating an anomaly observation
 * from a confirmed business root cause.
 */
export function detectPeriodAnomalies(input: {
  monthlySeries: MonthlySalesPoint[];
  overdueFollowupCount: number;
  totalOpenFollowups: number;
  top10ConcentrationPct: number | null;
}): DetectedBusinessAnomaly[] {
  const anomalies: DetectedBusinessAnomaly[] = [];
  const sorted = [...input.monthlySeries].sort((a, b) => a.month.localeCompare(b.month));

  if (sorted.length >= 4) {
    const latest = sorted[sorted.length - 1];
    const baseline = sorted.slice(-4, -1);
    const avgVal = baseline.reduce((s, p) => s + p.grossBookingValue, 0) / baseline.length;
    if (avgVal > 0) {
      const pctDelta = ((latest.grossBookingValue - avgVal) / avgVal) * 100;
      if (pctDelta <= -25) {
        anomalies.push({
          id: `anom_rev_drop_${latest.month}`,
          classification: 'STATISTICAL_ANOMALY',
          severity: pctDelta <= -45 ? 'HIGH' : 'MEDIUM',
          metricKey: 'monthly_sales',
          title: `Unusual booking value dip in ${latest.month} (${pctDelta.toFixed(1)}% vs prior 3-month average)`,
          observedDetail: `${latest.month} recorded ${latest.salesCount} sale(s) totaling ${latest.grossBookingValue.toLocaleString()}.`,
          baselineDetail: `Trailing 3-month average was ${Math.round(avgVal).toLocaleString()}.`,
          possibleHypotheses: [
            'Reduced booking velocity or seasonal slowdown in one or more projects.',
            'Delayed spreadsheet import or unrecorded recent bookings (verify latest data freshness).',
          ],
          disclaimer: 'Statistical anomaly detected from recorded transactions; root cause has not been confirmed automatically.',
        });
      } else if (pctDelta >= 40) {
        anomalies.push({
          id: `anom_rev_spike_${latest.month}`,
          classification: 'STATISTICAL_ANOMALY',
          severity: 'LOW',
          metricKey: 'monthly_sales',
          title: `Notable booking value surge in ${latest.month} (+${pctDelta.toFixed(1)}% vs prior 3-month average)`,
          observedDetail: `${latest.month} recorded ${latest.salesCount} sale(s) totaling ${latest.grossBookingValue.toLocaleString()}.`,
          baselineDetail: `Trailing 3-month average was ${Math.round(avgVal).toLocaleString()}.`,
          possibleHypotheses: [
            'Strong demand from a new project phase, campaign, or high-value deal.',
            'Bulk historical data upload dated to this month — verify import provenance.',
          ],
          disclaimer: 'Statistical surge observed; verify whether driven by organic sales or bulk record imports.',
        });
      }
    }
  }

  if (input.totalOpenFollowups >= 3 && input.overdueFollowupCount / input.totalOpenFollowups >= 0.4) {
    const pct = Math.round((input.overdueFollowupCount / input.totalOpenFollowups) * 100);
    anomalies.push({
      id: 'anom_followup_bottleneck',
      classification: 'STATISTICAL_ANOMALY',
      severity: pct >= 60 ? 'HIGH' : 'MEDIUM',
      metricKey: 'employee_followup_discipline',
      title: `Follow-up backlog elevated (${input.overdueFollowupCount} of ${input.totalOpenFollowups} open tasks overdue, ${pct}%)`,
      observedDetail: `${input.overdueFollowupCount} open customer follow-ups are past their due date.`,
      baselineDetail: 'Healthy operational benchmark keeps overdue follow-ups below 40% of open queue.',
      possibleHypotheses: [
        'Uneven employee workload or unassigned customer follow-ups.',
        'Completed calls not yet marked completed in Customer 360.',
      ],
      disclaimer: 'Operational indicator based on open follow-up records.',
    });
  }

  if (input.top10ConcentrationPct !== null && input.top10ConcentrationPct >= 55) {
    anomalies.push({
      id: 'anom_revenue_concentration',
      classification: 'STATISTICAL_ANOMALY',
      severity: 'MEDIUM',
      metricKey: 'revenue_concentration_top10_pct',
      title: `High customer revenue concentration (${input.top10ConcentrationPct.toFixed(1)}% from top 10% buyers)`,
      observedDetail: `Top 10% of buyers represent ${input.top10ConcentrationPct.toFixed(1)}% of recorded booking value.`,
      baselineDetail: 'Concentration above 55% increases business sensitivity to losing a small set of key accounts.',
      possibleHypotheses: [
        'Small buyer base or presence of large multi-unit/commercial buyers.',
      ],
      disclaimer: 'Distribution observation from recorded purchases; review alongside total buyer count.',
    });
  }

  return anomalies;
}

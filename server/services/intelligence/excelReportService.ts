/**
 * Milestone 6 — Formula-Injection-Safe `.xlsx` Business Intelligence Report Generator
 *
 * Generates reconciled, multi-sheet ExcelJS workbooks strictly from verified tenant-scoped
 * deterministic services (`salesIntelligenceService`, `explainableRetentionEngine`,
 * `customerRepository`, `qualityRepository`, `ingestionRepository`) and `METRIC_REGISTRY`.
 *
 * Security & Integrity Guarantees:
 * - Neutralizes spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`) in ALL untrusted
 *   string cells via `sanitizeExcelCellValue()`.
 * - Preserves true Excel numeric/date types and trusted summary formulas (`=SUM(...)`).
 * - Includes a dedicated `Metadata & Definitions` sheet recording reporting period, timestamp,
 *   tenant ID, and canonical Metric Registry formulas so exported numbers reconcile 100%.
 */
import ExcelJS from 'exceljs';
import { customerRepository } from '../../repositories/customerRepository.ts';
import { ingestionRepository } from '../../repositories/ingestionRepository.ts';
import { qualityRepository } from '../../repositories/qualityRepository.ts';
import { assertStaffContext, ScopeContext } from '../../repositories/types.ts';
import { TenantDomainError } from '../tenant/types.ts';
import { customerEngagementEngine } from './customerEngagementEngine.ts';
import { explainableRetentionEngine } from './explainableRetentionEngine.ts';
import { listAuthorizedMetrics, METRIC_REGISTRY } from './metricRegistry.ts';
import { salesIntelligenceService } from './salesIntelligenceService.ts';

export type ExcelReportType =
  | 'SALES_PERFORMANCE'
  | 'CUSTOMER_ANALYSIS'
  | 'RETENTION_OPPORTUNITIES'
  | 'EMPLOYEE_PERFORMANCE'
  | 'PROJECT_PERFORMANCE'
  | 'DATA_QUALITY'
  | 'IMPORT_SUMMARY';

export const SUPPORTED_EXCEL_REPORT_TYPES: readonly ExcelReportType[] = [
  'SALES_PERFORMANCE',
  'CUSTOMER_ANALYSIS',
  'RETENTION_OPPORTUNITIES',
  'EMPLOYEE_PERFORMANCE',
  'PROJECT_PERFORMANCE',
  'DATA_QUALITY',
  'IMPORT_SUMMARY',
] as const;

const FORMULA_INJECTION_PREFIX_RE = /^[\s]*[=+\-@\t\r]/;

/**
 * Neutralizes spreadsheet formula injection in untrusted string values before writing to Excel cells.
 * Numbers, booleans, null/undefined, and Dates are preserved as native typed Excel values.
 */
export function sanitizeExcelCellValue(value: unknown): string | number | boolean | Date | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const s = String(value);
  if (!s) return '';
  if (FORMULA_INJECTION_PREFIX_RE.test(s)) {
    return `'${s}`;
  }
  return s;
}

function styleHeaderRow(sheet: ExcelJS.Worksheet, rowNumber = 1) {
  const row = sheet.getRow(rowNumber);
  row.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  row.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF1E293B' },
  };
  row.alignment = { vertical: 'middle', horizontal: 'left' };
  row.height = 22;
}

function addSafeRow(sheet: ExcelJS.Worksheet, values: unknown[]): ExcelJS.Row {
  return sheet.addRow(values.map(v => sanitizeExcelCellValue(v)));
}

function applyAutoWidths(sheet: ExcelJS.Worksheet) {
  sheet.columns.forEach(col => {
    let maxLen = 12;
    col.eachCell?.({ includeEmpty: false }, cell => {
      const val = cell.value;
      const text =
        val && typeof val === 'object' && 'formula' in (val as any)
          ? String((val as any).result ?? (val as any).formula)
          : String(val ?? '');
      maxLen = Math.min(48, Math.max(maxLen, text.length + 3));
    });
    col.width = maxLen;
  });
}

function appendMetadataSheet(
  wb: ExcelJS.Workbook,
  ctx: ScopeContext,
  info: {
    reportType: ExcelReportType;
    generatedAt: string;
    from: string | null;
    to: string | null;
    metricKeys: string[];
    limitations: string[];
  }
) {
  const meta = wb.addWorksheet('Metadata & Definitions');
  meta.addRow(['Field', 'Value']);
  styleHeaderRow(meta, 1);
  addSafeRow(meta, ['Report Type', info.reportType]);
  addSafeRow(meta, ['Generated At (UTC)', info.generatedAt]);
  addSafeRow(meta, ['Organization Scope', ctx.organizationId]);
  addSafeRow(meta, ['Reporting Period From', info.from || 'All Recorded History']);
  addSafeRow(meta, ['Reporting Period To', info.to || 'Present']);
  addSafeRow(meta, ['Source Policy', 'Reconciled strictly against VIYAAN AI deterministic Metric Registry']);
  addSafeRow(meta, ['Formula Injection Protection', 'Enabled (untrusted cell strings prefixed if starting with =, +, -, @)']);

  meta.addRow([]);
  const defStart = meta.rowCount + 1;
  meta.addRow(['Metric Key', 'Metric Name', 'Formula', 'Null Behavior', 'Limitations']);
  styleHeaderRow(meta, defStart);

  const authorized = new Set(listAuthorizedMetrics(ctx).map(m => m.key));
  for (const key of info.metricKeys) {
    const def = METRIC_REGISTRY[key];
    if (!def || !authorized.has(key)) continue;
    addSafeRow(meta, [def.key, def.name, def.formula, def.nullBehavior, def.limitations]);
  }

  if (info.limitations.length > 0) {
    meta.addRow([]);
    const limStart = meta.rowCount + 1;
    meta.addRow(['Data Limitations & Notices']);
    styleHeaderRow(meta, limStart);
    for (const l of info.limitations) {
      addSafeRow(meta, [l]);
    }
  }
  applyAutoWidths(meta);
}

export const excelReportService = {
  sanitizeExcelCellValue,

  async generateIntelligenceExcelReport(
    ctx: ScopeContext,
    input: { reportType: ExcelReportType; from?: string | null; to?: string | null }
  ): Promise<{ filename: string; buffer: Buffer; mimeType: string; summary: Record<string, unknown> }> {
    assertStaffContext(ctx);
    if (!SUPPORTED_EXCEL_REPORT_TYPES.includes(input.reportType)) {
      throw new TenantDomainError(400, 'UNSUPPORTED_REPORT_TYPE', `Unsupported report type '${input.reportType}'.`);
    }

    const wb = new ExcelJS.Workbook();
    wb.creator = 'VIYAAN AI Data Intelligence Platform';
    wb.created = new Date();
    const generatedAt = new Date().toISOString();
    const dateStamp = generatedAt.slice(0, 10);
    let summary: Record<string, unknown> = {};

    if (input.reportType === 'SALES_PERFORMANCE' || input.reportType === 'PROJECT_PERFORMANCE') {
      const sales = await salesIntelligenceService.getSalesOverview(ctx, { from: input.from, to: input.to });
      summary = {
        totalSalesCount: sales.metrics.totalSalesCount,
        grossBookingValue: sales.metrics.grossBookingValue,
        recognizedRevenue: sales.metrics.recognizedRevenue,
        projectCount: sales.projectPerformance.length,
      };

      const sumSheet = wb.addWorksheet('Executive Summary');
      sumSheet.addRow(['Metric', 'Value', 'Notes']);
      styleHeaderRow(sumSheet, 1);
      addSafeRow(sumSheet, ['Total Recorded Sales / Bookings', sales.metrics.totalSalesCount, 'Non-cancelled purchases']);
      addSafeRow(sumSheet, ['Completed Sales Count', sales.metrics.completedSalesCount, 'Status = COMPLETED']);
      addSafeRow(sumSheet, ['Gross Booking Value', sales.metrics.grossBookingValue ?? 'Unavailable', `Currency: ${sales.currency} (not recognized cash)`]);
      addSafeRow(sumSheet, ['Recognized (Completed) Revenue', sales.metrics.recognizedRevenue ?? 'Unavailable (0 completed priced sales)', 'Strictly COMPLETED status']);
      addSafeRow(sumSheet, ['Average Booking Value (ABV)', sales.metrics.averageBookingValue ?? 'Unavailable', 'Mean of priced bookings']);
      addSafeRow(sumSheet, ['Average Completed Transaction Value (ATV)', sales.metrics.averageTransactionValue ?? 'Unavailable', 'Mean of priced completed sales']);
      addSafeRow(sumSheet, ['Unique Buyers', sales.metrics.uniqueBuyersCount, 'Distinct customers with bookings']);
      addSafeRow(sumSheet, ['Repeat Purchase Rate (%)', sales.metrics.repeatPurchaseRatePct ?? 'Unavailable', `${sales.metrics.repeatBuyersCount} repeat buyer(s)`]);
      addSafeRow(sumSheet, ['90-Day Active Customer Retention (%)', sales.metrics.customerRetention90dPct ?? 'Unavailable', 'Recorded interactions in last 90d']);
      addSafeRow(sumSheet, ['Lead-to-Booking Conversion (%)', sales.metrics.leadToBookingConversionPct ?? 'Unavailable', `${sales.recordsAnalyzed.enquiries} enquiry(ies)`]);
      addSafeRow(sumSheet, ['Top-10% Revenue Concentration (%)', sales.metrics.revenueConcentrationTop10Pct ?? 'Unavailable', 'Share of gross booking value']);
      addSafeRow(sumSheet, ['Forecast Status', sales.forecastEligibility.status, sales.forecastEligibility.eligible ? `Next period (${sales.forecastEligibility.forecastPeriod}): ${sales.forecastEligibility.projectedGrossBookingValue}` : sales.forecastEligibility.missingRequirements.join(' ')]);
      applyAutoWidths(sumSheet);

      if (input.reportType === 'SALES_PERFORMANCE') {
        const mSheet = wb.addWorksheet('Monthly Sales');
        mSheet.addRow(['Month', 'Sales Count', 'Gross Booking Value', 'Recognized Revenue']);
        styleHeaderRow(mSheet, 1);
        for (const m of sales.monthlySeries) {
          addSafeRow(mSheet, [m.month, m.salesCount, m.grossBookingValue, m.recognizedRevenue]);
        }
        if (sales.monthlySeries.length > 0) {
          const lastDataRow = mSheet.rowCount;
          const totRow = mSheet.addRow([
            'TOTAL',
            { formula: `SUM(B2:B${lastDataRow})`, result: sales.monthlySeries.reduce((s, x) => s + x.salesCount, 0) },
            { formula: `SUM(C2:C${lastDataRow})`, result: sales.monthlySeries.reduce((s, x) => s + x.grossBookingValue, 0) },
            { formula: `SUM(D2:D${lastDataRow})`, result: sales.monthlySeries.reduce((s, x) => s + x.recognizedRevenue, 0) },
          ]);
          totRow.font = { bold: true };
          mSheet.autoFilter = `A1:D${lastDataRow}`;
        }
        applyAutoWidths(mSheet);
      }

      const pSheet = wb.addWorksheet('Project Performance');
      pSheet.addRow(['Project Name', 'Sales Count', 'Gross Booking Value', 'Recognized Revenue', 'Total Units', 'Available Units', 'Booked Units', 'Sold Units', 'Unsold Rate (%)', 'Inventory Updated At']);
      styleHeaderRow(pSheet, 1);
      for (const p of sales.projectPerformance) {
        addSafeRow(pSheet, [
          p.projectName,
          p.salesCount,
          p.grossBookingValue,
          p.recognizedRevenue,
          p.totalUnits,
          p.availableUnits,
          p.bookedUnits,
          p.soldUnits,
          p.unsoldRatePct ?? 'N/A',
          p.inventoryLastUpdatedAt || 'Unknown',
        ]);
      }
      if (sales.projectPerformance.length > 0) {
        const lastRow = pSheet.rowCount;
        const tot = pSheet.addRow([
          'TOTAL',
          { formula: `SUM(B2:B${lastRow})`, result: sales.projectPerformance.reduce((s, x) => s + x.salesCount, 0) },
          { formula: `SUM(C2:C${lastRow})`, result: sales.projectPerformance.reduce((s, x) => s + x.grossBookingValue, 0) },
          { formula: `SUM(D2:D${lastRow})`, result: sales.projectPerformance.reduce((s, x) => s + x.recognizedRevenue, 0) },
          { formula: `SUM(E2:E${lastRow})`, result: sales.projectPerformance.reduce((s, x) => s + x.totalUnits, 0) },
          { formula: `SUM(F2:F${lastRow})`, result: sales.projectPerformance.reduce((s, x) => s + x.availableUnits, 0) },
          { formula: `SUM(G2:G${lastRow})`, result: sales.projectPerformance.reduce((s, x) => s + x.bookedUnits, 0) },
          { formula: `SUM(H2:H${lastRow})`, result: sales.projectPerformance.reduce((s, x) => s + x.soldUnits, 0) },
          '',
          '',
        ]);
        tot.font = { bold: true };
        pSheet.autoFilter = `A1:J${lastRow}`;
      }
      applyAutoWidths(pSheet);

      appendMetadataSheet(wb, ctx, {
        reportType: input.reportType,
        generatedAt,
        from: sales.reportingPeriod.from,
        to: sales.reportingPeriod.to,
        metricKeys: sales.metricDefinitionsUsed,
        limitations: sales.limitations,
      });
    } else if (input.reportType === 'RETENTION_OPPORTUNITIES') {
      const [intel, eng] = await Promise.all([
        explainableRetentionEngine.assessWorkspace(ctx, { limit: 200 }),
        customerEngagementEngine.listEngagementSummary(ctx, { limit: 50 }),
      ]);
      summary = {
        totalEvaluated: intel.totalEvaluated,
        needsAttentionCount: intel.summary.needsAttentionCount,
        repeatPurchaseOpportunityCount: intel.summary.repeatPurchaseOpportunityCount,
        pendingReviewReplies: eng.pendingReviewCount,
      };

      const sheet = wb.addWorksheet('Retention Intelligence');
      sheet.addRow([
        'Customer ID',
        'Customer Name',
        'City',
        'Risk Band',
        'Rule Risk Score',
        'Engagement Score',
        'Inactivity Days',
        'Overdue Follow-ups',
        'Open Complaints',
        'Repeat Buyer Fit',
        'Verified LTV',
        'What We Noticed',
        'Why It Matters',
        'Recommended Action',
        'Confidence',
      ]);
      styleHeaderRow(sheet, 1);
      for (const a of intel.assessments) {
        const rec = a.recommendations[0];
        addSafeRow(sheet, [
          a.customerId,
          a.customerName,
          a.city || '',
          a.churnRiskBand,
          a.churnRiskScore ?? 'INSUFFICIENT_DATA',
          a.engagementScore ?? 'INSUFFICIENT_DATA',
          a.inactivityDays ?? '',
          a.overdueFollowupCount,
          a.openComplaintCount,
          a.repeatPurchaseOpportunity ? 'YES' : 'NO',
          a.estimatedLifetimeValue ?? 'Not Recorded',
          rec?.whatWeNoticed || '',
          rec?.whyItMatters || '',
          rec?.recommendedAction || '',
          rec?.confidence || '',
        ]);
      }
      if (intel.assessments.length > 0) sheet.autoFilter = `A1:O${sheet.rowCount}`;
      applyAutoWidths(sheet);

      appendMetadataSheet(wb, ctx, {
        reportType: input.reportType,
        generatedAt,
        from: input.from || null,
        to: input.to || null,
        metricKeys: ['customer_retention_rate', 'repeat_purchase_rate'],
        limitations: [intel.methodologyDisclaimer],
      });
    } else if (input.reportType === 'CUSTOMER_ANALYSIS') {
      const list = await customerRepository.listCustomers(ctx, { limit: 500 });
      summary = { totalCustomers: list.length };
      const sheet = wb.addWorksheet('Customer Directory');
      sheet.addRow(['Customer ID', 'Customer Name', 'City', 'Status', 'Verification', 'Purchase Count', 'Total Recorded Spend', 'Created At']);
      styleHeaderRow(sheet, 1);
      for (const c of list) {
        addSafeRow(sheet, [
          c.id,
          c.customer_name,
          c.city || '',
          c.customer_status || 'ACTIVE',
          c.verification_status || 'UNVERIFIED',
          Number(c.purchase_count || 0),
          Number(c.total_purchase_amount || 0),
          c.created_at || '',
        ]);
      }
      if (list.length > 0) {
        const lastRow = sheet.rowCount;
        const tot = sheet.addRow([
          'TOTAL',
          `${list.length} customer(s)`,
          '',
          '',
          '',
          { formula: `SUM(F2:F${lastRow})`, result: list.reduce((s, c) => s + Number(c.purchase_count || 0), 0) },
          { formula: `SUM(G2:G${lastRow})`, result: list.reduce((s, c) => s + Number(c.total_purchase_amount || 0), 0) },
          '',
        ]);
        tot.font = { bold: true };
        sheet.autoFilter = `A1:H${lastRow}`;
      }
      applyAutoWidths(sheet);
      appendMetadataSheet(wb, ctx, {
        reportType: input.reportType,
        generatedAt,
        from: input.from || null,
        to: input.to || null,
        metricKeys: ['customer_retention_rate', 'repeat_purchase_rate', 'gross_booking_value'],
        limitations: ['Exported customer list is capped at 500 records per workbook snapshot.'],
      });
    } else if (input.reportType === 'EMPLOYEE_PERFORMANCE') {
      const empReport = await salesIntelligenceService.getEmployeePerformance(ctx, { from: input.from, to: input.to });
      summary = {
        employeesCount: empReport.employees.length,
        unassignedFollowupsCount: empReport.unassignedFollowupsCount,
      };
      const sheet = wb.addWorksheet('Employee Performance');
      sheet.addRow([
        'Employee Name',
        'Assigned Follow-ups',
        'Completed Follow-ups',
        'Overdue Follow-ups',
        'Pending Follow-ups',
        'Discipline Rate (%)',
        'Logged Activities',
        'Calls & Meetings',
        'Customers Touched',
        'Attributed Sales',
        'Attributed Booking Value',
        'Sample Size Context',
      ]);
      styleHeaderRow(sheet, 1);
      for (const e of empReport.employees) {
        addSafeRow(sheet, [
          e.employeeName,
          e.assignedFollowups,
          e.completedFollowups,
          e.overdueFollowups,
          e.pendingFollowups,
          e.followupDisciplinePct ?? 'N/A',
          e.loggedActivities,
          e.callsAndMeetings,
          e.attributedCustomersCount,
          e.attributedSalesCount,
          e.attributedBookingValue ?? 'N/A',
          e.sampleSizeNote || 'Adequate sample',
        ]);
      }
      if (empReport.employees.length > 0) sheet.autoFilter = `A1:L${sheet.rowCount}`;
      applyAutoWidths(sheet);
      appendMetadataSheet(wb, ctx, {
        reportType: input.reportType,
        generatedAt,
        from: empReport.reportingPeriod.from,
        to: empReport.reportingPeriod.to,
        metricKeys: ['employee_followup_discipline'],
        limitations: [empReport.fairnessNotice],
      });
    } else if (input.reportType === 'DATA_QUALITY') {
      const [overview, candidates, conflicts] = await Promise.all([
        qualityRepository.getQualityOverview(ctx),
        qualityRepository.listMatchCandidates(ctx, { limit: 200 }),
        qualityRepository.listFieldConflicts(ctx, { limit: 200 }),
      ]);
      summary = {
        averageQualityScore: overview.averageQualityScore,
        pendingReviews: overview.pendingReviews,
        duplicateCandidates: candidates.length,
        openConflicts: conflicts.length,
      };
      const s1 = wb.addWorksheet('Duplicate Candidates');
      s1.addRow(['Candidate ID', 'Left Customer', 'Right Customer', 'Match Tier', 'Heuristic Score', 'Status', 'Explanation']);
      styleHeaderRow(s1, 1);
      for (const c of candidates) {
        addSafeRow(s1, [
          c.id,
          c.left_customer_name || c.left_customer_id,
          c.right_customer_name || c.right_customer_id,
          c.match_tier || '',
          Number(c.confidence_score ?? 0),
          c.status || 'PENDING_REVIEW',
          c.explanation || '',
        ]);
      }
      applyAutoWidths(s1);

      const s2 = wb.addWorksheet('Field Conflicts');
      s2.addRow(['Conflict ID', 'Entity ID', 'Field', 'Left Value', 'Right Value', 'Status']);
      styleHeaderRow(s2, 1);
      for (const cf of conflicts) {
        addSafeRow(s2, [cf.id, cf.entity_id, cf.field_name, cf.left_raw_value || '', cf.right_raw_value || '', cf.status || 'OPEN']);
      }
      applyAutoWidths(s2);

      appendMetadataSheet(wb, ctx, {
        reportType: input.reportType,
        generatedAt,
        from: null,
        to: null,
        metricKeys: [],
        limitations: ['Duplicate match scores are deterministic heuristics requiring human review before merging.'],
      });
    } else {
      // IMPORT_SUMMARY
      const impRes = await ingestionRepository.listImportHistory(ctx, 100);
      const imports = Array.isArray(impRes) ? impRes : (impRes as any)?.items || [];
      summary = { importsCount: imports.length };
      const sheet = wb.addWorksheet('Import History');
      sheet.addRow(['Import ID', 'Filename', 'Dataset Category', 'Status', 'Total Rows', 'Valid Rows', 'Applied Rows', 'Skipped/Invalid', 'Created At']);
      styleHeaderRow(sheet, 1);
      for (const imp of imports) {
        addSafeRow(sheet, [
          imp.id,
          imp.filename,
          imp.dataset_category || imp.detected_category || '',
          imp.lifecycle_status || imp.status || '',
          Number(imp.total_rows || 0),
          Number(imp.valid_rows || 0),
          Number(imp.applied_rows || imp.imported_rows || 0),
          Number(imp.invalid_rows || 0),
          imp.created_at || '',
        ]);
      }
      if (imports.length > 0) sheet.autoFilter = `A1:I${sheet.rowCount}`;
      applyAutoWidths(sheet);
      appendMetadataSheet(wb, ctx, {
        reportType: input.reportType,
        generatedAt,
        from: null,
        to: null,
        metricKeys: [],
        limitations: ['Shows up to 100 most recent workspace imports with full provenance.'],
      });
    }

    const arrayBuffer = await wb.xlsx.writeBuffer();
    const buffer = Buffer.from(arrayBuffer as ArrayBuffer);
    const slug = input.reportType.toLowerCase().replace(/_/g, '-');
    return {
      filename: `viyaan-${slug}-report-${dateStamp}.xlsx`,
      buffer,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      summary,
    };
  },
};

import { WorksheetAnalysis } from './workbookIntelligence.ts';

export interface MultiDimensionQualityScore {
  completenessScore: number;
  validityScore: number;
  consistencyScore: number;
  uniquenessScore: number;
  referentialIntegrityScore: number;
  formulas: {
    completeness: string;
    validity: string;
    consistency: string;
    uniqueness: string;
    referentialIntegrity: string;
  };
  warnings: string[];
}

export interface SchemaDriftDelta {
  driftDetected: boolean;
  addedColumns: string[];
  removedColumns: string[];
  typeChangedColumns: Array<{ column: string; previousType: string; currentType: string }>;
  addedSheets: string[];
  removedSheets: string[];
  severity: 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH';
  summary: string;
}

export interface ReconciliationPreviewSummary {
  totalIncomingRows: number;
  newRecordsCount: number;
  unchangedRecordsCount: number;
  potentialUpdatesCount: number;
  duplicateCandidatesCount: number;
  conflictRecordsCount: number;
  missingReferencesCount: number;
  policyNote: string;
}

/**
 * Computes transparent, multi-dimension data quality scores with explicit formulas.
 * Never collapses distinct quality dimensions into a single misleading number.
 */
export function computeMultiDimensionQuality(ws: WorksheetAnalysis, referenceResolutionRatio = 1): MultiDimensionQualityScore {
  const cols = ws.columns;
  if (cols.length === 0) {
    return {
      completenessScore: 0,
      validityScore: 0,
      consistencyScore: 0,
      uniquenessScore: 0,
      referentialIntegrityScore: 0,
      formulas: {
        completeness: '100 - average(column null percentage)',
        validity: 'average(column inferred-type conformity ratio * 100)',
        consistency: '100 - penalty for formula injections, repeated headers, and numeric outliers',
        uniqueness: '100 - duplicate identifier rate across candidate key columns',
        referentialIntegrity: 'resolved reference ratio * 100',
      },
      warnings: ['No tabular columns detected in this worksheet.'],
    };
  }

  const avgNullPct = cols.reduce((sum, c) => sum + c.nullPercentage, 0) / cols.length;
  const completenessScore = Math.max(0, Math.min(100, Math.round(100 - avgNullPct)));

  const avgTypeConf = cols.reduce((sum, c) => sum + c.typeConfidence, 0) / cols.length;
  const validityScore = Math.max(0, Math.min(100, Math.round(avgTypeConf * 100)));

  const totalOutliers = cols.reduce((sum, c) => sum + c.outlierCount, 0);
  const repeatedHeaders = ws.tableRegions.reduce((sum, r) => sum + r.repeatedHeaderRows.length, 0);
  const penalty = Math.min(60, ws.formulaInjectionWarnings * 10 + repeatedHeaders * 5 + Math.min(25, totalOutliers * 2));
  const consistencyScore = Math.max(0, 100 - penalty);

  const idCols = cols.filter(c => c.isCandidateIdentifier);
  const uniquenessScore =
    idCols.length > 0
      ? Math.round(
          (idCols.reduce((sum, c) => sum + (c.nonNullCount > 0 ? c.distinctCount / c.nonNullCount : 1), 0) / idCols.length) * 100
        )
      : 100;

  const referentialIntegrityScore = Math.max(0, Math.min(100, Math.round(referenceResolutionRatio * 100)));

  const warnings: string[] = [];
  if (completenessScore < 75) warnings.push(`Low completeness (${completenessScore}%): multiple columns contain empty values.`);
  if (validityScore < 80) warnings.push(`Mixed data types detected (validity ${validityScore}%).`);
  if (ws.formulaInjectionWarnings > 0) warnings.push(`${ws.formulaInjectionWarnings} cell(s) start with formula characters (=, +, -, @) and are sanitized.`);
  if (ws.mergedCellCount > 0) warnings.push(`${ws.mergedCellCount} merged cell range(s) detected; verify row alignment.`);

  return {
    completenessScore,
    validityScore,
    consistencyScore,
    uniquenessScore,
    referentialIntegrityScore,
    formulas: {
      completeness: '100 - average(column null percentage)',
      validity: 'average(column inferred-type conformity ratio * 100)',
      consistency: '100 - min(60, formulaWarnings*10 + repeatedHeaders*5 + min(25, outliers*2))',
      uniqueness: 'average(distinctCount / nonNullCount * 100 across candidate identifier columns)',
      referentialIntegrity: 'resolved cross-sheet / operational reference ratio * 100',
    },
    warnings,
  };
}

/**
 * Compares a newly analyzed workbook schema snapshot against a prior baseline snapshot
 * to detect breaking or additive schema drift without auto-accepting it.
 */
export function detectSchemaDrift(
  previousSnapshot: { sheets: string[]; columns: Array<{ name: string; type: string }> } | null,
  currentSnapshot: { sheets: string[]; columns: Array<{ name: string; type: string }> }
): SchemaDriftDelta {
  if (!previousSnapshot) {
    return {
      driftDetected: false,
      addedColumns: [],
      removedColumns: [],
      typeChangedColumns: [],
      addedSheets: [],
      removedSheets: [],
      severity: 'NONE',
      summary: 'Initial schema baseline recorded for this data source.',
    };
  }

  const prevSheetSet = new Set(previousSnapshot.sheets);
  const currSheetSet = new Set(currentSnapshot.sheets);
  const addedSheets = currentSnapshot.sheets.filter(s => !prevSheetSet.has(s));
  const removedSheets = previousSnapshot.sheets.filter(s => !currSheetSet.has(s));

  const prevColMap = new Map(
    (previousSnapshot?.columns || []).filter(c => c && typeof c.name === 'string').map(c => [c.name.toLowerCase(), c])
  );
  const currColMap = new Map(
    (currentSnapshot?.columns || []).filter(c => c && typeof c.name === 'string').map(c => [c.name.toLowerCase(), c])
  );

  const addedColumns: string[] = [];
  const removedColumns: string[] = [];
  const typeChangedColumns: Array<{ column: string; previousType: string; currentType: string }> = [];

  for (const [key, col] of currColMap.entries()) {
    const prev = prevColMap.get(key);
    if (!prev) {
      addedColumns.push(col.name);
    } else if (prev.type !== col.type && prev.type !== 'unknown' && col.type !== 'unknown') {
      typeChangedColumns.push({ column: col.name, previousType: prev.type, currentType: col.type });
    }
  }
  for (const [key, col] of prevColMap.entries()) {
    if (!currColMap.has(key)) {
      removedColumns.push(col.name);
    }
  }

  const driftDetected =
    addedColumns.length > 0 ||
    removedColumns.length > 0 ||
    typeChangedColumns.length > 0 ||
    addedSheets.length > 0 ||
    removedSheets.length > 0;

  let severity: SchemaDriftDelta['severity'] = 'NONE';
  if (removedColumns.length > 0 || removedSheets.length > 0 || typeChangedColumns.length > 0) {
    severity = 'HIGH';
  } else if (addedColumns.length > 0 || addedSheets.length > 0) {
    severity = 'MEDIUM';
  }

  const parts: string[] = [];
  if (removedColumns.length) parts.push(`${removedColumns.length} removed column(s)`);
  if (addedColumns.length) parts.push(`${addedColumns.length} new column(s)`);
  if (typeChangedColumns.length) parts.push(`${typeChangedColumns.length} type change(s)`);
  if (removedSheets.length) parts.push(`${removedSheets.length} removed worksheet(s)`);
  if (addedSheets.length) parts.push(`${addedSheets.length} new worksheet(s)`);

  return {
    driftDetected,
    addedColumns,
    removedColumns,
    typeChangedColumns,
    addedSheets,
    removedSheets,
    severity,
    summary: driftDetected ? `Schema drift detected: ${parts.join(', ')}. Review required before applying.` : 'Schema matches previous baseline.',
  };
}

/**
 * Non-destructive reconciliation engine comparing incoming normalized keys against existing tenant keys.
 * NEVER interprets a missing spreadsheet row as a delete instruction.
 */
export function reconcileIncomingRecords(input: {
  incomingKeys: string[];
  existingKeys: Set<string>;
  conflictKeys?: Set<string>;
  missingRefCount?: number;
}): ReconciliationPreviewSummary {
  const seen = new Set<string>();
  let newRecordsCount = 0;
  let potentialUpdatesCount = 0;
  let duplicateCandidatesCount = 0;
  let conflictRecordsCount = 0;

  for (const key of input.incomingKeys) {
    const norm = key.trim().toLowerCase();
    if (!norm) continue;
    if (seen.has(norm)) {
      duplicateCandidatesCount++;
      continue;
    }
    seen.add(norm);
    if (input.conflictKeys?.has(norm)) {
      conflictRecordsCount++;
    } else if (input.existingKeys.has(norm)) {
      potentialUpdatesCount++;
    } else {
      newRecordsCount++;
    }
  }

  return {
    totalIncomingRows: input.incomingKeys.length,
    newRecordsCount,
    unchangedRecordsCount: 0,
    potentialUpdatesCount,
    duplicateCandidatesCount,
    conflictRecordsCount,
    missingReferencesCount: input.missingRefCount || 0,
    policyNote: 'Non-destructive reconciliation policy: missing rows in an uploaded file never delete existing business records.',
  };
}


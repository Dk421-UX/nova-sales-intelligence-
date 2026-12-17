import crypto from 'crypto';
import { detectFileFormatFromContent, detectCsvDelimiter, MAX_INGESTION_COLUMNS, MAX_INGESTION_ROWS } from './fileParser.ts';
import { parseCsvSync, readXlsxWorkbookSync } from './spreadsheetAdapter.ts';
import { CANONICAL_FIELDS } from './canonicalSchema.ts';
import { isEmptyCellValue, maskSensitiveValue, normalizeHeader } from './normalizer.ts';

export const MAX_WORKBOOK_CELLS = 500_000;

export type RichDataType =
  | 'text'
  | 'integer'
  | 'decimal'
  | 'currency'
  | 'percentage'
  | 'date'
  | 'datetime'
  | 'boolean'
  | 'email'
  | 'phone'
  | 'identifier'
  | 'url'
  | 'address'
  | 'geo'
  | 'category'
  | 'unknown';

export interface TableRegionInfo {
  regionIndex: number;
  startRow: number;
  endRow: number;
  startCol: number;
  endCol: number;
  rowCount: number;
  columnCount: number;
  candidateHeaderRow: number;
  headerConfidence: number;
  headerReason: string;
  headers: string[];
  summaryFooterRows: number[];
  repeatedHeaderRows: number[];
}

export interface RichColumnProfile {
  columnIndex: number;
  originalHeader: string;
  normalizedHeader: string;
  inferredType: RichDataType;
  typeConfidence: number;
  nonNullCount: number;
  nullCount: number;
  nullPercentage: number;
  distinctCount: number;
  duplicateCount: number;
  isCandidateIdentifier: boolean;
  preservesLeadingZeros: boolean;
  minNumeric: number | null;
  maxNumeric: number | null;
  outlierCount: number;
  sampleValues: string[];
  candidateSemanticField: string | null;
  semanticConfidence: number;
  semanticReason: string;
  warnings: string[];
}

export interface WorksheetAnalysis {
  sheetName: string;
  visibility: 'visible' | 'hidden' | 'veryHidden';
  populatedRows: number;
  populatedColumns: number;
  mergedCellCount: number;
  formulaCellCount: number;
  formulaInjectionWarnings: number;
  blankRowCount: number;
  isPotentiallyIrrelevant: boolean;
  irrelevantReason: string | null;
  tableRegions: TableRegionInfo[];
  columns: RichColumnProfile[];
}

export interface CrossSheetRelationshipCandidate {
  sourceSheet: string;
  sourceColumn: string;
  targetSheet: string;
  targetColumn: string;
  matchedDistinctValues: number;
  overlapRatio: number;
  confidence: number;
  relationshipKind: 'CANDIDATE_FOREIGN_KEY' | 'SHARED_IDENTIFIER';
  explanation: string;
}

export interface WorkbookIntelligenceReport {
  fileName: string;
  fileFormat: 'xlsx' | 'xls' | 'csv';
  fileChecksumSha256: string;
  fileSizeBytes: number;
  sheetCount: number;
  totalPopulatedRows: number;
  totalFormulaCells: number;
  totalMergedCells: number;
  worksheets: WorksheetAnalysis[];
  crossSheetRelationships: CrossSheetRelationshipCandidate[];
  processingDurationMs: number;
}

const ALL_SYNONYM_MAP = new Map<string, { fieldKey: string; label: string }>();
for (const field of Object.values(CANONICAL_FIELDS)) {
  ALL_SYNONYM_MAP.set(normalizeHeader(field.key), { fieldKey: field.key, label: field.label });
  ALL_SYNONYM_MAP.set(normalizeHeader(field.label), { fieldKey: field.key, label: field.label });
  for (const syn of field.synonyms) {
    ALL_SYNONYM_MAP.set(normalizeHeader(syn), { fieldKey: field.key, label: field.label });
  }
}

const SENSITIVE_FIELD_HINTS = /phone|mobile|email|aadhaar|pan|passport|ssn|account|card|password|secret/i;
const SUMMARY_ROW_RE = /^(total|grand\s*total|sub\s*total|summary|average|avg|count)\b/i;
const FORMULA_INJECTION_RE = /^[=+\-@]/;

function classifyCellValue(raw: unknown): RichDataType {
  if (isEmptyCellValue(raw)) return 'unknown';
  if (typeof raw === 'boolean') return 'boolean';
  if (typeof raw === 'number') {
    return Number.isInteger(raw) ? 'integer' : 'decimal';
  }
  const s = String(raw).trim();
  if (!s) return 'unknown';

  if (/^(true|false|yes|no)$/i.test(s)) return 'boolean';
  if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s)) return 'email';
  if (/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(s)) return 'url';
  if (/^-?\d{1,2}\.\d{3,},\s*-?\d{1,3}\.\d{3,}$/.test(s)) return 'geo';
  if (/^(\+?91[\s-]?)?[6-9]\d{9}$/.test(s.replace(/[()\s-]/g, '')) || /^\+\d{9,15}$/.test(s.replace(/[()\s-]/g, ''))) {
    return 'phone';
  }
  if (/^-?\d+(\.\d+)?%$/.test(s)) return 'percentage';
  if (/^(?:₹|rs\.?|inr|\$|€|£)\s*-?[\d,]+(?:\.\d+)?$/i.test(s)) return 'currency';
  if (/^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}/.test(s)) return 'datetime';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s) || /^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/.test(s)) return 'date';
  if (/^0\d{2,}$/.test(s)) return 'identifier'; // Preserve leading zeros as identifier!
  if (/^[A-Z]{1,6}[-_/]?\d{2,10}$/i.test(s)) return 'identifier';
  if (/^-?[\d,]+$/.test(s) && s.replace(/,/g, '').length <= 10) return 'integer';
  if (/^-?[\d,]+\.\d+$/.test(s)) return 'decimal';
  if (/\b(road|street|st\.?|avenue|nagar|layout|chennai|bengaluru|coimbatore|hyderabad|pin|zip)\b/i.test(s) && s.length >= 12) {
    return 'address';
  }
  return 'text';
}

function inferColumnType(values: unknown[], header: string): { type: RichDataType; confidence: number; preservesLeadingZeros: boolean } {
  const counts = new Map<RichDataType, number>();
  let nonEmpty = 0;
  let leadingZeroCount = 0;
  const distinct = new Set<string>();

  for (const v of values) {
    if (isEmptyCellValue(v)) continue;
    nonEmpty++;
    const s = String(v).trim();
    distinct.add(s.toLowerCase());
    if (/^0\d{2,}$/.test(s)) leadingZeroCount++;
    const t = classifyCellValue(v);
    counts.set(t, (counts.get(t) || 0) + 1);
  }

  if (nonEmpty === 0) return { type: 'unknown', confidence: 0, preservesLeadingZeros: false };

  const headerNorm = normalizeHeader(header);
  if (leadingZeroCount > 0 && /(id|code|zip|pin|plot|unit|no|num|ref|phone|mobile)/i.test(headerNorm)) {
    return { type: 'identifier', confidence: 0.92, preservesLeadingZeros: true };
  }

  let topType: RichDataType = 'text';
  let topCount = 0;
  for (const [t, c] of counts.entries()) {
    if (c > topCount) {
      topType = t;
      topCount = c;
    }
  }

  // Integer + Decimal mix -> Decimal
  const intCount = counts.get('integer') || 0;
  const decCount = counts.get('decimal') || 0;
  if (intCount + decCount >= nonEmpty * 0.85 && decCount > 0) {
    topType = 'decimal';
    topCount = intCount + decCount;
  }

  // Low-cardinality text -> category
  if (topType === 'text' && nonEmpty >= 5 && distinct.size <= Math.min(12, Math.ceil(nonEmpty * 0.35))) {
    topType = 'category';
  }

  const ratio = Number((topCount / nonEmpty).toFixed(2));
  return { type: topType, confidence: ratio, preservesLeadingZeros: leadingZeroCount > 0 };
}

function detectSemanticField(header: string, inferredType: RichDataType): { field: string | null; confidence: number; reason: string } {
  const norm = normalizeHeader(header);
  const exact = ALL_SYNONYM_MAP.get(norm);
  if (exact) {
    return { field: exact.fieldKey, confidence: 0.95, reason: `Exact semantic synonym match for '${exact.label}'.` };
  }
  for (const [syn, meta] of ALL_SYNONYM_MAP.entries()) {
    if (syn.length >= 4 && (norm.includes(syn) || syn.includes(norm))) {
      return { field: meta.fieldKey, confidence: 0.78, reason: `Partial header similarity to '${meta.label}'.` };
    }
  }
  if (inferredType === 'email') return { field: 'email', confidence: 0.85, reason: 'Inferred from email value pattern.' };
  if (inferredType === 'phone') return { field: 'phone', confidence: 0.82, reason: 'Inferred from phone number pattern.' };
  return { field: null, confidence: 0, reason: 'No canonical field match; preserve as custom or unmapped column.' };
}

function detectTableRegions(matrix: unknown[][]): TableRegionInfo[] {
  const regions: TableRegionInfo[] = [];
  let inRegion = false;
  let startRow = 0;
  let blankStreak = 0;

  const flushRegion = (endRow: number) => {
    if (endRow < startRow) return;
    let minCol = Infinity;
    let maxCol = -1;
    for (let r = startRow; r <= endRow; r++) {
      const row = matrix[r] || [];
      for (let c = 0; c < row.length; c++) {
        if (!isEmptyCellValue(row[c])) {
          if (c < minCol) minCol = c;
          if (c > maxCol) maxCol = c;
        }
      }
    }
    if (maxCol < minCol) return;

    // Candidate header detection inside this region (first 8 rows)
    let bestHeaderRow = startRow;
    let bestScore = -1;
    let bestReason = 'First populated row of region';
    const scanLimit = Math.min(endRow, startRow + 7);
    for (let r = startRow; r <= scanLimit; r++) {
      const row = (matrix[r] || []).slice(minCol, maxCol + 1);
      const nonEmpty = row.filter(v => !isEmptyCellValue(v));
      if (nonEmpty.length === 0) continue;
      const textCount = nonEmpty.filter(v => typeof v === 'string' && !/^-?[\d,.]+$/.test(v.trim())).length;
      const synHits = nonEmpty.filter(v => ALL_SYNONYM_MAP.has(normalizeHeader(String(v)))).length;
      const fillRatio = nonEmpty.length / Math.max(1, maxCol - minCol + 1);
      const score = fillRatio * 3 + (textCount / nonEmpty.length) * 3 + synHits * 2.5 - (r - startRow) * 0.15;
      if (score > bestScore) {
        bestScore = score;
        bestHeaderRow = r;
        bestReason = synHits > 0
          ? `Matched ${synHits} known business header term(s) with ${Math.round(fillRatio * 100)}% column fill.`
          : `Highest text density (${Math.round((textCount / nonEmpty.length) * 100)}%) and column consistency.`;
      }
    }

    const rawHeaders = (matrix[bestHeaderRow] || [])
      .slice(minCol, maxCol + 1)
      .map((v, idx) => (isEmptyCellValue(v) ? `Column_${idx + 1}` : String(v).trim()));
    const headerSignature = rawHeaders.map(normalizeHeader).join('|');

    const summaryFooterRows: number[] = [];
    const repeatedHeaderRows: number[] = [];
    for (let r = bestHeaderRow + 1; r <= endRow; r++) {
      const slice = (matrix[r] || []).slice(minCol, maxCol + 1);
      const firstVal = slice.find(v => !isEmptyCellValue(v));
      if (firstVal && SUMMARY_ROW_RE.test(String(firstVal).trim())) {
        summaryFooterRows.push(r);
      }
      const sig = slice.map((v, idx) => normalizeHeader(isEmptyCellValue(v) ? `Column_${idx + 1}` : String(v))).join('|');
      if (sig === headerSignature) {
        repeatedHeaderRows.push(r);
      }
    }

    regions.push({
      regionIndex: regions.length,
      startRow,
      endRow,
      startCol: minCol,
      endCol: maxCol,
      rowCount: Math.max(0, endRow - bestHeaderRow - summaryFooterRows.length - repeatedHeaderRows.length),
      columnCount: maxCol - minCol + 1,
      candidateHeaderRow: bestHeaderRow,
      headerConfidence: Math.min(0.99, Number((Math.max(0.4, Math.min(1, bestScore / 8))).toFixed(2))),
      headerReason: bestReason,
      headers: rawHeaders,
      summaryFooterRows,
      repeatedHeaderRows,
    });
  };

  for (let r = 0; r < matrix.length; r++) {
    const row = matrix[r] || [];
    const hasData = row.some(v => !isEmptyCellValue(v));
    if (hasData) {
      if (!inRegion) {
        inRegion = true;
        startRow = r;
      }
      blankStreak = 0;
    } else if (inRegion) {
      blankStreak++;
      // Two or more consecutive blank rows separate distinct tables in a worksheet
      if (blankStreak >= 2) {
        flushRegion(r - blankStreak);
        inRegion = false;
      }
    }
  }
  if (inRegion) {
    flushRegion(matrix.length - 1);
  }

  return regions;
}

/**
 * Advanced Workbook Intelligence Engine (Stage 5.2C).
 * Inspects unfamiliar .xlsx/.xls/.csv files without executing macros or formulas.
 */
export function analyzeWorkbookIntelligence(buffer: Buffer, fileName: string): WorkbookIntelligenceReport {
  const startedAt = Date.now();
  const fileFormat = detectFileFormatFromContent(buffer, fileName);
  const fileChecksumSha256 = crypto.createHash('sha256').update(buffer).digest('hex');

  const parsedSheets: Array<{
    sheetName: string;
    visibility: 'visible' | 'hidden' | 'veryHidden';
    mergedCellCount: number;
    formulaCellCount: number;
    matrix: unknown[][];
  }> = [];

  if (fileFormat === 'csv') {
    const text = buffer.toString('utf-8');
    const delim = detectCsvDelimiter(text);
    const csvRes = parseCsvSync(text, delim);
    parsedSheets.push({
      sheetName: 'CSV',
      visibility: 'visible',
      mergedCellCount: 0,
      formulaCellCount: 0,
      matrix: csvRes.rows.slice(0, MAX_INGESTION_ROWS),
    });
  } else if (fileFormat === 'xls') {
    throw new Error('Legacy binary .xls (BIFF8) format is disabled for security hardening. Please save as .xlsx or .csv.');
  } else {
    const wb = readXlsxWorkbookSync(buffer);
    for (const sName of wb.sheetNames) {
      const s = wb.sheets[sName];
      if (!s) continue;
      parsedSheets.push({
        sheetName: sName,
        visibility: s.visibility,
        mergedCellCount: s.mergedCellCount,
        formulaCellCount: s.formulaCellCount,
        matrix: s.rows.slice(0, MAX_INGESTION_ROWS),
      });
    }
  }

  const sheetVisibilityMap = new Map<string, 'visible' | 'hidden' | 'veryHidden'>();
  for (const ps of parsedSheets) sheetVisibilityMap.set(ps.sheetName, ps.visibility);

  const worksheets: WorksheetAnalysis[] = [];
  let totalPopulatedRows = 0;
  let totalFormulaCells = 0;
  let totalMergedCells = 0;
  let totalCellsProcessed = 0;

  // Store distinct identifier value sets per sheet/column for cross-sheet relationship discovery
  const sheetColValueSets: Array<{ sheetName: string; columnName: string; values: Set<string> }> = [];

  for (const ps of parsedSheets) {
    const sheetName = ps.sheetName;
    const merges = ps.mergedCellCount;
    totalMergedCells += merges;

    const formulaCount = ps.formulaCellCount;
    let formulaInjectionWarnings = 0;
    const matrix = ps.matrix;
    for (const row of matrix) {
      if (!Array.isArray(row)) continue;
      for (const cellVal of row) {
        if (cellVal === null || cellVal === undefined) continue;
        totalCellsProcessed++;
        if (totalCellsProcessed > MAX_WORKBOOK_CELLS) {
          throw new Error(`Workbook exceeds safety decompression limit of ${MAX_WORKBOOK_CELLS.toLocaleString()} cells.`);
        }
        if (typeof cellVal === 'string' && FORMULA_INJECTION_RE.test(cellVal.trim())) {
          formulaInjectionWarnings++;
        }
      }
    }
    totalFormulaCells += formulaCount;
    const nonEmptyRows = matrix.filter(r => Array.isArray(r) && r.some(v => !isEmptyCellValue(v)));
    const blankRowCount = Math.max(0, matrix.length - nonEmptyRows.length);
    const maxCols = Math.min(
      MAX_INGESTION_COLUMNS,
      matrix.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0)
    );
    totalPopulatedRows += nonEmptyRows.length;

    const tableRegions = detectTableRegions(matrix);
    const primaryRegion = tableRegions[0];

    const columns: RichColumnProfile[] = [];
    if (primaryRegion) {
      const skipRows = new Set([...primaryRegion.summaryFooterRows, ...primaryRegion.repeatedHeaderRows]);
      const dataRows: unknown[][] = [];
      for (let r = primaryRegion.candidateHeaderRow + 1; r <= primaryRegion.endRow; r++) {
        if (skipRows.has(r)) continue;
        const slice = (matrix[r] || []).slice(primaryRegion.startCol, primaryRegion.endCol + 1);
        if (slice.some(v => !isEmptyCellValue(v))) dataRows.push(slice);
      }

      for (let c = 0; c < primaryRegion.headers.length; c++) {
        const header = primaryRegion.headers[c];
        const colValues = dataRows.map(r => r[c]);
        const nonEmpty = colValues.filter(v => !isEmptyCellValue(v));
        const nullCount = colValues.length - nonEmpty.length;
        const nullPct = colValues.length > 0 ? Number(((nullCount / colValues.length) * 100).toFixed(1)) : 0;

        const distinct = new Set<string>();
        const numericVals: number[] = [];
        for (const v of nonEmpty) {
          const s = String(v).trim();
          distinct.add(s.toLowerCase());
          const num = Number(s.replace(/[₹$,%\s]/g, ''));
          if (Number.isFinite(num) && s !== '') numericVals.push(num);
        }

        const { type: inferredType, confidence: typeConfidence, preservesLeadingZeros } = inferColumnType(nonEmpty, header);
        const sem = detectSemanticField(header, inferredType);

        // Simple IQR outlier detection for numeric columns
        let outlierCount = 0;
        let minNumeric: number | null = null;
        let maxNumeric: number | null = null;
        if (numericVals.length >= 4 && ['integer', 'decimal', 'currency', 'percentage'].includes(inferredType)) {
          const sorted = [...numericVals].sort((a, b) => a - b);
          minNumeric = sorted[0];
          maxNumeric = sorted[sorted.length - 1];
          const q1 = sorted[Math.floor(sorted.length * 0.25)];
          const q3 = sorted[Math.floor(sorted.length * 0.75)];
          const iqr = q3 - q1;
          if (iqr > 0) {
            const low = q1 - 1.5 * iqr;
            const high = q3 + 1.5 * iqr;
            outlierCount = sorted.filter(v => v < low || v > high).length;
          }
        }

        const isSensitive = SENSITIVE_FIELD_HINTS.test(header) || inferredType === 'email' || inferredType === 'phone';
        const sampleValues = Array.from(distinct)
          .slice(0, 4)
          .map(v => (isSensitive ? maskSensitiveValue(v, true) : v.slice(0, 80)));

        const isCandidateIdentifier =
          nonEmpty.length >= 2 &&
          distinct.size / Math.max(1, nonEmpty.length) >= 0.9 &&
          (inferredType === 'identifier' || inferredType === 'email' || inferredType === 'phone' || /(id|code|no|number|plot|unit)/i.test(header));

        const warnings: string[] = [];
        if (nullPct >= 50) warnings.push(`High missing-value rate (${nullPct}%).`);
        if (outlierCount > 0) warnings.push(`${outlierCount} numeric outlier(s) detected.`);
        if (preservesLeadingZeros) warnings.push('Preserved as string identifier to protect leading zeros.');

        if (distinct.size >= 2 && distinct.size <= 5000 && (isCandidateIdentifier || /(id|code|name|project|plot|customer|phone|email)/i.test(header))) {
          sheetColValueSets.push({ sheetName, columnName: header, values: distinct });
        }

        columns.push({
          columnIndex: c,
          originalHeader: header,
          normalizedHeader: normalizeHeader(header),
          inferredType,
          typeConfidence,
          nonNullCount: nonEmpty.length,
          nullCount,
          nullPercentage: nullPct,
          distinctCount: distinct.size,
          duplicateCount: Math.max(0, nonEmpty.length - distinct.size),
          isCandidateIdentifier,
          preservesLeadingZeros,
          minNumeric,
          maxNumeric,
          outlierCount,
          sampleValues,
          candidateSemanticField: sem.field,
          semanticConfidence: sem.confidence,
          semanticReason: sem.reason,
          warnings,
        });
      }
    }

    const visibility = sheetVisibilityMap.get(sheetName) || 'visible';
    const isPotentiallyIrrelevant = nonEmptyRows.length <= 1 || visibility !== 'visible';
    const irrelevantReason =
      visibility !== 'visible'
        ? `Worksheet is ${visibility} in the source workbook.`
        : nonEmptyRows.length <= 1
          ? 'Worksheet contains fewer than 2 populated rows.'
          : null;

    worksheets.push({
      sheetName,
      visibility,
      populatedRows: nonEmptyRows.length,
      populatedColumns: maxCols,
      mergedCellCount: merges,
      formulaCellCount: formulaCount,
      formulaInjectionWarnings,
      blankRowCount,
      isPotentiallyIrrelevant,
      irrelevantReason,
      tableRegions,
      columns,
    });
  }

  // Cross-sheet relationship discovery (candidate keys & value overlap across different worksheets)
  const crossSheetRelationships: CrossSheetRelationshipCandidate[] = [];
  for (let i = 0; i < sheetColValueSets.length; i++) {
    for (let j = i + 1; j < sheetColValueSets.length; j++) {
      const a = sheetColValueSets[i];
      const b = sheetColValueSets[j];
      if (a.sheetName === b.sheetName) continue;

      let overlap = 0;
      const smaller = a.values.size <= b.values.size ? a.values : b.values;
      const larger = a.values.size <= b.values.size ? b.values : a.values;
      for (const val of smaller) {
        if (val.length >= 2 && larger.has(val)) overlap++;
      }
      const overlapRatio = Number((overlap / Math.max(1, smaller.size)).toFixed(2));
      if (overlap >= 2 && overlapRatio >= 0.4) {
        const headerBonus = normalizeHeader(a.columnName) === normalizeHeader(b.columnName) ? 0.15 : 0;
        const confidence = Math.min(0.98, Number((overlapRatio * 0.8 + headerBonus).toFixed(2)));
        crossSheetRelationships.push({
          sourceSheet: a.sheetName,
          sourceColumn: a.columnName,
          targetSheet: b.sheetName,
          targetColumn: b.columnName,
          matchedDistinctValues: overlap,
          overlapRatio,
          confidence,
          relationshipKind: overlapRatio >= 0.8 ? 'CANDIDATE_FOREIGN_KEY' : 'SHARED_IDENTIFIER',
          explanation: `${overlap} shared value(s) (${Math.round(overlapRatio * 100)}% overlap) between '${a.sheetName}.${a.columnName}' and '${b.sheetName}.${b.columnName}'.`,
        });
      }
    }
  }

  return {
    fileName,
    fileFormat,
    fileChecksumSha256,
    fileSizeBytes: buffer.length,
    sheetCount: worksheets.length,
    totalPopulatedRows,
    totalFormulaCells,
    totalMergedCells,
    worksheets,
    crossSheetRelationships: crossSheetRelationships.sort((x, y) => y.confidence - x.confidence).slice(0, 25),
    processingDurationMs: Date.now() - startedAt,
  };
}

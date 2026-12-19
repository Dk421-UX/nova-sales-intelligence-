/**
 * VIYAAN AI — Power BI Power Query-Style Deterministic Data Transformation,
 * Profiling, Relationship Modeling, Refresh Diff & High-Volume Chunked Loader.
 *
 * Strictly deterministic — NEVER executes arbitrary user code (no eval/Function).
 * Zero tenant-specific assumptions; preserves leading zeros and Indian currency formats.
 */
import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from '../../repositories/types.ts';

export type PowerDataType =
  | 'TEXT'
  | 'INTEGER'
  | 'DECIMAL'
  | 'CURRENCY'
  | 'DATE'
  | 'DATETIME'
  | 'BOOLEAN'
  | 'PHONE'
  | 'EMAIL'
  | 'IDENTIFIER'
  | 'CATEGORY';

export interface TabularTable {
  name: string;
  columns: string[];
  rows: Record<string, unknown>[];
}

export interface ColumnProfileSummary {
  name: string;
  inferredType: PowerDataType;
  confidence: number;
  uncertain: boolean;
  totalRows: number;
  nullCount: number;
  emptyCount: number;
  distinctCount: number;
  duplicateCount: number;
  invalidCount: number;
  isIdentifierCandidate: boolean;
  preservesLeadingZeros: boolean;
  sampleValues: string[];
  ambiguousDateCount?: number;
  detectedDateFormat?: 'ISO' | 'DMY' | 'MDY' | 'AMBIGUOUS_DMY_DEFAULT' | 'NAMED_MONTH' | null;
  ambiguousDateSamples?: string[];
  suggestedTransformations?: string[];
}

export interface WorksheetProfileReport {
  tableName: string;
  totalRows: number;
  totalColumns: number;
  duplicateRowCount: number;
  columns: ColumnProfileSummary[];
  primaryKeyCandidates: string[];
}

export type TransformStepOp =
  | 'RENAME_COLUMN'
  | 'CHANGE_TYPE'
  | 'REMOVE_COLUMNS'
  | 'REMOVE_EMPTY_ROWS'
  | 'FILTER_ROWS'
  | 'SORT_ROWS'
  | 'REPLACE_VALUES'
  | 'TRIM_WHITESPACE'
  | 'CLEAN_TEXT'
  | 'SPLIT_COLUMN'
  | 'MERGE_COLUMNS'
  | 'REMOVE_DUPLICATES'
  | 'HANDLE_NULLS'
  | 'STANDARDIZE_DATES'
  | 'NORMALIZE_PHONE'
  | 'CONVERT_CURRENCY_NUMBER'
  | 'EXTRACT_VALUE'
  | 'CALCULATED_COLUMN'
  | 'APPEND_DATASET'
  | 'MERGE_DATASETS';

export interface TransformationStep {
  id: string;
  op: TransformStepOp;
  enabled?: boolean;
  params: Record<string, any>;
}

export interface StepExecutionSummary {
  stepId: string;
  op: TransformStepOp;
  rowsBefore: number;
  rowsAfter: number;
  columnsAfter: number;
  warnings: string[];
}

export interface RelationshipSuggestion {
  id: string;
  parentTable: string;
  parentColumn: string;
  childTable: string;
  childColumn: string;
  cardinality: 'ONE_TO_MANY' | 'ONE_TO_ONE' | 'MANY_TO_MANY';
  confidence: number;
  uncertain: boolean;
  reason: string;
  matchedChildRows: number;
  totalChildNonEmptyRows: number;
  orphanChildRows: number;
  sampleOrphans: string[];
  parentDuplicateKeys: number;
  joinPreview: Record<string, unknown>[];
}

// ---------------------------------------------------------------------------
// Deterministic Value Parsers (Leading Zeros, Indian Currency, Mixed Dates, E.164 Phone)
// ---------------------------------------------------------------------------

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/i;
const LEADING_ZERO_ID_RE = /^0\d{2,}$/;

export function isNullOrBlank(val: unknown): boolean {
  if (val === null || val === undefined) return true;
  if (typeof val === 'string' && val.trim() === '') return true;
  return false;
}

export function parseIndianOrStandardNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (isNullOrBlank(raw)) return null;
  let s = String(raw).trim();
  // Strip currency symbols (₹, Rs, INR, $, €, £) and whitespace
  s = s.replace(/^(?:₹|rs\.?|inr|\$|€|£)\s*/i, '').replace(/\s*(?:inr|rs\.?)$/i, '').trim();

  // Handle Indian multipliers (Lakh / Lac / Crore / Cr / K)
  const multMatch = s.match(/^(-?[\d,]+(?:\.\d+)?)\s*(crores?|cr|lakhs?|lacs?|k)$/i);
  if (multMatch) {
    const base = Number(multMatch[1].replace(/,/g, ''));
    if (!Number.isFinite(base)) return null;
    const unit = multMatch[2].toLowerCase();
    if (unit.startsWith('cr')) return Math.round(base * 10_000_000 * 100) / 100;
    if (unit.startsWith('la')) return Math.round(base * 100_000 * 100) / 100;
    if (unit === 'k') return Math.round(base * 1_000 * 100) / 100;
  }

  // Strip Indian (12,50,000) or standard (1,250,000) grouping commas
  const clean = s.replace(/,/g, '');
  if (!/^-?\d+(?:\.\d+)?$/.test(clean)) return null;
  const n = Number(clean);
  return Number.isFinite(n) ? n : null;
}

export type DateFormatPreference = 'DMY' | 'MDY' | 'AUTO';

export function detectDateAmbiguity(raw: unknown): {
  isAmbiguous: boolean;
  dmyInterpretation: string | null;
  mdyInterpretation: string | null;
} {
  if (isNullOrBlank(raw) || raw instanceof Date || typeof raw === 'number') {
    return { isAmbiguous: false, dmyInterpretation: null, mdyInterpretation: null };
  }
  const s = String(raw).trim();
  const m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (!m) return { isAmbiguous: false, dmyInterpretation: null, mdyInterpretation: null };
  const p1 = Number(m[1]);
  const p2 = Number(m[2]);
  let y = Number(m[3]);
  if (y < 100) y += y >= 70 ? 1900 : 2000;
  if (p1 >= 1 && p1 <= 12 && p2 >= 1 && p2 <= 12 && p1 !== p2) {
    return {
      isAmbiguous: true,
      dmyInterpretation: `${String(y).padStart(4, '0')}-${String(p2).padStart(2, '0')}-${String(p1).padStart(2, '0')}`,
      mdyInterpretation: `${String(y).padStart(4, '0')}-${String(p1).padStart(2, '0')}-${String(p2).padStart(2, '0')}`,
    };
  }
  return { isAmbiguous: false, dmyInterpretation: null, mdyInterpretation: null };
}

export function standardizeDateValue(
  raw: unknown,
  includeTime = false,
  dateFormatPreference: DateFormatPreference = 'DMY'
): string | null {
  if (isNullOrBlank(raw)) return null;
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return includeTime ? raw.toISOString() : raw.toISOString().slice(0, 10);
  }
  // Excel serial date (days since 1899-12-30)
  if (typeof raw === 'number' && raw > 25000 && raw < 80000) {
    const ms = Math.round((raw - 25569) * 86400 * 1000);
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      return includeTime ? d.toISOString() : d.toISOString().slice(0, 10);
    }
  }
  const s = String(raw).trim();
  // ISO YYYY-MM-DD or YYYY/MM/DD
  const isoM = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (isoM) {
    const y = Number(isoM[1]);
    const mo = Number(isoM[2]);
    const da = Number(isoM[3]);
    if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) {
      const datePart = `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
      if (includeTime && isoM[4]) {
        return `${datePart}T${String(isoM[4]).padStart(2, '0')}:${isoM[5]}:${isoM[6] || '00'}Z`;
      }
      return datePart;
    }
  }
  // DD/MM/YYYY or MM/DD/YYYY with explicit preference handling
  const dmyM = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (dmyM) {
    const p1 = Number(dmyM[1]);
    const p2 = Number(dmyM[2]);
    let y = Number(dmyM[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    let day = p1;
    let month = p2;
    if (p2 > 12 && p1 <= 12) {
      month = p1;
      day = p2;
    } else if (p1 > 12 && p2 <= 12) {
      day = p1;
      month = p2;
    } else if (dateFormatPreference === 'MDY') {
      month = p1;
      day = p2;
    }
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${String(y).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }
  // Named month e.g. "18 Feb 2025", "18-Feb-2025", "Feb 18, 2025" (timezone-safe)
  const monthNames: Record<string, number> = {
    jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
    may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
    sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
  };
  const dMonY = s.match(/^(\d{1,2})[\s,-]+([a-zA-Z]{3,9})[\s,-]+(\d{2,4})$/);
  if (dMonY) {
    const mo = monthNames[dMonY[2].toLowerCase()];
    const da = Number(dMonY[1]);
    let y = Number(dMonY[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo && da >= 1 && da <= 31) {
      return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
    }
  }
  const monDY = s.match(/^([a-zA-Z]{3,9})[\s.-]+(\d{1,2})[\s,.-]+(\d{2,4})$/);
  if (monDY) {
    const mo = monthNames[monDY[1].toLowerCase()];
    const da = Number(monDY[2]);
    let y = Number(monDY[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    if (mo && da >= 1 && da <= 31) {
      return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
    }
  }
  const parsedMs = Date.parse(s);
  if (!Number.isNaN(parsedMs)) {
    const d = new Date(parsedMs);
    if (includeTime) return d.toISOString();
    const hasExplicitTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s);
    if (hasExplicitTz) return d.toISOString().slice(0, 10);
    return `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  return null;
}

export function normalizePhoneE164(raw: unknown, defaultCountryCode = '91'): string | null {
  if (isNullOrBlank(raw)) return null;
  let s = String(raw).trim();
  const hasPlus = s.startsWith('+');
  const digits = s.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  const cc = defaultCountryCode.replace(/\D/g, '') || '91';

  if (hasPlus) {
    return digits.length >= 10 && digits.length <= 15 ? `+${digits}` : null;
  }
  if (digits.startsWith('00') && digits.length >= 12) {
    const stripped = digits.slice(2);
    return stripped.length <= 15 ? `+${stripped}` : null;
  }
  if (digits.length === 10) {
    return `+${cc}${digits}`;
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return `+${cc}${digits.slice(1)}`;
  }
  if (digits.length >= 11 && digits.length <= 15) {
    return `+${digits}`;
  }
  return null;
}

export function parseBooleanStrict(raw: unknown): boolean | null {
  if (typeof raw === 'boolean') return raw;
  if (isNullOrBlank(raw)) return null;
  const s = String(raw).trim().toLowerCase();
  if (['true', 'yes', 'y', '1', 'active', 'enabled'].includes(s)) return true;
  if (['false', 'no', 'n', '0', 'inactive', 'disabled'].includes(s)) return false;
  return null;
}

// ---------------------------------------------------------------------------
// 1. Intelligent Worksheet Profiler (11 Distinct Types + Leading-Zero Protection)
// ---------------------------------------------------------------------------

export function profileDatasetTable(table: TabularTable): WorksheetProfileReport {
  const totalRows = table.rows.length;
  const columns: ColumnProfileSummary[] = [];
  const primaryKeyCandidates: string[] = [];

  // Duplicate row count via stable row signature
  const seenRowSigs = new Set<string>();
  let duplicateRowCount = 0;
  for (const row of table.rows) {
    const sig = table.columns.map(c => String(row[c] ?? '')).join('\u001f');
    if (seenRowSigs.has(sig)) duplicateRowCount++;
    else seenRowSigs.add(sig);
  }

  for (const col of table.columns) {
    const colLower = col.toLowerCase();
    let nullCount = 0;
    let emptyCount = 0;
    const distinctSet = new Set<string>();
    const samples: string[] = [];
    let leadingZeroHits = 0;

    let emailHits = 0;
    let phoneHits = 0;
    let currencyHits = 0;
    let intHits = 0;
    let decHits = 0;
    let dateHits = 0;
    let datetimeHits = 0;
    let boolHits = 0;
    let nonEmpty = 0;
    let ambiguousDateCount = 0;
    const ambiguousDateSamples: string[] = [];
    let dmyProofHits = 0;
    let mdyProofHits = 0;
    let isoDateHits = 0;
    let namedMonthHits = 0;
    let leadingTrailingWsHits = 0;

    const headerHintsId = /(?:^|_|\s)(id|code|folio|sku|ref|no|number|key)$/i.test(colLower) && !/phone|mobile|amount|price|date/i.test(colLower);
    const headerHintsPhone = /phone|mobile|whatsapp|contact.?no|cell|tel/i.test(colLower);
    const headerHintsCurrency = /price|amount|budget|value|cost|revenue|fee|inr|rs|total|paid/i.test(colLower);
    const headerHintsDate = /date|due|created|updated|occurred|timestamp|dob/i.test(colLower);

    for (const row of table.rows) {
      const val = row[col];
      if (val === null || val === undefined) {
        nullCount++;
        continue;
      }
      const str = String(val).trim();
      if (str === '') {
        emptyCount++;
        continue;
      }
      nonEmpty++;
      distinctSet.add(str);
      if (samples.length < 5 && !samples.includes(str)) {
        samples.push(str.slice(0, 80));
      }
      if (typeof val === 'string' && val !== val.trim()) leadingTrailingWsHits++;
      if (LEADING_ZERO_ID_RE.test(str)) leadingZeroHits++;

      if (EMAIL_RE.test(str)) {
        emailHits++;
      } else if (
        (headerHintsPhone || /^\+?\d[\d\s()-]{8,16}\d$/.test(str)) &&
        normalizePhoneE164(str) !== null &&
        !LEADING_ZERO_ID_RE.test(str.slice(0, 5))
      ) {
        phoneHits++;
      } else if (/[₹$€£]|(?:rs\.?|inr|lakh|lac|crore|\bcr\b)/i.test(str) && parseIndianOrStandardNumber(str) !== null) {
        currencyHits++;
      } else if (/\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}/.test(str)) {
        datetimeHits++;
      } else if (
        (headerHintsDate || /^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}$/.test(str) || /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i.test(str)) &&
        standardizeDateValue(str) !== null
      ) {
        dateHits++;
        if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(str)) isoDateHits++;
        else if (/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i.test(str)) namedMonthHits++;
        else {
          const amb = detectDateAmbiguity(str);
          if (amb.isAmbiguous) {
            ambiguousDateCount++;
            if (ambiguousDateSamples.length < 3 && !ambiguousDateSamples.includes(str)) {
              ambiguousDateSamples.push(str);
            }
          } else {
            const parts = str.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
            if (parts) {
              if (Number(parts[1]) > 12) dmyProofHits++;
              else if (Number(parts[2]) > 12) mdyProofHits++;
            }
          }
        }
      } else if (['true', 'false', 'yes', 'no'].includes(str.toLowerCase())) {
        boolHits++;
      } else if (!LEADING_ZERO_ID_RE.test(str) && parseIndianOrStandardNumber(str) !== null) {
        const num = parseIndianOrStandardNumber(str)!;
        if (headerHintsCurrency) currencyHits++;
        else if (Number.isInteger(num)) intHits++;
        else decHits++;
      }
    }

    const distinctCount = distinctSet.size;
    const duplicateCount = Math.max(0, nonEmpty - distinctCount);
    const ratio = (hits: number) => (nonEmpty > 0 ? hits / nonEmpty : 0);

    let inferredType: PowerDataType = 'TEXT';
    let confidence = 0.6;
    let invalidCount = 0;

    if (nonEmpty === 0) {
      inferredType = 'TEXT';
      confidence = 0.3;
    } else if (leadingZeroHits > 0 || (headerHintsId && distinctCount === nonEmpty)) {
      inferredType = 'IDENTIFIER';
      confidence = leadingZeroHits > 0 ? 0.96 : 0.9;
    } else if (ratio(emailHits) >= 0.75) {
      inferredType = 'EMAIL';
      confidence = Number(ratio(emailHits).toFixed(2));
      invalidCount = nonEmpty - emailHits;
    } else if (ratio(phoneHits) >= 0.75 || (headerHintsPhone && ratio(phoneHits) >= 0.5)) {
      inferredType = 'PHONE';
      confidence = Number(ratio(phoneHits).toFixed(2));
      invalidCount = nonEmpty - phoneHits;
    } else if (ratio(datetimeHits) >= 0.75) {
      inferredType = 'DATETIME';
      confidence = Number(ratio(datetimeHits).toFixed(2));
      invalidCount = nonEmpty - datetimeHits;
    } else if (ratio(dateHits) >= 0.75 || (headerHintsDate && ratio(dateHits) >= 0.5)) {
      inferredType = 'DATE';
      confidence = Number(ratio(dateHits).toFixed(2));
      invalidCount = nonEmpty - dateHits;
    } else if (ratio(currencyHits) >= 0.7) {
      inferredType = 'CURRENCY';
      confidence = Number(ratio(currencyHits).toFixed(2));
      invalidCount = nonEmpty - currencyHits;
    } else if (ratio(boolHits) >= 0.85) {
      inferredType = 'BOOLEAN';
      confidence = Number(ratio(boolHits).toFixed(2));
      invalidCount = nonEmpty - boolHits;
    } else if (ratio(intHits + decHits) >= 0.85 && !headerHintsId) {
      inferredType = decHits > 0 ? 'DECIMAL' : 'INTEGER';
      confidence = Number(ratio(intHits + decHits).toFixed(2));
      invalidCount = nonEmpty - (intHits + decHits);
    } else if (nonEmpty >= 5 && distinctCount <= Math.min(12, Math.floor(nonEmpty * 0.4))) {
      inferredType = 'CATEGORY';
      confidence = 0.82;
    } else {
      inferredType = 'TEXT';
      confidence = 0.78;
    }

    const isIdentifierCandidate =
      nonEmpty > 0 &&
      distinctCount === nonEmpty &&
      nullCount + emptyCount === 0 &&
      (inferredType === 'IDENTIFIER' || headerHintsId || inferredType === 'EMAIL');

    if (isIdentifierCandidate) {
      primaryKeyCandidates.push(col);
    }

    const detectedDateFormat: ColumnProfileSummary['detectedDateFormat'] =
      inferredType === 'DATE' || inferredType === 'DATETIME'
        ? mdyProofHits > dmyProofHits
          ? 'MDY'
          : dmyProofHits > 0
            ? 'DMY'
            : ambiguousDateCount > 0
              ? 'AMBIGUOUS_DMY_DEFAULT'
              : namedMonthHits > 0
                ? 'NAMED_MONTH'
                : isoDateHits > 0
                  ? 'ISO'
                  : 'DMY'
        : null;

    const suggestedTransformations: string[] = [];
    if (leadingTrailingWsHits > 0) suggestedTransformations.push('Trim extra spaces');
    if (inferredType === 'PHONE') suggestedTransformations.push('Standardize phone numbers to international E.164 format');
    if (inferredType === 'CURRENCY') suggestedTransformations.push('Convert currency text to numeric amounts');
    if (inferredType === 'DATE') {
      if (ambiguousDateCount > 0 && dmyProofHits === 0 && mdyProofHits === 0) {
        suggestedTransformations.push(
          `Confirm date format (DD/MM/YYYY vs MM/DD/YYYY) for ${ambiguousDateCount} ambiguous date(s) such as ${ambiguousDateSamples[0] || ''}`
        );
      } else {
        suggestedTransformations.push('Standardize dates to YYYY-MM-DD');
      }
    }

    columns.push({
      name: col,
      inferredType,
      confidence,
      uncertain: confidence < 0.75 || invalidCount > 0 || (inferredType === 'DATE' && ambiguousDateCount > 0 && dmyProofHits === 0 && mdyProofHits === 0),
      totalRows,
      nullCount,
      emptyCount,
      distinctCount,
      duplicateCount,
      invalidCount,
      isIdentifierCandidate,
      preservesLeadingZeros: leadingZeroHits > 0 || inferredType === 'IDENTIFIER' || inferredType === 'PHONE',
      sampleValues: samples,
      ambiguousDateCount,
      detectedDateFormat,
      ambiguousDateSamples,
      suggestedTransformations,
    });
  }

  return {
    tableName: String(table?.name || 'Sheet1'),
    totalRows,
    totalColumns: (table?.columns || []).length,
    duplicateRowCount,
    columns,
    primaryKeyCandidates,
  };
}

// ---------------------------------------------------------------------------
// 2. Power Query Step-Based Transformation Engine (All 20 Operations)
// ---------------------------------------------------------------------------

export function applyTransformationPipeline(
  sourceTable: TabularTable,
  steps: TransformationStep[],
  auxiliaryTables: Record<string, TabularTable> = {}
): {
  table: TabularTable;
  profile: WorksheetProfileReport;
  stepResults: StepExecutionSummary[];
} {
  let columns = [...sourceTable.columns];
  let rows: Record<string, unknown>[] = sourceTable.rows.map(r => ({ ...r }));
  const stepResults: StepExecutionSummary[] = [];

  for (const step of steps) {
    if (step.enabled === false) continue;
    const rowsBefore = rows.length;
    const warnings: string[] = [];
    const p = step.params || {};

    switch (step.op) {
      case 'RENAME_COLUMN': {
        const from = String(p.from || '');
        const to = String(p.to || '').trim();
        if (!from || !to || !columns.includes(from)) {
          warnings.push(`Column '${from}' not found for rename.`);
          break;
        }
        if (from !== to && columns.includes(to)) {
          warnings.push(`Target column name '${to}' already exists.`);
          break;
        }
        columns = columns.map(c => (c === from ? to : c));
        rows = rows.map(r => {
          const next = { ...r };
          next[to] = next[from];
          if (from !== to) delete next[from];
          return next;
        });
        break;
      }

      case 'CHANGE_TYPE': {
        const col = String(p.column || '');
        const targetType = String(p.targetType || 'TEXT').toUpperCase() as PowerDataType;
        if (!columns.includes(col)) {
          warnings.push(`Column '${col}' not found.`);
          break;
        }
        let failedConversions = 0;
        rows = rows.map(r => {
          const v = r[col];
          if (isNullOrBlank(v)) return r;
          let converted: unknown = v;
          if (targetType === 'TEXT' || targetType === 'IDENTIFIER' || targetType === 'CATEGORY') {
            converted = String(v).trim();
          } else if (targetType === 'INTEGER') {
            const n = parseIndianOrStandardNumber(v);
            if (n === null) failedConversions++;
            else converted = Math.round(n);
          } else if (targetType === 'DECIMAL' || targetType === 'CURRENCY') {
            const n = parseIndianOrStandardNumber(v);
            if (n === null) failedConversions++;
            else converted = n;
          } else if (targetType === 'DATE' || targetType === 'DATETIME') {
            const d = standardizeDateValue(v, targetType === 'DATETIME');
            if (d === null) failedConversions++;
            else converted = d;
          } else if (targetType === 'PHONE') {
            const ph = normalizePhoneE164(v, String(p.defaultCountryCode || '91'));
            if (ph === null) failedConversions++;
            else converted = ph;
          } else if (targetType === 'EMAIL') {
            const em = String(v).trim().toLowerCase();
            if (!EMAIL_RE.test(em)) failedConversions++;
            else converted = em;
          } else if (targetType === 'BOOLEAN') {
            const b = parseBooleanStrict(v);
            if (b === null) failedConversions++;
            else converted = b;
          }
          return { ...r, [col]: converted };
        });
        if (failedConversions > 0) {
          warnings.push(`${failedConversions} value(s) in '${col}' could not convert cleanly to ${targetType}; original values preserved.`);
        }
        break;
      }

      case 'REMOVE_COLUMNS': {
        const dropSet = new Set<string>(Array.isArray(p.columns) ? p.columns.map(String) : []);
        columns = columns.filter(c => !dropSet.has(c));
        rows = rows.map(r => {
          const next: Record<string, unknown> = {};
          for (const c of columns) next[c] = r[c];
          return next;
        });
        break;
      }

      case 'REMOVE_EMPTY_ROWS': {
        rows = rows.filter(r => columns.some(c => !isNullOrBlank(r[c])));
        break;
      }

      case 'FILTER_ROWS': {
        const col = String(p.column || '');
        const operator = String(p.operator || 'EQUALS').toUpperCase();
        const cmpVal = p.value;
        if (!columns.includes(col)) break;
        rows = rows.filter(r => {
          const cell = r[col];
          if (operator === 'NOT_EMPTY') return !isNullOrBlank(cell);
          if (operator === 'EMPTY') return isNullOrBlank(cell);
          const sCell = String(cell ?? '').trim().toLowerCase();
          const sVal = String(cmpVal ?? '').trim().toLowerCase();
          if (operator === 'EQUALS') return sCell === sVal;
          if (operator === 'NOT_EQUALS') return sCell !== sVal;
          if (operator === 'CONTAINS') return sCell.includes(sVal);
          const nCell = parseIndianOrStandardNumber(cell);
          const nVal = parseIndianOrStandardNumber(cmpVal);
          if (nCell === null || nVal === null) return false;
          if (operator === 'GT') return nCell > nVal;
          if (operator === 'GTE') return nCell >= nVal;
          if (operator === 'LT') return nCell < nVal;
          if (operator === 'LTE') return nCell <= nVal;
          return true;
        });
        break;
      }

      case 'SORT_ROWS': {
        const col = String(p.column || '');
        const dir = String(p.direction || 'ASC').toUpperCase() === 'DESC' ? -1 : 1;
        if (!columns.includes(col)) break;
        rows = [...rows].sort((a, b) => {
          const va = a[col];
          const vb = b[col];
          if (isNullOrBlank(va) && isNullOrBlank(vb)) return 0;
          if (isNullOrBlank(va)) return 1;
          if (isNullOrBlank(vb)) return -1;
          const na = parseIndianOrStandardNumber(va);
          const nb = parseIndianOrStandardNumber(vb);
          if (na !== null && nb !== null) return (na - nb) * dir;
          return String(va).localeCompare(String(vb)) * dir;
        });
        break;
      }

      case 'REPLACE_VALUES': {
        const col = String(p.column || '');
        const find = String(p.find ?? '');
        const replaceWith = p.replaceWith ?? '';
        const matchExact = Boolean(p.matchExact);
        if (!columns.includes(col)) break;
        rows = rows.map(r => {
          const v = r[col];
          if (v === null || v === undefined) return r;
          const s = String(v);
          if (matchExact) {
            return s === find ? { ...r, [col]: replaceWith } : r;
          }
          return { ...r, [col]: s.split(find).join(String(replaceWith)) };
        });
        break;
      }

      case 'TRIM_WHITESPACE': {
        const targetCols: string[] = Array.isArray(p.columns) && p.columns.length > 0 ? p.columns : columns;
        rows = rows.map(r => {
          const next = { ...r };
          for (const c of targetCols) {
            if (typeof next[c] === 'string') next[c] = (next[c] as string).trim();
          }
          return next;
        });
        break;
      }

      case 'CLEAN_TEXT': {
        const targetCols: string[] = Array.isArray(p.columns) && p.columns.length > 0 ? p.columns : columns;
        const casing = String(p.casing || 'NONE').toUpperCase();
        rows = rows.map(r => {
          const next = { ...r };
          for (const c of targetCols) {
            if (typeof next[c] !== 'string') continue;
            let cleaned = (next[c] as string).replace(/[\u0000-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim();
            if (casing === 'UPPER') cleaned = cleaned.toUpperCase();
            else if (casing === 'LOWER') cleaned = cleaned.toLowerCase();
            else if (casing === 'TITLE') {
              cleaned = cleaned.replace(/\b\w+/g, w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
            }
            next[c] = cleaned;
          }
          return next;
        });
        break;
      }

      case 'SPLIT_COLUMN': {
        const col = String(p.column || '');
        const delimiter = String(p.delimiter || ' ');
        const outputColumns: string[] = Array.isArray(p.outputColumns) && p.outputColumns.length > 0
          ? p.outputColumns.map(String)
          : [`${col}_1`, `${col}_2`];
        if (!columns.includes(col)) break;
        for (const oc of outputColumns) {
          if (!columns.includes(oc)) columns.push(oc);
        }
        rows = rows.map(r => {
          const parts = String(r[col] ?? '').split(delimiter);
          const next = { ...r };
          outputColumns.forEach((oc, idx) => {
            next[oc] = (parts[idx] ?? '').trim();
          });
          return next;
        });
        break;
      }

      case 'MERGE_COLUMNS': {
        const srcCols: string[] = Array.isArray(p.columns) ? p.columns.map(String).filter(c => columns.includes(c)) : [];
        const separator = String(p.separator ?? ' ');
        const outputColumn = String(p.outputColumn || 'Merged_Column').trim();
        if (srcCols.length < 2 || !outputColumn) break;
        if (!columns.includes(outputColumn)) columns.push(outputColumn);
        rows = rows.map(r => ({
          ...r,
          [outputColumn]: srcCols.map(c => String(r[c] ?? '').trim()).filter(Boolean).join(separator),
        }));
        break;
      }

      case 'REMOVE_DUPLICATES': {
        const keyCols: string[] = Array.isArray(p.columns) && p.columns.length > 0 ? p.columns : columns;
        const seen = new Set<string>();
        rows = rows.filter(r => {
          const sig = keyCols.map(c => String(r[c] ?? '').trim().toLowerCase()).join('\u001f');
          if (seen.has(sig)) return false;
          seen.add(sig);
          return true;
        });
        break;
      }

      case 'HANDLE_NULLS': {
        const col = String(p.column || '');
        const strategy = String(p.strategy || 'FILL_VALUE').toUpperCase();
        if (!columns.includes(col)) break;
        if (strategy === 'DROP_ROW') {
          rows = rows.filter(r => !isNullOrBlank(r[col]));
        } else if (strategy === 'FILL_DOWN') {
          let lastNonEmpty: unknown = null;
          rows = rows.map(r => {
            if (!isNullOrBlank(r[col])) {
              lastNonEmpty = r[col];
              return r;
            }
            return lastNonEmpty !== null ? { ...r, [col]: lastNonEmpty } : r;
          });
        } else {
          const fillVal = p.fillValue ?? '';
          rows = rows.map(r => (isNullOrBlank(r[col]) ? { ...r, [col]: fillVal } : r));
        }
        break;
      }

      case 'STANDARDIZE_DATES': {
        const col = String(p.column || '');
        if (!columns.includes(col)) break;
        const pref: DateFormatPreference =
          p.dateFormatPreference === 'MDY' || p.dateFormatPreference === 'AUTO' ? p.dateFormatPreference : 'DMY';
        let bad = 0;
        let ambiguous = 0;
        rows = rows.map(r => {
          if (isNullOrBlank(r[col])) return r;
          if (detectDateAmbiguity(r[col]).isAmbiguous) ambiguous++;
          const iso = standardizeDateValue(r[col], Boolean(p.includeTime), pref);
          if (!iso) {
            bad++;
            return r;
          }
          return { ...r, [col]: iso };
        });
        if (ambiguous > 0 && !p.dateFormatConfirmed) {
          warnings.push(`${ambiguous} date value(s) in '${col}' could be DD/MM or MM/DD; interpreted as ${pref} (confirm format if different).`);
        }
        if (bad > 0) warnings.push(`${bad} unrecognized date value(s) in '${col}' preserved unchanged.`);
        break;
      }

      case 'NORMALIZE_PHONE': {
        const col = String(p.column || '');
        const cc = String(p.defaultCountryCode || '91');
        if (!columns.includes(col)) break;
        let bad = 0;
        rows = rows.map(r => {
          if (isNullOrBlank(r[col])) return r;
          const ph = normalizePhoneE164(r[col], cc);
          if (!ph) {
            bad++;
            return r;
          }
          return { ...r, [col]: ph };
        });
        if (bad > 0) warnings.push(`${bad} phone value(s) in '${col}' could not be normalized to E.164.`);
        break;
      }

      case 'CONVERT_CURRENCY_NUMBER': {
        const col = String(p.column || '');
        if (!columns.includes(col)) break;
        let bad = 0;
        rows = rows.map(r => {
          if (isNullOrBlank(r[col])) return r;
          const num = parseIndianOrStandardNumber(r[col]);
          if (num === null) {
            bad++;
            return r;
          }
          return { ...r, [col]: num };
        });
        if (bad > 0) warnings.push(`${bad} non-numeric currency value(s) in '${col}' preserved unchanged.`);
        break;
      }

      case 'EXTRACT_VALUE': {
        const col = String(p.column || '');
        const mode = String(p.mode || 'DIGITS_ONLY').toUpperCase();
        const outputColumn = String(p.outputColumn || `${col}_extracted`).trim();
        if (!columns.includes(col) || !outputColumn) break;
        if (!columns.includes(outputColumn)) columns.push(outputColumn);
        rows = rows.map(r => {
          const s = String(r[col] ?? '');
          let out = s;
          if (mode === 'DIGITS_ONLY') out = s.replace(/\D/g, '');
          else if (mode === 'EMAIL_DOMAIN') out = s.includes('@') ? s.split('@')[1].trim().toLowerCase() : '';
          else if (mode === 'BEFORE_DELIMITER') {
            const d = String(p.delimiter || '-');
            out = s.includes(d) ? s.split(d)[0].trim() : s;
          } else if (mode === 'AFTER_DELIMITER') {
            const d = String(p.delimiter || '-');
            out = s.includes(d) ? s.split(d).slice(1).join(d).trim() : '';
          } else if (mode === 'FIRST_N') {
            out = s.slice(0, Math.max(1, Number(p.length || 4)));
          } else if (mode === 'LAST_N') {
            out = s.slice(-Math.max(1, Number(p.length || 4)));
          }
          return { ...r, [outputColumn]: out };
        });
        break;
      }

      case 'CALCULATED_COLUMN': {
        // Safe allowlisted arithmetic/string operations ONLY (never eval)
        const outputColumn = String(p.outputColumn || 'Calculated').trim();
        const fn = String(p.fn || 'ADD').toUpperCase();
        const colA = String(p.columnA || '');
        const colB = String(p.columnB || '');
        const constantVal = p.constant !== undefined ? Number(p.constant) : null;
        if (!outputColumn || !columns.includes(colA)) break;
        if (!columns.includes(outputColumn)) columns.push(outputColumn);
        rows = rows.map(r => {
          if (fn === 'CONCAT') {
            const sep = String(p.separator ?? ' ');
            const out = [r[colA], colB ? r[colB] : p.constant].map(v => String(v ?? '').trim()).filter(Boolean).join(sep);
            return { ...r, [outputColumn]: out };
          }
          if (fn === 'COALESCE') {
            const out = !isNullOrBlank(r[colA]) ? r[colA] : colB && !isNullOrBlank(r[colB]) ? r[colB] : (p.constant ?? null);
            return { ...r, [outputColumn]: out };
          }
          const a = parseIndianOrStandardNumber(r[colA]);
          const b = colB ? parseIndianOrStandardNumber(r[colB]) : constantVal;
          if (a === null || b === null) return { ...r, [outputColumn]: null };
          let res: number | null = null;
          if (fn === 'ADD') res = a + b;
          else if (fn === 'SUBTRACT') res = a - b;
          else if (fn === 'MULTIPLY') res = a * b;
          else if (fn === 'DIVIDE') res = b !== 0 ? Math.round((a / b) * 100) / 100 : null;
          else if (fn === 'PERCENT_OF') res = b !== 0 ? Math.round((a / b) * 10000) / 100 : null;
          return { ...r, [outputColumn]: res };
        });
        break;
      }

      case 'APPEND_DATASET': {
        const targetName = String(p.tableName || '');
        const other = auxiliaryTables[targetName];
        if (!other) {
          warnings.push(`Dataset '${targetName}' not found for append.`);
          break;
        }
        for (const c of other.columns) {
          if (!columns.includes(c)) columns.push(c);
        }
        for (const r of other.rows) {
          const next: Record<string, unknown> = {};
          for (const c of columns) next[c] = r[c] ?? null;
          rows.push(next);
        }
        break;
      }

      case 'MERGE_DATASETS': {
        const rightName = String(p.rightTable || '');
        const leftKey = String(p.leftKey || '');
        const rightKey = String(p.rightKey || '');
        const joinType = String(p.joinType || 'LEFT').toUpperCase();
        const prefix = String(p.prefix || `${rightName}_`);
        const right = auxiliaryTables[rightName];
        if (!right || !columns.includes(leftKey) || !right.columns.includes(rightKey)) {
          warnings.push(`Cannot merge with '${rightName}' on ${leftKey}=${rightKey}.`);
          break;
        }
        const rightColsToAdd: string[] = Array.isArray(p.selectColumns) && p.selectColumns.length > 0
          ? p.selectColumns.map(String).filter(c => right.columns.includes(c) && c !== rightKey)
          : right.columns.filter(c => c !== rightKey);

        const rightIndex = new Map<string, Record<string, unknown>>();
        for (const rr of right.rows) {
          const k = String(rr[rightKey] ?? '').trim().toLowerCase();
          if (k && !rightIndex.has(k)) rightIndex.set(k, rr);
        }

        const addedNames = rightColsToAdd.map(rc => (columns.includes(rc) ? `${prefix}${rc}` : rc));
        for (const an of addedNames) {
          if (!columns.includes(an)) columns.push(an);
        }

        const merged: Record<string, unknown>[] = [];
        for (const lr of rows) {
          const k = String(lr[leftKey] ?? '').trim().toLowerCase();
          const match = k ? rightIndex.get(k) : undefined;
          if (!match && joinType === 'INNER') continue;
          const next = { ...lr };
          rightColsToAdd.forEach((rc, i) => {
            next[addedNames[i]] = match ? (match[rc] ?? null) : null;
          });
          merged.push(next);
        }
        rows = merged;
        break;
      }
    }

    stepResults.push({
      stepId: step.id,
      op: step.op,
      rowsBefore,
      rowsAfter: rows.length,
      columnsAfter: columns.length,
      warnings,
    });
  }

  const finalTable: TabularTable = { name: sourceTable.name, columns, rows };
  return {
    table: finalTable,
    profile: profileDatasetTable(finalTable),
    stepResults,
  };
}

// ---------------------------------------------------------------------------
// 3. Multi-Sheet Relationship Discovery, Orphan Detection & Join Previews
// ---------------------------------------------------------------------------

export function discoverAndValidateRelationships(tables: TabularTable[]): RelationshipSuggestion[] {
  const profiles = new Map<string, WorksheetProfileReport>();
  for (const t of tables) profiles.set(t.name, profileDatasetTable(t));

  const suggestions: RelationshipSuggestion[] = [];
  const normCol = (c: string) => c.toLowerCase().replace(/[^a-z0-9]/g, '');

  for (const parent of tables) {
    const pProf = profiles.get(parent.name)!;
    const pKeyCols = pProf.columns.filter(
      c => c.isIdentifierCandidate || /(?:id|code|slug|key)$/i.test(c.name.trim())
    );

    for (const child of tables) {
      if (child.name === parent.name) continue;
      for (const pCol of pKeyCols) {
        const pNorm = normCol(pCol.name);
        if (pNorm.length < 3) continue;

        for (const cColName of child.columns) {
          const cNorm = normCol(cColName);
          if (cNorm !== pNorm) continue;

          // Build parent key index + check parent duplicates
          const parentMap = new Map<string, Record<string, unknown>>();
          let parentDuplicateKeys = 0;
          for (const pr of parent.rows) {
            const k = String(pr[pCol.name] ?? '').trim().toLowerCase();
            if (!k) continue;
            if (parentMap.has(k)) parentDuplicateKeys++;
            else parentMap.set(k, pr);
          }
          if (parentMap.size === 0) continue;

          let totalChildNonEmptyRows = 0;
          let matchedChildRows = 0;
          const orphanSamples: string[] = [];
          const childKeyCounts = new Map<string, number>();
          const joinPreview: Record<string, unknown>[] = [];

          for (const cr of child.rows) {
            const rawVal = cr[cColName];
            const k = String(rawVal ?? '').trim().toLowerCase();
            if (!k) continue;
            totalChildNonEmptyRows++;
            childKeyCounts.set(k, (childKeyCounts.get(k) || 0) + 1);
            const pMatch = parentMap.get(k);
            if (pMatch) {
              matchedChildRows++;
              if (joinPreview.length < 5) {
                joinPreview.push({
                  [`${parent.name}.${pCol.name}`]: pMatch[pCol.name],
                  ...Object.fromEntries(parent.columns.slice(0, 2).map(pc => [`${parent.name}.${pc}`, pMatch[pc]])),
                  ...Object.fromEntries(child.columns.slice(0, 3).map(cc => [`${child.name}.${cc}`, cr[cc]])),
                });
              }
            } else if (orphanSamples.length < 5) {
              orphanSamples.push(String(rawVal));
            }
          }

          if (matchedChildRows === 0) continue;
          const overlapRatio = totalChildNonEmptyRows > 0 ? matchedChildRows / totalChildNonEmptyRows : 0;
          const childHasDupes = Array.from(childKeyCounts.values()).some(v => v > 1);
          const cardinality: RelationshipSuggestion['cardinality'] =
            parentDuplicateKeys > 0 ? 'MANY_TO_MANY' : childHasDupes ? 'ONE_TO_MANY' : 'ONE_TO_ONE';
          const confidence = Number(Math.min(0.99, 0.5 + overlapRatio * 0.45 - (parentDuplicateKeys > 0 ? 0.2 : 0)).toFixed(2));

          suggestions.push({
            id: `rel_${parent.name}_${pCol.name}__${child.name}_${cColName}`.replace(/[^a-zA-Z0-9_]/g, '_'),
            parentTable: parent.name,
            parentColumn: pCol.name,
            childTable: child.name,
            childColumn: cColName,
            cardinality,
            confidence,
            uncertain: confidence < 0.75 || parentDuplicateKeys > 0 || matchedChildRows < totalChildNonEmptyRows,
            reason: `Column '${pCol.name}' in ${parent.name} matches ${matchedChildRows}/${totalChildNonEmptyRows} non-empty values of '${cColName}' in ${child.name}.`,
            matchedChildRows,
            totalChildNonEmptyRows,
            orphanChildRows: totalChildNonEmptyRows - matchedChildRows,
            sampleOrphans: orphanSamples,
            parentDuplicateKeys,
            joinPreview,
          });
        }
      }
    }
  }

  return suggestions.sort((a, b) => b.confidence - a.confidence);
}

// ---------------------------------------------------------------------------
// 4. Safe Refresh Diffing (Never Auto-Deletes Absent Operational Records)
// ---------------------------------------------------------------------------

export function computeCustomerRefreshDiff(
  ctx: ScopeContext,
  incomingRows: Array<{ externalCode?: string | null; customerName: string; city?: string | null }>
) {
  assertStaffContext(ctx);
  const db = getDb();
  const existing = db
    .prepare(
      `SELECT id, external_customer_code, customer_name, city
       FROM customers WHERE organization_id = ? AND COALESCE(customer_status, 'ACTIVE') <> 'MERGED'`
    )
    .all(ctx.organizationId) as Array<{ id: string; external_customer_code: string | null; customer_name: string; city: string | null }>;

  const byCode = new Map<string, (typeof existing)[number]>();
  for (const e of existing) {
    if (e.external_customer_code) byCode.set(e.external_customer_code.trim().toLowerCase(), e);
  }

  const seenExistingIds = new Set<string>();
  let newCount = 0;
  let updatedCount = 0;
  let unchangedCount = 0;
  let conflictingCount = 0;

  for (const inc of incomingRows) {
    const codeKey = String(inc.externalCode || '').trim().toLowerCase();
    const match = codeKey ? byCode.get(codeKey) : undefined;
    if (!match) {
      newCount++;
      continue;
    }
    seenExistingIds.add(match.id);
    const nameDiff = match.customer_name.trim().toLowerCase() !== inc.customerName.trim().toLowerCase();
    const cityDiff = String(match.city || '').trim().toLowerCase() !== String(inc.city || '').trim().toLowerCase();
    if (nameDiff) conflictingCount++;
    else if (cityDiff) updatedCount++;
    else unchangedCount++;
  }

  const absentFromNewSourceCount = existing.filter(e => !seenExistingIds.has(e.id)).length;
  return {
    newCount,
    updatedCount,
    unchangedCount,
    conflictingCount,
    absentFromNewSourceCount,
    deletionPolicy: 'PROTECTED_NO_AUTO_DELETE' as const,
  };
}

// ---------------------------------------------------------------------------
// 5. High-Volume Chunked Loader (10k / 50k / 100k rows with Checkpoints & Cancel)
// ---------------------------------------------------------------------------

export interface ChunkedLoadResult {
  importId: string;
  totalInputRows: number;
  insertedCount: number;
  skippedDuplicates: number;
  chunksCompleted: number;
  cancelled: boolean;
  resumableFromRow: number | null;
  durationMs: number;
  rowsPerSecond: number;
  heapUsedMb: number;
  rssMb: number;
}

export async function loadLargeCustomerDatasetChunked(
  ctx: ScopeContext,
  input: {
    importId?: string;
    rows: Array<{ externalCode: string; customerName: string; city?: string | null }>;
    chunkSize?: number;
    startFromRow?: number;
    signal?: AbortSignal;
    onCheckpoint?: (info: { chunkIndex: number; processedRows: number; insertedCount: number }) => void;
  }
): Promise<ChunkedLoadResult> {
  assertStaffContext(ctx);
  const db = getDb();
  const importId = input.importId || `imp_bulk_${crypto.randomUUID().slice(0, 10)}`;
  const chunkSize = Math.max(100, Math.min(5000, Number(input.chunkSize || 1000)));
  const startIdx = Math.max(0, Number(input.startFromRow || 0));
  const startedAt = Date.now();
  const now = new Date().toISOString();

  // Preload existing codes once in O(N) for fast in-memory duplicate check
  const existingCodes = new Set<string>();
  const existingRows = db
    .prepare(`SELECT external_customer_code FROM customers WHERE organization_id = ? AND external_customer_code IS NOT NULL`)
    .all(ctx.organizationId) as Array<{ external_customer_code: string }>;
  for (const r of existingRows) {
    existingCodes.add(r.external_customer_code.trim().toLowerCase());
  }

  const insertStmt = db.prepare(
    `INSERT INTO customers (
       id, organization_id, external_customer_code, customer_name, normalized_name,
       city, customer_status, verification_status, source_import_id, source_row_index, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', 'VERIFIED', ?, ?, ?, ?)`
  );

  const insertChunk = db.transaction((slice: typeof input.rows, baseOffset: number) => {
    let inserted = 0;
    let skipped = 0;
    for (let i = 0; i < slice.length; i++) {
      const r = slice[i];
      const code = String(r.externalCode || '').trim();
      const codeKey = code.toLowerCase();
      if (codeKey && existingCodes.has(codeKey)) {
        skipped++;
        continue;
      }
      if (codeKey) existingCodes.add(codeKey);
      const rowIndex = baseOffset + i + 1;
      const name = String(r.customerName || 'Unnamed').trim();
      insertStmt.run(
        `cust_${importId}_${rowIndex}`,
        ctx.organizationId,
        code || null,
        name,
        name.toLowerCase(),
        r.city ?? null,
        importId,
        rowIndex,
        now,
        now
      );
      inserted++;
    }
    return { inserted, skipped };
  });

  let insertedCount = 0;
  let skippedDuplicates = 0;
  let chunksCompleted = 0;
  let cancelled = false;
  let resumableFromRow: number | null = null;

  for (let offset = startIdx; offset < input.rows.length; offset += chunkSize) {
    if (input.signal?.aborted) {
      cancelled = true;
      resumableFromRow = offset;
      break;
    }
    const slice = input.rows.slice(offset, offset + chunkSize);
    const { inserted, skipped } = insertChunk(slice, offset);
    insertedCount += inserted;
    skippedDuplicates += skipped;
    chunksCompleted++;
    if (input.onCheckpoint) {
      input.onCheckpoint({
        chunkIndex: chunksCompleted,
        processedRows: offset + slice.length,
        insertedCount,
      });
    }
  }

  const durationMs = Math.max(1, Date.now() - startedAt);
  const processed = cancelled && resumableFromRow !== null ? resumableFromRow - startIdx : input.rows.length - startIdx;
  const mem = process.memoryUsage();

  return {
    importId,
    totalInputRows: input.rows.length,
    insertedCount,
    skippedDuplicates,
    chunksCompleted,
    cancelled,
    resumableFromRow,
    durationMs,
    rowsPerSecond: Math.round((processed / durationMs) * 1000),
    heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
    rssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
  };
}

// ---------------------------------------------------------------------------
// 6. Saved Reusable Transformation Definitions (Tenant-Scoped)
// ---------------------------------------------------------------------------

export interface TransformRecipeRecord {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  targetEntity: string;
  steps: TransformationStep[];
  dateLocalePreference: DateFormatPreference;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export function saveTransformRecipe(
  ctx: ScopeContext,
  input: {
    name: string;
    description?: string | null;
    targetEntity?: string;
    steps: TransformationStep[];
    dateLocalePreference?: DateFormatPreference;
  }
): TransformRecipeRecord {
  assertStaffContext(ctx);
  const cleanName = String(input.name || '').trim();
  if (cleanName.length < 2) {
    throw new Error('Recipe name must be at least 2 characters.');
  }
  const db = getDb();
  const id = `rcp_${crypto.randomUUID().slice(0, 12)}`;
  const now = new Date().toISOString();
  const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
  const targetEntity = String(input.targetEntity || 'CUSTOMERS').trim().toUpperCase().slice(0, 60);
  const dateLocale: DateFormatPreference =
    input.dateLocalePreference === 'MDY' || input.dateLocalePreference === 'AUTO' ? input.dateLocalePreference : 'DMY';

  db.prepare(
    `INSERT INTO data_transform_recipes (
       id, organization_id, name, description, target_entity, steps_json, date_locale_preference, created_by, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    ctx.organizationId,
    cleanName.slice(0, 140),
    input.description ? String(input.description).trim().slice(0, 400) : null,
    targetEntity,
    JSON.stringify(Array.isArray(input.steps) ? input.steps : []),
    dateLocale,
    actor,
    now,
    now
  );

  return {
    id,
    organizationId: ctx.organizationId,
    name: cleanName.slice(0, 140),
    description: input.description ? String(input.description).trim().slice(0, 400) : null,
    targetEntity,
    steps: Array.isArray(input.steps) ? input.steps : [],
    dateLocalePreference: dateLocale,
    createdBy: actor,
    createdAt: now,
    updatedAt: now,
  };
}

export function listTransformRecipes(ctx: ScopeContext): TransformRecipeRecord[] {
  assertStaffContext(ctx);
  const db = getDb();
  const rows = db
    .prepare(`SELECT * FROM data_transform_recipes WHERE organization_id = ? ORDER BY updated_at DESC LIMIT 50`)
    .all(ctx.organizationId) as any[];
  return rows.map(r => ({
    id: String(r.id),
    organizationId: String(r.organization_id),
    name: String(r.name),
    description: r.description ?? null,
    targetEntity: String(r.target_entity || 'CUSTOMERS'),
    steps: typeof r.steps_json === 'string' ? JSON.parse(r.steps_json || '[]') : [],
    dateLocalePreference: (r.date_locale_preference as DateFormatPreference) || 'DMY',
    createdBy: String(r.created_by || 'system'),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  }));
}

export function deleteTransformRecipe(ctx: ScopeContext, recipeId: string): boolean {
  assertStaffContext(ctx);
  const db = getDb();
  const info = db
    .prepare(`DELETE FROM data_transform_recipes WHERE organization_id = ? AND id = ?`)
    .run(ctx.organizationId, recipeId);
  return info.changes > 0;
}

export async function saveTransformRecipeAsync(
  ctx: ScopeContext,
  input: {
    name: string;
    description?: string | null;
    targetEntity?: string;
    steps: TransformationStep[];
    dateLocalePreference?: DateFormatPreference;
  }
): Promise<TransformRecipeRecord> {
  if (!isPostgresEnabled()) {
    return saveTransformRecipe(ctx, input);
  }
  assertStaffContext(ctx);
  const cleanName = String(input.name || '').trim();
  if (cleanName.length < 2) {
    throw new Error('Recipe name must be at least 2 characters.');
  }
  const id = `rcp_${crypto.randomUUID().slice(0, 12)}`;
  const now = new Date().toISOString();
  const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
  const targetEntity = String(input.targetEntity || 'CUSTOMERS').trim().toUpperCase().slice(0, 60);
  const dateLocale: DateFormatPreference =
    input.dateLocalePreference === 'MDY' || input.dateLocalePreference === 'AUTO' ? input.dateLocalePreference : 'DMY';
  const desc = input.description ? String(input.description).trim().slice(0, 400) : null;
  const steps = Array.isArray(input.steps) ? input.steps : [];

  await runScopedWrite(ctx, async db => {
    await db.query(
      `INSERT INTO data_transform_recipes (
         id, organization_id, name, description, target_entity, steps_json, date_locale_preference, created_by, created_at, updated_at
       ) VALUES ($1, $2::uuid, $3, $4, $5, $6::jsonb, $7, $8, $9::timestamptz, $9::timestamptz)`,
      [id, ctx.organizationId, cleanName.slice(0, 140), desc, targetEntity, JSON.stringify(steps), dateLocale, actor, now]
    );
  });

  return {
    id,
    organizationId: ctx.organizationId,
    name: cleanName.slice(0, 140),
    description: desc,
    targetEntity,
    steps,
    dateLocalePreference: dateLocale,
    createdBy: actor,
    createdAt: now,
    updatedAt: now,
  };
}

export async function listTransformRecipesAsync(ctx: ScopeContext): Promise<TransformRecipeRecord[]> {
  if (!isPostgresEnabled()) {
    return listTransformRecipes(ctx);
  }
  assertStaffContext(ctx);
  return runScopedRead(ctx, async db => {
    const res = await db.query<any>(
      `SELECT * FROM data_transform_recipes WHERE organization_id = $1::uuid ORDER BY updated_at DESC LIMIT 50`,
      [ctx.organizationId]
    );
    return res.rows.map(r => ({
      id: String(r.id),
      organizationId: String(r.organization_id),
      name: String(r.name),
      description: r.description ?? null,
      targetEntity: String(r.target_entity || 'CUSTOMERS'),
      steps: Array.isArray(r.steps_json)
        ? r.steps_json
        : typeof r.steps_json === 'string'
          ? JSON.parse(r.steps_json || '[]')
          : [],
      dateLocalePreference: (r.date_locale_preference as DateFormatPreference) || 'DMY',
      createdBy: String(r.created_by || 'system'),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  });
}

export async function deleteTransformRecipeAsync(ctx: ScopeContext, recipeId: string): Promise<boolean> {
  if (!isPostgresEnabled()) {
    return deleteTransformRecipe(ctx, recipeId);
  }
  assertStaffContext(ctx);
  return runScopedWrite(ctx, async db => {
    const res = await db.query(
      `DELETE FROM data_transform_recipes WHERE organization_id = $1::uuid AND id = $2`,
      [ctx.organizationId, recipeId]
    );
    return (res.rowCount || 0) > 0;
  });
}

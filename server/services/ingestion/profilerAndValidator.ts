import { CANONICAL_FIELDS, CATEGORY_SCHEMAS } from './canonicalSchema.ts';
import { DeterministicDuplicateDetector, ExistingDuplicateLookup } from './duplicateDetector.ts';
import {
  isEmptyCellValue,
  maskSensitiveValue,
  normalizeAddressField,
  normalizeBooleanField,
  normalizeCurrencyField,
  normalizeDateField,
  normalizeEmailField,
  normalizeFacingField,
  normalizeNameField,
  normalizeNumberField,
  normalizePhoneField,
  normalizeStatusField,
  normalizeStringField,
} from './normalizer.ts';
import {
  AnalyzedRowResult,
  ColumnMappingCandidate,
  ColumnProfile,
  DatasetCategory,
  DatasetProfileSummary,
  NormalizedFieldResult,
  ParsedTabularFile,
  ValidationIssue,
  ValidationTier,
} from './types.ts';

function normalizeByField(fieldKey: string, rawValue: unknown): NormalizedFieldResult {
  const def = CANONICAL_FIELDS[fieldKey];
  if (!def) {
    return normalizeStringField(rawValue);
  }
  switch (def.dataType) {
    case 'email':
      return normalizeEmailField(rawValue);
    case 'phone':
      return normalizePhoneField(rawValue);
    case 'date':
      return normalizeDateField(rawValue);
    case 'number':
      return normalizeNumberField(rawValue);
    case 'currency':
      return normalizeCurrencyField(rawValue);
    case 'boolean':
      return normalizeBooleanField(rawValue);
    case 'enum': {
      if (fieldKey === 'status') return normalizeStatusField(rawValue);
      const str = normalizeStringField(rawValue);
      if (str.status !== 'OK' || !str.normalized) return str;
      const upper = str.normalized.toUpperCase().replace(/\s+/g, '_');
      if (def.allowedValues && !def.allowedValues.includes(upper)) {
        return {
          raw: rawValue,
          normalized: upper,
          status: 'INVALID',
          error: `Value '${upper}' is not in allowed set [${def.allowedValues.join(', ')}].`,
        };
      }
      return { raw: rawValue, normalized: upper, status: 'OK' };
    }
    case 'string':
    default: {
      if (fieldKey === 'facing') return normalizeFacingField(rawValue);
      if (fieldKey === 'customer_name') return normalizeNameField(rawValue);
      if (fieldKey === 'location' || fieldKey === 'city' || fieldKey === 'state' || fieldKey === 'country') {
        return normalizeAddressField(rawValue);
      }
      return normalizeStringField(rawValue);
    }
  }
}

function getAllowedStatusesForCategory(category: DatasetCategory): string[] | null {
  if (category === 'PROPERTIES' || category === 'INVENTORY') {
    return ['AVAILABLE', 'BOOKED', 'REGISTERED', 'SOLD', 'RESERVED', 'BLOCKED'];
  }
  if (category === 'ENQUIRIES') {
    return ['NEW', 'CONTACTED', 'CLOSED'];
  }
  if (category === 'PROJECTS') {
    return ['ACTIVE', 'COMING_SOON', 'INVENTORY_PENDING', 'SOLD_OUT', 'COMPLETED', 'ARCHIVED'];
  }
  return null;
}

export function profileAndValidateDataset(
  parsed: ParsedTabularFile,
  category: DatasetCategory,
  mappings: ColumnMappingCandidate[],
  existingLookup: ExistingDuplicateLookup
): { rows: AnalyzedRowResult[]; profile: DatasetProfileSummary } {
  const schema = CATEGORY_SCHEMAS[category];
  const requiredSet = new Set(schema.requiredFields);
  const dupDetector = new DeterministicDuplicateDetector();

  const colStats = mappings.map(m => ({
    sourceHeader: m.sourceHeader,
    canonicalField: m.canonicalField,
    inferredType: m.inferredType,
    nonEmptyCount: 0,
    emptyCount: 0,
    uniqueValues: new Set<string>(),
    invalidCount: 0,
    numericValues: [] as number[],
  }));

  const analyzedRows: AnalyzedRowResult[] = [];
  const malformedMap = new Map<number, string>();
  for (const mf of parsed.malformedRows || []) {
    const prev = malformedMap.get(mf.rowIndex);
    malformedMap.set(mf.rowIndex, prev ? `${prev} ${mf.reason}` : mf.reason);
  }
  let emptyRows = 0;
  let validRows = 0;
  let warningRows = 0;
  let invalidRows = 0;
  let needsReviewRows = 0;
  let exactDuplicateRows = 0;
  let probableDuplicateRows = 0;
  let possibleMatchRows = 0;

  // Iterate sequentially to keep transient memory low on large workbooks
  for (const row of parsed.rows) {
    const isRowCompletelyEmpty = row.values.every(v => isEmptyCellValue(v));
    if (isRowCompletelyEmpty) {
      emptyRows++;
      for (const cs of colStats) cs.emptyCount++;
      continue;
    }

    const normalizedObject: Record<string, unknown> = {};
    const issues: ValidationIssue[] = [];
    const mappedSourceByField = new Map<string, string>();

    const malformedReason = malformedMap.get(row.rowIndex);
    if (malformedReason) {
      issues.push({
        rowIndex: row.rowIndex,
        sourceColumn: '(row-structure)',
        canonicalField: 'row_structure',
        maskedValue: '',
        severity: 'WARNING',
        code: 'MALFORMED_ROW_STRUCTURE',
        message: malformedReason,
      });
    }

    for (let i = 0; i < mappings.length; i++) {
      const mapping = mappings[i];
      const rawVal = row.values[i];
      const cs = colStats[i];

      if (isEmptyCellValue(rawVal)) {
        cs.emptyCount++;
        if (mapping.canonicalField !== 'unmapped') {
          mappedSourceByField.set(mapping.canonicalField, mapping.sourceHeader);
          normalizedObject[mapping.canonicalField] = null;
        }
        continue;
      }

      cs.nonEmptyCount++;
      const fieldDef = mapping.canonicalField !== 'unmapped' ? CANONICAL_FIELDS[mapping.canonicalField] : undefined;
      const sensitive = Boolean(fieldDef?.sensitive);

      if (mapping.canonicalField === 'unmapped') {
        const cleaned = normalizeStringField(rawVal);
        if (cleaned.normalized !== null) {
          cs.uniqueValues.add(String(cleaned.normalized).slice(0, 64));
        }
        continue;
      }

      mappedSourceByField.set(mapping.canonicalField, mapping.sourceHeader);
      const normRes = normalizeByField(mapping.canonicalField, rawVal);

      if (normRes.status === 'INVALID') {
        cs.invalidCount++;
        issues.push({
          rowIndex: row.rowIndex,
          sourceColumn: mapping.sourceHeader,
          canonicalField: mapping.canonicalField,
          maskedValue: maskSensitiveValue(rawVal, sensitive),
          severity: 'ERROR',
          code: `INVALID_${mapping.canonicalField.toUpperCase()}`,
          message: normRes.error || `Invalid value for ${mapping.canonicalField}.`,
        });
        normalizedObject[mapping.canonicalField] = null;
        continue;
      }

      if (normRes.warning) {
        issues.push({
          rowIndex: row.rowIndex,
          sourceColumn: mapping.sourceHeader,
          canonicalField: mapping.canonicalField,
          maskedValue: maskSensitiveValue(rawVal, sensitive),
          severity: 'WARNING',
          code: `FORMAT_WARNING_${mapping.canonicalField.toUpperCase()}`,
          message: normRes.warning,
        });
      }

      const val = normRes.normalized;
      normalizedObject[mapping.canonicalField] = val;

      if (val !== null && val !== undefined) {
        cs.uniqueValues.add(String(val).slice(0, 80));
        if (typeof val === 'number' && Number.isFinite(val)) {
          cs.numericValues.push(val);
        }
      }

      // Field length & domain range checks
      if (typeof val === 'string' && val.length > 500 && mapping.canonicalField !== 'notes') {
        issues.push({
          rowIndex: row.rowIndex,
          sourceColumn: mapping.sourceHeader,
          canonicalField: mapping.canonicalField,
          maskedValue: maskSensitiveValue(val, sensitive),
          severity: 'WARNING',
          code: 'VALUE_TRUNCATION_RISK',
          message: `${mapping.canonicalField} exceeds 500 characters (${val.length}).`,
        });
      }

      if (mapping.canonicalField === 'area_sqft' && typeof val === 'number') {
        if (val <= 0 || val > 50_000_000) {
          cs.invalidCount++;
          issues.push({
            rowIndex: row.rowIndex,
            sourceColumn: mapping.sourceHeader,
            canonicalField: 'area_sqft',
            maskedValue: String(val),
            severity: 'ERROR',
            code: 'AREA_OUT_OF_RANGE',
            message: `area_sqft must be positive and realistic (received ${val}).`,
          });
        }
      }

      if ((mapping.canonicalField === 'price' || mapping.canonicalField === 'purchase_amount') && typeof val === 'number') {
        if (val < 0 || val > 100_000_000_000) {
          cs.invalidCount++;
          issues.push({
            rowIndex: row.rowIndex,
            sourceColumn: mapping.sourceHeader,
            canonicalField: mapping.canonicalField,
            maskedValue: String(val),
            severity: 'ERROR',
            code: 'AMOUNT_OUT_OF_RANGE',
            message: `${mapping.canonicalField} is outside realistic bounds.`,
          });
        }
      }

      if (mapping.canonicalField === 'floor_number' && typeof val === 'number') {
        if (!Number.isInteger(val) || val < -5 || val > 200) {
          cs.invalidCount++;
          issues.push({
            rowIndex: row.rowIndex,
            sourceColumn: mapping.sourceHeader,
            canonicalField: 'floor_number',
            maskedValue: String(val),
            severity: 'ERROR',
            code: 'INVALID_FLOOR_NUMBER',
            message: 'floor_number must be an integer between -5 and 200.',
          });
        }
      }

      if (mapping.canonicalField === 'status' && typeof val === 'string') {
        const allowed = getAllowedStatusesForCategory(category);
        if (allowed && !allowed.includes(val)) {
          cs.invalidCount++;
          issues.push({
            rowIndex: row.rowIndex,
            sourceColumn: mapping.sourceHeader,
            canonicalField: 'status',
            maskedValue: maskSensitiveValue(val, false),
            severity: 'ERROR',
            code: 'INVALID_CATEGORY_STATUS',
            message: `Status '${val}' is not supported for ${category}. Allowed: ${allowed.join(', ')}.`,
            suggestedCorrection: allowed[0],
          });
        }
      }
    }

    // Required fields check
    for (const reqField of requiredSet) {
      const v = normalizedObject[reqField];
      if (v === null || v === undefined || v === '') {
        issues.push({
          rowIndex: row.rowIndex,
          sourceColumn: mappedSourceByField.get(reqField) || '(unmapped)',
          canonicalField: reqField,
          maskedValue: '',
          severity: 'ERROR',
          code: 'MISSING_REQUIRED_FIELD',
          message: `Required field '${reqField}' is missing or empty.`,
        });
      }
    }

    // Cross-field consistency rules
    if ((category === 'CUSTOMERS' || category === 'CUSTOMER_CONTACTS') && !normalizedObject.phone && !normalizedObject.email) {
      issues.push({
        rowIndex: row.rowIndex,
        sourceColumn: mappedSourceByField.get('phone') || mappedSourceByField.get('email') || '(contact)',
        canonicalField: 'phone',
        maskedValue: '',
        severity: 'WARNING',
        code: 'MISSING_CONTACT_CHANNEL',
        message: 'Customer record has neither a valid phone number nor an email address.',
      });
    }

    if (category === 'PURCHASE_RECORDS' && typeof normalizedObject.purchase_amount === 'number' && normalizedObject.purchase_amount === 0) {
      issues.push({
        rowIndex: row.rowIndex,
        sourceColumn: mappedSourceByField.get('purchase_amount') || 'purchase_amount',
        canonicalField: 'purchase_amount',
        maskedValue: '0',
        severity: 'REVIEW',
        code: 'ZERO_PURCHASE_AMOUNT',
        message: 'Purchase amount is 0; confirm whether this represents a complimentary transfer or missing value.',
      });
    }

    if (typeof normalizedObject.purchase_date === 'string') {
      const todayIso = new Date().toISOString().slice(0, 10);
      if (normalizedObject.purchase_date > todayIso) {
        issues.push({
          rowIndex: row.rowIndex,
          sourceColumn: mappedSourceByField.get('purchase_date') || 'purchase_date',
          canonicalField: 'purchase_date',
          maskedValue: normalizedObject.purchase_date,
          severity: 'REVIEW',
          code: 'FUTURE_TRANSACTION_DATE',
          message: `Date '${normalizedObject.purchase_date}' is in the future.`,
        });
      }
    }

    // Duplicate detection (deterministic, never merges automatically)
    const dupResult = dupDetector.detectRowDuplicates(row.rowIndex, category, normalizedObject, existingLookup);
    if (dupResult.duplicateStatus === 'EXACT_DUPLICATE') {
      exactDuplicateRows++;
      issues.push({
        rowIndex: row.rowIndex,
        sourceColumn: '(duplicate-key)',
        canonicalField: 'duplicate_status',
        maskedValue: dupResult.matches[0]?.signalType || 'EXACT',
        severity: 'REVIEW',
        code: 'EXACT_DUPLICATE_CANDIDATE',
        message: dupResult.matches[0]?.summary || 'Exact duplicate candidate detected.',
      });
    } else if (dupResult.duplicateStatus === 'PROBABLE_DUPLICATE') {
      probableDuplicateRows++;
      issues.push({
        rowIndex: row.rowIndex,
        sourceColumn: '(duplicate-key)',
        canonicalField: 'duplicate_status',
        maskedValue: dupResult.matches[0]?.signalType || 'PROBABLE',
        severity: 'REVIEW',
        code: 'PROBABLE_DUPLICATE_CANDIDATE',
        message: dupResult.matches[0]?.summary || 'Probable duplicate candidate detected.',
      });
    } else if (dupResult.duplicateStatus === 'POSSIBLE_MATCH') {
      possibleMatchRows++;
    }

    const hasError = issues.some(iss => iss.severity === 'ERROR');
    const hasReview = issues.some(iss => iss.severity === 'REVIEW');
    const hasWarning = issues.some(iss => iss.severity === 'WARNING');

    let validationTier: ValidationTier = 'VALID';
    if (hasError) validationTier = 'INVALID';
    else if (hasReview) validationTier = 'NEEDS_REVIEW';
    else if (hasWarning) validationTier = 'WARNING';

    if (validationTier === 'INVALID') invalidRows++;
    else if (validationTier === 'NEEDS_REVIEW') needsReviewRows++;
    else if (validationTier === 'WARNING') warningRows++;
    else validRows++;

    let legacyValidationStatus: AnalyzedRowResult['legacyValidationStatus'] = 'VALID';
    if (dupResult.duplicateStatus === 'EXACT_DUPLICATE' && !hasError) {
      legacyValidationStatus = 'DUPLICATE';
    } else if (validationTier === 'INVALID') {
      legacyValidationStatus = issues.some(i => i.code === 'MISSING_REQUIRED_FIELD') ? 'MISSING' : 'INVALID';
    } else if (dupResult.duplicateStatus === 'PROBABLE_DUPLICATE') {
      legacyValidationStatus = 'CONFLICT';
    }

    analyzedRows.push({
      rowIndex: row.rowIndex,
      rawObject: row.rawObject,
      normalizedObject,
      validationTier,
      legacyValidationStatus,
      issues,
      duplicateStatus: dupResult.duplicateStatus,
      duplicateMatches: dupResult.matches,
    });
  }

  // IQR outlier detection + per-column completeness stats
  const columns: ColumnProfile[] = colStats.map(cs => {
    const totalConsidered = cs.nonEmptyCount + cs.emptyCount;
    const completenessPct = totalConsidered > 0 ? Number(((cs.nonEmptyCount / totalConsidered) * 100).toFixed(1)) : 0;
    let outlierCount = 0;
    let minNumeric: number | undefined;
    let maxNumeric: number | undefined;

    if (cs.numericValues.length >= 6) {
      const sorted = [...cs.numericValues].sort((a, b) => a - b);
      minNumeric = sorted[0];
      maxNumeric = sorted[sorted.length - 1];
      const q1 = sorted[Math.floor(sorted.length * 0.25)];
      const q3 = sorted[Math.floor(sorted.length * 0.75)];
      const iqr = q3 - q1;
      if (iqr > 0) {
        const low = q1 - 2.5 * iqr;
        const high = q3 + 2.5 * iqr;
        outlierCount = sorted.filter(v => v < low || v > high).length;
      }
    } else if (cs.numericValues.length > 0) {
      minNumeric = Math.min(...cs.numericValues);
      maxNumeric = Math.max(...cs.numericValues);
    }

    return {
      sourceHeader: cs.sourceHeader,
      canonicalField: cs.canonicalField,
      inferredType: cs.inferredType,
      nonEmptyCount: cs.nonEmptyCount,
      emptyCount: cs.emptyCount,
      completenessPct,
      uniqueCount: cs.uniqueValues.size,
      invalidCount: cs.invalidCount,
      outlierCount,
      minNumeric,
      maxNumeric,
    };
  });

  const nonEmptyRowTotal = analyzedRows.length;
  const overallCompletenessPct = columns.length > 0
    ? Number((columns.reduce((sum, c) => sum + c.completenessPct, 0) / columns.length).toFixed(1))
    : 0;
  const cleanRatio = nonEmptyRowTotal > 0 ? (validRows + warningRows) / nonEmptyRowTotal : 0;
  const qualityScore = Math.round(cleanRatio * 70 + (overallCompletenessPct / 100) * 30);

  return {
    rows: analyzedRows,
    profile: {
      totalRows: nonEmptyRowTotal,
      emptyRows,
      validRows,
      warningRows,
      invalidRows,
      needsReviewRows,
      exactDuplicateRows,
      probableDuplicateRows,
      possibleMatchRows,
      overallCompletenessPct,
      qualityScore,
      columns,
    },
  };
}

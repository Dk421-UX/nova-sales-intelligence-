import { CANONICAL_FIELDS, CATEGORY_SCHEMAS, getFieldsForCategory } from './canonicalSchema.ts';
import {
  isEmptyCellValue,
  maskSensitiveValue,
  normalizeBooleanField,
  normalizeCurrencyField,
  normalizeDateField,
  normalizeEmailField,
  normalizeHeader,
  normalizeNumberField,
  normalizePhoneField,
} from './normalizer.ts';
import {
  ColumnMappingCandidate,
  DatasetCategory,
  FieldDataType,
  MappingDetectionResult,
  ParsedTabularFile,
} from './types.ts';

function inferColumnValueType(values: unknown[]): FieldDataType | 'empty' | 'mixed' {
  const counts = new Map<FieldDataType, number>();
  let nonEmpty = 0;

  for (const val of values.slice(0, 40)) {
    if (isEmptyCellValue(val)) continue;
    nonEmpty++;
    if (normalizeEmailField(val).status === 'OK') {
      counts.set('email', (counts.get('email') || 0) + 1);
    } else if (normalizePhoneField(val).status === 'OK') {
      counts.set('phone', (counts.get('phone') || 0) + 1);
    } else if (typeof val === 'boolean' || normalizeBooleanField(val).status === 'OK') {
      counts.set('boolean', (counts.get('boolean') || 0) + 1);
    } else if (typeof val === 'string' && normalizeDateField(val).status === 'OK') {
      counts.set('date', (counts.get('date') || 0) + 1);
    } else if (normalizeNumberField(val).status === 'OK') {
      counts.set('number', (counts.get('number') || 0) + 1);
    } else if (typeof val === 'string' && /[₹$€£]|cr|lakh|inr|rs/i.test(val) && normalizeCurrencyField(val).status === 'OK') {
      counts.set('currency', (counts.get('currency') || 0) + 1);
    } else {
      counts.set('string', (counts.get('string') || 0) + 1);
    }
  }

  if (nonEmpty === 0) return 'empty';
  const sorted = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
  if (sorted[0][1] / nonEmpty >= 0.7) {
    return sorted[0][0];
  }
  if (sorted.length > 1) return 'mixed';
  return 'string';
}

function headerLevenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  const curr = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

function scoreHeaderAgainstField(normHeader: string, fieldKey: string, inferredType: FieldDataType | 'empty' | 'mixed'): number {
  const field = CANONICAL_FIELDS[fieldKey];
  if (!field || !normHeader) return 0;

  let score = 0;
  for (const syn of field.synonyms) {
    if (normHeader === syn) {
      score = Math.max(score, 0.95);
      break;
    }
    if (normHeader.includes(syn) && syn.length >= 4) {
      score = Math.max(score, 0.72 + Math.min(0.15, syn.length / 60));
    } else {
      const hTokens = new Set(normHeader.split(' ').filter(Boolean));
      const sTokens = syn.split(' ').filter(Boolean);
      const overlap = sTokens.filter(t => hTokens.has(t)).length;
      if (sTokens.length > 0 && overlap === sTokens.length) {
        score = Math.max(score, 0.78);
      } else if (sTokens.length >= 2 && overlap >= 1) {
        score = Math.max(score, 0.45 * (overlap / sTokens.length));
      } else if (normHeader.length >= 4 && syn.length >= 4) {
        const dist = headerLevenshtein(normHeader.replace(/\s+/g, ''), syn.replace(/\s+/g, ''));
        const maxLen = Math.max(normHeader.replace(/\s+/g, '').length, syn.replace(/\s+/g, '').length);
        const sim = maxLen > 0 ? 1 - dist / maxLen : 0;
        if (sim >= 0.78) {
          score = Math.max(score, 0.55 + (sim - 0.78) * 0.8);
        }
      }
    }
  }

  if (score === 0) return 0;

  // Value-type reinforcement
  if (inferredType !== 'empty' && inferredType !== 'mixed') {
    if (inferredType === field.dataType) {
      score = Math.min(0.99, score + 0.04);
    } else if (field.dataType === 'currency' && inferredType === 'number') {
      score = Math.min(0.97, score + 0.03);
    } else if ((field.dataType === 'email' || field.dataType === 'phone') && inferredType !== field.dataType && inferredType !== 'string') {
      score = Math.max(0.1, score - 0.25);
    }
  }

  return Number(score.toFixed(2));
}

export function detectColumnMappings(
  parsed: ParsedTabularFile,
  category: DatasetCategory,
  options: {
    manualMappings?: Record<string, string>; // sourceHeader -> canonicalField
    templateMappings?: Record<string, string>;
  } = {}
): MappingDetectionResult {
  const categoryFields = getFieldsForCategory(category);
  const manualMap = options.manualMappings || {};
  const templateMap = options.templateMappings || {};

  // Build per-column scored candidates
  const candidatesPerCol = parsed.rawHeaders.map((sourceHeader, colIdx) => {
    const normHeader = parsed.normalizedHeaders[colIdx] || normalizeHeader(sourceHeader);
    const colValues = parsed.rows.map(r => r.values[colIdx]);
    const inferredType = inferColumnValueType(colValues);

    const scored = categoryFields
      .map(fieldKey => ({
        canonicalField: fieldKey,
        score: scoreHeaderAgainstField(normHeader, fieldKey, inferredType),
      }))
      .filter(s => s.score >= 0.4)
      .sort((a, b) => b.score - a.score);

    const sampleRaw = colValues.filter(v => !isEmptyCellValue(v)).slice(0, 3);
    return { sourceHeader, normHeader, colIdx, inferredType, scored, sampleRaw };
  });

  const assignedTargetToCol = new Map<string, number>();
  const finalMappings: ColumnMappingCandidate[] = parsed.rawHeaders.map((sourceHeader, idx) => {
    const info = candidatesPerCol[idx];
    const sensitiveByGuess = info.inferredType === 'email' || info.inferredType === 'phone';
    return {
      sourceIndex: idx,
      sourceHeader,
      normalizedHeader: info.normHeader,
      canonicalField: 'unmapped',
      confidence: 0,
      matchMethod: 'UNMAPPED',
      ambiguousAlternatives: info.scored.slice(0, 3),
      inferredType: info.inferredType,
      sampleValues: info.sampleRaw.map(v => maskSensitiveValue(v, sensitiveByGuess)),
    };
  });

  // Pass 1: apply explicit manual overrides
  for (let idx = 0; idx < parsed.rawHeaders.length; idx++) {
    const header = parsed.rawHeaders[idx];
    const override = manualMap[header] ?? manualMap[String(idx)];
    if (!override) continue;
    if (override === 'unmapped') {
      finalMappings[idx].canonicalField = 'unmapped';
      finalMappings[idx].confidence = 1;
      finalMappings[idx].matchMethod = 'MANUAL_OVERRIDE';
      continue;
    }
    if (CANONICAL_FIELDS[override]) {
      finalMappings[idx].canonicalField = override;
      finalMappings[idx].confidence = 1.0;
      finalMappings[idx].matchMethod = 'MANUAL_OVERRIDE';
      assignedTargetToCol.set(override, idx);
      const isSens = Boolean(CANONICAL_FIELDS[override].sensitive);
      finalMappings[idx].sampleValues = candidatesPerCol[idx].sampleRaw.map(v => maskSensitiveValue(v, isSens));
    }
  }

  // Pass 2: apply organization template mappings where no manual override exists
  for (let idx = 0; idx < parsed.rawHeaders.length; idx++) {
    if (finalMappings[idx].matchMethod === 'MANUAL_OVERRIDE') continue;
    const header = parsed.rawHeaders[idx];
    const tplTarget = templateMap[header] || templateMap[parsed.normalizedHeaders[idx]];
    if (tplTarget && CANONICAL_FIELDS[tplTarget] && !assignedTargetToCol.has(tplTarget)) {
      finalMappings[idx].canonicalField = tplTarget;
      finalMappings[idx].confidence = 0.98;
      finalMappings[idx].matchMethod = 'TEMPLATE';
      assignedTargetToCol.set(tplTarget, idx);
      const isSens = Boolean(CANONICAL_FIELDS[tplTarget].sensitive);
      finalMappings[idx].sampleValues = candidatesPerCol[idx].sampleRaw.map(v => maskSensitiveValue(v, isSens));
    }
  }

  // Pass 3: deterministic greedy assignment across highest-scoring field pairs
  const pairs: Array<{ colIdx: number; field: string; score: number }> = [];
  for (const info of candidatesPerCol) {
    if (finalMappings[info.colIdx].matchMethod !== 'UNMAPPED') continue;
    for (const cand of info.scored) {
      pairs.push({ colIdx: info.colIdx, field: cand.canonicalField, score: cand.score });
    }
  }
  pairs.sort((a, b) => b.score - a.score);

  const usedCols = new Set(finalMappings.filter(m => m.canonicalField !== 'unmapped' || m.matchMethod === 'MANUAL_OVERRIDE').map(m => m.sourceIndex));
  for (const pair of pairs) {
    if (usedCols.has(pair.colIdx) || assignedTargetToCol.has(pair.field)) continue;
    usedCols.add(pair.colIdx);
    assignedTargetToCol.set(pair.field, pair.colIdx);
    finalMappings[pair.colIdx].canonicalField = pair.field;
    finalMappings[pair.colIdx].confidence = pair.score;
    finalMappings[pair.colIdx].matchMethod = pair.score >= 0.9 ? 'EXACT_SYNONYM' : 'TOKEN_MATCH';
    const isSens = Boolean(CANONICAL_FIELDS[pair.field]?.sensitive);
    finalMappings[pair.colIdx].sampleValues = candidatesPerCol[pair.colIdx].sampleRaw.map(v => maskSensitiveValue(v, isSens));
  }

  let hasAmbiguousMappings = false;
  for (const mapping of finalMappings) {
    if (mapping.matchMethod === 'MANUAL_OVERRIDE' || mapping.matchMethod === 'TEMPLATE') continue;
    if (mapping.ambiguousAlternatives.length >= 2) {
      const [first, second] = mapping.ambiguousAlternatives;
      if (first.score - second.score <= 0.1) {
        hasAmbiguousMappings = true;
      }
    }
    if (mapping.canonicalField !== 'unmapped' && mapping.confidence < 0.65) {
      hasAmbiguousMappings = true;
    }
  }

  const mappedFields = new Set(finalMappings.map(m => m.canonicalField).filter(f => f !== 'unmapped'));
  const schema = CATEGORY_SCHEMAS[category];
  const missingRequiredFields = schema.requiredFields.filter(req => !mappedFields.has(req));
  const unmappedColumns = finalMappings.filter(m => m.canonicalField === 'unmapped').map(m => m.sourceHeader);

  return {
    mappings: finalMappings,
    hasAmbiguousMappings,
    missingRequiredFields,
    unmappedColumns,
    isValidMapping: missingRequiredFields.length === 0,
  };
}

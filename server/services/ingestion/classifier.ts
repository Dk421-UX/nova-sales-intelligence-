import { CANONICAL_FIELDS, CATEGORY_SCHEMAS } from './canonicalSchema.ts';
import { normalizeDateField, normalizeEmailField, normalizeNumberField, normalizePhoneField, normalizeStatusField } from './normalizer.ts';
import { DATASET_CATEGORIES, DatasetCategory, DatasetClassificationResult, ParsedTabularFile } from './types.ts';

function computeHeaderSignals(normalizedHeaders: string[]): Map<string, number> {
  const fieldHits = new Map<string, number>();

  for (const normHeader of normalizedHeaders) {
    if (!normHeader) continue;
    for (const field of Object.values(CANONICAL_FIELDS)) {
      let bestForCol = 0;
      for (const syn of field.synonyms) {
        if (normHeader === syn) {
          bestForCol = 1.0;
          break;
        }
        if (normHeader.includes(syn) && syn.length >= 4) {
          bestForCol = Math.max(bestForCol, 0.72);
        }
      }
      if (bestForCol > 0) {
        fieldHits.set(field.key, Math.max(fieldHits.get(field.key) || 0, bestForCol));
      }
    }
  }

  return fieldHits;
}

function sampleRowSignals(parsed: ParsedTabularFile) {
  const sampleRows = parsed.rows.slice(0, 30);
  let emailMatches = 0;
  let phoneMatches = 0;
  let inventoryStatusMatches = 0;
  let numericAreaOrAmount = 0;
  let dateMatches = 0;

  for (const row of sampleRows) {
    for (const val of row.values) {
      if (val === null || val === undefined || val === '') continue;
      if (normalizeEmailField(val).status === 'OK') emailMatches++;
      else if (normalizePhoneField(val).status === 'OK') phoneMatches++;
      else {
        const st = normalizeStatusField(val);
        if (st.normalized && ['AVAILABLE', 'BOOKED', 'SOLD', 'REGISTERED', 'RESERVED', 'BLOCKED'].includes(st.normalized)) {
          inventoryStatusMatches++;
        } else if (typeof val === 'string' && normalizeDateField(val).status === 'OK') {
          dateMatches++;
        } else if (normalizeNumberField(val).status === 'OK') {
          numericAreaOrAmount++;
        }
      }
    }
  }

  return { emailMatches, phoneMatches, inventoryStatusMatches, numericAreaOrAmount, dateMatches, rowCount: sampleRows.length };
}

export function classifyDataset(
  parsed: ParsedTabularFile,
  explicitCategory?: DatasetCategory
): DatasetClassificationResult {
  if (explicitCategory && explicitCategory !== 'OTHER_UNKNOWN') {
    return {
      category: explicitCategory,
      confidence: 1.0,
      uncertain: false,
      runnerUpCategory: null,
      runnerUpConfidence: 0,
      reasons: [`Explicit dataset category selected by user: ${explicitCategory}`],
      scores: [{ category: explicitCategory, score: 100 }],
    };
  }

  const headerHits = computeHeaderSignals(parsed.normalizedHeaders);
  const valSignals = sampleRowSignals(parsed);
  const scoreMap = new Map<DatasetCategory, number>();
  const reasonsByCategory = new Map<DatasetCategory, string[]>();

  for (const cat of DATASET_CATEGORIES) {
    if (cat === 'OTHER_UNKNOWN') {
      scoreMap.set(cat, 2);
      reasonsByCategory.set(cat, ['Fallback category when column evidence is insufficient.']);
      continue;
    }

    const schema = CATEGORY_SCHEMAS[cat];
    let score = 0;
    const reasons: string[] = [];

    for (const req of schema.requiredFields) {
      const hit = headerHits.get(req) || 0;
      if (hit > 0) {
        score += hit * 32;
        reasons.push(`Matched required field signal '${req}'`);
      } else {
        score -= 12;
      }
    }

    for (const rec of schema.recommendedFields) {
      const hit = headerHits.get(rec) || 0;
      if (hit > 0) {
        score += hit * 14;
        reasons.push(`Matched recommended field signal '${rec}'`);
      }
    }

    for (const opt of schema.optionalFields) {
      const hit = headerHits.get(opt) || 0;
      if (hit > 0) {
        score += hit * 5;
      }
    }

    scoreMap.set(cat, score);
    reasonsByCategory.set(cat, reasons);
  }

  // Worksheet name & domain discriminators for multi-sheet business workbooks
  const sheetLower = String(parsed.selectedSheet || '').toLowerCase();
  const addBonus = (cat: DatasetCategory, delta: number, reason: string) => {
    scoreMap.set(cat, (scoreMap.get(cat) || 0) + delta);
    reasonsByCategory.get(cat)?.push(reason);
  };

  if (/follow[\s_-]*up|callback|reminder/i.test(sheetLower) || headerHits.has('due_date') || headerHits.has('followup_title')) {
    addBonus('FOLLOW_UPS', 45, 'Worksheet name or follow-up due date/task headers indicate FOLLOW_UPS.');
  }

  if (/interaction|activit|touchpoint|call[\s_-]*log|visit/i.test(sheetLower) || headerHits.has('interaction_type') || headerHits.has('interaction_date') || headerHits.has('interaction_summary')) {
    addBonus('CUSTOMER_INTERACTIONS', 45, 'Worksheet name or interaction type/date/summary headers indicate CUSTOMER_INTERACTIONS.');
  }

  if (/^projects?$|catalog|product/i.test(sheetLower) && headerHits.has('project_name') && !headerHits.has('customer_name')) {
    addBonus('PROJECTS', 35, 'Worksheet name and project columns indicate PROJECTS.');
  }

  if (/^customers?$|^clients?$|^buyers?$/i.test(sheetLower) && headerHits.has('customer_name') && !headerHits.has('purchase_amount')) {
    addBonus('CUSTOMERS', 28, 'Worksheet name and customer identity columns indicate CUSTOMERS.');
  }

  if (headerHits.has('purchase_amount') || (headerHits.has('purchase_date') && headerHits.has('customer_name') && headerHits.has('property_number'))) {
    addBonus('PURCHASE_RECORDS', 35, 'Combined buyer, property, and purchase amount/date signals favor PURCHASE_RECORDS.');
  }

  if (headerHits.has('customer_name') && (headerHits.has('phone') || headerHits.has('email')) && !headerHits.has('purchase_amount')) {
    if (headerHits.has('notes') || parsed.normalizedHeaders.some(h => h.includes('enquir') || h.includes('lead') || h.includes('message'))) {
      addBonus('ENQUIRIES', 26, 'Lead/enquiry notes plus contact fields indicate ENQUIRIES.');
    } else if (headerHits.has('alternate_phone') && !headerHits.has('city') && !headerHits.has('customer_code')) {
      addBonus('CUSTOMER_CONTACTS', 22, 'Dedicated phone/email contact columns favor CUSTOMER_CONTACTS.');
    } else {
      addBonus('CUSTOMERS', 24, 'Customer identity + contact signals favor CUSTOMERS.');
    }
  }

  if (headerHits.has('property_number') && !headerHits.has('customer_name') && !headerHits.has('purchase_amount')) {
    if (headerHits.has('area_sqft') || headerHits.has('facing') || valSignals.inventoryStatusMatches > 0) {
      addBonus('PROPERTIES', 22, 'Unit/plot identifiers with area, facing, or inventory statuses indicate PROPERTIES.');
      addBonus('INVENTORY', 18, 'Compatible with INVENTORY live availability updates.');
    }
  }

  if (headerHits.has('project_name') && headerHits.has('location') && !headerHits.has('property_number') && !headerHits.has('customer_name')) {
    addBonus('PROJECTS', 30, 'Project name, location, and development attributes indicate PROJECTS.');
  }

  if (headerHits.has('building_name') && headerHits.has('total_floors') && !headerHits.has('property_number')) {
    addBonus('BUILDINGS', 32, 'Building name + floor count without unit numbers indicate BUILDINGS.');
  }

  if (headerHits.has('floor_number') && headerHits.has('floor_name') && !headerHits.has('property_number')) {
    addBonus('FLOORS', 32, 'Floor index + floor name indicate FLOORS.');
  }

  if (valSignals.phoneMatches > 0 || valSignals.emailMatches > 0) {
    addBonus('CUSTOMERS', 6, 'Sample values contain structured phone/email records.');
    addBonus('CUSTOMER_CONTACTS', 5, 'Sample values contain structured contact channels.');
    addBonus('ENQUIRIES', 5, 'Sample values contain structured lead contacts.');
  }

  const ranked = Array.from(scoreMap.entries())
    .map(([category, score]) => ({ category, score }))
    .sort((a, b) => b.score - a.score);

  const top = ranked[0];
  const second = ranked[1] || { category: 'OTHER_UNKNOWN' as DatasetCategory, score: 0 };

  if (!top || top.score < 18) {
    return {
      category: 'OTHER_UNKNOWN',
      confidence: 0.25,
      uncertain: true,
      runnerUpCategory: top ? top.category : null,
      runnerUpConfidence: 0.2,
      reasons: ['Insufficient column header matches to classify dataset with confidence. Manual category review required.'],
      scores: ranked,
    };
  }

  const positiveSum = ranked.filter(r => r.score > 0).reduce((sum, r) => sum + r.score, 0) || 1;
  const rawConf = Math.min(0.99, Math.max(0.25, top.score / positiveSum + (top.score >= 50 ? 0.25 : 0)));
  const runnerConf = Math.min(0.95, Math.max(0.05, Math.max(0, second.score) / positiveSum));
  const confidence = Number(rawConf.toFixed(2));
  const runnerUpConfidence = Number(runnerConf.toFixed(2));
  const uncertain = confidence < 0.55 || (top.score - second.score) <= 10;

  const finalReasons = [...(reasonsByCategory.get(top.category) || [])];
  if (uncertain) {
    finalReasons.push(
      `Classification is uncertain between ${top.category} and ${second.category}; verify dataset category before approval.`
    );
  }

  return {
    category: top.category,
    confidence,
    uncertain,
    runnerUpCategory: second.category,
    runnerUpConfidence,
    reasons: Array.from(new Set(finalReasons)).slice(0, 6),
    scores: ranked,
  };
}

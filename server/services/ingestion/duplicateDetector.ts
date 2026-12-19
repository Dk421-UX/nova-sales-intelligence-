import crypto from 'crypto';
import { normalizeWhitespace } from './normalizer.ts';
import { DatasetCategory, DuplicateCandidateMatch, DuplicateMatchTier } from './types.ts';

export interface ExistingDuplicateLookup {
  propertyKeys: Map<string, { id: string; propertyNumber: string; status: string }>;
  projectSlugsOrNames: Map<string, { id: string; name: string }>;
  ingestionSignals: Map<string, { recordId: string; summary: string }>;
}

export function hashDuplicateSignal(signalName: string, normalizedValue: string): string {
  const canonical = `${signalName}:${normalizedValue.trim().toLowerCase()}`;
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 24);
}

export function buildEntityKey(
  category: DatasetCategory,
  normalized: Record<string, unknown>,
  fallbackRowIndex: number
): string {
  const normToken = (v: unknown) =>
    normalizeWhitespace(v)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');

  if (category === 'PROPERTIES' || category === 'INVENTORY') {
    const pKey = normToken(normalized.project_slug || normalized.project_name || 'default');
    const uKey = normToken(normalized.property_number);
    const sKey = normToken(normalized.section_or_phase);
    if (uKey) return `prop:${pKey}:${uKey}:${sKey}`;
  }
  if (category === 'PROJECTS') {
    const sKey = normToken(normalized.project_slug || normalized.project_name);
    if (sKey) return `proj:${sKey}`;
  }
  if (category === 'CUSTOMERS' || category === 'CUSTOMER_CONTACTS') {
    if (normalized.customer_code) return `custcode:${normToken(normalized.customer_code)}`;
    if (normalized.phone) return `phone:${hashDuplicateSignal('phone', String(normalized.phone))}`;
    if (normalized.email) return `email:${hashDuplicateSignal('email', String(normalized.email))}`;
    if (normalized.customer_name) return `cust:${normToken(normalized.customer_name)}:${fallbackRowIndex}`;
  }
  if (category === 'PURCHASE_RECORDS') {
    const buyer = normalized.phone
      ? hashDuplicateSignal('phone', String(normalized.phone))
      : normToken(normalized.customer_name || 'buyer');
    const unit = normToken(normalized.property_number || 'unit');
    const dt = normToken(normalized.purchase_date || 'nodate');
    return `purch:${buyer}:${unit}:${dt}:${fallbackRowIndex}`;
  }
  if (category === 'ENQUIRIES') {
    const contact = normalized.phone
      ? hashDuplicateSignal('phone', String(normalized.phone))
      : normalized.email
        ? hashDuplicateSignal('email', String(normalized.email))
        : normToken(normalized.customer_name || 'lead');
    const proj = normToken(normalized.project_slug || normalized.project_name || 'org');
    return `enq:${contact}:${proj}:${fallbackRowIndex}`;
  }

  return `row:${category.toLowerCase()}:${fallbackRowIndex}`;
}

export class DeterministicDuplicateDetector {
  private seenInFile = new Map<string, { rowIndex: number; nameToken: string }>();

  detectRowDuplicates(
    rowIndex: number,
    category: DatasetCategory,
    normalized: Record<string, unknown>,
    existing: ExistingDuplicateLookup
  ): { duplicateStatus: DuplicateMatchTier; matches: DuplicateCandidateMatch[] } {
    const matches: DuplicateCandidateMatch[] = [];
    const normName = normalizeWhitespace(normalized.customer_name).toLowerCase();

    const recordSignal = (
      signalType: string,
      rawKey: string,
      inFileTier: Exclude<DuplicateMatchTier, 'NO_MATCH'>,
      description: string
    ) => {
      const matchKey = hashDuplicateSignal(signalType, rawKey);
      const prev = this.seenInFile.get(matchKey);
      if (prev) {
        const sameName = normName && prev.nameToken && normName === prev.nameToken;
        const effectiveTier: Exclude<DuplicateMatchTier, 'NO_MATCH'> =
          sameName || inFileTier === 'EXACT_DUPLICATE' ? 'EXACT_DUPLICATE' : inFileTier;
        matches.push({
          matchTier: effectiveTier,
          signalType,
          matchKey,
          conflictingRowIndex: prev.rowIndex,
          summary: `${description} matches row ${prev.rowIndex} in this file.`,
        });
      } else {
        this.seenInFile.set(matchKey, { rowIndex, nameToken: normName });
      }

      const existingSig = existing.ingestionSignals.get(matchKey);
      if (existingSig) {
        matches.push({
          matchTier: inFileTier === 'EXACT_DUPLICATE' ? 'EXACT_DUPLICATE' : 'PROBABLE_DUPLICATE',
          signalType: `${signalType}_DB`,
          matchKey,
          existingEntityType: category,
          existingEntityId: existingSig.recordId,
          summary: `${description} matches an existing staged/ingested ${category.toLowerCase()} record (${existingSig.summary}).`,
        });
      }
    };

    const isCustomerIdentitySheet = category === 'CUSTOMERS' || category === 'CUSTOMER_CONTACTS';
    const hasDistinctUnitInfo = Boolean(normalized.property_number || normalized.purchase_reference);
    const checkBuyerContactDup =
      isCustomerIdentitySheet ||
      category === 'ENQUIRIES' ||
      (category === 'PURCHASE_RECORDS' && !hasDistinctUnitInfo);

    if (isCustomerIdentitySheet && typeof normalized.customer_code === 'string' && normalized.customer_code) {
      recordSignal('customer_code', normalized.customer_code, 'EXACT_DUPLICATE', 'Customer code');
    }

    if (checkBuyerContactDup && typeof normalized.phone === 'string' && normalized.phone) {
      recordSignal('phone', normalized.phone, 'PROBABLE_DUPLICATE', 'Normalized phone');
    }

    if (checkBuyerContactDup && typeof normalized.email === 'string' && normalized.email) {
      recordSignal('email', normalized.email, 'PROBABLE_DUPLICATE', 'Normalized email');
    }

    if (
      normName &&
      normalized.project_name &&
      normalized.property_number
    ) {
      const combo = `${normName}::${String(normalized.project_name).toLowerCase()}::${String(normalized.property_number).toLowerCase()}`;
      recordSignal('buyer_project_unit', combo, 'EXACT_DUPLICATE', 'Customer + Project + Unit combination');
    }

    if (category === 'PROPERTIES' || category === 'INVENTORY') {
      const proj = normalizeWhitespace(normalized.project_slug || normalized.project_name).toLowerCase();
      const propNum = normalizeWhitespace(normalized.property_number).toLowerCase().replace(/[^a-z0-9]/g, '');
      const phase = normalizeWhitespace(normalized.section_or_phase).toLowerCase().replace(/[^a-z0-9]/g, '');
      if (propNum) {
        const key = `unit::${proj}::${propNum}::${phase}`;
        recordSignal('property_unit', key, 'EXACT_DUPLICATE', `Property identifier '${normalized.property_number}'`);

        const dbMatch = existing.propertyKeys.get(`${propNum}::${phase}`) || existing.propertyKeys.get(propNum);
        if (dbMatch) {
          matches.push({
            matchTier: 'POSSIBLE_MATCH',
            signalType: 'EXISTING_PROPERTY_MATCH',
            matchKey: hashDuplicateSignal('existing_prop', dbMatch.id),
            existingEntityType: 'PROPERTY',
            existingEntityId: dbMatch.id,
            summary: `Matches existing active unit '${dbMatch.propertyNumber}' (current status: ${dbMatch.status}); will update if approved.`,
          });
        }
      }
    }

    if (category === 'PROJECTS' && normalized.project_name) {
      const slugKey = normalizeWhitespace(normalized.project_slug || normalized.project_name)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-');
      const existingProj = existing.projectSlugsOrNames.get(slugKey) ||
        existing.projectSlugsOrNames.get(normalizeWhitespace(normalized.project_name).toLowerCase());
      if (existingProj) {
        matches.push({
          matchTier: 'POSSIBLE_MATCH',
          signalType: 'EXISTING_PROJECT_MATCH',
          matchKey: hashDuplicateSignal('existing_proj', existingProj.id),
          existingEntityType: 'PROJECT',
          existingEntityId: existingProj.id,
          summary: `Matches existing project '${existingProj.name}'.`,
        });
      }
    }

    const rank: Record<DuplicateMatchTier, number> = {
      NO_MATCH: 0,
      POSSIBLE_MATCH: 1,
      PROBABLE_DUPLICATE: 2,
      EXACT_DUPLICATE: 3,
    };
    let worstTier: DuplicateMatchTier = 'NO_MATCH';
    for (const m of matches) {
      if (rank[m.matchTier] > rank[worstTier]) {
        worstTier = m.matchTier;
      }
    }

    return { duplicateStatus: worstTier, matches };
  }
}

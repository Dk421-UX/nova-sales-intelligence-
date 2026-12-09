import {
  DEFAULT_CLEANING_CONFIG,
  OrganizationCleaningConfig,
  normalizeCustomerName,
} from './dataCleaningEngine.ts';

export interface ResolutionCustomerNode {
  id: string;
  customerName: string;
  normalizedName: string;
  externalCustomerCode?: string | null;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  customerStatus: string;
  sourceImportId?: string | null;
  sourceRowIndex?: number | null;
  phones: string[]; // normalized E.164
  rawPhones: string[];
  emails: string[]; // normalized lowercase
  rawEmails: string[];
  projectRefs: string[]; // normalized project IDs or raw project names from purchases
  purchaseRefs: string[]; // normalized purchase references
}

export interface MatchSignal {
  signal: string;
  weight: number;
  detail: string;
}

export interface ConflictSignal {
  field: string;
  leftValue: string;
  rightValue: string;
  detail: string;
}

export type MatchTier = 'EXACT' | 'STRONG_PROBABLE' | 'POSSIBLE' | 'UNCERTAIN';

export interface ResolvedCandidatePair {
  leftCustomerId: string;
  rightCustomerId: string;
  matchTier: MatchTier;
  confidenceScore: number; // 0-100 deterministic heuristic score (not a calibrated probability)
  matchingSignals: MatchSignal[];
  conflictingSignals: ConflictSignal[];
  explanation: string;
  recommendedAction: 'REVIEW_AND_MERGE' | 'MANUAL_VERIFICATION' | 'KEEP_SEPARATE';
}

export interface DetectedFieldConflict {
  entityId: string;
  relatedEntityId: string;
  fieldName: string;
  leftRawValue: string | null;
  leftNormalizedValue: string | null;
  leftSourceRef: string | null;
  rightRawValue: string | null;
  rightNormalizedValue: string | null;
  rightSourceRef: string | null;
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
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

export function computeNameSimilarity(nameA: string, nameB: string): number {
  const a = nameA.trim().toLowerCase();
  const b = nameB.trim().toLowerCase();
  if (!a || !b) return 0;
  if (a === b) return 1;

  const tokensA = new Set(a.split(/\s+/).filter(Boolean));
  const tokensB = new Set(b.split(/\s+/).filter(Boolean));
  let intersection = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) intersection++;
  }
  const jaccard = intersection / Math.max(1, tokensA.size + tokensB.size - intersection);

  const maxLen = Math.max(a.length, b.length);
  const editSim = maxLen > 0 ? 1 - levenshtein(a, b) / maxLen : 0;

  return Math.max(jaccard, editSim);
}

function intersect(a: string[], b: string[]): string[] {
  const setB = new Set(b);
  return a.filter(item => setB.has(item));
}

function buildBlockingBuckets(nodes: ResolutionCustomerNode[]): Map<string, ResolutionCustomerNode[]> {
  const buckets = new Map<string, ResolutionCustomerNode[]>();
  const add = (key: string, node: ResolutionCustomerNode) => {
    if (!key) return;
    const list = buckets.get(key) || [];
    list.push(node);
    buckets.set(key, list);
  };

  for (const node of nodes) {
    for (const phone of node.phones) {
      add(`phone:${phone}`, node);
    }
    for (const email of node.emails) {
      add(`email:${email}`, node);
    }
    if (node.externalCustomerCode) {
      add(`ext:${node.externalCustomerCode.trim().toLowerCase()}`, node);
    }
    for (const pref of node.purchaseRefs) {
      add(`purch:${pref}`, node);
    }
    // Name prefix + city blocking (prevents O(n^2) while catching typos/alternate contacts)
    const norm = node.normalizedName || normalizeCustomerName(node.customerName).normalizedValue || '';
    const tokens = norm.split(/\s+/).filter(Boolean);
    if (tokens.length > 0 && tokens[0].length >= 3) {
      const cityKey = (node.city || '').trim().toLowerCase();
      add(`nameprefix:${tokens[0].slice(0, 4)}|${cityKey}`, node);
      if (tokens.length >= 2 && tokens[tokens.length - 1].length >= 3) {
        add(`namelast:${tokens[tokens.length - 1].slice(0, 4)}|${cityKey}`, node);
      }
    }
  }
  return buckets;
}

export function evaluateCustomerPair(
  a: ResolutionCustomerNode,
  b: ResolutionCustomerNode,
  config: OrganizationCleaningConfig = DEFAULT_CLEANING_CONFIG
): { candidate: ResolvedCandidatePair | null; conflicts: DetectedFieldConflict[] } {
  const [left, right] = a.id < b.id ? [a, b] : [b, a];
  const matchingSignals: MatchSignal[] = [];
  const conflictingSignals: ConflictSignal[] = [];
  const conflicts: DetectedFieldConflict[] = [];
  let score = 0;

  const sharedPhones = intersect(left.phones, right.phones);
  const sharedEmails = intersect(left.emails, right.emails);
  const sharedPurchaseRefs = intersect(left.purchaseRefs, right.purchaseRefs);
  const sharedProjects = intersect(left.projectRefs, right.projectRefs);

  const hasSameExternalCode =
    Boolean(left.externalCustomerCode && right.externalCustomerCode) &&
    left.externalCustomerCode!.trim().toLowerCase() === right.externalCustomerCode!.trim().toLowerCase();

  if (hasSameExternalCode) {
    score += 55;
    matchingSignals.push({
      signal: 'EXTERNAL_CODE_MATCH',
      weight: 55,
      detail: `Both records share customer reference code "${left.externalCustomerCode}".`,
    });
  }

  if (sharedPhones.length > 0) {
    score += 45;
    matchingSignals.push({
      signal: 'NORMALIZED_PHONE_MATCH',
      weight: 45,
      detail: `Both records share phone number ${sharedPhones[0]}.`,
    });
  }

  if (sharedEmails.length > 0) {
    score += 45;
    matchingSignals.push({
      signal: 'NORMALIZED_EMAIL_MATCH',
      weight: 45,
      detail: `Both records share email address ${sharedEmails[0]}.`,
    });
  }

  if (sharedPurchaseRefs.length > 0) {
    score += 25;
    matchingSignals.push({
      signal: 'PURCHASE_REFERENCE_MATCH',
      weight: 25,
      detail: `Both records reference the same purchase ID (${sharedPurchaseRefs[0]}).`,
    });
  }

  const nameSim = computeNameSimilarity(left.normalizedName, right.normalizedName);
  if (nameSim === 1) {
    score += 30;
    matchingSignals.push({
      signal: 'EXACT_NAME_MATCH',
      weight: 30,
      detail: `Standardized customer names match exactly ("${left.customerName}").`,
    });
  } else if (nameSim >= 0.78) {
    score += 20;
    matchingSignals.push({
      signal: 'HIGH_NAME_SIMILARITY',
      weight: 20,
      detail: `Customer names are closely similar ("${left.customerName}" vs "${right.customerName}").`,
    });
  } else if (nameSim >= 0.55) {
    score += 10;
    matchingSignals.push({
      signal: 'PARTIAL_NAME_SIMILARITY',
      weight: 10,
      detail: `Customer names partially overlap ("${left.customerName}" vs "${right.customerName}").`,
    });
  } else if (sharedPhones.length > 0 || sharedEmails.length > 0) {
    // Critical safety rule: Do NOT auto-treat shared phone with completely different names as exact match!
    score = Math.max(0, score - 12);
    conflictingSignals.push({
      field: 'customer_name',
      leftValue: left.customerName,
      rightValue: right.customerName,
      detail: 'Records share contact details but have different customer names (could be family members or colleagues).',
    });
    conflicts.push({
      entityId: left.id,
      relatedEntityId: right.id,
      fieldName: 'customer_name',
      leftRawValue: left.customerName,
      leftNormalizedValue: left.normalizedName,
      leftSourceRef: left.sourceImportId ? `import:${left.sourceImportId}#row:${left.sourceRowIndex ?? 0}` : 'manual',
      rightRawValue: right.customerName,
      rightNormalizedValue: right.normalizedName,
      rightSourceRef: right.sourceImportId ? `import:${right.sourceImportId}#row:${right.sourceRowIndex ?? 0}` : 'manual',
    });
  }

  if (left.city && right.city) {
    if (left.city.trim().toLowerCase() === right.city.trim().toLowerCase()) {
      score += 8;
      matchingSignals.push({
        signal: 'CITY_MATCH',
        weight: 8,
        detail: `Both records are located in ${left.city}.`,
      });
    } else if (sharedPhones.length > 0 || sharedEmails.length > 0 || nameSim >= 0.85) {
      conflictingSignals.push({
        field: 'city',
        leftValue: left.city,
        rightValue: right.city,
        detail: `City differs between records ("${left.city}" vs "${right.city}").`,
      });
      conflicts.push({
        entityId: left.id,
        relatedEntityId: right.id,
        fieldName: 'city',
        leftRawValue: left.city,
        leftNormalizedValue: left.city.trim().toLowerCase(),
        leftSourceRef: left.sourceImportId ? `import:${left.sourceImportId}#row:${left.sourceRowIndex ?? 0}` : 'manual',
        rightRawValue: right.city,
        rightNormalizedValue: right.city.trim().toLowerCase(),
        rightSourceRef: right.sourceImportId ? `import:${right.sourceImportId}#row:${right.sourceRowIndex ?? 0}` : 'manual',
      });
    }
  }

  if (sharedProjects.length > 0) {
    score += 10;
    matchingSignals.push({
      signal: 'SHARED_PROJECT_HISTORY',
      weight: 10,
      detail: `Both records have purchase history in the same project.`,
    });
  }

  // Detect phone/email conflicts when records match on another strong signal
  const hasStrongMatch = score >= (config.thresholds.possible ?? 48);
  if (hasStrongMatch) {
    if (left.phones.length > 0 && right.phones.length > 0 && sharedPhones.length === 0) {
      conflictingSignals.push({
        field: 'phone',
        leftValue: left.rawPhones[0] || left.phones[0],
        rightValue: right.rawPhones[0] || right.phones[0],
        detail: 'Records have different phone numbers.',
      });
      conflicts.push({
        entityId: left.id,
        relatedEntityId: right.id,
        fieldName: 'phone',
        leftRawValue: left.rawPhones[0] || left.phones[0],
        leftNormalizedValue: left.phones[0],
        leftSourceRef: left.sourceImportId ? `import:${left.sourceImportId}#row:${left.sourceRowIndex ?? 0}` : 'manual',
        rightRawValue: right.rawPhones[0] || right.phones[0],
        rightNormalizedValue: right.phones[0],
        rightSourceRef: right.sourceImportId ? `import:${right.sourceImportId}#row:${right.sourceRowIndex ?? 0}` : 'manual',
      });
    }
    if (left.emails.length > 0 && right.emails.length > 0 && sharedEmails.length === 0) {
      conflictingSignals.push({
        field: 'email',
        leftValue: left.rawEmails[0] || left.emails[0],
        rightValue: right.rawEmails[0] || right.emails[0],
        detail: 'Records have different email addresses.',
      });
      conflicts.push({
        entityId: left.id,
        relatedEntityId: right.id,
        fieldName: 'email',
        leftRawValue: left.rawEmails[0] || left.emails[0],
        leftNormalizedValue: left.emails[0],
        leftSourceRef: left.sourceImportId ? `import:${left.sourceImportId}#row:${left.sourceRowIndex ?? 0}` : 'manual',
        rightRawValue: right.rawEmails[0] || right.emails[0],
        rightNormalizedValue: right.emails[0],
        rightSourceRef: right.sourceImportId ? `import:${right.sourceImportId}#row:${right.sourceRowIndex ?? 0}` : 'manual',
      });
    }
    if (left.customerStatus !== right.customerStatus) {
      conflictingSignals.push({
        field: 'customer_status',
        leftValue: left.customerStatus,
        rightValue: right.customerStatus,
        detail: `Customer statuses differ (${left.customerStatus} vs ${right.customerStatus}).`,
      });
      conflicts.push({
        entityId: left.id,
        relatedEntityId: right.id,
        fieldName: 'customer_status',
        leftRawValue: left.customerStatus,
        leftNormalizedValue: left.customerStatus,
        leftSourceRef: left.sourceImportId ? `import:${left.sourceImportId}#row:${left.sourceRowIndex ?? 0}` : 'manual',
        rightRawValue: right.customerStatus,
        rightNormalizedValue: right.customerStatus,
        rightSourceRef: right.sourceImportId ? `import:${right.sourceImportId}#row:${right.sourceRowIndex ?? 0}` : 'manual',
      });
    }
  }

  // Never propose a match based on weak name similarity alone
  const onlyNameSignal = matchingSignals.every(s => s.signal.includes('NAME') || s.signal === 'CITY_MATCH');
  if (onlyNameSignal && nameSim < 0.85) {
    return { candidate: null, conflicts: [] };
  }

  const boundedScore = Math.max(0, Math.min(100, score));
  const minThreshold = Math.min(35, config.thresholds.possible - 12);
  if (boundedScore < minThreshold || matchingSignals.length === 0) {
    return { candidate: null, conflicts: [] };
  }

  let matchTier: MatchTier;
  let recommendedAction: ResolvedCandidatePair['recommendedAction'];

  if (boundedScore >= config.thresholds.exact && conflictingSignals.length === 0) {
    matchTier = 'EXACT';
    recommendedAction = 'REVIEW_AND_MERGE';
  } else if (boundedScore >= config.thresholds.strongProbable) {
    matchTier = 'STRONG_PROBABLE';
    recommendedAction = conflictingSignals.length > 0 ? 'MANUAL_VERIFICATION' : 'REVIEW_AND_MERGE';
  } else if (boundedScore >= config.thresholds.possible) {
    matchTier = 'POSSIBLE';
    recommendedAction = 'MANUAL_VERIFICATION';
  } else {
    matchTier = 'UNCERTAIN';
    recommendedAction = 'KEEP_SEPARATE';
  }

  const reasons = matchingSignals.map(s => s.detail).join(' ');
  const conflictNote =
    conflictingSignals.length > 0
      ? ` Attention needed: ${conflictingSignals.map(c => c.detail).join(' ')}`
      : '';

  return {
    candidate: {
      leftCustomerId: left.id,
      rightCustomerId: right.id,
      matchTier,
      confidenceScore: boundedScore,
      matchingSignals,
      conflictingSignals,
      explanation: `${reasons}${conflictNote}`.trim(),
      recommendedAction,
    },
    conflicts,
  };
}

export function discoverDuplicateCustomers(
  nodes: ResolutionCustomerNode[],
  config: OrganizationCleaningConfig = DEFAULT_CLEANING_CONFIG
): { candidates: ResolvedCandidatePair[]; conflicts: DetectedFieldConflict[] } {
  const buckets = buildBlockingBuckets(nodes);
  const visitedPairs = new Set<string>();
  const candidates: ResolvedCandidatePair[] = [];
  const allConflicts: DetectedFieldConflict[] = [];

  for (const group of buckets.values()) {
    if (group.length < 2) continue;
    // Cap oversized noisy buckets to avoid quadratic blowup
    const capped = group.slice(0, 60);
    for (let i = 0; i < capped.length; i++) {
      for (let j = i + 1; j < capped.length; j++) {
        const a = capped[i];
        const b = capped[j];
        if (a.id === b.id) continue;
        const pairKey = a.id < b.id ? `${a.id}::${b.id}` : `${b.id}::${a.id}`;
        if (visitedPairs.has(pairKey)) continue;
        visitedPairs.add(pairKey);

        const { candidate, conflicts } = evaluateCustomerPair(a, b, config);
        if (candidate) {
          candidates.push(candidate);
          allConflicts.push(...conflicts);
        }
      }
    }
  }

  candidates.sort((x, y) => y.confidenceScore - x.confidenceScore);
  return { candidates, conflicts: allConflicts };
}

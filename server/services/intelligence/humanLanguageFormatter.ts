/**
 * Phase 7 — Human-Centered Business Language & Explanation Formatter
 * Replaces internal technical, SQL, database, and developer wording with
 * clear, natural, professional business English across the entire product.
 */

const TECHNICAL_REPLACEMENTS: Array<[RegExp, string]> = [
  [/\bInsufficient Records\b/gi, 'Not enough information yet'],
  [/\bNo Supporting Records\b/gi, 'No matching records found'],
  [/\bVerified Deterministic Engine\b/gi, 'Based on your company records'],
  [/\bQueried organization-scoped\s+customer_followups\b/gi, 'We checked your customer follow-ups'],
  [/\bQueried organization-scoped\s+properties\b/gi, 'We checked your available items'],
  [/\bQueried organization-scoped\s+customers\b/gi, 'We checked your customer records'],
  [/\bQueried organization-scoped\s+[a-z0-9_]+\b/gi, 'We checked your company records'],
  [/\bRetention snapshots?\b/gi, 'Customer activity history'],
  [/\bStatus\s*=\s*PENDING\b/gi, 'Waiting for follow-up'],
  [/\bRBAC restricted\b/gi, "You don't have permission to view this information"],
  [/\bProvider unavailable\b/gi, 'This service is temporarily unavailable'],
  [/\bFallback response\b/gi, 'Showing available information'],
  [/\bConfidence score\b/gi, 'How certain we are'],
  [/\bUnknown information\b/gi, 'Information not available'],
  [/\bNo supporting evidence\b/gi, "We couldn't find records to confirm this"],
  [/\bData ingestion\b/gi, 'Import your company information'],
  [/\bEntity resolution\b/gi, 'Identifying duplicate customer records'],
  [/\bvia\s+queryAssessedProperties\b/gi, ''],
  [/\bcustomer_followups\b/gi, 'customer follow-ups'],
  [/\bcustomer_purchases\b/gi, 'purchase history'],
  [/\bcomm_outbox_messages\b/gi, 'sent messages'],
  [/\bcampaign_studio_campaigns\b/gi, 'campaigns'],
  [/\bInsufficient records available for deterministic evaluation\.?/gi, 'We need more customer information to provide this insight.'],
  [/\bZero records returned from organization-scoped retrieval\.?/gi, 'No matching information was found in your company records.'],
  [/\bUnable to resolve the requested entity\.?/gi, "We couldn't find that customer."],
  [/\bExecution completed successfully\.?/gi, 'Your changes have been saved.'],
];

/**
 * Translates internal technical strings into natural, professional business English.
 */
export function humanizeBusinessText(raw: string): string {
  let out = String(raw || '');
  for (const [pattern, replacement] of TECHNICAL_REPLACEMENTS) {
    out = out.replace(pattern, replacement);
  }
  return out.replace(/\s{2,}/g, ' ').trim();
}

export function formatCertaintyLabel(scoreOrTier: number | string | null | undefined): string {
  if (typeof scoreOrTier === 'string') {
    const t = scoreOrTier.trim().toUpperCase();
    if (t === 'HIGH') return 'How certain we are: High';
    if (t === 'MEDIUM') return 'How certain we are: Moderate';
    if (t === 'LOW') return 'How certain we are: Low';
    if (t === 'INSUFFICIENT' || t === 'INSUFFICIENT_DATA') return 'Not enough information yet';
  }
  if (typeof scoreOrTier === 'number' && Number.isFinite(scoreOrTier)) {
    const normalized = scoreOrTier <= 1 ? scoreOrTier * 100 : scoreOrTier;
    if (normalized >= 75) return 'How certain we are: High';
    if (normalized >= 45) return 'How certain we are: Moderate';
    return 'How certain we are: Low';
  }
  return 'Not enough information yet';
}

export function formatNaturalEmptyAnswer(topic: 'FOLLOWUPS' | 'CUSTOMERS' | 'CAMPAIGNS' | 'GENERAL'): {
  answer: string;
  howWeKnow: string;
  informationAvailable: string;
  whatYouCanDo: string;
} {
  if (topic === 'FOLLOWUPS') {
    return {
      answer:
        'No customer follow-ups are pending right now. There are no customer records in your workspace yet. Add your customers to start tracking their activity and follow-ups.',
      howWeKnow: 'We checked your customer records and found no pending follow-ups.',
      informationAvailable: 'No customer records have been added yet.',
      whatYouCanDo: 'Open Customer Directory and add your customer information.',
    };
  }
  if (topic === 'CAMPAIGNS') {
    return {
      answer:
        'No campaigns have been created yet. Create a campaign to reach your customers and track delivery and engagement.',
      howWeKnow: 'We checked your workspace campaigns and found none recorded yet.',
      informationAvailable: 'No campaigns have been saved yet.',
      whatYouCanDo: 'Open Campaigns to create your first campaign.',
    };
  }
  return {
    answer:
      'There are no customer records in your workspace yet. Add or import your company information to start seeing clear insights about your customers and opportunities.',
    howWeKnow: 'We checked your company records and found no customer entries yet.',
    informationAvailable: 'No customer records have been added yet.',
    whatYouCanDo: 'Open Customer Directory or Import Data to add your first records.',
  };
}

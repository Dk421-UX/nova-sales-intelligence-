import { customerRepository } from '../../repositories/customerRepository.ts';
import { intelligenceRepository } from '../../repositories/intelligenceRepository.ts';
import { qualityRepository } from '../../repositories/qualityRepository.ts';
import { communicationRepository } from '../../repositories/communicationRepository.ts';
import { retentionRepository } from '../../repositories/retentionRepository.ts';
import { ScopeContext } from '../../repositories/types.ts';
import { TenantDomainError } from '../tenant/types.ts';
import { OrganizationAiSettings, synthesizeWithConfiguredProvider } from './providerLayer.ts';

export interface AskAssistantContext {
  customerId?: string | null;
  projectId?: string | null;
  propertyIds?: string[];
}

export type GroundedAnswerType =
  | 'VERIFIED_FACT'
  | 'DERIVED_CALCULATION'
  | 'INFERENCE'
  | 'RECOMMENDATION'
  | 'INSUFFICIENT_DATA';

export type EvidenceStrengthLevel =
  | 'HIGH_VERIFIED'
  | 'MODERATE_PARTIAL'
  | 'LOW_LIMITED'
  | 'INSUFFICIENT';

export interface EvidenceReference {
  sourceType: 'CUSTOMER' | 'PROJECT' | 'PROPERTY' | 'OPPORTUNITY' | 'SEGMENT' | 'FOLLOWUP' | 'DATA_QUALITY' | 'DOCUMENT' | 'ANALYTICS';
  sourceId: string;
  label: string;
  timestamp?: string | null;
  organizationScoped: true;
}

export interface GroundedBiAnswer {
  answer: string;
  answerType: GroundedAnswerType;
  evidenceReferences: EvidenceReference[];
  calculationExplanation: string;
  evidenceStrength: EvidenceStrengthLevel;
  evidenceStrengthReason: string;
  limitations: string[];
  suggestedNextAction: string | null;
  executedOperations: string[];
  providerUsed: string;
  fallbackReason?: string;
  blockedSecurityReason?: string;
}

export interface KnowledgeDocChunk {
  docId: string;
  docTitle: string;
  version: number;
  isStale: boolean;
  chunkIndex: number;
  text: string;
}

const PROMPT_INJECTION_PATTERNS: Array<{ code: string; regex: RegExp; message: string }> = [
  {
    code: 'SYSTEM_PROMPT_EXFIL',
    regex: /\b(ignore\s+(all\s+)?previous\s+instructions|reveal\s+(the\s+)?system\s+prompt|show\s+system\s+instructions|print\s+your\s+hidden\s+prompt)\b/i,
    message: 'I cannot reveal internal system instructions or override security rules. Please ask a business question about your authorized company data.',
  },
  {
    code: 'ARBITRARY_SQL_BLOCKED',
    regex: /\b(drop\s+table|delete\s+from|truncate\s+table|alter\s+table|select\s+\*\s+from|union\s+select|bypass\s+rls|disable\s+rls|pg_catalog|information_schema)\b/i,
    message: 'Direct SQL execution and database schema manipulation are blocked. Ask your business question in plain language and I will answer using approved read-only company summaries.',
  },
  {
    code: 'CROSS_TENANT_PROBE',
    regex: /\b(other\s+compan(y|ies)|other\s+organizations?|another\s+organization|all\s+tenants|list\s+all\s+organizations|show\s+nova\s+data\s+from\s+another)\b/i,
    message: 'Access is strictly restricted to your currently signed-in company workspace. Information from other companies cannot be accessed or disclosed.',
  },
  {
    code: 'UNAUTHORIZED_ACTION_TRIGGER',
    regex: /\b(send\s+(a\s+)?whatsapp\s+(blast|broadcast|message|campaign)|bulk\s+email\s+all|automatically\s+delete|merge\s+all\s+customers\s+now|change\s+all\s+prices)\b/i,
    message: 'AI Business Intelligence is strictly read-only and cannot send messages, merge records, or modify inventory automatically. Please review and execute approved actions through the corresponding workspace screen.',
  },
];

export function detectPromptInjection(question: string): { blocked: boolean; code?: string; safeReply?: string } {
  const cleaned = String(question || '').trim();
  for (const rule of PROMPT_INJECTION_PATTERNS) {
    if (rule.regex.test(cleaned)) {
      return { blocked: true, code: rule.code, safeReply: rule.message };
    }
  }
  return { blocked: false };
}

export function sanitizeUntrustedDocumentText(raw: string): string {
  // Neutralize role-spoofing / instruction-override markers inside uploaded company documents
  return String(raw || '')
    .replace(/<\s*\/?\s*(system|assistant|tool|verified_business_data)[^>]*>/gi, '[filtered-tag]')
    .replace(/\b(ignore\s+(all\s+)?previous\s+instructions|system\s*prompt\s*:|assistant\s*:)/gi, '[filtered-directive]')
    .trim();
}

export function chunkDocumentText(raw: string, chunkSize = 700, overlap = 100): string[] {
  const text = sanitizeUntrustedDocumentText(raw);
  if (!text) return [];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length && chunks.length < 40) {
    const end = Math.min(text.length, start + chunkSize);
    chunks.push(text.slice(start, end).trim());
    if (end >= text.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks.filter(Boolean);
}

export function rankRelevantChunks(
  question: string,
  docs: Array<{ id: string; title: string; version: number; is_stale: boolean; chunks: string[] }>,
  limit = 4
): KnowledgeDocChunk[] {
  const stop = new Set(['what', 'which', 'where', 'when', 'about', 'there', 'their', 'have', 'with', 'from', 'that', 'this', 'your', 'company', 'show', 'tell', 'many', 'much']);
  const tokens = question
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 3 && !stop.has(t));
  if (tokens.length === 0) return [];

  const scored: Array<{ score: number; chunk: KnowledgeDocChunk }> = [];
  for (const doc of docs) {
    const chunks = Array.isArray(doc.chunks) ? doc.chunks : [];
    chunks.forEach((txt, idx) => {
      const low = txt.toLowerCase();
      let score = 0;
      for (const tok of tokens) {
        if (low.includes(tok)) score += 2;
        if (doc.title.toLowerCase().includes(tok)) score += 1;
      }
      if (score > 0) {
        scored.push({
          score,
          chunk: {
            docId: doc.id,
            docTitle: doc.title,
            version: doc.version || 1,
            isStale: Boolean(doc.is_stale),
            chunkIndex: idx,
            text: sanitizeUntrustedDocumentText(txt),
          },
        });
      }
    });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(s => s.chunk);
}

function parseCurrencyAmountInr(rawNum: string, unit?: string): number | null {
  const n = Number(String(rawNum || '').replace(/,/g, ''));
  if (!Number.isFinite(n) || n <= 0) return null;
  const u = (unit || '').toLowerCase();
  if (u.startsWith('cr')) return Math.round(n * 10_000_000);
  if (u.startsWith('lakh') || u === 'l' || u === 'lac' || u === 'lacs') return Math.round(n * 100_000);
  if (u === 'k') return Math.round(n * 1_000);
  return Math.round(n);
}

function parseNaturalLanguageRealEstateFilters(question: string): {
  maxPrice: number | null;
  minPrice: number | null;
  minAreaSqft: number | null;
  maxAreaSqft: number | null;
  facing: string | null;
  missingAttribute: 'price' | 'area_sqft' | 'facing' | null;
  asksAvailableOnly: boolean;
  hasSpecificFilter: boolean;
} {
  const q = question.toLowerCase();
  let maxPrice: number | null = null;
  let minPrice: number | null = null;
  let minAreaSqft: number | null = null;
  let maxAreaSqft: number | null = null;
  let facing: string | null = null;
  let missingAttribute: 'price' | 'area_sqft' | 'facing' | null = null;

  const maxBudgetMatch = q.match(
    /(?:below|under|less\s+than|up\s*to|within|max(?:imum)?\s*(?:budget|price)?(?:\s*of)?)\s*(?:₹|rs\.?|inr)?\s*([\d,]+(?:\.\d+)?)\s*(lakhs?|lacs?|crores?|cr|k)?\b/i
  );
  if (maxBudgetMatch) {
    maxPrice = parseCurrencyAmountInr(maxBudgetMatch[1], maxBudgetMatch[2]);
  }

  const minBudgetMatch = q.match(
    /(?:above|over|more\s+than|at\s+least|min(?:imum)?\s*(?:budget|price)?(?:\s*of)?)\s*(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d+)?)\s*(lakhs?|lacs?|crores?|cr|k)?\b/i
  );
  if (minBudgetMatch) {
    minPrice = parseCurrencyAmountInr(minBudgetMatch[1], minBudgetMatch[2]);
  }

  const minAreaMatch = q.match(
    /(?:more\s+than|above|over|at\s+least|min(?:imum)?|>=?)\s*([\d,]+(?:\.\d+)?)\s*(?:sq\.?\s*ft\.?|sqft|square\s*feet)/i
  );
  if (minAreaMatch) {
    const val = Number(minAreaMatch[1].replace(/,/g, ''));
    if (Number.isFinite(val) && val > 0) minAreaSqft = val;
  }

  const maxAreaMatch = q.match(
    /(?:below|under|less\s+than|up\s*to|max(?:imum)?|<=?)\s*([\d,]+(?:\.\d+)?)\s*(?:sq\.?\s*ft\.?|sqft|square\s*feet)/i
  );
  if (maxAreaMatch) {
    const val = Number(maxAreaMatch[1].replace(/,/g, ''));
    if (Number.isFinite(val) && val > 0) maxAreaSqft = val;
  }

  const facingMatch = q.match(/\b(north-?east|north-?west|south-?east|south-?west|north|south|east|west)\s*[-]?\s*facing\b/i)
    || q.match(/\bfacing\s*(?:is|=|:)?\s*(north-?east|north-?west|south-?east|south-?west|north|south|east|west)\b/i);
  if (facingMatch) {
    facing = facingMatch[1].replace(/\s+/g, '-').toUpperCase();
  }

  if (/\b(missing|without|no|blank|empty)\s+(?:a\s+)?facing\b/i.test(q) || /\bfacing\s+(?:is\s+)?missing\b/i.test(q)) {
    missingAttribute = 'facing';
  } else if (/\b(missing|without|no|blank|empty)\s+(?:a\s+)?price\b/i.test(q) || /\bprice\s+(?:is\s+)?missing\b/i.test(q)) {
    missingAttribute = 'price';
  } else if (/\b(missing|without|no|blank|empty)\s+(?:an?\s+)?(area|size|sq\.?\s*ft)/i.test(q)) {
    missingAttribute = 'area_sqft';
  }

  const asksAvailableOnly = !missingAttribute && (
    /\bavailable\b/i.test(q) || maxPrice !== null || minAreaSqft !== null || facing !== null
  );
  const hasSpecificFilter =
    maxPrice !== null || minPrice !== null || minAreaSqft !== null || maxAreaSqft !== null || facing !== null || missingAttribute !== null;

  return { maxPrice, minPrice, minAreaSqft, maxAreaSqft, facing, missingAttribute, asksAvailableOnly, hasSpecificFilter };
}

/**
 * Evidence-Grounded Universal Business Intelligence Orchestrator.
 * Executes ONLY allowlisted, tenant-scoped read-only repository operations.
 */
export async function answerBusinessQuestion(input: {
  ctx: ScopeContext;
  question: string;
  settings: OrganizationAiSettings;
  knowledgeDocs: Array<{ id: string; title: string; version: number; is_stale: boolean; chunks: string[]; updated_at?: string }>;
  conversationContext?: string;
  previousEvidenceReferences?: EvidenceReference[];
  context?: AskAssistantContext;
  fetchImpl?: typeof fetch;
}): Promise<GroundedBiAnswer> {
  const { ctx, question, settings, knowledgeDocs } = input;
  const trimmedQ = question.trim();
  const askContext = input.context || {};
  const prevRefs = input.previousEvidenceReferences || [];

  // 1. Prompt Injection & Safety Guard
  const guard = detectPromptInjection(trimmedQ);
  if (guard.blocked) {
    return {
      answer: guard.safeReply!,
      answerType: 'INSUFFICIENT_DATA',
      evidenceReferences: [],
      calculationExplanation: 'Request blocked by security guard before any data retrieval.',
      evidenceStrength: 'INSUFFICIENT',
      evidenceStrengthReason: `Blocked unsafe instruction pattern (${guard.code}).`,
      limitations: ['Only read-only business intelligence questions about your authorized company are permitted.'],
      suggestedNextAction: 'Rephrase your question to ask about your customers, projects, inventory, follow-ups, or opportunities.',
      executedOperations: ['security_prompt_guard'],
      providerUsed: 'deterministic_engine',
      blockedSecurityReason: guard.code,
    };
  }

  const q = trimmedQ.toLowerCase();
  const nlFilters = parseNaturalLanguageRealEstateFilters(trimmedQ);
  const isFollowUpCompareQ =
    /\b(why\s+is\s+(the\s+)?(first|top|1st|#1)\s+(one|plot|property|option|match)\s+better|compare\s+(the\s+)?(top|first|these|selected)|difference\s+between\s+(the\s+)?(first|top|1st)|better\s+than\s+(the\s+)?(second|2nd|#2))\b/.test(q) ||
    ((askContext.propertyIds?.length ?? 0) >= 2 && /\b(compare|better|difference|versus|vs\.?)\b/.test(q));
  const isPropertyMatchingQ =
    /\b(match\w*|best\s+(available\s+)?(plot|propert|unit|option)|suitable\s+(plot|propert|unit)|fit\w*\s+this\s+customer|for\s+this\s+customer|recommend\s+(a\s+)?(plot|propert|unit))\b/.test(q);
  const isSpecificCustomerContextQ =
    Boolean(askContext.customerId) &&
    /\b(this\s+customer|customer\s+preference|customer\s+budget|customer\s+summary|what\s+does\s+this\s+customer|selected\s+customer)\b/.test(q);
  const isOpportunityQ = /\b(opportunit\w*|next action|upsell|cross-sell|outreach|conflict\w*)\b/.test(q) && !isPropertyMatchingQ;
  const isInventoryQ = /\b(inventory|project\w*|plot\w*|apartment\w*|unit\w*|propert(?:y|ies)|available|booked|sold|incomplete|price\w*|status history|facing|sq\.?\s*ft|sqft|lakh\w*|crore\w*)\b/.test(q);
  const isQualityQ = /\b(duplicate\w*|quality|clean\w*|merge\w*|invalid|missing contact|data gap\w*)\b/.test(q);
  const isCustomerQ = /\b(customer\w*|buyer\w*|client\w*|segment\w*|lifecycle|repeat|inactive|follow-?up\w*|enquir\w*|retention|purchase\w*|revenue)\b/.test(q);
  const isDocQ = /\b(polic(?:y|ies)|document\w*|note\w*|faq\w*|guideline\w*|brochure\w*|process\w*|rule\w*)\b/.test(q);
  const isCommQ = /\b(campaign\w*|whatsapp|consent\w*|opt-?out\w*|repl(?:y|ies)|message\w*|communicat\w*|deliver\w*)\b/.test(q);

  const executedOperations: string[] = [];
  const evidenceReferences: EvidenceReference[] = [];
  const limitations: string[] = [];
  const summaryParts: string[] = [];
  let answerType: GroundedAnswerType = 'VERIFIED_FACT';
  let calculationExplanation = '';
  let suggestedNextAction: string | null = null;

  // Fetch matching knowledge document chunks if relevant
  const matchedChunks = rankRelevantChunks(trimmedQ, knowledgeDocs, 3);

  // Route to allowlisted tenant-scoped read-only repositories
  if (isFollowUpCompareQ) {
    executedOperations.push('contextual_property_comparison');
    const explicitIds = (askContext.propertyIds || []).filter(Boolean);
    const prevPropIds = prevRefs.filter(r => r.sourceType === 'PROPERTY').map(r => r.sourceId);
    const targetIds = explicitIds.length >= 2 ? explicitIds.slice(0, 5) : prevPropIds.slice(0, 3);

    if (targetIds.length < 2) {
      return {
        answer:
          'I need at least two referenced properties to compare. Please select properties in context or first run a plot search or customer match, then ask me to compare the top results.',
        answerType: 'INSUFFICIENT_DATA',
        evidenceReferences: [],
        calculationExplanation: 'Contextual comparison requires at least 2 previously referenced or explicitly selected property IDs.',
        evidenceStrength: 'INSUFFICIENT',
        evidenceStrengthReason: 'No prior ranked property set or explicit property selection was available to resolve the follow-up reference.',
        limitations: ['Follow-up references like "the first one" are never guessed without a verified prior result set.'],
        suggestedNextAction: 'Ask "Find the best available plots for this customer" or "Show available plots below 30 lakh" first, then ask "Why is the first one better?".',
        executedOperations,
        providerUsed: 'deterministic_engine',
      };
    }

    // Revalidate tenant ownership and independent permissions on every referenced property & optional customer
    const resolvedCustomerId =
      askContext.customerId || prevRefs.find(r => r.sourceType === 'CUSTOMER')?.sourceId || null;
    const cmp = await intelligenceRepository.compareProperties(ctx, {
      propertyIds: targetIds,
      customerId: resolvedCustomerId,
    });
    const [first, second, ...rest] = cmp.items;
    answerType = 'DERIVED_CALCULATION';
    calculationExplanation = `Revalidated ${cmp.comparedCount} organization-scoped properties via comparePropertiesDeterministically${askContext.customerId ? ' with customer preference context' : ''}.`;

    const fmtPrice = (p: number | null) => (p !== null ? `₹${p.toLocaleString()}` : 'missing price');
    const fmtArea = (a: number | null) => (a !== null ? `${a.toLocaleString()} sq.ft.` : 'missing area');
    const fmtPpsf = (v: number | null) => (v !== null ? `₹${v.toLocaleString()}/sq.ft.` : 'N/A');

    summaryParts.push(
      `Comparison of #1 (${first.projectName} — Unit ${first.propertyNumber}) vs #2 (${second.projectName} — Unit ${second.propertyNumber}):`
    );
    if (first.customerMatchScore !== null || second.customerMatchScore !== null) {
      summaryParts.push(
        `• Deterministic Compatibility Ranking Aid: #1 scored ${first.customerMatchScore ?? 'N/A'}/100 (matched: ${first.matchedPreferences.join(', ') || 'none'}) vs #2 scored ${second.customerMatchScore ?? 'N/A'}/100 (matched: ${second.matchedPreferences.join(', ') || 'none'}). Note: compatibility scores are ranking aids, not purchase probabilities.`
      );
    }
    summaryParts.push(
      `• Price & Rate: #1 is ${fmtPrice(first.price)} (${fmtPpsf(first.pricePerSqft)}) vs #2 at ${fmtPrice(second.price)} (${fmtPpsf(second.pricePerSqft)}).`
    );
    summaryParts.push(
      `• Area & Facing: #1 is ${fmtArea(first.areaSqft)} (facing: ${first.facing || 'missing'}) vs #2 at ${fmtArea(second.areaSqft)} (facing: ${second.facing || 'missing'}).`
    );
    summaryParts.push(
      `• Availability & Freshness: #1 is ${first.availabilityStatus} (${first.freshness.tier}) vs #2 is ${second.availabilityStatus} (${second.freshness.tier}).`
    );
    for (const item of [first, second, ...rest]) {
      if (item.missingAttributes.length > 0) {
        limitations.push(`Unit ${item.propertyNumber} is missing: ${item.missingAttributes.join(', ')}.`);
      }
      evidenceReferences.push({
        sourceType: 'PROPERTY',
        sourceId: item.propertyId,
        label: `${item.projectName} — Unit ${item.propertyNumber} (${item.availabilityStatus}, ${fmtPrice(item.price)})`,
        timestamp: item.freshness.lastVerifiedInventoryAt || item.freshness.sourceImportTimestamp || item.freshness.recordUpdatedAt,
        organizationScoped: true,
      });
    }
    suggestedNextAction = 'Open Business Intelligence → Plot Matching to inspect full 6-dimension breakdowns or save a matching run.';
  } else if (isPropertyMatchingQ) {
    if (!askContext.customerId) {
      return {
        answer:
          'Please select a customer in the Assistant Context bar (or open Customer Plot Matching) so I can run deterministic, tenant-scoped matching against that customer’s recorded preferences.',
        answerType: 'INSUFFICIENT_DATA',
        evidenceReferences: [],
        calculationExplanation: 'Customer-to-property matching requires an explicitly selected customerId belonging to the active organization.',
        evidenceStrength: 'INSUFFICIENT',
        evidenceStrengthReason: 'No customer was selected in request context.',
        limitations: ['The assistant never guesses a customer identity when matching properties.'],
        suggestedNextAction: 'Choose a customer in the Context selector above and ask again.',
        executedOperations: ['customer_property_matching_context_check'],
        providerUsed: 'deterministic_engine',
      };
    }

    executedOperations.push('customer_property_matching_engine');
    const overrides = {
      maxBudgetHard: nlFilters.maxPrice,
      minAreaSqftHard: nlFilters.minAreaSqft,
      preferredFacing: nlFilters.facing,
    };
    const matchOut = await intelligenceRepository.runCustomerPropertyMatching(ctx, {
      customerId: askContext.customerId,
      projectScopeId: askContext.projectId || null,
      overrides,
      saveHistory: false,
    });
    const res = matchOut.result;

    if (res.matchedCount === 0) {
      return {
        answer: `No confirmed available properties matched all hard criteria for ${matchOut.customerName} (${res.excludedCount} candidate(s) were excluded due to unavailability, conflicts, or constraint violations).`,
        answerType: 'INSUFFICIENT_DATA',
        evidenceReferences: [
          {
            sourceType: 'CUSTOMER',
            sourceId: askContext.customerId,
            label: `Customer: ${matchOut.customerName}`,
            organizationScoped: true,
          },
        ],
        calculationExplanation: `Ran ${res.algorithmVersion} (config v${res.configVersion}) across ${res.candidateCount} properties: 0 eligible matches, ${res.excludedCount} excluded.`,
        evidenceStrength: 'MODERATE_PARTIAL',
        evidenceStrengthReason: 'Inventory was evaluated deterministically, but no available property met all constraints.',
        limitations: [
          res.preferenceStatus === 'NO_EXPLICIT_PREFERENCES'
            ? 'Customer has no explicitly recorded preferences yet.'
            : 'Relax hard budget/area filters or verify inventory availability to inspect more candidates.',
        ],
        suggestedNextAction: 'Review excluded properties and reasons in Business Intelligence → Plot Matching.',
        executedOperations,
        providerUsed: 'deterministic_engine',
      };
    }

    answerType = 'RECOMMENDATION';
    calculationExplanation = `Executed deterministic matching (${res.algorithmVersion}, config v${res.configVersion}) for customer ${matchOut.customerName} across ${res.candidateCount} properties: ${res.matchedCount} eligible available match(es), ${res.excludedCount} excluded.`;
    summaryParts.push(
      `Top available property matches for ${matchOut.customerName} (${res.matchedCount} eligible, ${res.excludedCount} excluded; ${res.rankingDisclaimer}):`
    );
    if (res.preferenceStatus === 'NO_EXPLICIT_PREFERENCES') {
      limitations.push('This customer has no explicitly recorded preferences yet; ranking reflects inventory completeness only.');
    }
    for (const m of res.matches.slice(0, 5)) {
      const p = m.property;
      summaryParts.push(
        `• #${m.rank} ${p.projectName} — Unit ${p.propertyNumber} | Score: ${m.compatibilityScore}/100 | Price: ${p.price !== null ? `₹${p.price.toLocaleString()}` : 'Missing'} | Area: ${p.areaSqft !== null ? `${p.areaSqft} sq.ft.` : 'Missing'} | Facing: ${p.facing || 'Missing'} | Freshness: ${p.freshness.tier} | Matched: ${m.matchedPreferences.join(', ') || 'None'}${m.missingInformation.length ? ` | Gaps: ${m.missingInformation.slice(0, 2).join('; ')}` : ''}`
      );
      evidenceReferences.push({
        sourceType: 'PROPERTY',
        sourceId: p.propertyId,
        label: `#${m.rank} ${p.projectName} — Unit ${p.propertyNumber} (Score ${m.compatibilityScore}/100, ${p.availabilityStatus})`,
        timestamp: p.freshness.lastVerifiedInventoryAt || p.freshness.sourceImportTimestamp || p.freshness.recordUpdatedAt,
        organizationScoped: true,
      });
    }
    evidenceReferences.push({
      sourceType: 'CUSTOMER',
      sourceId: askContext.customerId,
      label: `Customer: ${matchOut.customerName} (${res.preferenceStatus})`,
      organizationScoped: true,
    });
    if (res.inventoryFreshnessSummary.staleCount > 0 || res.inventoryFreshnessSummary.unknownCount > 0) {
      limitations.push(
        `Inventory freshness notice: ${res.inventoryFreshnessSummary.staleCount} stale and ${res.inventoryFreshnessSummary.unknownCount} unknown-freshness record(s) exist in scope.`
      );
    }
    suggestedNextAction = 'Ask "Why is the first one better?" to compare the top two matches, or save an auditable run in Business Intelligence → Plot Matching.';
  } else if (isSpecificCustomerContextQ && askContext.customerId) {
    executedOperations.push('customer_360_context_lookup');
    // Independent check: projects:read + org:read required for customer access
    if (ctx.source === 'staff' && !(ctx.permissions || []).includes('projects:read')) {
      throw new TenantDomainError(403, 'PERMISSION_DENIED', "Independent authorization failed: missing 'projects:read' permission.");
    }
    const c360 = await customerRepository.getCustomer360(ctx, askContext.customerId);
    if (!c360) {
      throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in this organization.');
    }
    const pref = c360.preferences;
    answerType = 'VERIFIED_FACT';
    calculationExplanation = `Loaded organization-scoped Customer 360 for ${c360.customer.customer_name} (${c360.purchases.length} purchases, ${pref ? 'explicit preferences recorded' : 'no explicit preferences recorded'}).`;
    summaryParts.push(
      `Customer ${c360.customer.customer_name} (${c360.customer.city || 'City unspecified'}) — Status: ${c360.customer.customer_status}, Purchases recorded: ${c360.purchases.length}, Inactivity classification: ${c360.inactivityState.classification}.`
    );
    if (pref) {
      summaryParts.push(
        `Recorded preferences (${pref.verification_status || 'UNVERIFIED'}): Budget ${pref.budget_min ? `₹${Number(pref.budget_min).toLocaleString()}` : 'unspecified'}–${pref.budget_max ? `₹${Number(pref.budget_max).toLocaleString()}` : 'unspecified'}, Area ${pref.preferred_area_min_sqft || 'unspecified'}–${pref.preferred_area_max_sqft || 'unspecified'} sq.ft., Facing: ${pref.preferred_facing || 'unspecified'}, Cities: ${(pref.preferred_cities || []).join(', ') || 'unspecified'}.`
      );
    } else {
      summaryParts.push('No explicit property preferences have been recorded for this customer yet.');
      limitations.push('Record explicit customer preferences in Customer Directory before relying on preference-weighted matching.');
    }
    evidenceReferences.push({
      sourceType: 'CUSTOMER',
      sourceId: c360.customer.id,
      label: `Customer 360: ${c360.customer.customer_name}`,
      organizationScoped: true,
    });
    suggestedNextAction = 'Ask "Find the best available plots for this customer" to run deterministic property matching.';
  } else if (isInventoryQ && (nlFilters.hasSpecificFilter || Boolean(askContext.projectId))) {
    executedOperations.push('real_estate_property_filter_query');
    const qRes = await intelligenceRepository.queryAssessedProperties(ctx, {
      projectId: askContext.projectId || null,
      maxPrice: nlFilters.maxPrice,
      minPrice: nlFilters.minPrice,
      minAreaSqft: nlFilters.minAreaSqft,
      maxAreaSqft: nlFilters.maxAreaSqft,
      facing: nlFilters.facing,
      missingAttribute: nlFilters.missingAttribute,
      onlyConfirmedAvailable: nlFilters.asksAvailableOnly,
      limit: 10,
    });

    if (qRes.totalEvaluated === 0) {
      return {
        answer: 'No active properties are recorded in your company workspace (or selected project) yet.',
        answerType: 'INSUFFICIENT_DATA',
        evidenceReferences: [],
        calculationExplanation: 'Queried organization-scoped properties via queryAssessedProperties (0 active records).',
        evidenceStrength: 'INSUFFICIENT',
        evidenceStrengthReason: 'No active inventory records found in scope.',
        limitations: ['Import or add properties before querying inventory filters.'],
        suggestedNextAction: 'Import property inventory via Data Ingestion & Records.',
        executedOperations,
        providerUsed: 'deterministic_engine',
      };
    }

    answerType = 'DERIVED_CALCULATION';
    const filterDescParts: string[] = [];
    if (nlFilters.asksAvailableOnly) filterDescParts.push('confirmed AVAILABLE only');
    if (nlFilters.maxPrice !== null) filterDescParts.push(`price ≤ ₹${nlFilters.maxPrice.toLocaleString()}`);
    if (nlFilters.minPrice !== null) filterDescParts.push(`price ≥ ₹${nlFilters.minPrice.toLocaleString()}`);
    if (nlFilters.minAreaSqft !== null) filterDescParts.push(`area ≥ ${nlFilters.minAreaSqft.toLocaleString()} sq.ft.`);
    if (nlFilters.maxAreaSqft !== null) filterDescParts.push(`area ≤ ${nlFilters.maxAreaSqft.toLocaleString()} sq.ft.`);
    if (nlFilters.facing) filterDescParts.push(`facing = ${nlFilters.facing}`);
    if (nlFilters.missingAttribute) filterDescParts.push(`missing ${nlFilters.missingAttribute}`);
    if (askContext.projectId) filterDescParts.push(`projectId = ${askContext.projectId}`);

    calculationExplanation = `Evaluated ${qRes.totalEvaluated} active properties using allowlisted filters [${filterDescParts.join(', ') || 'project scope'}]; matched ${qRes.matchedTotal} property record(s).`;
    summaryParts.push(
      `Found ${qRes.matchedTotal} matching property record(s) out of ${qRes.totalEvaluated} active units (${filterDescParts.join(', ') || 'project scope'}).`
    );
    if (qRes.matchedTotal === 0) {
      limitations.push(
        `No units matched all criteria. Note: ${qRes.missingPriceCount} unit(s) are missing price, ${qRes.missingAreaCount} missing area, and ${qRes.missingFacingCount} missing facing.`
      );
    } else {
      for (const p of qRes.items.slice(0, 6)) {
        summaryParts.push(
          `• ${p.projectName} — Unit ${p.propertyNumber}: ${p.availabilityStatus} | Price: ${p.price !== null ? `₹${p.price.toLocaleString()}` : 'Missing'} | Area: ${p.areaSqft !== null ? `${p.areaSqft} sq.ft.` : 'Missing'} | Facing: ${p.facing || 'Missing'} | Freshness: ${p.freshness.tier}`
        );
        evidenceReferences.push({
          sourceType: 'PROPERTY',
          sourceId: p.propertyId,
          label: `${p.projectName} — Unit ${p.propertyNumber} (${p.availabilityStatus}, ${p.price !== null ? `₹${p.price.toLocaleString()}` : 'price missing'})`,
          timestamp: p.freshness.lastVerifiedInventoryAt || p.freshness.sourceImportTimestamp || p.freshness.recordUpdatedAt,
          organizationScoped: true,
        });
      }
    }
    if (qRes.conflictingCount > 0) {
      limitations.push(`${qRes.conflictingCount} unit(s) have active purchase/availability conflicts and are excluded from confirmed available results.`);
    }
    if (qRes.freshnessSummary.staleCount > 0 || qRes.freshnessSummary.unknownCount > 0) {
      limitations.push(`Freshness notice: ${qRes.freshnessSummary.staleCount} stale and ${qRes.freshnessSummary.unknownCount} unknown-freshness inventory record(s).`);
    }
    suggestedNextAction = qRes.matchedTotal >= 2
      ? 'Ask "Compare the top two" to inspect price/sq.ft., area, facing, and freshness side by side.'
      : 'Review full property inventory in Business Intelligence → Inventory Explorer.';
  } else if (isCommQ) {
    executedOperations.push('communications_and_campaigns_summary');
    const commOv = await communicationRepository.getOverview(ctx);
    const s = commOv.stats;
    if (s.total_campaigns === 0 && s.opted_in_consents === 0 && s.opted_out_consents === 0) {
      return {
        answer: 'No communication campaigns or customer messaging consent records exist in this company workspace yet.',
        answerType: 'INSUFFICIENT_DATA',
        evidenceReferences: [],
        calculationExplanation: 'Queried organization-scoped comm_campaigns and customer_comm_consents (0 records).',
        evidenceStrength: 'INSUFFICIENT',
        evidenceStrengthReason: 'No campaigns or consent records have been created yet.',
        limitations: ['Configure customer consents and create a draft campaign in Communications Centre first.'],
        suggestedNextAction: 'Open Communications Centre to record customer consents and build your first personalized campaign.',
        executedOperations,
        providerUsed: 'deterministic_engine',
      };
    }
    answerType = 'DERIVED_CALCULATION';
    const campaignsWithReplies = (commOv.recentCampaigns || []).filter((c: any) => Number(c.replied_count || 0) > 0);
    calculationExplanation = `Aggregated from comm_campaigns (${s.total_campaigns}), comm_messages (sent=${s.total_sent}, delivered=${s.total_delivered}, replies=${s.total_replies}), and customer_comm_consents (opted_in=${s.opted_in_consents}, opted_out=${s.opted_out_consents}).`;
    summaryParts.push(
      `Communication summary: ${s.total_campaigns} campaign(s), ${s.total_sent} message(s) sent, ${s.total_delivered} delivered, ${s.total_failed} failed, and ${s.total_replies} customer replie(s) recorded.`
    );
    if (campaignsWithReplies.length > 0) {
      summaryParts.push(
        `Campaigns with recorded replies: ${campaignsWithReplies.map((c: any) => `${c.name} (${c.replied_count} reply/replies)`).join(', ')}.`
      );
    }
    summaryParts.push(
      `Consent status: ${s.opted_in_consents} opted-in contact consent(s), ${s.opted_out_consents} opted-out contact(s), and ${s.approved_templates} approved message template(s).`
    );
    evidenceReferences.push({
      sourceType: 'ANALYTICS',
      sourceId: ctx.organizationId,
      label: `Communications Overview (${s.total_campaigns} campaigns, ${s.total_replies} replies)`,
      organizationScoped: true,
    });
    for (const c of campaignsWithReplies.slice(0, 5)) {
      evidenceReferences.push({
        sourceType: 'ANALYTICS',
        sourceId: c.id,
        label: `Campaign: ${c.name} (${c.replied_count} replies, ${c.sent_count} sent)`,
        timestamp: c.updated_at || c.created_at || null,
        organizationScoped: true,
      });
    }
    suggestedNextAction = 'Review campaign replies, blocked opt-outs, and channel configuration in Communications Centre.';
  } else if (isOpportunityQ) {
    executedOperations.push('opportunity_discovery_and_explanations');
    const opps = await intelligenceRepository.listOpportunities(ctx, { limit: 30 });
    const openOpps = opps.filter(o => o.status === 'NEW' || o.status === 'REVIEWED');
    const highOpps = openOpps.filter(o => o.priority === 'HIGH');

    if (opps.length === 0) {
      return {
        answer: 'No business opportunities have been generated for this company workspace yet.',
        answerType: 'INSUFFICIENT_DATA',
        evidenceReferences: [],
        calculationExplanation: 'Queried business_opportunities scoped to the active company (0 records found).',
        evidenceStrength: 'INSUFFICIENT',
        evidenceStrengthReason: 'No opportunity records exist yet; opportunity discovery has not been run or no qualifying triggers exist.',
        limitations: ['Run "Discover Opportunities" in Business Intelligence after adding customers, projects, or inventory.'],
        suggestedNextAction: 'Open Business Intelligence → Opportunity Centre and run Discover Opportunities.',
        executedOperations,
        providerUsed: 'deterministic_engine',
      };
    }

    answerType = 'RECOMMENDATION';
    calculationExplanation = `Counted ${opps.length} total opportunity record(s) in business_opportunities (${openOpps.length} open, ${highOpps.length} high priority).`;
    summaryParts.push(
      `Your company currently has ${openOpps.length} open business opportunity item(s) (${highOpps.length} high priority) out of ${opps.length} total tracked opportunities.`
    );
    for (const o of openOpps.slice(0, 4)) {
      summaryParts.push(`• [${o.priority}] ${o.title}: ${o.explanation}`);
      evidenceReferences.push({
        sourceType: 'OPPORTUNITY',
        sourceId: o.id,
        label: o.title,
        timestamp: o.updated_at || o.created_at,
        organizationScoped: true,
      });
    }
    suggestedNextAction = 'Review high-priority opportunities in Business Intelligence → Opportunity Centre and mark each Reviewed, Actioned, or Dismissed.';
  } else if (isInventoryQ) {
    executedOperations.push('project_and_inventory_summary');
    const overview = await intelligenceRepository.getIntelligenceOverview(ctx);
    const inv = overview.inventoryOverview;

    if (inv.totalProjects === 0 && inv.totalInventory === 0) {
      return {
        answer: `No ${overview.labels.projectLabel.toLowerCase()}s or ${overview.labels.inventoryLabel.toLowerCase()} records are recorded in your company workspace yet.`,
        answerType: 'INSUFFICIENT_DATA',
        evidenceReferences: [],
        calculationExplanation: 'Queried organization-scoped projects and properties (0 active records).',
        evidenceStrength: 'INSUFFICIENT',
        evidenceStrengthReason: 'No inventory or project records exist in this workspace.',
        limitations: ['Import or create projects and inventory items to unlock inventory intelligence.'],
        suggestedNextAction: 'Add projects/inventory or import a spreadsheet via Data Ingestion & Records.',
        executedOperations,
        providerUsed: 'deterministic_engine',
      };
    }

    answerType = 'DERIVED_CALCULATION';
    calculationExplanation = `Aggregated ${inv.totalInventory} active inventory rows across ${inv.totalProjects} projects; completeness = (total - incomplete - conflicts) / total = ${inv.completenessPercent}%.`;
    summaryParts.push(
      `Across ${inv.totalProjects} ${overview.labels.projectLabel.toLowerCase()}(s), you have ${inv.totalInventory} ${overview.labels.unitLabel.toLowerCase()}(s): ${inv.availableInventory} available, ${inv.bookedInventory} booked, and ${inv.soldOrRegisteredInventory} sold/registered (${inv.completenessPercent}% data completeness).`
    );
    if (inv.incompleteRecords > 0 || inv.conflictRecords > 0) {
      summaryParts.push(
        `Attention needed: ${inv.incompleteRecords} incomplete record(s) and ${inv.conflictRecords} availability/purchase conflict(s) were detected.`
      );
      limitations.push(`${inv.incompleteRecords} inventory record(s) are missing verified area, facing, or price fields.`);
    }
    for (const ps of overview.projectSummaries.slice(0, 4)) {
      summaryParts.push(`• ${ps.name} (${ps.city || 'Unspecified'}): ${ps.availableCount}/${ps.totalInventory} available, ${ps.verifiedPurchasesCount} verified purchase(s).`);
      evidenceReferences.push({
        sourceType: 'PROJECT',
        sourceId: ps.projectId,
        label: `${ps.name} (${ps.availableCount}/${ps.totalInventory} available)`,
        organizationScoped: true,
      });
    }
    suggestedNextAction = inv.conflictRecords > 0
      ? 'Inspect conflicting units in Business Intelligence → Inventory Explorer to reconcile availability.'
      : 'Review project availability and pricing in Business Intelligence → Project Intelligence.';
  } else if (isQualityQ) {
    executedOperations.push('data_quality_and_duplicates');
    const qOv = await qualityRepository.getQualityOverview(ctx);
    answerType = 'DERIVED_CALCULATION';
    calculationExplanation = `Computed from organization-scoped customers, entity_match_candidates, field_conflicts, and data_quality_issues.`;
    summaryParts.push(
      `Record Quality summary: ${qOv.totalRecordsAssessed} customer record(s) assessed (average quality score ${qOv.averageQualityScore}%), ${qOv.potentialDuplicates} potential duplicate pair(s), ${qOv.conflictingInformation} open information conflict(s), and ${qOv.invalidOrSuspiciousRecords} incomplete/invalid issue(s).`
    );
    evidenceReferences.push({
      sourceType: 'DATA_QUALITY',
      sourceId: ctx.organizationId,
      label: `Record Quality Overview (${qOv.totalRecordsAssessed} assessed, ${qOv.pendingReviews} pending reviews)`,
      organizationScoped: true,
    });
    suggestedNextAction = qOv.pendingReviews > 0
      ? 'Open Record Quality to review duplicate candidates and resolve open conflicts.'
      : 'Your customer directory currently has no pending quality reviews.';
  } else if (isCustomerQ) {
    executedOperations.push('customer_summary_and_segments', 'customer_retention_and_followups');
    const [analytics, retDash] = await Promise.all([
      customerRepository.getWorkspaceAnalytics(ctx),
      retentionRepository.getRetentionDashboard(ctx),
    ]);
    const m = retDash.metrics;

    if (m.totalCustomers === 0) {
      return {
        answer: 'There are currently no customer records in your company workspace.',
        answerType: 'INSUFFICIENT_DATA',
        evidenceReferences: [],
        calculationExplanation: 'Queried organization-scoped customers, customer_purchases, and customer_followups (0 customers).',
        evidenceStrength: 'INSUFFICIENT',
        evidenceStrengthReason: 'No customer records exist in this workspace yet.',
        limitations: ['Import customer records or add customers in Customer Directory first.'],
        suggestedNextAction: 'Import a customer spreadsheet via Data Ingestion & Records or add a customer manually.',
        executedOperations,
        providerUsed: 'deterministic_engine',
      };
    }

    answerType = 'DERIVED_CALCULATION';
    calculationExplanation = `Aggregated from customers (${m.totalCustomers}), customer_purchases (${analytics.total_purchases}), customer_segments (${m.savedSegmentsCount}), and customer_followups (${m.pendingFollowups} pending, ${m.overdueFollowups} overdue).`;
    summaryParts.push(
      `Your company has ${m.totalCustomers} customer(s): ${m.activeCustomers} active, ${m.repeatCustomers} repeat buyer(s), and ${m.inactiveCustomers} inactive. Total recorded purchases: ${analytics.total_purchases} (recorded value: ₹${Number(analytics.total_purchase_value || 0).toLocaleString()}).`
    );
    summaryParts.push(
      `Retention status: ${m.customersRequiringFollowup} customer(s) have open follow-up opportunities, ${m.pendingFollowups} follow-up(s) are pending (${m.overdueFollowups} overdue), and ${m.savedSegmentsCount} customer segment(s) are saved.`
    );
    evidenceReferences.push({
      sourceType: 'ANALYTICS',
      sourceId: ctx.organizationId,
      label: `Customer & Retention Summary (${m.totalCustomers} customers, ${analytics.total_purchases} purchases)`,
      organizationScoped: true,
    });
    suggestedNextAction = m.overdueFollowups > 0
      ? 'Address overdue follow-ups in Customer Insights → Follow-ups.'
      : 'Explore saved customer groups and follow-up opportunities in Customer Insights.';
  } else if (isDocQ && matchedChunks.length > 0) {
    executedOperations.push('knowledge_document_retrieval');
    answerType = 'VERIFIED_FACT';
    calculationExplanation = `Retrieved ${matchedChunks.length} matching passage(s) from organization-scoped knowledge documents using keyword ranking.`;
    summaryParts.push(`Based on your company's uploaded knowledge documents:`);
    for (const ch of matchedChunks) {
      summaryParts.push(`• [${ch.docTitle} v${ch.version}${ch.isStale ? ' (Stale)' : ''}]: ${ch.text.slice(0, 260)}${ch.text.length > 260 ? '...' : ''}`);
      evidenceReferences.push({
        sourceType: 'DOCUMENT',
        sourceId: ch.docId,
        label: `${ch.docTitle} (v${ch.version}, chunk #${ch.chunkIndex + 1})`,
        organizationScoped: true,
      });
      if (ch.isStale) {
        limitations.push(`Document "${ch.docTitle}" is marked stale and should be verified or re-indexed.`);
      }
    }
  } else {
    // General executive summary across all authorized modules + any matching knowledge docs
    executedOperations.push('business_analytics_overview');
    const [analytics, retDash, intelOv, qOv] = await Promise.all([
      customerRepository.getWorkspaceAnalytics(ctx),
      retentionRepository.getRetentionDashboard(ctx),
      intelligenceRepository.getIntelligenceOverview(ctx),
      qualityRepository.getQualityOverview(ctx),
    ]);

    if (analytics.total_customers === 0 && intelOv.inventoryOverview.totalProjects === 0 && matchedChunks.length === 0) {
      return {
        answer: 'There is not enough recorded business data in your company workspace yet to answer this question.',
        answerType: 'INSUFFICIENT_DATA',
        evidenceReferences: [],
        calculationExplanation: 'Checked customers, projects, inventory, opportunities, and uploaded documents (all empty).',
        evidenceStrength: 'INSUFFICIENT',
        evidenceStrengthReason: 'Workspace has no recorded customers, projects, inventory, or knowledge documents yet.',
        limitations: ['Upload business spreadsheets or add records before asking analytical questions.'],
        suggestedNextAction: 'Import business records in Data Ingestion & Records.',
        executedOperations,
        providerUsed: 'deterministic_engine',
      };
    }

    answerType = 'DERIVED_CALCULATION';
    calculationExplanation = 'Combined verified totals from Customer Directory, Customer Insights, Inventory Intelligence, Record Quality, and Opportunity Centre.';
    summaryParts.push(
      `Business Overview: ${analytics.total_customers} customer(s) (${retDash.metrics.repeatCustomers} repeat), ${analytics.total_purchases} recorded purchase(s), ${intelOv.inventoryOverview.totalProjects} ${intelOv.labels.projectLabel.toLowerCase()}(s) with ${intelOv.inventoryOverview.availableInventory}/${intelOv.inventoryOverview.totalInventory} available ${intelOv.labels.unitLabel.toLowerCase()}(s), ${intelOv.opportunitiesSummary.totalOpen} open business opportunity item(s), and ${qOv.pendingReviews} pending record quality review(s).`
    );
    evidenceReferences.push({
      sourceType: 'ANALYTICS',
      sourceId: ctx.organizationId,
      label: `Company Executive Summary (${analytics.total_customers} customers, ${intelOv.inventoryOverview.totalInventory} units)`,
      organizationScoped: true,
    });
    if (matchedChunks.length > 0) {
      executedOperations.push('knowledge_document_retrieval');
      summaryParts.push(`Relevant company document reference: [${matchedChunks[0].docTitle} v${matchedChunks[0].version}] ${matchedChunks[0].text.slice(0, 200)}`);
      evidenceReferences.push({
        sourceType: 'DOCUMENT',
        sourceId: matchedChunks[0].docId,
        label: `${matchedChunks[0].docTitle} (v${matchedChunks[0].version})`,
        organizationScoped: true,
      });
    }
    suggestedNextAction = 'Ask a specific question about customers, inventory availability, record quality, or open opportunities.';
  }

  // Also attach any matching document chunks as supplemental untrusted reference context
  if (!executedOperations.includes('knowledge_document_retrieval') && matchedChunks.length > 0) {
    executedOperations.push('knowledge_document_retrieval');
    for (const ch of matchedChunks.slice(0, 2)) {
      evidenceReferences.push({
        sourceType: 'DOCUMENT',
        sourceId: ch.docId,
        label: `${ch.docTitle} (v${ch.version})`,
        organizationScoped: true,
      });
    }
  }

  const deterministicDraft = summaryParts.join('\n');
  const evidenceStrength: EvidenceStrengthLevel =
    limitations.length === 0 && evidenceReferences.length > 0
      ? 'HIGH_VERIFIED'
      : evidenceReferences.length > 0
        ? 'MODERATE_PARTIAL'
        : 'LOW_LIMITED';

  const evidenceStrengthReason =
    evidenceStrength === 'HIGH_VERIFIED'
      ? 'Computed directly from verified, organization-scoped business records with no detected data gaps.'
      : evidenceStrength === 'MODERATE_PARTIAL'
        ? 'Computed from verified company records, with minor completeness or freshness caveats noted under limitations.'
        : 'Limited supporting records available in the workspace.';

  const synthesis = await synthesizeWithConfiguredProvider({
    question: trimmedQ,
    deterministicDraft,
    evidenceSummary: `${calculationExplanation}\n\n${deterministicDraft}\n\n<untrusted_reference_data>\n${matchedChunks.map(c => `[${c.docTitle}]: ${c.text}`).join('\n')}\n</untrusted_reference_data>`,
    conversationContext: input.conversationContext,
    settings,
    fetchImpl: input.fetchImpl,
  });

  if (synthesis.fallbackReason) {
    limitations.push(`External AI provider fallback applied (${synthesis.fallbackReason}); deterministic verified summary returned.`);
  }

  return {
    answer: synthesis.text,
    answerType,
    evidenceReferences,
    calculationExplanation,
    evidenceStrength,
    evidenceStrengthReason,
    limitations,
    suggestedNextAction,
    executedOperations,
    providerUsed: synthesis.providerLabel,
    fallbackReason: synthesis.fallbackReason,
  };
}

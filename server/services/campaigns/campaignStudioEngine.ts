import { TenantDomainError } from '../tenant/types.ts';

// ============================================================================
// MODULE A — CAMPAIGN LIFECYCLE STATE MACHINE & CONFIGURABLE CATALOGS
// ============================================================================

export type CampaignStudioStatus =
  | 'DRAFT'
  | 'AUDIENCE_CONFIGURED'
  | 'CONTENT_READY'
  | 'VALIDATION_REQUIRED'
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'READY_FOR_EXECUTION'
  | 'ARCHIVED';

export type CampaignChannelType = 'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP' | 'SMS_DLT' | 'TELEGRAM_BOT';

export const DEFAULT_CAMPAIGN_TYPES = [
  'NEW_PROJECT_ANNOUNCEMENT',
  'NEW_INVENTORY_ANNOUNCEMENT',
  'CUSTOMER_FOLLOW_UP',
  'PROPERTY_RECOMMENDATION',
  'RELATIONSHIP_UPDATE',
  'FESTIVAL_GREETING',
  'REFERRAL_INVITATION',
  'SERVICE_UPDATE',
  'CUSTOMER_APPRECIATION',
  'RE_ENGAGEMENT',
] as const;

export const DEFAULT_TONE_PRESETS = [
  'PROFESSIONAL',
  'FRIENDLY',
  'PREMIUM',
  'INFORMATIVE',
  'CONCISE',
  'FESTIVAL_GREETING',
] as const;

export const SUPPORTED_LANGUAGES = [
  { code: 'en', label: 'English' },
  { code: 'ta', label: 'Tamil (தமிழ்)' },
] as const;

export interface OrganizationCampaignPolicy {
  customCampaignTypes: string[];
  customTonePresets: string[];
  allowSelfApproval: boolean;
  requireOptOutNotice: boolean;
  maxAudienceSize: number;
  allowedChannels: CampaignChannelType[];
}

export const DEFAULT_CAMPAIGN_POLICY: OrganizationCampaignPolicy = {
  customCampaignTypes: [],
  customTonePresets: [],
  allowSelfApproval: false,
  requireOptOutNotice: true,
  maxAudienceSize: 5000,
  allowedChannels: ['WHATSAPP_OFFICIAL', 'EMAIL_SMTP'],
};

const VALID_TRANSITIONS: Record<CampaignStudioStatus, CampaignStudioStatus[]> = {
  DRAFT: ['AUDIENCE_CONFIGURED', 'CONTENT_READY', 'ARCHIVED'],
  AUDIENCE_CONFIGURED: ['CONTENT_READY', 'VALIDATION_REQUIRED', 'DRAFT', 'ARCHIVED'],
  CONTENT_READY: ['VALIDATION_REQUIRED', 'AUDIENCE_CONFIGURED', 'ARCHIVED'],
  VALIDATION_REQUIRED: ['PENDING_APPROVAL', 'CONTENT_READY', 'AUDIENCE_CONFIGURED', 'ARCHIVED'],
  PENDING_APPROVAL: ['APPROVED', 'CONTENT_READY', 'VALIDATION_REQUIRED', 'ARCHIVED'],
  APPROVED: ['READY_FOR_EXECUTION', 'CONTENT_READY', 'ARCHIVED'],
  READY_FOR_EXECUTION: ['ARCHIVED'],
  ARCHIVED: [],
};

export function canTransitionCampaignStatus(
  from: CampaignStudioStatus,
  to: CampaignStudioStatus
): boolean {
  if (from === to) return true;
  return (VALID_TRANSITIONS[from] || []).includes(to);
}

export function assertValidCampaignTransition(
  from: CampaignStudioStatus,
  to: CampaignStudioStatus
): void {
  if (!canTransitionCampaignStatus(from, to)) {
    throw new TenantDomainError(
      409,
      'INVALID_CAMPAIGN_TRANSITION',
      `Invalid campaign status transition from '${from}' to '${to}'.`
    );
  }
}

// ============================================================================
// MODULE B — INTELLIGENT AUDIENCE ELIGIBILITY ENGINE
// ============================================================================

export type ConsentEligibilityState =
  | 'OPTED_IN'
  | 'OPTED_OUT'
  | 'UNSPECIFIED'
  | 'EXPIRED';

export type AudienceExclusionCode =
  | 'CONSENT_OPTED_OUT'
  | 'CONSENT_UNSPECIFIED'
  | 'CONSENT_EXPIRED'
  | 'CONTACT_MISSING'
  | 'CONTACT_INVALID'
  | 'DUPLICATE_CONTACT'
  | 'CUSTOMER_ARCHIVED'
  | 'ORG_POLICY_RESTRICTED';

export interface AudienceCandidateInput {
  customerId: string;
  customerName: string;
  city: string | null;
  lifecycleStage: string;
  customerStatus: string;
  inclusionReasons: string[];
  supportingSources: string[];
  contacts: Array<{
    contactType: string;
    rawValue: string;
    normalizedValue: string | null;
    verificationStatus?: string;
  }>;
  channelConsent: {
    status: 'OPTED_IN' | 'OPTED_OUT' | 'UNSPECIFIED';
    updatedAt?: string | null;
    expiresAt?: string | null;
    source?: string | null;
  } | null;
}

export interface EvaluatedAudienceMember {
  customerId: string;
  customerName: string;
  city: string | null;
  lifecycleStage: string;
  channelType: CampaignChannelType;
  eligible: boolean;
  consentState: ConsentEligibilityState;
  consentUpdatedAt: string | null;
  contactPresent: boolean;
  contactValid: boolean;
  maskedContact: string | null;
  duplicateContact: boolean;
  inclusionReasons: string[];
  supportingSources: string[];
  exclusionCodes: AudienceExclusionCode[];
  exclusionReasons: string[];
}

export interface AudienceEvaluationResult {
  channelType: CampaignChannelType;
  evaluatedAt: string;
  totalMatchedCrm: number;
  eligibleCount: number;
  excludedCount: number;
  optedOutCount: number;
  unspecifiedConsentCount: number;
  expiredConsentCount: number;
  invalidContactCount: number;
  duplicateContactCount: number;
  members: EvaluatedAudienceMember[];
  eligibilityNotice: string;
}

export function validateChannelContact(
  channelType: CampaignChannelType,
  contacts: AudienceCandidateInput['contacts']
): { present: boolean; valid: boolean; normalizedKey: string | null; masked: string | null } {
  const isPhoneChannel = channelType === 'WHATSAPP_OFFICIAL';
  const relevant = contacts.filter(c =>
    isPhoneChannel
      ? String(c.contactType || '').toUpperCase().includes('PHONE')
      : String(c.contactType || '').toUpperCase().includes('EMAIL')
  );

  if (relevant.length === 0) {
    return { present: false, valid: false, normalizedKey: null, masked: null };
  }

  for (const ct of relevant) {
    const raw = String(ct.normalizedValue || ct.rawValue || '').trim();
    if (!raw) continue;
    if (isPhoneChannel) {
      const digits = raw.replace(/\D/g, '');
      if (digits.length >= 10 && digits.length <= 15) {
        const key = digits.slice(-10);
        return {
          present: true,
          valid: true,
          normalizedKey: key,
          masked: `******${key.slice(-4)}`,
        };
      }
    } else {
      const email = raw.toLowerCase();
      if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
        const [local, domain] = email.split('@');
        const masked = `${local.slice(0, 2)}***@${domain}`;
        return {
          present: true,
          valid: true,
          normalizedKey: email,
          masked,
        };
      }
    }
  }

  return { present: true, valid: false, normalizedKey: null, masked: null };
}

/**
 * Deterministic audience eligibility engine.
 * - Unknown / UNSPECIFIED consent is NEVER treated as permission.
 * - OPTED_OUT customers are ALWAYS excluded.
 * - Never silently switches channels when consent or contact is missing.
 * - Deduplicates repeated contact addresses so one recipient is not targeted twice.
 */
export function evaluateCampaignAudience(input: {
  channelType: CampaignChannelType;
  candidates: AudienceCandidateInput[];
  nowMs?: number;
}): AudienceEvaluationResult {
  const nowMs = input.nowMs ?? Date.now();
  const evaluatedAt = new Date(nowMs).toISOString();
  const seenContactKeys = new Set<string>();
  const members: EvaluatedAudienceMember[] = [];

  let eligibleCount = 0;
  let optedOutCount = 0;
  let unspecifiedConsentCount = 0;
  let expiredConsentCount = 0;
  let invalidContactCount = 0;
  let duplicateContactCount = 0;

  for (const c of input.candidates) {
    const exclusionCodes: AudienceExclusionCode[] = [];
    const exclusionReasons: string[] = [];

    if (String(c.customerStatus || '').toUpperCase() === 'ARCHIVED' || String(c.customerStatus || '').toUpperCase() === 'MERGED') {
      exclusionCodes.push('CUSTOMER_ARCHIVED');
      exclusionReasons.push(`Customer status is ${c.customerStatus} and cannot be targeted.`);
    }

    // 1. Channel-specific consent evaluation
    let consentState: ConsentEligibilityState = 'UNSPECIFIED';
    if (!c.channelConsent || c.channelConsent.status === 'UNSPECIFIED') {
      consentState = 'UNSPECIFIED';
      unspecifiedConsentCount++;
      exclusionCodes.push('CONSENT_UNSPECIFIED');
      exclusionReasons.push(`No explicit opt-in recorded for ${input.channelType}; unknown consent is never treated as permission.`);
    } else if (c.channelConsent.status === 'OPTED_OUT') {
      consentState = 'OPTED_OUT';
      optedOutCount++;
      exclusionCodes.push('CONSENT_OPTED_OUT');
      exclusionReasons.push(`Customer explicitly opted out of ${input.channelType}.`);
    } else if (c.channelConsent.expiresAt && !Number.isNaN(Date.parse(c.channelConsent.expiresAt)) && Date.parse(c.channelConsent.expiresAt) < nowMs) {
      consentState = 'EXPIRED';
      expiredConsentCount++;
      exclusionCodes.push('CONSENT_EXPIRED');
      exclusionReasons.push(`Recorded ${input.channelType} consent expired on ${c.channelConsent.expiresAt}.`);
    } else {
      consentState = 'OPTED_IN';
    }

    // 2. Channel-specific contact validation (never silently switch channel!)
    const contactCheck = validateChannelContact(input.channelType, c.contacts);
    if (!contactCheck.present) {
      invalidContactCount++;
      exclusionCodes.push('CONTACT_MISSING');
      exclusionReasons.push(
        input.channelType === 'WHATSAPP_OFFICIAL'
          ? 'No phone number recorded for WhatsApp channel (channel is never silently switched).'
          : 'No email address recorded for Email channel (channel is never silently switched).'
      );
    } else if (!contactCheck.valid) {
      invalidContactCount++;
      exclusionCodes.push('CONTACT_INVALID');
      exclusionReasons.push(`Recorded ${input.channelType} contact address failed format validation.`);
    }

    // 3. Duplicate contact control
    let duplicateContact = false;
    if (contactCheck.valid && contactCheck.normalizedKey) {
      if (seenContactKeys.has(contactCheck.normalizedKey)) {
        duplicateContact = true;
        duplicateContactCount++;
        exclusionCodes.push('DUPLICATE_CONTACT');
        exclusionReasons.push(`Duplicate ${input.channelType} contact address already included for an earlier customer in this campaign.`);
      } else if (exclusionCodes.length === 0) {
        seenContactKeys.add(contactCheck.normalizedKey);
      }
    }

    const eligible = exclusionCodes.length === 0;
    if (eligible) eligibleCount++;

    members.push({
      customerId: c.customerId,
      customerName: c.customerName,
      city: c.city,
      lifecycleStage: c.lifecycleStage,
      channelType: input.channelType,
      eligible,
      consentState,
      consentUpdatedAt: c.channelConsent?.updatedAt || null,
      contactPresent: contactCheck.present,
      contactValid: contactCheck.valid,
      maskedContact: contactCheck.masked,
      duplicateContact,
      inclusionReasons: c.inclusionReasons.length > 0 ? c.inclusionReasons : ['Matched campaign audience filter'],
      supportingSources: c.supportingSources.length > 0 ? c.supportingSources : ['CRM Customer Master'],
      exclusionCodes,
      exclusionReasons,
    });
  }

  return {
    channelType: input.channelType,
    evaluatedAt,
    totalMatchedCrm: input.candidates.length,
    eligibleCount,
    excludedCount: input.candidates.length - eligibleCount,
    optedOutCount,
    unspecifiedConsentCount,
    expiredConsentCount,
    invalidContactCount,
    duplicateContactCount,
    members,
    eligibilityNotice:
      'CRM segment membership is distinct from marketing eligibility. Only explicitly opted-in customers with valid, non-duplicate channel contacts are eligible. Consent must be revalidated before Stage 5.6 execution.',
  };
}

// ============================================================================
// MODULE C & E — VERIFIED PERSONALIZATION VARIABLES & SAFE TEMPLATE ENGINE
// ============================================================================

export interface PersonalizationVariableDef {
  key: string;
  category: 'IDENTITY' | 'RELATIONSHIP' | 'REAL_ESTATE' | 'COMMUNICATION';
  label: string;
  source: string;
  safeFallback: string | null; // null => requires human review if missing
}

export const PERSONALIZATION_VARIABLE_CATALOG: readonly PersonalizationVariableDef[] = [
  // Identity
  { key: 'customer_name', category: 'IDENTITY', label: 'Customer Full Name', source: 'customers.customer_name', safeFallback: null },
  { key: 'first_name', category: 'IDENTITY', label: 'Customer First Name', source: 'customers.first_name / customer_name', safeFallback: null },
  { key: 'preferred_name', category: 'IDENTITY', label: 'Preferred Name', source: 'customer_preferences.custom_preferences.preferredName', safeFallback: null },
  // Relationship
  { key: 'previous_project', category: 'RELATIONSHIP', label: 'Previous Project', source: 'customer_purchases -> projects.name', safeFallback: null },
  { key: 'purchase_count', category: 'RELATIONSHIP', label: 'Verified Purchase Count', source: 'customer_purchases count', safeFallback: '0' },
  { key: 'relationship_owner', category: 'RELATIONSHIP', label: 'Relationship Owner', source: 'organization staff member', safeFallback: 'our customer relationship team' },
  { key: 'last_interaction_date', category: 'RELATIONSHIP', label: 'Last Recorded Interaction', source: 'customers.last_interaction_at', safeFallback: null },
  { key: 'preferred_property_type', category: 'RELATIONSHIP', label: 'Recorded Property Preference', source: 'customer_preferences.preferred_categories', safeFallback: null },
  // Real Estate
  { key: 'project_name', category: 'REAL_ESTATE', label: 'Target Project Name', source: 'projects.name', safeFallback: null },
  { key: 'project_location', category: 'REAL_ESTATE', label: 'Target Project Location', source: 'projects.location / city', safeFallback: null },
  { key: 'matched_project', category: 'REAL_ESTATE', label: 'Top Matched Project', source: 'Stage 5.4 matching engine', safeFallback: null },
  { key: 'matched_property', category: 'REAL_ESTATE', label: 'Top Matched Property Unit', source: 'Stage 5.4 matching engine', safeFallback: null },
  { key: 'verified_area_sqft', category: 'REAL_ESTATE', label: 'Verified Area (sq.ft.)', source: 'properties.area_sqft', safeFallback: null },
  { key: 'verified_price', category: 'REAL_ESTATE', label: 'Verified Price', source: 'properties.price', safeFallback: null },
  { key: 'verified_facing', category: 'REAL_ESTATE', label: 'Verified Facing', source: 'properties.facing', safeFallback: null },
  { key: 'availability_status', category: 'REAL_ESTATE', label: 'Authoritative Availability', source: 'properties.status', safeFallback: null },
  { key: 'availability_freshness', category: 'REAL_ESTATE', label: 'Inventory Freshness Qualification', source: 'Stage 5.4 freshness engine', safeFallback: 'subject to live verification' },
  // Communication
  { key: 'organization_name', category: 'COMMUNICATION', label: 'Organization Name', source: 'organizations.display_name', safeFallback: null },
  { key: 'company_name', category: 'COMMUNICATION', label: 'Organization Name (alias)', source: 'organizations.display_name', safeFallback: null },
  { key: 'approved_channel', category: 'COMMUNICATION', label: 'Approved Contact Channel', source: 'campaign primary_channel', safeFallback: null },
  { key: 'employee_contact', category: 'COMMUNICATION', label: 'Authorized Employee Contact', source: 'organization settings / staff contact', safeFallback: 'our official office desk' },
] as const;

const ALLOWED_VAR_MAP = new Map<string, PersonalizationVariableDef>(
  PERSONALIZATION_VARIABLE_CATALOG.map(v => [v.key, v])
);

const DANGEROUS_TEMPLATE_SYNTAX = /(\$\{|<%|%>|\bconstructor\b|\b__proto__\b|\bprototype\b|<script\b|javascript:)/i;

export function extractTemplateVariables(templateText: string): {
  variables: string[];
  unknownVariables: string[];
  hasUnsafeSyntax: boolean;
} {
  const text = String(templateText || '');
  const hasUnsafeSyntax = DANGEROUS_TEMPLATE_SYNTAX.test(text);
  const found = new Set<string>();
  const unknown = new Set<string>();
  const re = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const key = m[1].toLowerCase();
    found.add(key);
    if (!ALLOWED_VAR_MAP.has(key)) {
      unknown.add(key);
    }
  }
  return {
    variables: Array.from(found),
    unknownVariables: Array.from(unknown),
    hasUnsafeSyntax,
  };
}

export interface CustomerPersonalizationValues {
  customer_name?: string | null;
  first_name?: string | null;
  preferred_name?: string | null;
  previous_project?: string | null;
  purchase_count?: string | null;
  relationship_owner?: string | null;
  last_interaction_date?: string | null;
  preferred_property_type?: string | null;
  project_name?: string | null;
  project_location?: string | null;
  matched_project?: string | null;
  matched_property?: string | null;
  verified_area_sqft?: string | null;
  verified_price?: string | null;
  verified_facing?: string | null;
  availability_status?: string | null;
  availability_freshness?: string | null;
  organization_name?: string | null;
  company_name?: string | null;
  approved_channel?: string | null;
  employee_contact?: string | null;
}

export interface RenderedPersonalizationPreview {
  renderedSubject: string | null;
  renderedBody: string;
  resolvedVariables: Record<string, string>;
  missingVariables: string[];
  unknownVariables: string[];
  usedFallbacks: string[];
  requiresHumanReview: boolean;
  variableSources: Array<{ key: string; source: string; status: 'VERIFIED' | 'FALLBACK' | 'MISSING' | 'UNKNOWN' }>;
}

/**
 * Pure literal placeholder substitution — ZERO code execution, ZERO fabrication of missing data.
 */
export function renderPersonalizedTemplate(input: {
  subjectTemplate?: string | null;
  bodyTemplate: string;
  values: CustomerPersonalizationValues;
}): RenderedPersonalizationPreview {
  const resolvedVariables: Record<string, string> = {};
  const missingVariables = new Set<string>();
  const unknownVariables = new Set<string>();
  const usedFallbacks = new Set<string>();
  const sourcesMap = new Map<string, { key: string; source: string; status: 'VERIFIED' | 'FALLBACK' | 'MISSING' | 'UNKNOWN' }>();

  const substitute = (raw: string): string =>
    raw.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, rawKey: string) => {
      const key = rawKey.toLowerCase();
      const def = ALLOWED_VAR_MAP.get(key);
      if (!def) {
        unknownVariables.add(key);
        sourcesMap.set(key, { key, source: 'UNREGISTERED', status: 'UNKNOWN' });
        return `[UNKNOWN_VARIABLE:${key}]`;
      }
      const val = (input.values as Record<string, string | null | undefined>)[key];
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        const clean = String(val).trim();
        resolvedVariables[key] = clean;
        sourcesMap.set(key, { key, source: def.source, status: 'VERIFIED' });
        return clean;
      }
      if (def.safeFallback !== null) {
        resolvedVariables[key] = def.safeFallback;
        usedFallbacks.add(key);
        sourcesMap.set(key, { key, source: def.source, status: 'FALLBACK' });
        return def.safeFallback;
      }
      missingVariables.add(key);
      sourcesMap.set(key, { key, source: def.source, status: 'MISSING' });
      return `[REVIEW_REQUIRED:${key}]`;
    });

  const renderedSubject = input.subjectTemplate ? substitute(input.subjectTemplate) : null;
  const renderedBody = substitute(input.bodyTemplate || '');

  return {
    renderedSubject,
    renderedBody,
    resolvedVariables,
    missingVariables: Array.from(missingVariables),
    unknownVariables: Array.from(unknownVariables),
    usedFallbacks: Array.from(usedFallbacks),
    requiresHumanReview: missingVariables.size > 0 || unknownVariables.size > 0,
    variableSources: Array.from(sourcesMap.values()),
  };
}

// ============================================================================
// MODULE F — DETERMINISTIC CAMPAIGN VALIDATION ENGINE
// ============================================================================

export type CampaignValidationStatus = 'PASS' | 'WARNING' | 'BLOCKED';

export interface ValidationIssue {
  code: string;
  severity: 'BLOCKING' | 'WARNING';
  message: string;
}

export interface CampaignValidationReport {
  status: CampaignValidationStatus;
  blockingIssues: ValidationIssue[];
  warnings: ValidationIssue[];
  passedChecks: string[];
  personalizationCoveragePct: number;
  evaluatedAt: string;
}

const UNGROUNDED_CLAIM_PATTERNS: Array<{ code: string; regex: RegExp; label: string }> = [
  { code: 'UNGROUNDED_DISCOUNT', regex: /\b(\d{1,2}%\s*(off|discount)|flat\s+discount|special\s+discount|cashback)\b/i, label: 'discount or cashback claim' },
  { code: 'UNGROUNDED_GUARANTEE', regex: /\b(guaranteed\s+(returns?|appreciation|profit|roi)|100%\s+guaranteed|assured\s+returns?)\b/i, label: 'guaranteed return or appreciation claim' },
  { code: 'UNGROUNDED_URGENCY_DEADLINE', regex: /\b(offer\s+ends\s+tonight|last\s+2\s+hours|expires\s+today\s+only|book\s+immediately\s+before\s+midnight)\b/i, label: 'unverified urgency deadline' },
  { code: 'UNGROUNDED_LEGAL_CLAIM', regex: /\b(government\s+guaranteed\s+profit|rera\s+guaranteed\s+returns?)\b/i, label: 'unsupported legal/regulatory guarantee' },
];

export function detectUngroundedClaims(text: string, approvedFactualNotes?: string | null): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const notesLow = String(approvedFactualNotes || '').toLowerCase();
  for (const pat of UNGROUNDED_CLAIM_PATTERNS) {
    const match = text.match(pat.regex);
    if (match) {
      // Allow only if the exact matched phrase is explicitly grounded in approvedFactualNotes
      if (!notesLow || !notesLow.includes(match[0].toLowerCase())) {
        issues.push({
          code: pat.code,
          severity: 'BLOCKING',
          message: `Message contains an ungrounded ${pat.label} ("${match[0]}") not backed by approved factual campaign notes.`,
        });
      }
    }
  }
  return issues;
}

export function validateCampaignForApproval(input: {
  objective: string;
  campaignType: string;
  primaryChannel: CampaignChannelType;
  channelConfigured: boolean;
  hasAudienceSnapshot: boolean;
  eligibleCount: number;
  optedOutInEligibleCount: number;
  unspecifiedConsentInEligibleCount: number;
  duplicateContactsInEligibleCount: number;
  subjectTemplate?: string | null;
  bodyTemplate: string;
  languageCode: string;
  approvedFactualNotes?: string | null;
  policy: OrganizationCampaignPolicy;
  samplePreviews?: RenderedPersonalizationPreview[];
}): CampaignValidationReport {
  const blockingIssues: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  const passedChecks: string[] = [];

  // 1. Objective & type
  if (!input.objective || input.objective.trim().length < 5) {
    blockingIssues.push({ code: 'MISSING_OBJECTIVE', severity: 'BLOCKING', message: 'Campaign objective must be clearly specified (at least 5 characters).' });
  } else {
    passedChecks.push('Campaign objective defined');
  }

  // 2. Policy channel allowance & channel configuration
  if (!input.policy.allowedChannels.includes(input.primaryChannel)) {
    blockingIssues.push({ code: 'CHANNEL_DISALLOWED_BY_POLICY', severity: 'BLOCKING', message: `Channel ${input.primaryChannel} is not allowed by organization campaign policy.` });
  } else {
    passedChecks.push(`Channel ${input.primaryChannel} allowed by policy`);
  }

  if (!input.channelConfigured) {
    warnings.push({
      code: 'CHANNEL_NOT_ENABLED_FOR_LIVE_SEND',
      severity: 'WARNING',
      message: `${input.primaryChannel} is not yet live-configured in Channel Setup. Campaign can be planned and approved, but Stage 5.6 delivery will require live channel configuration.`,
    });
  } else {
    passedChecks.push('Communication channel enabled');
  }

  // 3. Audience snapshot & eligible count
  if (!input.hasAudienceSnapshot) {
    blockingIssues.push({ code: 'MISSING_AUDIENCE_SNAPSHOT', severity: 'BLOCKING', message: 'An immutable audience snapshot must be created before validation and approval.' });
  } else {
    passedChecks.push('Immutable audience snapshot recorded');
  }

  if (input.eligibleCount <= 0) {
    blockingIssues.push({ code: 'ZERO_ELIGIBLE_AUDIENCE', severity: 'BLOCKING', message: 'Eligible audience count is 0. At least 1 consented, valid-contact customer is required.' });
  } else if (input.eligibleCount > input.policy.maxAudienceSize) {
    blockingIssues.push({
      code: 'AUDIENCE_EXCEEDS_POLICY_CAP',
      severity: 'BLOCKING',
      message: `Eligible audience (${input.eligibleCount}) exceeds organization policy maximum (${input.policy.maxAudienceSize}).`,
    });
  } else {
    passedChecks.push(`Eligible audience verified (${input.eligibleCount} recipient(s))`);
  }

  // 4. Consent & duplicate integrity in eligible snapshot
  if (input.optedOutInEligibleCount > 0 || input.unspecifiedConsentInEligibleCount > 0) {
    blockingIssues.push({
      code: 'CONSENT_VIOLATION_IN_AUDIENCE',
      severity: 'BLOCKING',
      message: 'Eligible audience contains opted-out or unspecified-consent customers. Re-snapshot audience before approval.',
    });
  } else if (input.hasAudienceSnapshot) {
    passedChecks.push('Channel-specific opt-in consent enforced');
  }

  if (input.duplicateContactsInEligibleCount > 0) {
    blockingIssues.push({
      code: 'DUPLICATE_CONTACTS_IN_AUDIENCE',
      severity: 'BLOCKING',
      message: 'Eligible audience contains duplicate contact addresses.',
    });
  } else if (input.hasAudienceSnapshot) {
    passedChecks.push('Duplicate contact control verified');
  }

  // 5. Message content & channel rules
  const body = String(input.bodyTemplate || '').trim();
  const subject = String(input.subjectTemplate || '').trim();
  if (body.length < 10) {
    blockingIssues.push({ code: 'MISSING_MESSAGE_CONTENT', severity: 'BLOCKING', message: 'Message body is required (at least 10 characters).' });
  } else {
    passedChecks.push('Message body present');
  }

  if (input.primaryChannel === 'EMAIL_SMTP' && subject.length < 3) {
    blockingIssues.push({ code: 'MISSING_EMAIL_SUBJECT', severity: 'BLOCKING', message: 'Email campaigns require a subject line (at least 3 characters).' });
  } else if (input.primaryChannel === 'EMAIL_SMTP') {
    passedChecks.push('Email subject line present');
  }

  if (input.primaryChannel === 'WHATSAPP_OFFICIAL' && body.length > 1024) {
    blockingIssues.push({
      code: 'WHATSAPP_LENGTH_EXCEEDED',
      severity: 'BLOCKING',
      message: `WhatsApp message length (${body.length} chars) exceeds the 1024-character template body limit.`,
    });
  }

  if (input.policy.requireOptOutNotice && body.length >= 10) {
    const hasOptOut = /\b(stop|opt[\s-]?out|unsubscribe|நிறுத்த)\b/i.test(body);
    if (!hasOptOut) {
      warnings.push({
        code: 'MISSING_OPT_OUT_NOTICE',
        severity: 'WARNING',
        message: 'Organization policy recommends including an opt-out instruction (e.g., "Reply STOP to opt out" or unsubscribe note).',
      });
    } else {
      passedChecks.push('Opt-out notice included');
    }
  }

  // 6. Template variable safety & injection protection
  const varsCombined = extractTemplateVariables(`${subject}\n${body}`);
  if (varsCombined.hasUnsafeSyntax) {
    blockingIssues.push({
      code: 'UNSAFE_TEMPLATE_SYNTAX',
      severity: 'BLOCKING',
      message: 'Unsafe template expression or script syntax detected and blocked.',
    });
  }
  if (varsCombined.unknownVariables.length > 0) {
    blockingIssues.push({
      code: 'UNKNOWN_TEMPLATE_VARIABLES',
      severity: 'BLOCKING',
      message: `Unknown personalization variable(s): ${varsCombined.unknownVariables.join(', ')}. Use only verified variable keys.`,
    });
  } else if (body.length >= 10) {
    passedChecks.push('All template variables validated against verified catalog');
  }

  // 7. Grounded factual claims check
  const claimIssues = detectUngroundedClaims(`${subject}\n${body}`, input.approvedFactualNotes);
  for (const ci of claimIssues) blockingIssues.push(ci);
  if (claimIssues.length === 0 && body.length >= 10) {
    passedChecks.push('No ungrounded promotional or guarantee claims detected');
  }

  // 8. Language review warning for non-English / Tamil translations
  if (input.languageCode && input.languageCode.toLowerCase() === 'ta') {
    warnings.push({
      code: 'TAMIL_HUMAN_REVIEW_REQUIRED',
      severity: 'WARNING',
      message: 'Tamil message variant must be reviewed by a fluent authorized approver for factual and legal equivalence before approval.',
    });
  }

  // 9. Sample personalization coverage
  let personalizationCoveragePct = 100;
  if (input.samplePreviews && input.samplePreviews.length > 0) {
    const cleanCount = input.samplePreviews.filter(p => !p.requiresHumanReview).length;
    personalizationCoveragePct = Math.round((cleanCount / input.samplePreviews.length) * 100);
    const missingAny = input.samplePreviews.some(p => p.missingVariables.length > 0);
    if (missingAny) {
      warnings.push({
        code: 'PARTIAL_PERSONALIZATION_DATA',
        severity: 'WARNING',
        message: `${input.samplePreviews.length - cleanCount} of ${input.samplePreviews.length} previewed customer(s) have missing optional fields marked for human review.`,
      });
    } else {
      passedChecks.push('100% of previewed customer personalization variables resolved');
    }
  }

  const status: CampaignValidationStatus =
    blockingIssues.length > 0 ? 'BLOCKED' : warnings.length > 0 ? 'WARNING' : 'PASS';

  return {
    status,
    blockingIssues,
    warnings,
    passedChecks,
    personalizationCoveragePct,
    evaluatedAt: new Date().toISOString(),
  };
}

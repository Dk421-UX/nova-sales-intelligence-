import { OrganizationAiSettings, synthesizeWithConfiguredProvider } from '../aiBi/providerLayer.ts';
import {
  CampaignChannelType,
  PERSONALIZATION_VARIABLE_CATALOG,
  detectUngroundedClaims,
  extractTemplateVariables,
} from './campaignStudioEngine.ts';

export type GroqContentAction =
  | 'DRAFT'
  | 'REWRITE'
  | 'TONE_VARIANT'
  | 'SHORTEN'
  | 'EXPAND'
  | 'CHANNEL_ADAPT'
  | 'TRANSLATE_TAMIL_ENGLISH'
  | 'SUBJECT_SUGGEST';

export interface GroqCampaignContentInput {
  action: GroqContentAction;
  organizationName: string;
  campaignName: string;
  objective: string;
  campaignType: string;
  channelType: CampaignChannelType;
  toneStyle: string;
  languageCode: 'en' | 'ta';
  existingSubject?: string | null;
  existingBody?: string | null;
  approvedFactualNotes?: string | null;
  projectFacts?: { name: string; location?: string | null; city?: string | null } | null;
  settings: OrganizationAiSettings;
  fetchImpl?: typeof fetch;
}

export interface GroqCampaignContentResult {
  generated: boolean;
  preserveExistingDraft: boolean;
  providerUsed: string;
  subjectSuggestion: string | null;
  bodySuggestion: string | null;
  personalizationExplanation: string | null;
  requiresHumanReview: true;
  languageReviewNotice: string | null;
  validationWarnings: string[];
  errorCode?: string;
  errorMessage?: string;
}

/**
 * Reuses the existing providerLayer.ts Groq integration (zero duplicate provider/key architecture).
 * STRICT STAGE 5.5 RULES:
 * - Never sends customer PII (phones/emails) to Groq — only approved campaign facts and placeholder keys.
 * - Never fabricates fallback content when Groq is disabled, unconfigured, rate-limited, or unavailable:
 *   preserves existing drafts and returns a clear error so staff can edit manually.
 * - Flags any ungrounded promotional claims or unknown variables for human review.
 */
export async function generateGroundedCampaignContentWithGroq(
  input: GroqCampaignContentInput
): Promise<GroqCampaignContentResult> {
  const { settings } = input;
  const preserveResult = (errorCode: string, errorMessage: string): GroqCampaignContentResult => ({
    generated: false,
    preserveExistingDraft: true,
    providerUsed: 'none',
    subjectSuggestion: null,
    bodySuggestion: null,
    personalizationExplanation: null,
    requiresHumanReview: true,
    languageReviewNotice: null,
    validationWarnings: [],
    errorCode,
    errorMessage,
  });

  if (!settings.externalAiEnabled || settings.providerType === 'deterministic_only') {
    return preserveResult(
      'GROQ_NOT_ENABLED',
      'External AI content generation is disabled in AI Settings. Existing draft preserved — you can edit content manually or enable Groq in Ask Your Business → Settings.'
    );
  }

  const allowedVarKeys = PERSONALIZATION_VARIABLE_CATALOG.map(v => `{{${v.key}}}`).join(', ');
  const langLabel = input.languageCode === 'ta' ? 'Tamil (தமிழ்) with clear respectful business phrasing' : 'English';
  const factualLines = [
    `Organization: ${input.organizationName}`,
    `Campaign Name: ${input.campaignName}`,
    `Campaign Type: ${input.campaignType}`,
    `Objective: ${input.objective}`,
    `Target Channel: ${input.channelType === 'WHATSAPP_OFFICIAL' ? 'WhatsApp Business (concise, <= 900 chars, include opt-out line)' : 'Email (clear subject + structured body + opt-out line)'}`,
    `Tone Style: ${input.toneStyle}`,
    `Output Language: ${langLabel}`,
    input.projectFacts ? `Approved Project Facts: ${input.projectFacts.name}${input.projectFacts.location ? `, ${input.projectFacts.location}` : ''}${input.projectFacts.city ? `, ${input.projectFacts.city}` : ''}` : 'Approved Project Facts: None specified (do not invent project details).',
    input.approvedFactualNotes ? `Approved Campaign Notes: ${input.approvedFactualNotes}` : 'Approved Campaign Notes: None (do not invent prices, discounts, deadlines, amenities, or legal guarantees).',
    `Allowed Personalization Placeholders ONLY: ${allowedVarKeys}`,
  ].join('\n');

  const actionInstructionMap: Record<GroqContentAction, string> = {
    DRAFT: 'Draft a fresh grounded campaign message using only verified facts and allowed {{placeholders}}.',
    REWRITE: 'Rewrite the existing draft for clarity and natural flow without adding unverified claims.',
    TONE_VARIANT: `Rewrite the existing draft in a ${input.toneStyle} tone without inventing offers or claims.`,
    SHORTEN: 'Shorten the existing draft to be concise and scannable while keeping opt-out instructions.',
    EXPAND: 'Expand the existing draft slightly with helpful structure using ONLY the approved facts provided.',
    CHANNEL_ADAPT: `Adapt the existing draft specifically for ${input.channelType}.`,
    TRANSLATE_TAMIL_ENGLISH: `Produce a natural ${langLabel} version of the draft while keeping all {{placeholders}} verbatim in English snake_case.`,
    SUBJECT_SUGGEST: 'Suggest a clear, non-clickbait subject line and concise companion message.',
  };

  const draftPrompt = [
    `Action: ${actionInstructionMap[input.action]}`,
    input.existingSubject ? `Existing Subject: ${input.existingSubject}` : '',
    input.existingBody ? `Existing Body:\n${input.existingBody}` : '',
    'Respond strictly in plain text using these two sections:\nSUBJECT: <one line subject>\nBODY:\n<message body>',
  ]
    .filter(Boolean)
    .join('\n\n');

  // Sentinel deterministicDraft so we can verify whether the external provider ACTUALLY generated text
  const sentinelDraft = '__GROQ_UNAVAILABLE_SENTINEL__';

  const synth = await synthesizeWithConfiguredProvider({
    question: draftPrompt,
    deterministicDraft: sentinelDraft,
    evidenceSummary: factualLines,
    settings,
    fetchImpl: input.fetchImpl,
  });

  if (!synth.usedExternalProvider || synth.text === sentinelDraft) {
    const reason = synth.fallbackReason || 'PROVIDER_UNAVAILABLE';
    const friendly =
      reason === 'PROVIDER_RATE_LIMITED'
        ? 'Groq rate limit reached (HTTP 429). Your existing draft was preserved untouched — please retry shortly or edit manually.'
        : reason === 'PROVIDER_SECRET_NOT_CONFIGURED'
          ? 'Groq API key is not configured on the server. Your existing draft was preserved untouched — edit manually or configure GROQ_API_KEY.'
          : reason === 'PROVIDER_TIMEOUT'
            ? 'Groq request timed out. Your existing draft was preserved untouched — please retry or edit manually.'
            : `Groq content generation unavailable (${reason}). Your existing draft was preserved untouched for manual editing.`;
    return preserveResult(reason, friendly);
  }

  // Parse SUBJECT / BODY cleanly without fabricating missing pieces
  const rawOut = synth.text.trim();
  let subjectSuggestion: string | null = input.existingSubject || null;
  let bodySuggestion = rawOut;

  const subjectMatch = rawOut.match(/^SUBJECT:\s*(.+)$/im);
  const bodyIdx = rawOut.search(/^BODY:\s*$/im);
  if (subjectMatch) {
    subjectSuggestion = subjectMatch[1].trim();
  }
  if (bodyIdx >= 0) {
    bodySuggestion = rawOut.slice(bodyIdx).replace(/^BODY:\s*/i, '').trim();
  } else if (subjectMatch) {
    bodySuggestion = rawOut.replace(/^SUBJECT:\s*.+$/im, '').trim();
  }

  // Post-validate generated text for ungrounded claims & unknown variables
  const validationWarnings: string[] = [];
  const varCheck = extractTemplateVariables(`${subjectSuggestion || ''}\n${bodySuggestion}`);
  if (varCheck.unknownVariables.length > 0) {
    validationWarnings.push(`Unknown variables detected in AI suggestion (${varCheck.unknownVariables.join(', ')}) — review or remove before approval.`);
  }
  const claimIssues = detectUngroundedClaims(`${subjectSuggestion || ''}\n${bodySuggestion}`, input.approvedFactualNotes);
  for (const ci of claimIssues) {
    validationWarnings.push(ci.message);
  }

  const languageReviewNotice =
    input.languageCode === 'ta' || input.action === 'TRANSLATE_TAMIL_ENGLISH'
      ? 'Translated or Tamil content must be reviewed by a fluent human approver for factual and legal equivalence before approval.'
      : null;

  return {
    generated: true,
    preserveExistingDraft: false,
    providerUsed: synth.providerLabel,
    subjectSuggestion,
    bodySuggestion,
    personalizationExplanation:
      varCheck.variables.length > 0
        ? `Uses verified personalization placeholder(s): ${varCheck.variables.map(v => `{{${v}}}`).join(', ')} grounded from Customer 360 and organization records.`
        : 'Uses organization-approved campaign facts without customer-specific placeholders.',
    requiresHumanReview: true,
    languageReviewNotice,
    validationWarnings,
  };
}

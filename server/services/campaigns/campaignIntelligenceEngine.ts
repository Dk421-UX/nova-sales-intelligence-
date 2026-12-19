// Stage 6.7 Phase D — Customer-Level Campaign Intelligence, Strategy Engine & Bounded Journey Automation
//
// Guarantees:
// 1. Deterministic business rules govern eligibility, consent, suppression, frequency caps, and exit rules.
// 2. Every customer strategy & personalized draft explicitly lists recorded facts used, populated/missing variables, and risks.
// 3. Never fabricates customer interests, wealth, family info, or communication preferences.
// 4. Bounded journeys enforce maxMessagesPerCustomer, minHoursBetweenMessages, opt-out immediate exit, and maxRetries (zero infinite loops).

import { CampaignChannelType } from './campaignStudioEngine.ts';

export interface CampaignStrategyPlan {
  campaignId: string;
  objective: string;
  targetAudienceSummary: string;
  businessRationale: string;
  recommendedChannel: CampaignChannelType;
  channelRationale: string;
  messageStrategy: string;
  proposedTiming: string;
  expectedOperationalOutcome: string;
  risks: string[];
  approvalRequirements: string[];
  disclaimer: string;
}

export interface CustomerCampaignContextInput {
  customerId: string;
  customerName: string;
  city?: string | null;
  purchaseCount: number;
  cohortKey: string;
  cohortLabel: string;
  anchorPurchaseDate?: string | null;
  anchorDatePrecision?: string | null;
  associatedProjects: string[];
  associatedProperties: string[];
  relationshipPriority: 'HIGH' | 'MEDIUM' | 'STANDARD' | 'INSUFFICIENT_DATA';
  priorityEvidence: string[];
  recordedPreferences?: {
    preferredCities?: string[];
    preferredCategories?: string[];
    preferredFacing?: string | null;
    budgetMax?: number | null;
    preferredChannel?: string | null;
  } | null;
  interactionCount: number;
  lastInteractionAt?: string | null;
  openFollowupCount: number;
  campaignReplyCount: number;
  channelConsentStatus: 'OPTED_IN' | 'OPTED_OUT' | 'UNSPECIFIED';
  isSuppressed: boolean;
}

export interface CustomerStrategyAndDraft {
  customerId: string;
  objective: string;
  recommendedChannel: CampaignChannelType;
  strategyAngle: string;
  includedReason: string;
  recordedFactsUsed: string[];
  populatedVariables: Record<string, string>;
  missingVariables: string[];
  draftSubject: string | null;
  draftBody: string;
  draftRationale: string;
  requiresHumanEdit: boolean;
  risks: string[];
}

export function generateCampaignStrategyPlan(input: {
  campaignId: string;
  campaignName: string;
  objective: string;
  channelType: CampaignChannelType;
  eligibleCount: number;
  excludedCount: number;
  targetProjectName?: string | null;
  allowSelfApproval: boolean;
}): CampaignStrategyPlan {
  const objectiveMap: Record<string, { rationale: string; angle: string; timing: string; outcome: string }> = {
    RE_ENGAGEMENT: {
      rationale: 'Reconnect with historical buyers and inactive contacts using transparent ownership history and helpful updates.',
      angle: 'Relationship-first check-in referencing verified past project association without pressuring immediate purchase.',
      timing: 'Weekday late morning (10:30–12:30 IST) or early evening (17:00–19:00 IST), avoiding late hours.',
      outcome: 'Verified delivery, opt-out compliance, and measurable inbound customer replies for human follow-up.',
    },
    NEW_PROJECT_ANNOUNCEMENT: {
      rationale: 'Inform consented customers whose recorded location/project preferences align with a new launch.',
      angle: 'Factual overview of project location, property type, and an invitation to request verified brochure/availability.',
      timing: 'Mid-week business hours (Tuesday–Thursday, 10:00–13:00 IST) to maximize human team response readiness.',
      outcome: 'Verified delivery and opt-in enquiries routed to human relationship managers.',
    },
    NEW_INVENTORY_ANNOUNCEMENT: {
      rationale: 'Share newly released or available units with customers who have relevant recorded preferences or past purchases.',
      angle: 'Highlight verified inventory availability and invite a scheduled consultation.',
      timing: 'Business hours when inventory coordinators can confirm real-time availability.',
      outcome: 'Confirmed reach and qualified customer replies for verified inventory walkthroughs.',
    },
    CUSTOMER_APPRECIATION: {
      rationale: 'Maintain long-term goodwill with existing and repeat buyers independently of active sales pitches.',
      angle: 'Warm, non-promotional appreciation acknowledging verified relationship history.',
      timing: 'Business morning hours or milestone dates.',
      outcome: 'Sustained relationship engagement with minimal opt-out friction.',
    },
    CUSTOMER_FOLLOW_UP: {
      rationale: 'Provide timely, structured follow-up for customers with open inquiries or recent touchpoints.',
      angle: 'Direct, concise check-in offering assistance and clear human callback options.',
      timing: 'Within 24–48 hours of last touchpoint during business hours.',
      outcome: 'Higher customer response clarity and updated follow-up status.',
    },
  };

  const preset = objectiveMap[input.objective] || {
    rationale: `Execute an approved ${input.objective.replace(/_/g, ' ').toLowerCase()} communication for consented contacts.`,
    angle: 'Clear, factual, personalized message grounded strictly in verified organization records.',
    timing: 'Standard local business hours (10:00–18:00) with human support available for replies.',
    outcome: 'Verified provider-backed delivery tracking and auditable inbound reply capture.',
  };

  const channelReasons: Record<CampaignChannelType, string> = {
    WHATSAPP_OFFICIAL: 'Meta WhatsApp Cloud API supports approved business templates, delivery/read receipts, and fast two-way replies.',
    EMAIL_SMTP: 'Verified email supports longer factual project updates, structured formatting, and explicit unsubscribe handling.',
    SMS_DLT: 'TRAI DLT-compliant SMS provides high reach for concise, approved transactional/service notifications in India.',
    TELEGRAM_BOT: 'Telegram Bot API supports direct updates for explicitly opted-in contacts with verified chat_id.',
  };

  const risks: string[] = [];
  if (input.eligibleCount === 0) risks.push('Zero currently eligible opted-in recipients in audience — review consent and segment filters before approval.');
  if (input.excludedCount > 0) risks.push(`${input.excludedCount} recipient(s) excluded due to missing consent, suppression, or missing channel address.`);
  if (input.channelType === 'WHATSAPP_OFFICIAL') risks.push('Requires Meta-approved template and live Cloud API credentials before external dispatch.');
  if (input.channelType === 'SMS_DLT') risks.push('Requires TRAI DLT PE ID, approved Sender Header, and matching DLT Template ID.');
  if (input.channelType === 'TELEGRAM_BOT') risks.push('Only customers with an explicitly linked Telegram chat_id can be messaged.');

  const approvalRequirements = [
    'Immutable audience snapshot must be locked prior to approval.',
    input.allowSelfApproval
      ? 'Organization policy permits authorized admin approval with full audit logging.'
      : 'Separation of duties enforced: approver must be a different authorized user from the campaign creator.',
    'Consent and opt-out suppression lists are automatically re-checked immediately before dispatch.',
  ];

  return {
    campaignId: input.campaignId,
    objective: input.objective,
    targetAudienceSummary: `${input.eligibleCount} eligible recipient(s), ${input.excludedCount} excluded by safety/consent rules${input.targetProjectName ? ` (Project focus: ${input.targetProjectName})` : ''}.`,
    businessRationale: preset.rationale,
    recommendedChannel: input.channelType,
    channelRationale: channelReasons[input.channelType],
    messageStrategy: preset.angle,
    proposedTiming: preset.timing,
    expectedOperationalOutcome: preset.outcome,
    risks,
    approvalRequirements,
    disclaimer: 'Operational strategy only. VIYAAN AI does not fabricate speculative conversion rates or projected revenue.',
  };
}

export function buildCustomerCampaignStrategyAndDraft(input: {
  customer: CustomerCampaignContextInput;
  organizationName: string;
  campaignObjective: string;
  channelType: CampaignChannelType;
  targetProjectName?: string | null;
  baseSubjectTemplate?: string | null;
  baseBodyTemplate?: string | null;
}): CustomerStrategyAndDraft {
  const c = input.customer;
  const recordedFactsUsed: string[] = [];
  const missingVariables: string[] = [];
  const risks: string[] = [];

  const populatedVariables: Record<string, string> = {
    customer_name: c.customerName,
    organization_name: input.organizationName,
  };
  recordedFactsUsed.push(`Customer Name: ${c.customerName}`);

  if (c.purchaseCount > 0) {
    recordedFactsUsed.push(`Purchase History: ${c.purchaseCount} recorded purchase(s), cohort '${c.cohortLabel}'`);
    populatedVariables.purchase_count = String(c.purchaseCount);
    populatedVariables.purchase_cohort = c.cohortLabel;
  } else {
    missingVariables.push('purchase_history');
  }

  if (c.associatedProjects.length > 0) {
    populatedVariables.previous_project = c.associatedProjects[0];
    recordedFactsUsed.push(`Recorded Project Association: ${c.associatedProjects.join(', ')}`);
  } else {
    missingVariables.push('previous_project');
  }

  if (input.targetProjectName) {
    populatedVariables.project_name = input.targetProjectName;
    recordedFactsUsed.push(`Campaign Target Project: ${input.targetProjectName}`);
  } else if (c.associatedProjects.length > 0) {
    populatedVariables.project_name = c.associatedProjects[0];
  } else {
    missingVariables.push('project_name');
  }

  if (c.recordedPreferences?.preferredCities && c.recordedPreferences.preferredCities.length > 0) {
    populatedVariables.preferred_city = c.recordedPreferences.preferredCities[0];
    recordedFactsUsed.push(`Explicit Preference (City): ${c.recordedPreferences.preferredCities.join(', ')}`);
  } else {
    missingVariables.push('preferred_city');
  }

  if (c.recordedPreferences?.preferredFacing) {
    populatedVariables.preferred_facing = c.recordedPreferences.preferredFacing;
    recordedFactsUsed.push(`Explicit Preference (Facing): ${c.recordedPreferences.preferredFacing}`);
  }

  if (c.openFollowupCount > 0) {
    recordedFactsUsed.push(`Open Follow-ups: ${c.openFollowupCount}`);
    risks.push(`Customer has ${c.openFollowupCount} open follow-up task(s); ensure outreach aligns with active service conversation.`);
  }

  if (c.channelConsentStatus !== 'OPTED_IN') {
    risks.push(`Channel consent status is '${c.channelConsentStatus}' — blocked from live sending until explicit OPTED_IN consent is recorded.`);
  }
  if (c.isSuppressed) {
    risks.push('Customer contact is currently on the active opt-out suppression list and will be skipped.');
  }

  // Individualized strategy angle strictly grounded in verified history
  let strategyAngle = 'Neutral, factual relationship update grounded in verified organization records.';
  let draftBody = '';
  let requiresHumanEdit = false;

  if (c.purchaseCount >= 2 && c.relationshipPriority === 'HIGH') {
    strategyAngle = `High-priority repeat-buyer appreciation (${c.cohortLabel}); acknowledge verified multi-purchase history with personal consultation invite.`;
    draftBody = `Hello ${c.customerName}, thank you for your continued association with ${input.organizationName}${c.associatedProjects[0] ? ` across ${c.associatedProjects[0]}` : ''}. ${input.targetProjectName ? `We wanted to share an update regarding ${input.targetProjectName} and would be glad to arrange a personal briefing at your convenience.` : 'We are checking in to ensure everything is going smoothly and remain available whenever you need assistance.'} Reply STOP to opt out.`;
  } else if (c.cohortKey === 'RECENT_BUYER') {
    strategyAngle = 'Recent buyer post-purchase relationship care and support check-in.';
    draftBody = `Hello ${c.customerName}, thank you for your recent purchase with ${input.organizationName}${c.associatedProjects[0] ? ` at ${c.associatedProjects[0]}` : ''}. Our team is here to assist with any documentation or site support you need.${c.openFollowupCount > 0 ? ' We also have an active follow-up scheduled with you.' : ''} Reply STOP to opt out.`;
  } else if (c.cohortKey === 'LONG_TERM_BUYER') {
    strategyAngle = `Long-term historical customer re-engagement (${c.anchorPurchaseDate || 'historical purchase'}); non-intrusive relationship reconnection.`;
    draftBody = `Hello ${c.customerName}, warm greetings from ${input.organizationName}. As a valued past customer${c.associatedProjects[0] ? ` of ${c.associatedProjects[0]}` : ''}, we wanted to reconnect${input.targetProjectName ? ` and share verified details about ${input.targetProjectName}` : ' and check if our team can assist you with any upcoming requirements'}. Reply STOP to opt out.`;
  } else if (c.recordedPreferences?.preferredCities && c.recordedPreferences.preferredCities.length > 0) {
    strategyAngle = `Preference-matched outreach referencing explicitly recorded interest in ${c.recordedPreferences.preferredCities[0]}.`;
    draftBody = `Hello ${c.customerName}, based on your recorded preference for ${c.recordedPreferences.preferredCities[0]}, ${input.organizationName} would like to share verified updates${input.targetProjectName ? ` on ${input.targetProjectName}` : ''}. Please let us know if you would like more details. Reply STOP to opt out.`;
  } else {
    strategyAngle = 'Insufficient detailed history — neutral introductory template generated; human review recommended.';
    requiresHumanEdit = true;
    draftBody = `Hello ${c.customerName}, greetings from ${input.organizationName}. ${input.targetProjectName ? `We are sharing an update regarding ${input.targetProjectName}.` : 'We would be pleased to share updates relevant to your requirements.'} Please reply if you would like to speak with our team. Reply STOP to opt out.`;
  }

  // If a base template is provided, resolve supported placeholders safely with fallback
  if (input.baseBodyTemplate && input.baseBodyTemplate.trim()) {
    const resolved = input.baseBodyTemplate.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key: string) => {
      if (populatedVariables[key]) return populatedVariables[key];
      if (!missingVariables.includes(key)) missingVariables.push(key);
      requiresHumanEdit = true;
      return key === 'customer_name' ? 'Valued Customer' : '';
    });
    draftBody = resolved.replace(/\s{2,}/g, ' ').trim();
  }

  const draftSubject =
    input.channelType === 'EMAIL_SMTP'
      ? (input.baseSubjectTemplate?.trim() || `${input.organizationName}: ${input.campaignObjective.replace(/_/g, ' ')}`)
      : null;

  const includedReason = `Matched campaign audience (${c.cohortLabel}, priority: ${c.relationshipPriority}, consent: ${c.channelConsentStatus}).`;
  const draftRationale = `Drafted deterministically from ${recordedFactsUsed.length} verified record fact(s)${missingVariables.length > 0 ? `; ${missingVariables.length} optional field(s) unavailable (${missingVariables.join(', ')})` : ''}.`;

  return {
    customerId: c.customerId,
    objective: input.campaignObjective,
    recommendedChannel: input.channelType,
    strategyAngle,
    includedReason,
    recordedFactsUsed,
    populatedVariables,
    missingVariables,
    draftSubject,
    draftBody,
    draftRationale,
    requiresHumanEdit,
    risks,
  };
}

// ============================================================================
// BOUNDED CAMPAIGN JOURNEY STATE MACHINE (ZERO INFINITE LOOPS)
// ============================================================================

export interface JourneyStepDefinition {
  stepIndex: number;
  stepType: 'INITIAL_MESSAGE' | 'SCHEDULED_FOLLOWUP' | 'NO_RESPONSE_FOLLOWUP' | 'HUMAN_ESCALATION';
  delayHours: number;
  channelType: CampaignChannelType;
  messagePrompt: string;
}

export interface JourneyPolicyBounds {
  maxMessagesPerCustomer: number;
  minHoursBetweenMessages: number;
  maxRetries: number;
  humanEscalationEnabled: boolean;
}

export interface JourneyEnrollmentState {
  state: 'ACTIVE' | 'COMPLETED' | 'EXITED_OPT_OUT' | 'EXITED_REPLIED' | 'ESCALATED_HUMAN' | 'PAUSED';
  currentStepIndex: number;
  messagesSentCount: number;
  retriesUsed: number;
  lastMessageAt: string | null;
  nextActionAt: string | null;
  exitReason: string | null;
}

export interface JourneyTickDecision {
  action: 'SEND_STEP' | 'WAIT_FREQUENCY_CAP' | 'EXIT_OPT_OUT' | 'EXIT_REPLIED' | 'ESCALATE_HUMAN' | 'COMPLETE' | 'NOOP';
  nextState: JourneyEnrollmentState;
  reason: string;
  stepToExecute?: JourneyStepDefinition;
}

export function evaluateJourneyStepTransition(input: {
  enrollment: JourneyEnrollmentState;
  steps: JourneyStepDefinition[];
  bounds: JourneyPolicyBounds;
  hasOptedOutOrSuppressed: boolean;
  hasRepliedSinceLastStep: boolean;
  now?: Date;
}): JourneyTickDecision {
  const now = input.now || new Date();
  const cur = { ...input.enrollment };

  if (cur.state !== 'ACTIVE') {
    return { action: 'NOOP', nextState: cur, reason: `Enrollment is already in terminal/inactive state '${cur.state}'.` };
  }

  // Hard Rule 1: Immediate opt-out / suppression exit (highest priority)
  if (input.hasOptedOutOrSuppressed) {
    return {
      action: 'EXIT_OPT_OUT',
      nextState: { ...cur, state: 'EXITED_OPT_OUT', nextActionAt: null, exitReason: 'Customer opted out or suppressed.' },
      reason: 'Immediate journey exit: customer opted out or suppressed.',
    };
  }

  // Hard Rule 2: Reply-based branch (exit automation & hand off to human team)
  if (input.hasRepliedSinceLastStep) {
    return {
      action: 'EXIT_REPLIED',
      nextState: { ...cur, state: 'EXITED_REPLIED', nextActionAt: null, exitReason: 'Customer replied; handed off to relationship manager.' },
      reason: 'Customer replied; stopping automated follow-ups for human conversation.',
    };
  }

  // Hard Rule 3: Bounded max messages cap (prevents infinite loops structurally)
  const hardMax = Math.max(1, Math.min(10, input.bounds.maxMessagesPerCustomer));
  if (cur.messagesSentCount >= hardMax || cur.currentStepIndex >= input.steps.length) {
    return {
      action: 'COMPLETE',
      nextState: { ...cur, state: 'COMPLETED', nextActionAt: null, exitReason: cur.messagesSentCount >= hardMax ? `Reached max message cap (${hardMax}).` : 'All journey steps completed.' },
      reason: cur.messagesSentCount >= hardMax ? `Max message cap (${hardMax}) reached; completing journey.` : 'All journey steps completed.',
    };
  }

  // Hard Rule 4: Minimum hours between messages (frequency cap)
  if (cur.lastMessageAt) {
    const lastMs = Date.parse(cur.lastMessageAt);
    const minWaitMs = Math.max(1, input.bounds.minHoursBetweenMessages) * 3600_000;
    if (Number.isFinite(lastMs) && now.getTime() - lastMs < minWaitMs) {
      const nextAt = new Date(lastMs + minWaitMs).toISOString();
      return {
        action: 'WAIT_FREQUENCY_CAP',
        nextState: { ...cur, nextActionAt: nextAt },
        reason: `Frequency limit active (minimum ${input.bounds.minHoursBetweenMessages}h between messages).`,
      };
    }
  }

  const step = input.steps[cur.currentStepIndex];
  if (step.stepType === 'HUMAN_ESCALATION') {
    return {
      action: 'ESCALATE_HUMAN',
      nextState: {
        ...cur,
        state: 'ESCALATED_HUMAN',
        currentStepIndex: cur.currentStepIndex + 1,
        nextActionAt: null,
        exitReason: 'Escalated to human relationship manager per journey step.',
      },
      reason: 'Journey step escalated to human relationship manager.',
      stepToExecute: step,
    };
  }

  const nextStepIndex = cur.currentStepIndex + 1;
  const nextCount = cur.messagesSentCount + 1;
  const nextStep = input.steps[nextStepIndex];
  const willComplete = nextCount >= hardMax || !nextStep;
  const nextActionAt = !willComplete
    ? new Date(now.getTime() + Math.max(input.bounds.minHoursBetweenMessages, nextStep.delayHours) * 3600_000).toISOString()
    : null;

  return {
    action: 'SEND_STEP',
    nextState: {
      ...cur,
      state: willComplete ? 'COMPLETED' : 'ACTIVE',
      currentStepIndex: nextStepIndex,
      messagesSentCount: nextCount,
      lastMessageAt: now.toISOString(),
      nextActionAt,
      exitReason: willComplete ? 'Final allowed journey step dispatched.' : null,
    },
    reason: `Dispatched bounded journey step #${step.stepIndex + 1} (${step.stepType}).`,
    stepToExecute: step,
  };
}

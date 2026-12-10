import { TenantDomainError } from '../tenant/types.ts';
import { ExecutionChannelType } from './providers/types.ts';

// ============================================================================
// EXECUTION & QUEUE ITEM STATE MACHINES
// ============================================================================

export type ExecutionStatus =
  | 'CREATED'
  | 'PREFLIGHT_PASSED'
  | 'RUNNING'
  | 'PAUSED'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'FAILED';

export type QueueItemState =
  | 'PENDING'
  | 'SCHEDULED'
  | 'CLAIMED'
  | 'PROCESSING'
  | 'SUBMITTED'
  | 'RETRY_WAIT'
  | 'DELIVERED'
  | 'READ'
  | 'FAILED'
  | 'DEAD_LETTER'
  | 'SKIPPED'
  | 'CANCELLED'
  | 'UNKNOWN';

export const TERMINAL_ITEM_STATES: ReadonlySet<QueueItemState> = new Set([
  'SUBMITTED',
  'DELIVERED',
  'READ',
  'DEAD_LETTER',
  'SKIPPED',
  'CANCELLED',
  'UNKNOWN',
]);

const VALID_EXECUTION_TRANSITIONS: Record<ExecutionStatus, ExecutionStatus[]> = {
  CREATED: ['PREFLIGHT_PASSED', 'RUNNING', 'CANCELLED', 'FAILED'],
  PREFLIGHT_PASSED: ['RUNNING', 'CANCELLED', 'FAILED'],
  RUNNING: ['PAUSED', 'COMPLETED', 'CANCELLED', 'FAILED'],
  PAUSED: ['RUNNING', 'CANCELLED'],
  COMPLETED: [],
  CANCELLED: [],
  FAILED: ['RUNNING', 'CANCELLED'],
};

const VALID_ITEM_TRANSITIONS: Record<QueueItemState, QueueItemState[]> = {
  PENDING: ['SCHEDULED', 'CLAIMED', 'SKIPPED', 'CANCELLED'],
  SCHEDULED: ['CLAIMED', 'SKIPPED', 'CANCELLED'],
  CLAIMED: ['PROCESSING', 'PENDING', 'RETRY_WAIT', 'SKIPPED', 'CANCELLED'],
  PROCESSING: ['SUBMITTED', 'RETRY_WAIT', 'FAILED', 'DEAD_LETTER', 'SKIPPED', 'UNKNOWN', 'DELIVERED'],
  RETRY_WAIT: ['CLAIMED', 'CANCELLED', 'DEAD_LETTER', 'SKIPPED'],
  SUBMITTED: ['DELIVERED', 'READ', 'FAILED', 'DEAD_LETTER', 'UNKNOWN'],
  DELIVERED: ['READ'],
  READ: [],
  FAILED: ['RETRY_WAIT', 'DEAD_LETTER', 'PENDING', 'CANCELLED'],
  DEAD_LETTER: ['PENDING', 'CANCELLED'], // Authorized manual safe retry or cancel
  SKIPPED: [],
  CANCELLED: [],
  UNKNOWN: ['DELIVERED', 'FAILED', 'DEAD_LETTER', 'CANCELLED', 'SUBMITTED'], // Explicit reconciliation only — never blind auto-retry!
};

export function assertValidExecutionTransition(from: ExecutionStatus, to: ExecutionStatus): void {
  if (from === to) return;
  if (!(VALID_EXECUTION_TRANSITIONS[from] || []).includes(to)) {
    throw new TenantDomainError(
      409,
      'INVALID_EXECUTION_TRANSITION',
      `Invalid execution status transition from '${from}' to '${to}'.`
    );
  }
}

export function canTransitionQueueItem(from: QueueItemState, to: QueueItemState): boolean {
  if (from === to) return true;
  return (VALID_ITEM_TRANSITIONS[from] || []).includes(to);
}

export function assertValidQueueItemTransition(from: QueueItemState, to: QueueItemState): void {
  if (!canTransitionQueueItem(from, to)) {
    throw new TenantDomainError(
      409,
      'INVALID_QUEUE_ITEM_TRANSITION',
      `Invalid queue item transition from '${from}' to '${to}'.`
    );
  }
}

/**
 * Bounded exponential backoff with jitter (prevents thundering herds).
 */
export function computeRetryBackoffMs(attemptCount: number, retryAfterSeconds?: number, jitterFactor = Math.random()): number {
  if (retryAfterSeconds && retryAfterSeconds > 0) {
    return Math.min(3600_000, Math.round(retryAfterSeconds * 1000));
  }
  const baseMs = 5_000; // 5s
  const maxMs = 900_000; // 15m cap
  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attemptCount - 1)));
  const jitter = Math.round(exp * 0.2 * Math.max(0, Math.min(1, jitterFactor)));
  return exp + jitter;
}

export function maskContactAddress(channelType: ExecutionChannelType, raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return 'unknown';
  if (channelType === 'EMAIL_SMTP' && s.includes('@')) {
    const [local, domain] = s.split('@');
    return `${local.slice(0, 2)}***@${domain}`;
  }
  if (channelType === 'TELEGRAM_BOT') {
    const clean = s.replace(/^tg:/i, '');
    return clean.length > 4 ? `tg:••••${clean.slice(-4)}` : 'tg:••••';
  }
  const digits = s.replace(/[^0-9]/g, '');
  return digits.length >= 4 ? `******${digits.slice(-4)}` : '******';
}

export function normalizeSuppressionKey(channelType: ExecutionChannelType, raw: string): string {
  const s = String(raw || '').trim();
  if (channelType === 'EMAIL_SMTP') return s.toLowerCase();
  if (channelType === 'TELEGRAM_BOT') return `tg:${s.replace(/^tg:/i, '')}`;
  const digits = s.replace(/[^0-9]/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

// ============================================================================
// 20-POINT MANDATORY PRE-DISPATCH REVALIDATION ENGINE
// ============================================================================

export interface PreDispatchCheckInput {
  organizationOwnsExecution: boolean;
  campaignApproved: boolean;
  approvalStillValid: boolean;
  campaignAuthorizedForExecution: boolean;
  executionNotCancelled: boolean;
  channelEnabled: boolean;
  providerActive: boolean;
  senderVerifiedOrNotRequired: boolean;
  customerExists: boolean;
  contactValid: boolean;
  contactMatchesCustomer: boolean;
  consentStatus: 'OPTED_IN' | 'OPTED_OUT' | 'UNSPECIFIED' | 'EXPIRED';
  isSuppressed: boolean;
  templateCompatible: boolean;
  contentValid: boolean;
  alreadySubmitted: boolean;
  providerSupportsMessageType: boolean;
  withinRateLimit: boolean;
}

export interface PreDispatchCheckResult {
  allowed: boolean;
  failedChecks: Array<{ code: string; reason: string; deferForRateLimit?: boolean }>;
}

export function evaluatePreDispatchChecks(c: PreDispatchCheckInput): PreDispatchCheckResult {
  const failed: Array<{ code: string; reason: string; deferForRateLimit?: boolean }> = [];

  if (!c.organizationOwnsExecution) failed.push({ code: 'TENANT_OWNERSHIP_FAILED', reason: 'Organization does not own this execution.' });
  if (!c.campaignApproved) failed.push({ code: 'CAMPAIGN_NOT_APPROVED', reason: 'Campaign is no longer approved.' });
  if (!c.approvalStillValid) failed.push({ code: 'APPROVAL_REVOKED', reason: 'Campaign approval is no longer valid.' });
  if (!c.campaignAuthorizedForExecution) failed.push({ code: 'CAMPAIGN_NOT_AUTHORIZED', reason: 'Campaign is not in READY_FOR_EXECUTION state.' });
  if (!c.executionNotCancelled) failed.push({ code: 'EXECUTION_CANCELLED', reason: 'Execution has been cancelled.' });
  if (!c.channelEnabled) failed.push({ code: 'CHANNEL_DISABLED', reason: 'Communication channel is disabled.' });
  if (!c.providerActive) failed.push({ code: 'PROVIDER_DISABLED', reason: 'Configured communication provider is inactive.' });
  if (!c.senderVerifiedOrNotRequired) failed.push({ code: 'SENDER_UNVERIFIED', reason: 'Sender identity is not verified.' });
  if (!c.customerExists) failed.push({ code: 'CUSTOMER_NOT_FOUND', reason: 'Customer record no longer exists or is archived.' });
  if (!c.contactValid) failed.push({ code: 'CONTACT_INVALID', reason: 'Recipient contact address failed format validation.' });
  if (!c.contactMatchesCustomer) failed.push({ code: 'CONTACT_MISMATCH', reason: 'Recipient contact is no longer associated with this customer.' });
  if (c.consentStatus === 'OPTED_OUT') failed.push({ code: 'CONSENT_OPTED_OUT', reason: 'Customer opted out after audience snapshot; dispatch blocked.' });
  else if (c.consentStatus === 'EXPIRED') failed.push({ code: 'CONSENT_EXPIRED', reason: 'Customer channel consent expired.' });
  else if (c.consentStatus !== 'OPTED_IN') failed.push({ code: 'CONSENT_UNSPECIFIED', reason: 'Channel-specific opt-in consent is missing or unspecified.' });
  if (c.isSuppressed) failed.push({ code: 'RECIPIENT_SUPPRESSED', reason: 'Recipient contact is on the channel suppression list (bounce/complaint/opt-out).' });
  if (!c.templateCompatible) failed.push({ code: 'TEMPLATE_INCOMPATIBLE', reason: 'Template is not approved or compatible with the selected provider.' });
  if (!c.contentValid) failed.push({ code: 'CONTENT_INVALID', reason: 'Rendered message content failed provider validation.' });
  if (c.alreadySubmitted) failed.push({ code: 'ALREADY_SUBMITTED', reason: 'Message has already been submitted to provider (idempotency guard).' });
  if (!c.providerSupportsMessageType) failed.push({ code: 'UNSUPPORTED_MESSAGE_TYPE', reason: 'Provider does not support this message type.' });
  if (!c.withinRateLimit) failed.push({ code: 'RATE_LIMIT_REACHED', reason: 'Organization or provider per-minute rate limit reached; deferred.', deferForRateLimit: true });

  return { allowed: failed.length === 0, failedChecks: failed };
}

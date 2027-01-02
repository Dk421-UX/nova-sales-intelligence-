export type ExecutionChannelType =
  | 'WHATSAPP_OFFICIAL'
  | 'WHATSAPP_OPENWA'
  | 'EMAIL_SMTP'
  | 'SMS_DLT'
  | 'TELEGRAM_BOT';

export type ProviderName =
  | 'meta_whatsapp'
  | 'openwa_gateway'
  | 'configurable_email'
  | 'india_dlt_sms'
  | 'telegram_bot'
  | 'mock_whatsapp'
  | 'mock_email'
  | 'mock_sms'
  | 'mock_telegram';

export type EmailCategory = 'MARKETING' | 'TRANSACTIONAL' | 'OPERATIONAL';

export type ProviderFailureClass = 'RETRYABLE' | 'NON_RETRYABLE' | 'UNCERTAIN';

export type NormalizedDeliveryStatus =
  | 'ACCEPTED'
  | 'SENT'
  | 'DELIVERED'
  | 'READ'
  | 'BOUNCED'
  | 'COMPLAINED'
  | 'REJECTED'
  | 'UNSUBSCRIBED'
  | 'FAILED'
  | 'UNKNOWN';

export interface ProviderCapabilities {
  supportsTemplates: boolean;
  requiresApprovedTemplateForMarketing: boolean;
  supportsDeliveryWebhooks: boolean;
  supportsReadReceipts: boolean;
  supportsInboundReplies: boolean;
  supportsIdempotencyKey: boolean;
  requiresExplicitChatAssociation: boolean;
  requiresDltForIndia: boolean;
  maxBodyChars: number;
  notes: string;
}

export interface DecryptedProviderRuntimeConfig {
  id: string;
  organizationId: string;
  channelType: ExecutionChannelType;
  providerName: ProviderName;
  displayLabel: string;
  isEnabled: boolean;
  isMock: boolean;
  senderIdentifier: string | null;
  senderVerified: boolean;
  businessAccountId: string | null;
  apiVersion: string | null;
  endpointUrl: string | null;
  rateLimitPerMinute: number;
  secretValue: string | null; // Decrypted server-side ONLY; NEVER returned to clients or logged
  webhookSecret: string | null; // Decrypted server-side ONLY
  metadata: Record<string, unknown>;
}

export interface ProviderConfigValidationResult {
  valid: boolean;
  liveReady: boolean;
  errors: string[];
  warnings: string[];
  regulatoryNotice?: string;
}

export interface SubmitMessageRequest {
  executionId: string;
  executionItemId: string;
  idempotencyKey: string;
  recipientAddress: string;
  subject?: string | null;
  bodyText: string;
  htmlBody?: string | null;
  emailCategory?: EmailCategory;
  providerTemplateName?: string | null;
  templateVariables?: string[];
  languageCode?: string;
  dltTemplateId?: string | null;
  isMarketing: boolean;
  config: DecryptedProviderRuntimeConfig;
  fetchImpl?: typeof fetch;
}

export interface SubmitMessageResponse {
  outcome: 'ACCEPTED' | 'FAILED' | 'UNCERTAIN';
  normalizedStatus: NormalizedDeliveryStatus;
  providerMessageId: string | null;
  providerRawStatus: string | null;
  failureClass?: ProviderFailureClass;
  errorCode?: string;
  errorMessage?: string;
  retryAfterSeconds?: number;
  latencyMs: number;
}

export interface NormalizedWebhookDeliveryEvent {
  kind: 'DELIVERY_EVENT';
  providerName: ProviderName;
  channelType: ExecutionChannelType;
  providerEventId: string;
  providerMessageId: string;
  normalizedStatus: NormalizedDeliveryStatus;
  rawStatus: string;
  eventTimestamp: string;
  senderIdentifierHint?: string | null;
  recipientHint?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  suppressRecipient?: boolean;
  suppressionReason?: 'HARD_BOUNCE' | 'SPAM_COMPLAINT' | 'UNSUBSCRIBE' | 'OPT_OUT' | null;
  safeMetadata: Record<string, unknown>;
}

export interface NormalizedWebhookInboundEvent {
  kind: 'INBOUND_MESSAGE';
  providerName: ProviderName;
  channelType: ExecutionChannelType;
  providerEventId: string;
  providerMessageId: string;
  senderContact: string;
  senderIdentifierHint?: string | null;
  messageType: 'TEXT' | 'OPT_OUT' | 'BUTTON' | 'OTHER';
  textBody: string;
  isOptOutCommand: boolean;
  optOutKeyword?: string | null;
  receivedAt: string;
  safeMetadata: Record<string, unknown>;
}

export type NormalizedWebhookEvent =
  | NormalizedWebhookDeliveryEvent
  | NormalizedWebhookInboundEvent;

export interface CommunicationProvider {
  readonly providerName: ProviderName;
  readonly channelType: ExecutionChannelType;
  readonly isMock: boolean;
  getCapabilities(): ProviderCapabilities;
  validateConfig(config: DecryptedProviderRuntimeConfig): ProviderConfigValidationResult;
  validateRecipient(recipientAddress: string): { valid: boolean; normalized: string | null; error?: string };
  validateMessage(req: Pick<SubmitMessageRequest, 'subject' | 'bodyText' | 'providerTemplateName' | 'isMarketing' | 'config' | 'dltTemplateId'>): { valid: boolean; errors: string[]; warnings: string[] };
  submitMessage(req: SubmitMessageRequest): Promise<SubmitMessageResponse>;
  verifyWebhookSignature(input: {
    rawBody: Buffer | string;
    headers: Record<string, string | string[] | undefined>;
    webhookSecret: string | null;
  }): { valid: boolean; reason?: string };
  parseWebhookPayload(payload: unknown): NormalizedWebhookEvent[];
}

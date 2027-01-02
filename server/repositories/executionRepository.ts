import crypto from 'crypto';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import { withPostgresTransaction } from '../db/postgres/transaction.ts';
import {
  ExecutionStatus,
  QueueItemState,
  TERMINAL_ITEM_STATES,
  assertValidExecutionTransition,
  computeRetryBackoffMs,
  evaluatePreDispatchChecks,
  maskContactAddress,
  normalizeSuppressionKey,
} from '../services/communications/executionEngine.ts';
import {
  decryptProviderSecret,
  encryptProviderSecret,
  isMasterEncryptionKeyConfigured,
} from '../services/communications/providers/credentialVault.ts';
import {
  getProviderAdapter,
  listSupportedProviderCatalog,
  resolveProviderForDispatch,
} from '../services/communications/providers/providerRegistry.ts';
import {
  fetchMetaWhatsAppTemplates,
  testProviderLiveConnection,
} from '../services/communications/providers/vendorOperations.ts';
import {
  DecryptedProviderRuntimeConfig,
  ExecutionChannelType,
  NormalizedWebhookEvent,
  ProviderName,
} from '../services/communications/providers/types.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { auditRepository } from './auditRepository.ts';
import { campaignStudioRepository } from './campaignStudioRepository.ts';
import { communicationRepository } from './communicationRepository.ts';
import { connectRepository } from './connectRepository.ts';
import { customerRepository } from './customerRepository.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from './types.ts';

function parseJsonSafe<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function getActor(ctx: ScopeContext): string {
  return ctx.source === 'staff' ? ctx.userId : 'system';
}

function assertPermissions(
  ctx: ScopeContext,
  required: Array<'org:read' | 'org:manage' | 'projects:read' | 'properties:read' | 'properties:write'>
): void {
  assertStaffContext(ctx);
  if (ctx.source !== 'staff') return;
  const perms = new Set(ctx.permissions || []);
  for (const perm of required) {
    if (!perms.has(perm)) {
      throw new TenantDomainError(403, 'PERMISSION_DENIED', `Authorization failed: missing '${perm}' permission.`);
    }
  }
}

async function recordExecAudit(
  ctx: ScopeContext,
  entry: { entityId: string; action: string; newValues?: Record<string, unknown> },
  pgDb?: any
) {
  if (isPostgresEnabled()) {
    await auditRepository.recordAuditLog(
      ctx,
      { entityType: 'CONFIG', entityId: entry.entityId, projectId: null, action: entry.action, newValues: entry.newValues },
      pgDb
    );
    return;
  }
  try {
    getDb()
      .prepare(
        `INSERT INTO audit_logs (id, entity_type, entity_id, project_id, action, new_values, performed_by, user_role, created_at)
         VALUES (?, 'CONFIG', ?, NULL, ?, ?, ?, ?, ?)`
      )
      .run(
        `aud_${crypto.randomUUID().slice(0, 12)}`,
        entry.entityId,
        entry.action,
        JSON.stringify(entry.newValues ?? {}),
        getActor(ctx),
        ctx.source === 'staff' ? ctx.roleKeys?.[0] || 'ADMIN' : 'SYSTEM',
        new Date().toISOString()
      );
  } catch {
    // Non-blocking audit insert in SQLite
  }
}

function sanitizeProviderRowForApi(r: any) {
  const adapter = getProviderAdapter(r.provider_name);
  return {
    id: r.id,
    organizationId: r.organization_id,
    channelType: r.channel_type as ExecutionChannelType,
    providerName: r.provider_name as ProviderName,
    displayLabel: r.display_label,
    isEnabled: Boolean(r.is_enabled),
    isMock: adapter.isMock,
    senderIdentifier: r.sender_identifier || null,
    senderVerified: Boolean(r.sender_verified),
    businessAccountId: r.business_account_id || null,
    apiVersion: r.api_version || null,
    endpointUrl: r.endpoint_url || null,
    hasSecretConfigured: Boolean(r.encrypted_secret),
    secretKeyId: r.secret_key_id || null,
    secretMaskedHint: r.secret_masked_hint || 'Not configured',
    hasWebhookSecretConfigured: Boolean(r.encrypted_webhook_secret),
    webhookSecretMaskedHint: r.webhook_secret_masked_hint || 'Not configured',
    capabilities: adapter.getCapabilities(),
    rateLimitPerMinute: Number(r.rate_limit_per_minute || 60),
    metadata: parseJsonSafe<Record<string, unknown>>(r.metadata_json, {}),
    updatedAt: r.updated_at,
  };
}

function decryptProviderRow(r: any): DecryptedProviderRuntimeConfig {
  const adapter = getProviderAdapter(r.provider_name);
  return {
    id: r.id,
    organizationId: r.organization_id,
    channelType: r.channel_type as ExecutionChannelType,
    providerName: r.provider_name as ProviderName,
    displayLabel: r.display_label,
    isEnabled: Boolean(r.is_enabled),
    isMock: adapter.isMock,
    senderIdentifier: r.sender_identifier || null,
    senderVerified: Boolean(r.sender_verified),
    businessAccountId: r.business_account_id || null,
    apiVersion: r.api_version || null,
    endpointUrl: r.endpoint_url || null,
    rateLimitPerMinute: Number(r.rate_limit_per_minute || 60),
    secretValue: decryptProviderSecret(r.encrypted_secret, r.secret_key_id),
    webhookSecret: decryptProviderSecret(r.encrypted_webhook_secret, r.webhook_secret_key_id),
    metadata: parseJsonSafe<Record<string, unknown>>(r.metadata_json, {}),
  };
}

function sanitizeExecutionItemForApi(r: any) {
  return {
    id: r.id,
    executionId: r.execution_id,
    customerId: r.customer_id || null,
    maskedRecipient: r.masked_recipient,
    channelType: r.channel_type,
    providerName: r.provider_name,
    templateVersion: r.template_version ?? null,
    providerTemplateName: r.provider_template_name || null,
    renderedSubject: r.rendered_subject || null,
    idempotencyKey: r.idempotency_key,
    consentRevalidationStatus: r.consent_revalidation_status,
    dispatchState: r.dispatch_state as QueueItemState,
    attemptCount: Number(r.attempt_count || 0),
    maxAttempts: Number(r.max_attempts || 3),
    claimedBy: r.claimed_by || null,
    leaseExpiresAt: r.lease_expires_at || null,
    nextRetryAt: r.next_retry_at || null,
    providerMessageId: r.provider_message_id || null,
    providerRawStatus: r.provider_raw_status || null,
    lastErrorClass: r.last_error_class || null,
    lastErrorCode: r.last_error_code || null,
    lastErrorMessage: r.last_error_message || null,
    processingLatencyMs: r.processing_latency_ms !== null && r.processing_latency_ms !== undefined ? Number(r.processing_latency_ms) : null,
    submittedAt: r.submitted_at || null,
    deliveredAt: r.delivered_at || null,
    readAt: r.read_at || null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export const executionRepository = {
  // =========================================================================
  // 1. PROVIDER ADMINISTRATION (ENCRYPTED CREDENTIALS, MASKED API OUTPUTS)
  // =========================================================================

  async listProviderConfigs(ctx: ScopeContext) {
    assertPermissions(ctx, ['org:read']);
    let rows: any[] = [];
    if (isPostgresEnabled()) {
      rows = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM comm_provider_configs WHERE organization_id = $1 ORDER BY channel_type ASC`,
          [ctx.organizationId]
        );
        return res.rows;
      });
    } else {
      rows = getDb()
        .prepare(`SELECT * FROM comm_provider_configs WHERE organization_id = ? ORDER BY channel_type ASC`)
        .all(ctx.organizationId) as any[];
    }
    return {
      masterKeyConfigured: isMasterEncryptionKeyConfigured(),
      supportedCatalog: listSupportedProviderCatalog(),
      configs: rows.map(sanitizeProviderRowForApi),
    };
  },

  async getDecryptedProviderConfig(ctx: ScopeContext, channelType: ExecutionChannelType): Promise<DecryptedProviderRuntimeConfig | null> {
    assertStaffContext(ctx);
    let row: any = null;
    if (isPostgresEnabled()) {
      row = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM comm_provider_configs WHERE organization_id = $1 AND channel_type = $2`,
          [ctx.organizationId, channelType]
        );
        return res.rows[0] || null;
      });
    } else {
      row = getDb()
        .prepare(`SELECT * FROM comm_provider_configs WHERE organization_id = ? AND channel_type = ?`)
        .get(ctx.organizationId, channelType);
    }
    return row ? decryptProviderRow(row) : null;
  },

  async upsertProviderConfig(
    ctx: ScopeContext,
    input: {
      channelType: ExecutionChannelType;
      providerName: ProviderName;
      displayLabel?: string;
      isEnabled?: boolean;
      senderIdentifier?: string | null;
      senderVerified?: boolean;
      businessAccountId?: string | null;
      apiVersion?: string | null;
      endpointUrl?: string | null;
      secretValue?: string | null;
      webhookSecret?: string | null;
      rateLimitPerMinute?: number;
      metadata?: Record<string, unknown>;
    }
  ) {
    assertPermissions(ctx, ['org:manage']);
    const adapter = getProviderAdapter(input.providerName);
    if (adapter.channelType !== input.channelType) {
      throw new TenantDomainError(
        400,
        'PROVIDER_CHANNEL_MISMATCH',
        `Provider '${input.providerName}' supports '${adapter.channelType}', not '${input.channelType}'.`
      );
    }

    // Preserve existing encrypted secrets if caller does not send replacement secrets
    let existing: any = null;
    if (isPostgresEnabled()) {
      existing = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM comm_provider_configs WHERE organization_id = $1 AND channel_type = $2`,
          [ctx.organizationId, input.channelType]
        );
        return res.rows[0] || null;
      });
    } else {
      existing = getDb()
        .prepare(`SELECT * FROM comm_provider_configs WHERE organization_id = ? AND channel_type = ?`)
        .get(ctx.organizationId, input.channelType);
    }

    const id = existing?.id || `prov_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const actor = getActor(ctx);
    const label = input.displayLabel?.trim() || existing?.display_label || `${input.providerName} (${input.channelType})`;
    const isEnabled = input.isEnabled !== undefined ? Boolean(input.isEnabled) : Boolean(existing?.is_enabled);
    const senderIdentifier = input.senderIdentifier !== undefined ? (input.senderIdentifier?.trim() || null) : existing?.sender_identifier || null;
    const senderVerified = input.senderVerified !== undefined ? Boolean(input.senderVerified) : Boolean(existing?.sender_verified);
    const businessAccountId = input.businessAccountId !== undefined ? (input.businessAccountId?.trim() || null) : existing?.business_account_id || null;
    const apiVersion = input.apiVersion !== undefined ? (input.apiVersion?.trim() || null) : existing?.api_version || null;
    const endpointUrl = input.endpointUrl !== undefined ? (input.endpointUrl?.trim() || null) : existing?.endpoint_url || null;
    const rateLimitPerMinute = Math.max(1, Math.min(10000, Math.round(Number(input.rateLimitPerMinute ?? existing?.rate_limit_per_minute ?? 60))));
    const metadata = input.metadata !== undefined ? input.metadata : parseJsonSafe<Record<string, unknown>>(existing?.metadata_json, {});

    let encSecret = existing?.encrypted_secret || null;
    let secretKeyId = existing?.secret_key_id || null;
    let secretHint = existing?.secret_masked_hint || null;
    if (input.secretValue && input.secretValue.trim()) {
      const env = encryptProviderSecret(input.secretValue);
      encSecret = env.ciphertext;
      secretKeyId = env.keyId;
      secretHint = env.maskedHint;
    }

    let encWebhook = existing?.encrypted_webhook_secret || null;
    let webhookKeyId = existing?.webhook_secret_key_id || null;
    let webhookHint = existing?.webhook_secret_masked_hint || null;
    if (input.webhookSecret && input.webhookSecret.trim()) {
      const env = encryptProviderSecret(input.webhookSecret);
      encWebhook = env.ciphertext;
      webhookKeyId = env.keyId;
      webhookHint = env.maskedHint;
    }

    const caps = adapter.getCapabilities();

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO comm_provider_configs (
             id, organization_id, channel_type, provider_name, display_label, is_enabled,
             sender_identifier, sender_verified, business_account_id, api_version, endpoint_url,
             encrypted_secret, secret_key_id, secret_masked_hint,
             encrypted_webhook_secret, webhook_secret_key_id, webhook_secret_masked_hint,
             capabilities_json, rate_limit_per_minute, metadata_json, updated_by, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, $9, $10, $11,
             $12, $13, $14,
             $15, $16, $17,
             $18::jsonb, $19, $20::jsonb, $21, $22::timestamptz, $22::timestamptz
           )
           ON CONFLICT (organization_id, channel_type) DO UPDATE SET
             provider_name = EXCLUDED.provider_name,
             display_label = EXCLUDED.display_label,
             is_enabled = EXCLUDED.is_enabled,
             sender_identifier = EXCLUDED.sender_identifier,
             sender_verified = EXCLUDED.sender_verified,
             business_account_id = EXCLUDED.business_account_id,
             api_version = EXCLUDED.api_version,
             endpoint_url = EXCLUDED.endpoint_url,
             encrypted_secret = EXCLUDED.encrypted_secret,
             secret_key_id = EXCLUDED.secret_key_id,
             secret_masked_hint = EXCLUDED.secret_masked_hint,
             encrypted_webhook_secret = EXCLUDED.encrypted_webhook_secret,
             webhook_secret_key_id = EXCLUDED.webhook_secret_key_id,
             webhook_secret_masked_hint = EXCLUDED.webhook_secret_masked_hint,
             capabilities_json = EXCLUDED.capabilities_json,
             rate_limit_per_minute = EXCLUDED.rate_limit_per_minute,
             metadata_json = EXCLUDED.metadata_json,
             updated_by = EXCLUDED.updated_by,
             updated_at = EXCLUDED.updated_at`,
          [
            id, ctx.organizationId, input.channelType, input.providerName, label, isEnabled,
            senderIdentifier, senderVerified, businessAccountId, apiVersion, endpointUrl,
            encSecret, secretKeyId, secretHint,
            encWebhook, webhookKeyId, webhookHint,
            JSON.stringify(caps), rateLimitPerMinute, JSON.stringify(metadata), actor, now,
          ]
        );
        await recordExecAudit(ctx, { entityId: id, action: 'COMM_PROVIDER_CONFIGURED', newValues: { channelType: input.channelType, providerName: input.providerName, isEnabled, senderVerified } }, db);
      });
    } else {
      getDb()
        .prepare(
          `INSERT INTO comm_provider_configs (
             id, organization_id, channel_type, provider_name, display_label, is_enabled,
             sender_identifier, sender_verified, business_account_id, api_version, endpoint_url,
             encrypted_secret, secret_key_id, secret_masked_hint,
             encrypted_webhook_secret, webhook_secret_key_id, webhook_secret_masked_hint,
             capabilities_json, rate_limit_per_minute, metadata_json, updated_by, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(organization_id, channel_type) DO UPDATE SET
             provider_name = excluded.provider_name,
             display_label = excluded.display_label,
             is_enabled = excluded.is_enabled,
             sender_identifier = excluded.sender_identifier,
             sender_verified = excluded.sender_verified,
             business_account_id = excluded.business_account_id,
             api_version = excluded.api_version,
             endpoint_url = excluded.endpoint_url,
             encrypted_secret = excluded.encrypted_secret,
             secret_key_id = excluded.secret_key_id,
             secret_masked_hint = excluded.secret_masked_hint,
             encrypted_webhook_secret = excluded.encrypted_webhook_secret,
             webhook_secret_key_id = excluded.webhook_secret_key_id,
             webhook_secret_masked_hint = excluded.webhook_secret_masked_hint,
             capabilities_json = excluded.capabilities_json,
             rate_limit_per_minute = excluded.rate_limit_per_minute,
             metadata_json = excluded.metadata_json,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at`
        )
        .run(
          id, ctx.organizationId, input.channelType, input.providerName, label, isEnabled ? 1 : 0,
          senderIdentifier, senderVerified ? 1 : 0, businessAccountId, apiVersion, endpointUrl,
          encSecret, secretKeyId, secretHint,
          encWebhook, webhookKeyId, webhookHint,
          JSON.stringify(caps), rateLimitPerMinute, JSON.stringify(metadata), actor, now, now
        );
      await recordExecAudit(ctx, { entityId: id, action: 'COMM_PROVIDER_CONFIGURED', newValues: { channelType: input.channelType, providerName: input.providerName, isEnabled, senderVerified } });
    }

    const updated = (await this.listProviderConfigs(ctx)).configs.find(c => c.channelType === input.channelType);
    const decrypted = await this.getDecryptedProviderConfig(ctx, input.channelType);
    const validation = decrypted ? adapter.validateConfig(decrypted) : null;
    return { config: updated, validation };
  },

  async validateProviderConfig(ctx: ScopeContext, channelType: ExecutionChannelType) {
    assertPermissions(ctx, ['org:read']);
    const decrypted = await this.getDecryptedProviderConfig(ctx, channelType);
    if (!decrypted) {
      return {
        configured: false,
        validation: { valid: false, liveReady: false, errors: [`No provider configured for channel ${channelType}.`], warnings: [] },
      };
    }
    const adapter = getProviderAdapter(decrypted.providerName);
    return {
      configured: true,
      providerName: decrypted.providerName,
      isMock: adapter.isMock,
      validation: adapter.validateConfig(decrypted),
    };
  },

  async testProviderConnection(
    ctx: ScopeContext,
    channelType: ExecutionChannelType,
    fetchImpl?: typeof fetch
  ) {
    assertPermissions(ctx, ['org:manage']);
    const decrypted = await this.getDecryptedProviderConfig(ctx, channelType);
    if (!decrypted) {
      throw new TenantDomainError(404, 'PROVIDER_NOT_CONFIGURED', `No provider is configured for channel ${channelType}.`);
    }
    const result = await testProviderLiveConnection(decrypted, fetchImpl);
    const now = new Date().toISOString();
    const nextMeta = {
      ...decrypted.metadata,
      lastVerifiedAt: now,
      lastVerificationOk: result.ok,
      lastVerificationDetail: result.detail,
      verifiedIdentity: result.verifiedIdentity || null,
    };
    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `UPDATE comm_provider_configs
           SET sender_verified = CASE WHEN $3 THEN TRUE ELSE sender_verified END,
               metadata_json = $4::jsonb,
               updated_at = $5::timestamptz
           WHERE organization_id = $1 AND channel_type = $2`,
          [ctx.organizationId, channelType, result.ok && !decrypted.isMock, JSON.stringify(nextMeta), now]
        );
        await recordExecAudit(ctx, { entityId: decrypted.id, action: 'COMM_PROVIDER_TESTED', newValues: { channelType, ok: result.ok, vendor: result.vendor } }, db);
      });
    } else {
      getDb()
        .prepare(
          `UPDATE comm_provider_configs
           SET sender_verified = CASE WHEN ? = 1 THEN 1 ELSE sender_verified END,
               metadata_json = ?,
               updated_at = ?
           WHERE organization_id = ? AND channel_type = ?`
        )
        .run(result.ok && !decrypted.isMock ? 1 : 0, JSON.stringify(nextMeta), now, ctx.organizationId, channelType);
      await recordExecAudit(ctx, { entityId: decrypted.id, action: 'COMM_PROVIDER_TESTED', newValues: { channelType, ok: result.ok, vendor: result.vendor } });
    }
    return { testResult: result };
  },

  async sendProviderTestMessage(
    ctx: ScopeContext,
    channelType: ExecutionChannelType,
    input: {
      recipientAddress: string;
      subject?: string | null;
      bodyText: string;
      htmlBody?: string | null;
      providerTemplateName?: string | null;
      dltTemplateId?: string | null;
    },
    fetchImpl?: typeof fetch
  ) {
    assertPermissions(ctx, ['org:manage']);
    const decrypted = await this.getDecryptedProviderConfig(ctx, channelType);
    if (!decrypted) {
      throw new TenantDomainError(404, 'PROVIDER_NOT_CONFIGURED', `No provider is configured for channel ${channelType}.`);
    }
    const adapter = resolveProviderForDispatch(decrypted, Boolean(fetchImpl));
    const res = await adapter.submitMessage({
      executionId: `test_${crypto.randomUUID().slice(0, 8)}`,
      executionItemId: `test_item_${crypto.randomUUID().slice(0, 8)}`,
      idempotencyKey: `test:${ctx.organizationId}:${channelType}:${Date.now()}`,
      recipientAddress: input.recipientAddress,
      subject: input.subject || 'VIYAAN AI Integration Test Message',
      bodyText: input.bodyText,
      htmlBody: input.htmlBody || null,
      providerTemplateName: input.providerTemplateName || null,
      dltTemplateId: input.dltTemplateId || null,
      isMarketing: false,
      config: decrypted,
      fetchImpl,
    });
    await recordExecAudit(ctx, {
      entityId: decrypted.id,
      action: 'COMM_PROVIDER_TEST_MESSAGE',
      newValues: { channelType, outcome: res.outcome, normalizedStatus: res.normalizedStatus, errorCode: res.errorCode || null },
    });
    return { result: res };
  },

  async syncWhatsAppTemplates(ctx: ScopeContext, fetchImpl?: typeof fetch) {
    assertPermissions(ctx, ['org:read']);
    const decrypted = await this.getDecryptedProviderConfig(ctx, 'WHATSAPP_OFFICIAL');
    if (!decrypted) {
      return { ok: false, templates: [], detail: 'WhatsApp provider is not configured.' };
    }
    return fetchMetaWhatsAppTemplates(decrypted, fetchImpl);
  },

  async disconnectProviderConfig(ctx: ScopeContext, channelType: ExecutionChannelType) {
    assertPermissions(ctx, ['org:manage']);
    const now = new Date().toISOString();
    const actor = getActor(ctx);
    const existing = await this.getDecryptedProviderConfig(ctx, channelType);
    if (!existing) {
      throw new TenantDomainError(404, 'PROVIDER_NOT_CONFIGURED', `No provider configured for channel ${channelType}.`);
    }
    const cleanMeta = {
      ...existing.metadata,
      disconnectedAt: now,
      lastVerificationOk: false,
      lastVerificationDetail: 'Disconnected by administrator; encrypted credentials wiped.',
    };
    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `UPDATE comm_provider_configs
           SET is_enabled = FALSE,
               sender_verified = FALSE,
               encrypted_secret = NULL,
               secret_key_id = NULL,
               secret_masked_hint = NULL,
               encrypted_webhook_secret = NULL,
               webhook_secret_key_id = NULL,
               webhook_secret_masked_hint = NULL,
               metadata_json = $3::jsonb,
               updated_by = $4,
               updated_at = $5::timestamptz
           WHERE organization_id = $1 AND channel_type = $2`,
          [ctx.organizationId, channelType, JSON.stringify(cleanMeta), actor, now]
        );
        await recordExecAudit(ctx, { entityId: existing.id, action: 'COMM_PROVIDER_DISCONNECTED', newValues: { channelType, providerName: existing.providerName } }, db);
      });
    } else {
      getDb()
        .prepare(
          `UPDATE comm_provider_configs
           SET is_enabled = 0,
               sender_verified = 0,
               encrypted_secret = NULL,
               secret_key_id = NULL,
               secret_masked_hint = NULL,
               encrypted_webhook_secret = NULL,
               webhook_secret_key_id = NULL,
               webhook_secret_masked_hint = NULL,
               metadata_json = ?,
               updated_by = ?,
               updated_at = ?
           WHERE organization_id = ? AND channel_type = ?`
        )
        .run(JSON.stringify(cleanMeta), actor, now, ctx.organizationId, channelType);
      await recordExecAudit(ctx, { entityId: existing.id, action: 'COMM_PROVIDER_DISCONNECTED', newValues: { channelType, providerName: existing.providerName } });
    }
    try {
      const { notificationIntelligenceService } = await import('../services/notifications/notificationIntelligenceService.ts');
      await notificationIntelligenceService.emitNotification(ctx, {
        audienceType: 'STAFF',
        eventType: 'INTEGRATION_DISCONNECTED',
        priority: 'IMPORTANT',
        title: `${channelType.replace(/_/g, ' ')} Integration Disconnected`,
        body: `An administrator disconnected ${existing.displayLabel} and wiped stored credentials.`,
        deepLink: `/workspaces/${ctx.organizationId}/integrations`,
      });
    } catch {}
    return { disconnected: true, channelType };
  },

  // =========================================================================
  // 2. PREFLIGHT VALIDATION & EXECUTION CREATION
  // =========================================================================

  async loadSuppressionSet(ctx: ScopeContext, channelType: ExecutionChannelType): Promise<Set<string>> {
    let rows: any[] = [];
    if (isPostgresEnabled()) {
      rows = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT normalized_contact FROM comm_suppressions WHERE organization_id = $1 AND channel_type = $2`,
          [ctx.organizationId, channelType]
        );
        return res.rows;
      });
    } else {
      rows = getDb()
        .prepare(`SELECT normalized_contact FROM comm_suppressions WHERE organization_id = ? AND channel_type = ?`)
        .all(ctx.organizationId, channelType) as any[];
    }
    return new Set(rows.map(r => String(r.normalized_contact)));
  },

  async preflightCampaignExecution(
    ctx: ScopeContext,
    campaignId: string,
    options: { providerTemplateName?: string | null; dltTemplateId?: string | null } = {}
  ) {
    assertPermissions(ctx, ['org:read', 'projects:read', 'properties:read']);
    const detail = await campaignStudioRepository.getCampaignDetail(ctx, campaignId);
    const camp = detail.campaign;
    const snap = detail.latestSnapshot;
    const channelType = camp.primary_channel as ExecutionChannelType;

    const blockingErrors: string[] = [];
    const warnings: string[] = [];

    if (camp.status !== 'READY_FOR_EXECUTION' && camp.status !== 'APPROVED') {
      blockingErrors.push(`Campaign status is '${camp.status}'. Campaign must be APPROVED or READY_FOR_EXECUTION before execution.`);
    }
    if (!snap) {
      blockingErrors.push('Campaign has no immutable audience snapshot.');
    }

    const providerCfg = await this.getDecryptedProviderConfig(ctx, channelType);
    let providerValidation: any = null;
    if (!providerCfg) {
      blockingErrors.push(`No communication provider is configured for channel ${channelType}.`);
    } else {
      const adapter = getProviderAdapter(providerCfg.providerName);
      if (!providerCfg.isEnabled) blockingErrors.push(`Provider '${providerCfg.providerName}' is currently disabled.`);
      providerValidation = adapter.validateConfig(providerCfg);
      for (const e of providerValidation.errors) blockingErrors.push(e);
      for (const w of providerValidation.warnings) warnings.push(w);
      const msgVal = adapter.validateMessage({
        subject: camp.subject_template,
        bodyText: camp.body_template,
        providerTemplateName: options.providerTemplateName || null,
        dltTemplateId: options.dltTemplateId || null,
        isMarketing: true,
        config: providerCfg,
      });
      for (const e of msgVal.errors) blockingErrors.push(e);
      for (const w of msgVal.warnings) warnings.push(w);
    }

    // Live consent & suppression revalidation against snapshot eligible members
    const [consentsRaw, suppressions] = await Promise.all([
      communicationRepository.listConsents(ctx, channelType as any).catch(() => []),
      this.loadSuppressionSet(ctx, channelType),
    ]);
    const consentByCust = new Map<string, string>();
    for (const c of consentsRaw as any[]) {
      consentByCust.set(String(c.customer_id), String(c.consent_status || 'UNSPECIFIED').toUpperCase());
    }

    const snapshotMembers: any[] = snap?.members_snapshot || [];
    let liveEligible = 0;
    let optedOutNow = 0;
    let missingConsentNow = 0;
    let suppressedNow = 0;
    let invalidContacts = 0;

    for (const m of snapshotMembers) {
      if (!m.eligible) continue;
      const c360 = await customerRepository.getCustomer360(ctx, m.customerId);
      if (!c360) {
        invalidContacts++;
        continue;
      }
      const contactAddr = this.pickChannelContact(channelType, c360.contacts || [], c360.preferences);
      if (!contactAddr) {
        invalidContacts++;
        continue;
      }
      const liveConsent = consentByCust.get(m.customerId) || 'UNSPECIFIED';
      if (liveConsent === 'OPTED_OUT') {
        optedOutNow++;
        continue;
      }
      if (liveConsent !== 'OPTED_IN') {
        missingConsentNow++;
        continue;
      }
      if (suppressions.has(normalizeSuppressionKey(channelType, contactAddr))) {
        suppressedNow++;
        continue;
      }
      liveEligible++;
    }

    if (liveEligible === 0) {
      blockingErrors.push('Zero recipients passed live preflight consent, contact, and suppression revalidation.');
    }
    if (optedOutNow > 0) {
      warnings.push(`${optedOutNow} recipient(s) opted out AFTER the Stage 5.5 audience snapshot and will be excluded.`);
    }
    if (suppressedNow > 0) {
      warnings.push(`${suppressedNow} recipient(s) are on the channel suppression list and will be excluded.`);
    }

    return {
      readyToExecute: blockingErrors.length === 0,
      campaignId: camp.id,
      campaignName: camp.name,
      campaignStatus: camp.status,
      audienceSnapshotId: snap?.id || null,
      channelType,
      providerName: providerCfg?.providerName || null,
      isMockProvider: providerCfg?.isMock ?? false,
      totalSnapshotAudience: snapshotMembers.length,
      liveEligibleCount: liveEligible,
      excludedCount: snapshotMembers.length - liveEligible,
      optedOutNow,
      missingConsentNow,
      suppressedNow,
      invalidContacts,
      providerValidation,
      blockingErrors,
      warnings,
    };
  },

  pickChannelContact(channelType: ExecutionChannelType, contacts: any[], preferences?: any): string | null {
    if (channelType === 'TELEGRAM_BOT') {
      const custom = parseJsonSafe<Record<string, unknown>>(preferences?.custom_preferences, {});
      const chatId = custom.telegramChatId || custom.telegram_chat_id;
      return chatId ? String(chatId).trim() : null;
    }
    const wantPhone = channelType === 'WHATSAPP_OFFICIAL' || channelType === 'SMS_DLT';
    for (const ct of contacts) {
      const type = String(ct.contact_type || '').toUpperCase();
      const val = String(ct.normalized_value || ct.raw_value || '').trim();
      if (!val) continue;
      if (wantPhone && type.includes('PHONE')) return val;
      if (!wantPhone && type.includes('EMAIL')) return val.toLowerCase();
    }
    return null;
  },

  async createExecution(
    ctx: ScopeContext,
    input: {
      campaignId: string;
      idempotencyKey?: string;
      maxAttempts?: number;
      rateLimitPerMinute?: number;
      providerTemplateName?: string | null;
      dltTemplateId?: string | null;
    }
  ) {
    assertPermissions(ctx, ['org:read', 'projects:read', 'properties:read', 'properties:write']);
    const idempotencyKey = (input.idempotencyKey || `exec_key_${input.campaignId}_${Date.now()}`).trim();

    // Idempotent duplicate execution request check
    const existingByKey = await this.findExecutionByIdempotencyKey(ctx, idempotencyKey);
    if (existingByKey) {
      return { deduplicated: true, ...(await this.getExecutionDetail(ctx, existingByKey.id)) };
    }

    const preflight = await this.preflightCampaignExecution(ctx, input.campaignId, {
      providerTemplateName: input.providerTemplateName,
      dltTemplateId: input.dltTemplateId,
    });
    if (!preflight.readyToExecute) {
      throw new TenantDomainError(
        400,
        'EXECUTION_PREFLIGHT_BLOCKED',
        `Execution preflight failed: ${preflight.blockingErrors.join(' ')}`
      );
    }

    const detail = await campaignStudioRepository.getCampaignDetail(ctx, input.campaignId);
    const camp = detail.campaign;
    const snap = detail.latestSnapshot!;
    const channelType = camp.primary_channel as ExecutionChannelType;
    const providerCfg = (await this.getDecryptedProviderConfig(ctx, channelType))!;
    const latestApproval = (detail.approvalHistory || []).find((h: any) => h.action === 'APPROVE');

    const execId = `exec_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const actor = getActor(ctx);
    const maxAttempts = Math.max(1, Math.min(10, Number(input.maxAttempts || 3)));
    const rateLimit = Math.max(1, Math.min(10000, Number(input.rateLimitPerMinute || providerCfg.rateLimitPerMinute || 60)));

    // Materialize queue items ONLY for eligible snapshot members using verified Customer 360 personalization
    const eligibleSnapMembers = (snap.members_snapshot || []).filter((m: any) => m.eligible);
    const itemsToInsert: Array<{
      id: string;
      customerId: string;
      recipientContact: string;
      maskedRecipient: string;
      renderedSubject: string | null;
      renderedBody: string;
      idempotencyKey: string;
    }> = [];

    for (const m of eligibleSnapMembers) {
      const c360 = await customerRepository.getCustomer360(ctx, m.customerId);
      if (!c360) continue;
      const contact = this.pickChannelContact(channelType, c360.contacts || [], c360.preferences);
      if (!contact) continue;
      const pers = await campaignStudioRepository.previewCustomerPersonalization(ctx, {
        campaignId: camp.id,
        customerIds: [m.customerId],
      });
      const rendered = pers.previews[0]?.preview;
      if (!rendered) continue;

      itemsToInsert.push({
        id: `exi_${crypto.randomUUID().slice(0, 12)}`,
        customerId: m.customerId,
        recipientContact: contact,
        maskedRecipient: maskContactAddress(channelType, contact),
        renderedSubject: rendered.renderedSubject,
        renderedBody: rendered.renderedBody,
        idempotencyKey: `${execId}:${m.customerId}:${channelType}`,
      });
    }

    const execConfigSnap = {
      providerTemplateName: input.providerTemplateName || null,
      dltTemplateId: input.dltTemplateId || null,
      languageCode: camp.language_code || 'en',
      templateVersion: camp.template_version ?? null,
    };

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO comm_executions (
             id, organization_id, campaign_id, audience_snapshot_id, approval_history_id,
             channel_type, provider_config_id, provider_name, status, idempotency_key,
             execution_config_snapshot, preflight_summary, total_items, max_attempts, rate_limit_per_minute,
             created_by, approved_by, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $8, 'PREFLIGHT_PASSED', $9,
             $10::jsonb, $11::jsonb, $12, $13, $14,
             $15, $16, $17::timestamptz, $17::timestamptz
           )`,
          [
            execId, ctx.organizationId, camp.id, snap.id, latestApproval?.id || null,
            channelType, providerCfg.id, providerCfg.providerName, idempotencyKey,
            JSON.stringify(execConfigSnap), JSON.stringify(preflight), itemsToInsert.length, maxAttempts, rateLimit,
            actor, camp.approved_by || null, now,
          ]
        );
        for (const it of itemsToInsert) {
          await db.query(
            `INSERT INTO comm_execution_items (
               id, organization_id, execution_id, customer_id, recipient_contact, masked_recipient,
               channel_type, provider_name, template_version, provider_template_name,
               rendered_subject, rendered_body, idempotency_key, dispatch_state, max_attempts, created_at, updated_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10,
               $11, $12, $13, 'PENDING', $14, $15::timestamptz, $15::timestamptz
             ) ON CONFLICT (organization_id, idempotency_key) DO NOTHING`,
            [
              it.id, ctx.organizationId, execId, it.customerId, it.recipientContact, it.maskedRecipient,
              channelType, providerCfg.providerName, camp.template_version ?? null, input.providerTemplateName || null,
              it.renderedSubject, it.renderedBody, it.idempotencyKey, maxAttempts, now,
            ]
          );
        }
        await recordExecAudit(ctx, { entityId: execId, action: 'COMM_EXECUTION_CREATED', newValues: { campaignId: camp.id, totalItems: itemsToInsert.length, providerName: providerCfg.providerName } }, db);
      });
    } else {
      const db = getDb();
      db.transaction(() => {
        db.prepare(
          `INSERT INTO comm_executions (
             id, organization_id, campaign_id, audience_snapshot_id, approval_history_id,
             channel_type, provider_config_id, provider_name, status, idempotency_key,
             execution_config_snapshot, preflight_summary, total_items, max_attempts, rate_limit_per_minute,
             created_by, approved_by, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PREFLIGHT_PASSED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          execId, ctx.organizationId, camp.id, snap.id, latestApproval?.id || null,
          channelType, providerCfg.id, providerCfg.providerName, idempotencyKey,
          JSON.stringify(execConfigSnap), JSON.stringify(preflight), itemsToInsert.length, maxAttempts, rateLimit,
          actor, camp.approved_by || null, now, now
        );
        const insItem = db.prepare(
          `INSERT OR IGNORE INTO comm_execution_items (
             id, organization_id, execution_id, customer_id, recipient_contact, masked_recipient,
             channel_type, provider_name, template_version, provider_template_name,
             rendered_subject, rendered_body, idempotency_key, dispatch_state, max_attempts, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`
        );
        for (const it of itemsToInsert) {
          insItem.run(
            it.id, ctx.organizationId, execId, it.customerId, it.recipientContact, it.maskedRecipient,
            channelType, providerCfg.providerName, camp.template_version ?? null, input.providerTemplateName || null,
            it.renderedSubject, it.renderedBody, it.idempotencyKey, maxAttempts, now, now
          );
        }
      })();
      await recordExecAudit(ctx, { entityId: execId, action: 'COMM_EXECUTION_CREATED', newValues: { campaignId: camp.id, totalItems: itemsToInsert.length, providerName: providerCfg.providerName } });
    }

    return { deduplicated: false, ...(await this.getExecutionDetail(ctx, execId)) };
  },

  async findExecutionByIdempotencyKey(ctx: ScopeContext, idempotencyKey: string) {
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM comm_executions WHERE organization_id = $1 AND idempotency_key = $2`,
          [ctx.organizationId, idempotencyKey]
        );
        return res.rows[0] || null;
      });
    }
    return getDb()
      .prepare(`SELECT * FROM comm_executions WHERE organization_id = ? AND idempotency_key = ?`)
      .get(ctx.organizationId, idempotencyKey) as any;
  },

  async listExecutions(ctx: ScopeContext, filters: { status?: string; limit?: number } = {}) {
    assertPermissions(ctx, ['org:read']);
    const limit = Math.max(1, Math.min(200, filters.limit || 50));
    let rows: any[] = [];
    if (isPostgresEnabled()) {
      rows = await runScopedRead(ctx, async db => {
        const clauses = ['organization_id = $1'];
        const params: unknown[] = [ctx.organizationId];
        if (filters.status) {
          params.push(filters.status);
          clauses.push(`status = $${params.length}`);
        }
        params.push(limit);
        const res = await db.query<any>(
          `SELECT * FROM comm_executions WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT $${params.length}`,
          params
        );
        return res.rows;
      });
    } else {
      const clauses = ['organization_id = ?'];
      const params: unknown[] = [ctx.organizationId];
      if (filters.status) {
        clauses.push('status = ?');
        params.push(filters.status);
      }
      params.push(limit);
      rows = getDb()
        .prepare(`SELECT * FROM comm_executions WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
        .all(...params) as any[];
    }
    return rows.map(r => ({
      ...r,
      execution_config_snapshot: parseJsonSafe(r.execution_config_snapshot, {}),
      preflight_summary: parseJsonSafe(r.preflight_summary, {}),
    }));
  },

  async getExecutionDetail(ctx: ScopeContext, executionId: string) {
    assertPermissions(ctx, ['org:read']);
    let exec: any = null;
    let items: any[] = [];
    let events: any[] = [];

    if (isPostgresEnabled()) {
      await runScopedRead(ctx, async db => {
        const [eRes, iRes, evRes] = await Promise.all([
          db.query<any>(`SELECT * FROM comm_executions WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, executionId]),
          db.query<any>(`SELECT * FROM comm_execution_items WHERE organization_id = $1 AND execution_id = $2 ORDER BY created_at ASC LIMIT 300`, [ctx.organizationId, executionId]),
          db.query<any>(`SELECT * FROM comm_delivery_events WHERE organization_id = $1 AND execution_id = $2 ORDER BY event_timestamp DESC LIMIT 200`, [ctx.organizationId, executionId]),
        ]);
        exec = eRes.rows[0] || null;
        items = iRes.rows;
        events = evRes.rows;
      });
    } else {
      const db = getDb();
      exec = db.prepare(`SELECT * FROM comm_executions WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, executionId);
      items = db.prepare(`SELECT * FROM comm_execution_items WHERE organization_id = ? AND execution_id = ? ORDER BY created_at ASC LIMIT 300`).all(ctx.organizationId, executionId) as any[];
      events = db.prepare(`SELECT * FROM comm_delivery_events WHERE organization_id = ? AND execution_id = ? ORDER BY event_timestamp DESC LIMIT 200`).all(ctx.organizationId, executionId) as any[];
    }

    if (!exec) throw new TenantDomainError(404, 'EXECUTION_NOT_FOUND', 'Communication execution not found in this organization.');

    const stateCounts: Record<string, number> = {};
    for (const it of items) {
      stateCounts[it.dispatch_state] = (stateCounts[it.dispatch_state] || 0) + 1;
    }

    return {
      execution: {
        ...exec,
        execution_config_snapshot: parseJsonSafe(exec.execution_config_snapshot, {}),
        preflight_summary: parseJsonSafe(exec.preflight_summary, {}),
      },
      stateCounts,
      items: items.map(sanitizeExecutionItemForApi),
      deliveryEvents: events.map(ev => ({ ...ev, safe_metadata: parseJsonSafe(ev.safe_metadata, {}) })),
    };
  },

  // =========================================================================
  // 3. EXECUTION CONTROLS (START, PAUSE, RESUME, CANCEL)
  // =========================================================================

  async controlExecution(
    ctx: ScopeContext,
    executionId: string,
    action: 'START' | 'PAUSE' | 'RESUME' | 'CANCEL',
    reason?: string | null
  ) {
    assertPermissions(ctx, ['org:manage']);
    const { execution: cur } = await this.getExecutionDetail(ctx, executionId);
    const prevStatus = cur.status as ExecutionStatus;
    const now = new Date().toISOString();
    const actor = getActor(ctx);

    let nextStatus: ExecutionStatus = prevStatus;
    if (action === 'START' || action === 'RESUME') {
      assertValidExecutionTransition(prevStatus, 'RUNNING');
      // Revalidate provider active & campaign still approved before start/resume
      const campDet = await campaignStudioRepository.getCampaignDetail(ctx, cur.campaign_id);
      if (campDet.campaign.status !== 'READY_FOR_EXECUTION' && campDet.campaign.status !== 'APPROVED') {
        throw new TenantDomainError(409, 'CAMPAIGN_AUTHORIZATION_REVOKED', `Campaign status is '${campDet.campaign.status}'; cannot start or resume execution.`);
      }
      const prov = await this.getDecryptedProviderConfig(ctx, cur.channel_type as ExecutionChannelType);
      if (!prov || !prov.isEnabled) {
        throw new TenantDomainError(400, 'PROVIDER_DISABLED', `Provider for ${cur.channel_type} is disabled.`);
      }
      nextStatus = 'RUNNING';
    } else if (action === 'PAUSE') {
      assertValidExecutionTransition(prevStatus, 'PAUSED');
      nextStatus = 'PAUSED';
    } else if (action === 'CANCEL') {
      assertValidExecutionTransition(prevStatus, 'CANCELLED');
      nextStatus = 'CANCELLED';
    }

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `UPDATE comm_executions
           SET status = $3,
               started_by = CASE WHEN $4 = 'START' THEN $5 ELSE started_by END,
               started_at = CASE WHEN $4 = 'START' AND started_at IS NULL THEN $6::timestamptz ELSE started_at END,
               paused_at = CASE WHEN $4 = 'PAUSE' THEN $6::timestamptz ELSE paused_at END,
               cancelled_at = CASE WHEN $4 = 'CANCEL' THEN $6::timestamptz ELSE cancelled_at END,
               cancel_reason = CASE WHEN $4 = 'CANCEL' THEN $7 ELSE cancel_reason END,
               updated_at = $6::timestamptz
           WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, executionId, nextStatus, action, actor, now, reason?.trim() || null]
        );
        if (action === 'CANCEL') {
          // Cancel ONLY unsent items; preserve SUBMITTED / DELIVERED / READ items accurately!
          await db.query(
            `UPDATE comm_execution_items
             SET dispatch_state = 'CANCELLED', claimed_by = NULL, lease_expires_at = NULL, updated_at = $3::timestamptz
             WHERE organization_id = $1 AND execution_id = $2
               AND dispatch_state IN ('PENDING', 'SCHEDULED', 'RETRY_WAIT', 'CLAIMED')`,
            [ctx.organizationId, executionId, now]
          );
        }
        await recordExecAudit(ctx, { entityId: executionId, action: `COMM_EXECUTION_${action}`, newValues: { previousStatus: prevStatus, newStatus: nextStatus, reason: reason || null } }, db);
      });
    } else {
      const db = getDb();
      db.transaction(() => {
        db.prepare(
          `UPDATE comm_executions
           SET status = ?,
               started_by = CASE WHEN ? = 'START' THEN ? ELSE started_by END,
               started_at = CASE WHEN ? = 'START' AND started_at IS NULL THEN ? ELSE started_at END,
               paused_at = CASE WHEN ? = 'PAUSE' THEN ? ELSE paused_at END,
               cancelled_at = CASE WHEN ? = 'CANCEL' THEN ? ELSE cancelled_at END,
               cancel_reason = CASE WHEN ? = 'CANCEL' THEN ? ELSE cancel_reason END,
               updated_at = ?
           WHERE organization_id = ? AND id = ?`
        ).run(nextStatus, action, actor, action, now, action, now, action, now, action, reason?.trim() || null, now, ctx.organizationId, executionId);
        if (action === 'CANCEL') {
          db.prepare(
            `UPDATE comm_execution_items
             SET dispatch_state = 'CANCELLED', claimed_by = NULL, lease_expires_at = NULL, updated_at = ?
             WHERE organization_id = ? AND execution_id = ?
               AND dispatch_state IN ('PENDING', 'SCHEDULED', 'RETRY_WAIT', 'CLAIMED')`
          ).run(now, ctx.organizationId, executionId);
        }
      })();
      await recordExecAudit(ctx, { entityId: executionId, action: `COMM_EXECUTION_${action}`, newValues: { previousStatus: prevStatus, newStatus: nextStatus, reason: reason || null } });
    }

    return this.getExecutionDetail(ctx, executionId);
  },

  // =========================================================================
  // 4. DURABLE WORKER: ATOMIC CLAIMING, STALE LEASE RECOVERY, 20-POINT DISPATCH
  // =========================================================================

  async recoverStaleLeases(ctx: ScopeContext, executionId?: string, nowIso = new Date().toISOString()) {
    assertStaffContext(ctx);
    let recoveredToPending = 0;
    let markedUnknown = 0;

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        const execClause = executionId ? 'AND execution_id = $3' : '';
        const params = executionId ? [ctx.organizationId, nowIso, executionId] : [ctx.organizationId, nowIso];
        // Crashed while CLAIMED (before provider network call) -> safe to release back to PENDING
        const r1 = await db.query(
          `UPDATE comm_execution_items
           SET dispatch_state = 'PENDING', claimed_by = NULL, lease_expires_at = NULL, updated_at = $2::timestamptz
           WHERE organization_id = $1 AND dispatch_state = 'CLAIMED' AND lease_expires_at IS NOT NULL AND lease_expires_at <= $2::timestamptz ${execClause}`,
          params
        );
        recoveredToPending = r1.rowCount || 0;
        // Crashed while PROCESSING (provider call may have succeeded!) -> mark UNKNOWN for reconciliation (NEVER blind resend!)
        const r2 = await db.query(
          `UPDATE comm_execution_items
           SET dispatch_state = 'UNKNOWN', claimed_by = NULL, lease_expires_at = NULL,
               last_error_class = 'UNCERTAIN', last_error_code = 'WORKER_CRASH_DURING_PROCESSING',
               last_error_message = 'Worker lease expired during active provider submission; marked UNKNOWN to prevent duplicate dispatch.',
               updated_at = $2::timestamptz
           WHERE organization_id = $1 AND dispatch_state = 'PROCESSING' AND lease_expires_at IS NOT NULL AND lease_expires_at <= $2::timestamptz ${execClause}`,
          params
        );
        markedUnknown = r2.rowCount || 0;
      });
    } else {
      const db = getDb();
      const execClause = executionId ? 'AND execution_id = ?' : '';
      const params = executionId ? [nowIso, ctx.organizationId, nowIso, executionId] : [nowIso, ctx.organizationId, nowIso];
      const r1 = db
        .prepare(
          `UPDATE comm_execution_items
           SET dispatch_state = 'PENDING', claimed_by = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE organization_id = ? AND dispatch_state = 'CLAIMED' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? ${execClause}`
        )
        .run(...params);
      recoveredToPending = r1.changes;
      const r2 = db
        .prepare(
          `UPDATE comm_execution_items
           SET dispatch_state = 'UNKNOWN', claimed_by = NULL, lease_expires_at = NULL,
               last_error_class = 'UNCERTAIN', last_error_code = 'WORKER_CRASH_DURING_PROCESSING',
               last_error_message = 'Worker lease expired during active provider submission; marked UNKNOWN to prevent duplicate dispatch.',
               updated_at = ?
           WHERE organization_id = ? AND dispatch_state = 'PROCESSING' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? ${execClause}`
        )
        .run(...params);
      markedUnknown = r2.changes;
    }

    return { recoveredToPending, markedUnknown };
  },

  async claimBatch(
    ctx: ScopeContext,
    input: { workerId: string; executionId?: string; batchSize?: number; leaseMs?: number; nowMs?: number }
  ): Promise<any[]> {
    assertStaffContext(ctx);
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const leaseUntil = new Date(nowMs + Math.max(5_000, input.leaseMs ?? 60_000)).toISOString();
    const limit = Math.max(1, Math.min(50, input.batchSize ?? 10));

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const execFilter = input.executionId ? 'AND i.execution_id = $5' : '';
        const params: unknown[] = [ctx.organizationId, nowIso, input.workerId, leaseUntil];
        if (input.executionId) params.push(input.executionId);
        params.push(limit);
        const limitParam = `$${params.length}`;

        const res = await db.query<any>(
          `WITH claimable AS (
             SELECT i.id
             FROM comm_execution_items i
             JOIN comm_executions e ON e.organization_id = i.organization_id AND e.id = i.execution_id
             WHERE i.organization_id = $1
               AND e.status = 'RUNNING'
               AND (
                 i.dispatch_state IN ('PENDING', 'SCHEDULED')
                 OR (i.dispatch_state = 'RETRY_WAIT' AND (i.next_retry_at IS NULL OR i.next_retry_at <= $2::timestamptz))
               )
               ${execFilter}
             ORDER BY i.created_at ASC
             LIMIT ${limitParam}
             FOR UPDATE OF i SKIP LOCKED
           )
           UPDATE comm_execution_items i
           SET dispatch_state = 'CLAIMED',
               claimed_by = $3,
               lease_expires_at = $4::timestamptz,
               updated_at = $2::timestamptz
           FROM claimable c
           WHERE i.id = c.id
           RETURNING i.*`,
          params
        );
        return res.rows;
      });
    }

    const db = getDb();
    return db.transaction(() => {
      const execFilter = input.executionId ? 'AND i.execution_id = ?' : '';
      const selParams: unknown[] = [ctx.organizationId, nowIso];
      if (input.executionId) selParams.push(input.executionId);
      selParams.push(limit);

      const candidates = db
        .prepare(
          `SELECT i.id
           FROM comm_execution_items i
           JOIN comm_executions e ON e.organization_id = i.organization_id AND e.id = i.execution_id
           WHERE i.organization_id = ?
             AND e.status = 'RUNNING'
             AND (
               i.dispatch_state IN ('PENDING', 'SCHEDULED')
               OR (i.dispatch_state = 'RETRY_WAIT' AND (i.next_retry_at IS NULL OR i.next_retry_at <= ?))
             )
             ${execFilter}
           ORDER BY i.created_at ASC
           LIMIT ?`
        )
        .all(...selParams) as Array<{ id: string }>;

      if (candidates.length === 0) return [];
      const upd = db.prepare(
        `UPDATE comm_execution_items
         SET dispatch_state = 'CLAIMED', claimed_by = ?, lease_expires_at = ?, updated_at = ?
         WHERE organization_id = ? AND id = ? AND dispatch_state IN ('PENDING', 'SCHEDULED', 'RETRY_WAIT')`
      );
      const claimed: any[] = [];
      for (const c of candidates) {
        const r = upd.run(input.workerId, leaseUntil, nowIso, ctx.organizationId, c.id);
        if (r.changes === 1) {
          const full = db.prepare(`SELECT * FROM comm_execution_items WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, c.id);
          if (full) claimed.push(full);
        }
      }
      return claimed;
    })();
  },

  async countSubmittedInLastMinute(ctx: ScopeContext, executionId: string, nowMs: number): Promise<number> {
    const sinceIso = new Date(nowMs - 60_000).toISOString();
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const res = await db.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM comm_execution_items
           WHERE organization_id = $1 AND execution_id = $2 AND submitted_at IS NOT NULL AND submitted_at >= $3::timestamptz`,
          [ctx.organizationId, executionId, sinceIso]
        );
        return Number(res.rows[0]?.c || 0);
      });
    }
    const row = getDb()
      .prepare(
        `SELECT COUNT(*) AS c FROM comm_execution_items
         WHERE organization_id = ? AND execution_id = ? AND submitted_at IS NOT NULL AND submitted_at >= ?`
      )
      .get(ctx.organizationId, executionId, sinceIso) as any;
    return Number(row?.c || 0);
  },

  async processExecutionTick(
    ctx: ScopeContext,
    input: {
      workerId?: string;
      executionId?: string;
      batchSize?: number;
      nowMs?: number;
      fetchImpl?: typeof fetch;
    } = {}
  ) {
    assertStaffContext(ctx);
    const workerId = input.workerId || `wrk_${crypto.randomUUID().slice(0, 8)}`;
    const nowMs = input.nowMs ?? Date.now();
    const recovery = await this.recoverStaleLeases(ctx, input.executionId, new Date(nowMs).toISOString());
    const claimed = await this.claimBatch(ctx, {
      workerId,
      executionId: input.executionId,
      batchSize: input.batchSize ?? 10,
      nowMs,
    });

    const summary = {
      workerId,
      recoveredToPending: recovery.recoveredToPending,
      markedUnknown: recovery.markedUnknown,
      claimedCount: claimed.length,
      submitted: 0,
      skipped: 0,
      retried: 0,
      deadLettered: 0,
      unknown: 0,
      completedExecutions: [] as string[],
    };

    const touchedExecutionIds = new Set<string>();
    if (input.executionId) touchedExecutionIds.add(input.executionId);

    for (const item of claimed) {
      touchedExecutionIds.add(item.execution_id);
      const outcome = await this.processSingleClaimedItem(ctx, item, {
        workerId,
        nowMs,
        fetchImpl: input.fetchImpl,
      });
      if (outcome === 'SUBMITTED') summary.submitted++;
      else if (outcome === 'SKIPPED') summary.skipped++;
      else if (outcome === 'RETRY_WAIT') summary.retried++;
      else if (outcome === 'DEAD_LETTER') summary.deadLettered++;
      else if (outcome === 'UNKNOWN') summary.unknown++;
    }

    // Auto-complete RUNNING executions once all items have reached terminal states
    for (const execId of touchedExecutionIds) {
      const completed = await this.tryCompleteExecution(ctx, execId, new Date(nowMs).toISOString());
      if (completed) summary.completedExecutions.push(execId);
    }

    return summary;
  },

  async processSingleClaimedItem(
    ctx: ScopeContext,
    item: any,
    opts: { workerId: string; nowMs: number; fetchImpl?: typeof fetch }
  ): Promise<'SUBMITTED' | 'SKIPPED' | 'RETRY_WAIT' | 'DEAD_LETTER' | 'UNKNOWN'> {
    const nowIso = new Date(opts.nowMs).toISOString();
    const execDet = await this.getExecutionDetail(ctx, item.execution_id);
    const exec = execDet.execution;
    const campDet = await campaignStudioRepository.getCampaignDetail(ctx, exec.campaign_id);
    const camp = campDet.campaign;
    const channelType = item.channel_type as ExecutionChannelType;
    const providerCfg = await this.getDecryptedProviderConfig(ctx, channelType);

    const [consentsRaw, suppressions, c360, submittedLastMin] = await Promise.all([
      communicationRepository.listConsents(ctx, channelType as any).catch(() => []),
      this.loadSuppressionSet(ctx, channelType),
      item.customer_id ? customerRepository.getCustomer360(ctx, item.customer_id) : Promise.resolve(null),
      this.countSubmittedInLastMinute(ctx, exec.id, opts.nowMs),
    ]);

    const consentRow = (consentsRaw as any[]).find(c => String(c.customer_id) === String(item.customer_id));
    const rawConsent = String(consentRow?.consent_status || 'UNSPECIFIED').toUpperCase();
    const consentStatus: 'OPTED_IN' | 'OPTED_OUT' | 'UNSPECIFIED' | 'EXPIRED' =
      rawConsent === 'OPTED_IN' ? 'OPTED_IN' : rawConsent === 'OPTED_OUT' ? 'OPTED_OUT' : 'UNSPECIFIED';

    const adapter = providerCfg ? getProviderAdapter(providerCfg.providerName) : null;
    const recipCheck = adapter ? adapter.validateRecipient(item.recipient_contact) : { valid: false, normalized: null };
    const execCfgSnap = exec.execution_config_snapshot || {};
    const msgCheck =
      adapter && providerCfg
        ? adapter.validateMessage({
            subject: item.rendered_subject,
            bodyText: item.rendered_body,
            providerTemplateName: item.provider_template_name || execCfgSnap.providerTemplateName || null,
            dltTemplateId: execCfgSnap.dltTemplateId || null,
            isMarketing: true,
            config: providerCfg,
          })
        : { valid: false, errors: ['Provider unavailable'] };

    const customerHasContact = Boolean(
      c360 &&
        (channelType === 'TELEGRAM_BOT'
          ? this.pickChannelContact(channelType, c360.contacts || [], c360.preferences) === item.recipient_contact
          : (c360.contacts || []).some(
              (ct: any) =>
                normalizeSuppressionKey(channelType, String(ct.normalized_value || ct.raw_value || '')) ===
                normalizeSuppressionKey(channelType, item.recipient_contact)
            ))
    );

    const effectiveRateLimit = Math.min(Number(exec.rate_limit_per_minute || 60), Number(providerCfg?.rateLimitPerMinute || 60));

    // Mandatory 20-Point Pre-Dispatch Revalidation
    const check = evaluatePreDispatchChecks({
      organizationOwnsExecution: exec.organization_id === ctx.organizationId,
      campaignApproved: camp.status === 'READY_FOR_EXECUTION' || camp.status === 'APPROVED',
      approvalStillValid: Boolean(camp.approved_at),
      campaignAuthorizedForExecution: camp.status === 'READY_FOR_EXECUTION' || camp.status === 'APPROVED',
      executionNotCancelled: exec.status === 'RUNNING',
      channelEnabled: Boolean(providerCfg?.isEnabled),
      providerActive: Boolean(providerCfg && adapter),
      senderVerifiedOrNotRequired: Boolean(providerCfg && (providerCfg.isMock || providerCfg.senderVerified || channelType === 'TELEGRAM_BOT')),
      customerExists: Boolean(c360 && c360.customer?.customer_status !== 'ARCHIVED'),
      contactValid: recipCheck.valid,
      contactMatchesCustomer: customerHasContact,
      consentStatus,
      isSuppressed: suppressions.has(normalizeSuppressionKey(channelType, item.recipient_contact)),
      templateCompatible: msgCheck.valid,
      contentValid: Boolean(item.rendered_body && item.rendered_body.trim().length > 0),
      alreadySubmitted: Boolean(item.provider_message_id || item.submitted_at),
      providerSupportsMessageType: Boolean(adapter),
      withinRateLimit: submittedLastMin < effectiveRateLimit,
    });

    if (!check.allowed) {
      const onlyRateLimit = check.failedChecks.every(f => f.deferForRateLimit);
      if (onlyRateLimit) {
        const nextRetryIso = new Date(opts.nowMs + 15_000).toISOString();
        await this.updateItemState(ctx, item.id, {
          dispatchState: 'RETRY_WAIT',
          consentRevalidationStatus: 'PASSED',
          nextRetryAt: nextRetryIso,
          lastErrorClass: 'RETRYABLE',
          lastErrorCode: 'RATE_LIMIT_DEFERRED',
          lastErrorMessage: check.failedChecks[0].reason,
          nowIso,
        });
        return 'RETRY_WAIT';
      }

      await this.updateItemState(ctx, item.id, {
        dispatchState: 'SKIPPED',
        consentRevalidationStatus: `BLOCKED:${check.failedChecks[0].code}`,
        lastErrorClass: 'NON_RETRYABLE',
        lastErrorCode: check.failedChecks[0].code,
        lastErrorMessage: check.failedChecks.map(f => f.reason).join(' '),
        nowIso,
      });
      return 'SKIPPED';
    }

    // Persist PROCESSING state BEFORE calling external provider (so crash recovery knows provider call started!)
    const nextAttempt = Number(item.attempt_count || 0) + 1;
    await this.updateItemState(ctx, item.id, {
      dispatchState: 'PROCESSING',
      consentRevalidationStatus: 'VERIFIED',
      attemptCount: nextAttempt,
      keepLease: true,
      nowIso,
    });

    const resolvedAdapter = resolveProviderForDispatch(providerCfg!, Boolean(opts.fetchImpl));
    const resp = await resolvedAdapter.submitMessage({
      executionId: exec.id,
      executionItemId: item.id,
      idempotencyKey: item.idempotency_key,
      recipientAddress: item.recipient_contact,
      subject: item.rendered_subject,
      bodyText: item.rendered_body,
      providerTemplateName: item.provider_template_name || execCfgSnap.providerTemplateName || null,
      dltTemplateId: execCfgSnap.dltTemplateId || null,
      languageCode: execCfgSnap.languageCode || 'en',
      isMarketing: true,
      config: providerCfg!,
      fetchImpl: opts.fetchImpl,
    });

    if (resp.outcome === 'ACCEPTED') {
      await this.updateItemState(ctx, item.id, {
        dispatchState: 'SUBMITTED',
        providerMessageId: resp.providerMessageId,
        providerRawStatus: resp.providerRawStatus,
        processingLatencyMs: resp.latencyMs,
        submittedAt: nowIso,
        lastErrorClass: null,
        lastErrorCode: null,
        lastErrorMessage: null,
        nowIso,
      });
      await this.insertDeliveryEventIdempotent(ctx, {
        executionId: exec.id,
        executionItemId: item.id,
        providerName: resolvedAdapter.providerName,
        providerEventId: `submit_${item.id}_a${nextAttempt}`,
        providerMessageId: resp.providerMessageId || item.id,
        normalizedStatus: resp.normalizedStatus,
        rawStatus: resp.providerRawStatus || 'accepted',
        eventTimestamp: nowIso,
        safeMetadata: { latencyMs: resp.latencyMs, attempt: nextAttempt },
      });
      return 'SUBMITTED';
    }

    if (resp.outcome === 'UNCERTAIN') {
      await this.updateItemState(ctx, item.id, {
        dispatchState: 'UNKNOWN',
        providerRawStatus: resp.providerRawStatus,
        processingLatencyMs: resp.latencyMs,
        lastErrorClass: 'UNCERTAIN',
        lastErrorCode: resp.errorCode || 'UNCERTAIN_SUBMISSION',
        lastErrorMessage: resp.errorMessage || 'Provider response uncertain; manual reconciliation required.',
        nowIso,
      });
      return 'UNKNOWN';
    }

    // FAILED: retryable with remaining attempts -> RETRY_WAIT; otherwise -> DEAD_LETTER
    const maxAttempts = Number(item.max_attempts || exec.max_attempts || 3);
    if (resp.failureClass === 'RETRYABLE' && nextAttempt < maxAttempts) {
      const backoffMs = computeRetryBackoffMs(nextAttempt, resp.retryAfterSeconds);
      await this.updateItemState(ctx, item.id, {
        dispatchState: 'RETRY_WAIT',
        nextRetryAt: new Date(opts.nowMs + backoffMs).toISOString(),
        providerRawStatus: resp.providerRawStatus,
        processingLatencyMs: resp.latencyMs,
        lastErrorClass: 'RETRYABLE',
        lastErrorCode: resp.errorCode || 'RETRYABLE_ERROR',
        lastErrorMessage: resp.errorMessage || 'Transient provider error.',
        nowIso,
      });
      return 'RETRY_WAIT';
    }

    await this.updateItemState(ctx, item.id, {
      dispatchState: 'DEAD_LETTER',
      providerRawStatus: resp.providerRawStatus,
      processingLatencyMs: resp.latencyMs,
      lastErrorClass: resp.failureClass || 'NON_RETRYABLE',
      lastErrorCode: resp.errorCode || 'PERMANENT_FAILURE',
      lastErrorMessage: resp.errorMessage || 'Permanently failed or max retries exhausted.',
      nowIso,
    });
    return 'DEAD_LETTER';
  },

  async updateItemState(
    ctx: ScopeContext,
    itemId: string,
    patch: {
      dispatchState: QueueItemState;
      consentRevalidationStatus?: string;
      attemptCount?: number;
      nextRetryAt?: string | null;
      providerMessageId?: string | null;
      providerRawStatus?: string | null;
      lastErrorClass?: string | null;
      lastErrorCode?: string | null;
      lastErrorMessage?: string | null;
      processingLatencyMs?: number | null;
      submittedAt?: string | null;
      deliveredAt?: string | null;
      readAt?: string | null;
      keepLease?: boolean;
      nowIso: string;
    }
  ) {
    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `UPDATE comm_execution_items
           SET dispatch_state = $3,
               consent_revalidation_status = COALESCE($4, consent_revalidation_status),
               attempt_count = COALESCE($5, attempt_count),
               claimed_by = CASE WHEN $6 THEN claimed_by ELSE NULL END,
               lease_expires_at = CASE WHEN $6 THEN lease_expires_at ELSE NULL END,
               next_retry_at = $7::timestamptz,
               provider_message_id = COALESCE($8, provider_message_id),
               provider_raw_status = COALESCE($9, provider_raw_status),
               last_error_class = $10,
               last_error_code = $11,
               last_error_message = $12,
               processing_latency_ms = COALESCE($13, processing_latency_ms),
               submitted_at = COALESCE($14::timestamptz, submitted_at),
               delivered_at = COALESCE($15::timestamptz, delivered_at),
               read_at = COALESCE($16::timestamptz, read_at),
               updated_at = $17::timestamptz
           WHERE organization_id = $1 AND id = $2`,
          [
            ctx.organizationId,
            itemId,
            patch.dispatchState,
            patch.consentRevalidationStatus ?? null,
            patch.attemptCount ?? null,
            Boolean(patch.keepLease),
            patch.nextRetryAt ?? null,
            patch.providerMessageId ?? null,
            patch.providerRawStatus ?? null,
            patch.lastErrorClass ?? null,
            patch.lastErrorCode ?? null,
            patch.lastErrorMessage ?? null,
            patch.processingLatencyMs ?? null,
            patch.submittedAt ?? null,
            patch.deliveredAt ?? null,
            patch.readAt ?? null,
            patch.nowIso,
          ]
        );
      });
      return;
    }

    getDb()
      .prepare(
        `UPDATE comm_execution_items
         SET dispatch_state = ?,
             consent_revalidation_status = COALESCE(?, consent_revalidation_status),
             attempt_count = COALESCE(?, attempt_count),
             claimed_by = CASE WHEN ? = 1 THEN claimed_by ELSE NULL END,
             lease_expires_at = CASE WHEN ? = 1 THEN lease_expires_at ELSE NULL END,
             next_retry_at = ?,
             provider_message_id = COALESCE(?, provider_message_id),
             provider_raw_status = COALESCE(?, provider_raw_status),
             last_error_class = ?,
             last_error_code = ?,
             last_error_message = ?,
             processing_latency_ms = COALESCE(?, processing_latency_ms),
             submitted_at = COALESCE(?, submitted_at),
             delivered_at = COALESCE(?, delivered_at),
             read_at = COALESCE(?, read_at),
             updated_at = ?
         WHERE organization_id = ? AND id = ?`
      )
      .run(
        patch.dispatchState,
        patch.consentRevalidationStatus ?? null,
        patch.attemptCount ?? null,
        patch.keepLease ? 1 : 0,
        patch.keepLease ? 1 : 0,
        patch.nextRetryAt ?? null,
        patch.providerMessageId ?? null,
        patch.providerRawStatus ?? null,
        patch.lastErrorClass ?? null,
        patch.lastErrorCode ?? null,
        patch.lastErrorMessage ?? null,
        patch.processingLatencyMs ?? null,
        patch.submittedAt ?? null,
        patch.deliveredAt ?? null,
        patch.readAt ?? null,
        patch.nowIso,
        ctx.organizationId,
        itemId
      );
  },

  async tryCompleteExecution(ctx: ScopeContext, executionId: string, nowIso: string): Promise<boolean> {
    const det = await this.getExecutionDetail(ctx, executionId);
    if (det.execution.status !== 'RUNNING') return false;
    const anyActive = det.items.some(i => !TERMINAL_ITEM_STATES.has(i.dispatchState));
    if (anyActive) return false;

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `UPDATE comm_executions SET status = 'COMPLETED', completed_at = $3::timestamptz, updated_at = $3::timestamptz
           WHERE organization_id = $1 AND id = $2 AND status = 'RUNNING'`,
          [ctx.organizationId, executionId, nowIso]
        );
        await recordExecAudit(ctx, { entityId: executionId, action: 'COMM_EXECUTION_COMPLETED', newValues: { stateCounts: det.stateCounts } }, db);
      });
    } else {
      getDb()
        .prepare(
          `UPDATE comm_executions SET status = 'COMPLETED', completed_at = ?, updated_at = ?
           WHERE organization_id = ? AND id = ? AND status = 'RUNNING'`
        )
        .run(nowIso, nowIso, ctx.organizationId, executionId);
      await recordExecAudit(ctx, { entityId: executionId, action: 'COMM_EXECUTION_COMPLETED', newValues: { stateCounts: det.stateCounts } });
    }
    return true;
  },

  // =========================================================================
  // 5. DEAD-LETTER RETRY & UNCERTAIN SUBMISSION RECONCILIATION
  // =========================================================================

  async retryDeadLetterItem(ctx: ScopeContext, itemId: string) {
    assertPermissions(ctx, ['org:manage']);
    let row: any = null;
    if (isPostgresEnabled()) {
      row = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(`SELECT * FROM comm_execution_items WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, itemId]);
        return res.rows[0] || null;
      });
    } else {
      row = getDb().prepare(`SELECT * FROM comm_execution_items WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, itemId);
    }
    if (!row) throw new TenantDomainError(404, 'EXECUTION_ITEM_NOT_FOUND', 'Execution item not found.');
    if (row.dispatch_state === 'UNKNOWN') {
      throw new TenantDomainError(409, 'RECONCILIATION_REQUIRED', 'Uncertain (UNKNOWN) submissions cannot be blindly retried. Use explicit reconciliation after checking provider status.');
    }
    if (row.dispatch_state !== 'DEAD_LETTER' && row.dispatch_state !== 'FAILED') {
      throw new TenantDomainError(409, 'INVALID_RETRY_STATE', `Only FAILED or DEAD_LETTER items can be retried (current: ${row.dispatch_state}).`);
    }

    const nowIso = new Date().toISOString();
    await this.updateItemState(ctx, itemId, {
      dispatchState: 'PENDING',
      attemptCount: 0,
      nextRetryAt: null,
      lastErrorClass: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      nowIso,
    });
    // Re-open COMPLETED execution to RUNNING so worker picks it up
    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(`UPDATE comm_executions SET status = 'RUNNING', updated_at = $3::timestamptz WHERE organization_id = $1 AND id = $2 AND status = 'COMPLETED'`, [ctx.organizationId, row.execution_id, nowIso]);
      });
    } else {
      getDb().prepare(`UPDATE comm_executions SET status = 'RUNNING', updated_at = ? WHERE organization_id = ? AND id = ? AND status = 'COMPLETED'`).run(nowIso, ctx.organizationId, row.execution_id);
    }
    await recordExecAudit(ctx, { entityId: itemId, action: 'COMM_ITEM_MANUAL_RETRY', newValues: { executionId: row.execution_id } });
    return { retried: true, itemId };
  },

  async reconcileUnknownItem(
    ctx: ScopeContext,
    itemId: string,
    input: { resolution: 'MARK_DELIVERED' | 'MARK_FAILED' | 'ALLOW_RESEND' | 'CANCEL'; providerMessageId?: string | null; reason: string }
  ) {
    assertPermissions(ctx, ['org:manage']);
    let row: any = null;
    if (isPostgresEnabled()) {
      row = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(`SELECT * FROM comm_execution_items WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, itemId]);
        return res.rows[0] || null;
      });
    } else {
      row = getDb().prepare(`SELECT * FROM comm_execution_items WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, itemId);
    }
    if (!row) throw new TenantDomainError(404, 'EXECUTION_ITEM_NOT_FOUND', 'Execution item not found.');
    if (row.dispatch_state !== 'UNKNOWN') {
      throw new TenantDomainError(409, 'NOT_IN_UNKNOWN_STATE', `Item is '${row.dispatch_state}', not UNKNOWN.`);
    }

    const nowIso = new Date().toISOString();
    const map: Record<typeof input.resolution, QueueItemState> = {
      MARK_DELIVERED: 'DELIVERED',
      MARK_FAILED: 'DEAD_LETTER',
      ALLOW_RESEND: 'PENDING',
      CANCEL: 'CANCELLED',
    };
    const nextState = map[input.resolution];

    await this.updateItemState(ctx, itemId, {
      dispatchState: nextState,
      providerMessageId: input.providerMessageId || row.provider_message_id || null,
      deliveredAt: input.resolution === 'MARK_DELIVERED' ? nowIso : null,
      lastErrorClass: input.resolution === 'MARK_FAILED' ? 'RECONCILED_FAILED' : null,
      lastErrorMessage: `Reconciled (${input.resolution}): ${input.reason}`,
      nowIso,
    });
    await recordExecAudit(ctx, { entityId: itemId, action: 'COMM_ITEM_RECONCILED', newValues: { resolution: input.resolution, reason: input.reason } });
    return { reconciled: true, itemId, newState: nextState };
  },

  // =========================================================================
  // 6. IDEMPOTENT DELIVERY EVENTS, WEBHOOK RESOLUTION, INBOUND & OPT-OUTS
  // =========================================================================

  async insertDeliveryEventIdempotent(
    ctx: ScopeContext,
    ev: {
      executionId?: string | null;
      executionItemId?: string | null;
      providerName: string;
      providerEventId: string;
      providerMessageId: string;
      normalizedStatus: string;
      rawStatus: string;
      errorCode?: string | null;
      errorMessage?: string | null;
      eventTimestamp: string;
      safeMetadata?: Record<string, unknown>;
    }
  ): Promise<boolean> {
    const id = `dev_${crypto.randomUUID().slice(0, 12)}`;
    const nowIso = new Date().toISOString();
    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query(
          `INSERT INTO comm_delivery_events (
             id, organization_id, execution_id, execution_item_id, provider_name,
             provider_event_id, provider_message_id, normalized_status, raw_status,
             error_code, error_message, event_timestamp, processed_at, safe_metadata
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz, $13::timestamptz, $14::jsonb)
           ON CONFLICT (organization_id, provider_name, provider_event_id) DO NOTHING`,
          [
            id, ctx.organizationId, ev.executionId || null, ev.executionItemId || null, ev.providerName,
            ev.providerEventId, ev.providerMessageId, ev.normalizedStatus, ev.rawStatus,
            ev.errorCode || null, ev.errorMessage || null, ev.eventTimestamp, nowIso, JSON.stringify(ev.safeMetadata || {}),
          ]
        );
        return (res.rowCount || 0) > 0;
      });
    }

    const r = getDb()
      .prepare(
        `INSERT OR IGNORE INTO comm_delivery_events (
           id, organization_id, execution_id, execution_item_id, provider_name,
           provider_event_id, provider_message_id, normalized_status, raw_status,
           error_code, error_message, event_timestamp, processed_at, safe_metadata
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id, ctx.organizationId, ev.executionId || null, ev.executionItemId || null, ev.providerName,
        ev.providerEventId, ev.providerMessageId, ev.normalizedStatus, ev.rawStatus,
        ev.errorCode || null, ev.errorMessage || null, ev.eventTimestamp, nowIso, JSON.stringify(ev.safeMetadata || {})
      );
    return r.changes > 0;
  },

  async addSuppression(
    ctx: ScopeContext,
    input: {
      channelType: ExecutionChannelType;
      contact: string;
      customerId?: string | null;
      reason: 'OPT_OUT' | 'UNSUBSCRIBE' | 'HARD_BOUNCE' | 'SPAM_COMPLAINT' | 'ADMIN_SUPPRESSED';
      source: string;
      notes?: string | null;
    }
  ) {
    const id = `sup_${crypto.randomUUID().slice(0, 12)}`;
    const norm = normalizeSuppressionKey(input.channelType, input.contact);
    const masked = maskContactAddress(input.channelType, input.contact);
    const nowIso = new Date().toISOString();

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO comm_suppressions (
             id, organization_id, customer_id, channel_type, normalized_contact, masked_contact, reason, source, notes, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz)
           ON CONFLICT (organization_id, channel_type, normalized_contact) DO UPDATE SET
             reason = EXCLUDED.reason,
             source = EXCLUDED.source,
             notes = COALESCE(EXCLUDED.notes, comm_suppressions.notes)`,
          [id, ctx.organizationId, input.customerId || null, input.channelType, norm, masked, input.reason, input.source, input.notes || null, nowIso]
        );
      });
      return;
    }

    getDb()
      .prepare(
        `INSERT INTO comm_suppressions (
           id, organization_id, customer_id, channel_type, normalized_contact, masked_contact, reason, source, notes, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(organization_id, channel_type, normalized_contact) DO UPDATE SET
           reason = excluded.reason, source = excluded.source, notes = COALESCE(excluded.notes, comm_suppressions.notes)`
      )
      .run(id, ctx.organizationId, input.customerId || null, input.channelType, norm, masked, input.reason, input.source, input.notes || null, nowIso);
  },

  /**
   * Resolves the verified tenant + decrypted provider config for an incoming provider webhook.
   * NEVER trusts a client-supplied organizationId — binds strictly via senderIdentifier or providerMessageId!
   */
  async resolveWebhookTenantConfig(
    providerName: ProviderName,
    hints: { senderIdentifier?: string | null; providerMessageId?: string | null }
  ): Promise<DecryptedProviderRuntimeConfig | null> {
    if (isPostgresEnabled()) {
      return withPostgresTransaction({}, async db => {
        const r = await db.query<any>(
          `SELECT * FROM public.resolve_comm_webhook_config($1, $2, $3)`,
          [providerName, hints.senderIdentifier || null, hints.providerMessageId || null]
        );
        return r.rows[0] ? decryptProviderRow(r.rows[0]) : null;
      });
    }

    const db = getDb();
    if (hints.senderIdentifier) {
      const r1 = db
        .prepare(`SELECT * FROM comm_provider_configs WHERE provider_name = ? AND sender_identifier = ? LIMIT 1`)
        .get(providerName, hints.senderIdentifier);
      if (r1) return decryptProviderRow(r1);
    }
    if (hints.providerMessageId) {
      const r2 = db
        .prepare(
          `SELECT pc.*
           FROM comm_execution_items i
           JOIN comm_provider_configs pc ON pc.organization_id = i.organization_id AND pc.channel_type = i.channel_type
           WHERE i.provider_message_id = ? AND pc.provider_name = ?
           LIMIT 1`
        )
        .get(hints.providerMessageId, providerName);
      if (r2) return decryptProviderRow(r2);

      // Durable outbox match by provider_message_id
      try {
        const r3 = db
          .prepare(
            `SELECT pc.*
             FROM comm_outbox_messages m
             JOIN comm_provider_configs pc ON pc.organization_id = m.organization_id AND pc.provider_name = ?
             WHERE m.provider_message_id = ?
             LIMIT 1`
          )
          .get(providerName, hints.providerMessageId);
        if (r3) return decryptProviderRow(r3);
      } catch {}

      // Distribution item match by provider_message_id
      try {
        const r4 = db
          .prepare(
            `SELECT pc.*
             FROM comm_distribution_items di
             JOIN comm_provider_configs pc ON pc.organization_id = di.organization_id AND pc.provider_name = ?
             WHERE di.provider_message_id = ?
             LIMIT 1`
          )
          .get(providerName, hints.providerMessageId);
        if (r4) return decryptProviderRow(r4);
      } catch {}
    }
    return null;
  },

  async processNormalizedWebhookEvents(ctx: ScopeContext, events: NormalizedWebhookEvent[]) {
    assertStaffContext(ctx);
    let processedEvents = 0;
    let duplicatesIgnored = 0;
    let optOutsProcessed = 0;
    let inboundRecorded = 0;

    for (const ev of events) {
      if (ev.kind === 'DELIVERY_EVENT') {
        // Locate tenant-scoped execution item strictly by provider_message_id within ctx.organizationId
        let item: any = null;
        if (isPostgresEnabled()) {
          item = await runScopedRead(ctx, async db => {
            const r = await db.query<any>(
              `SELECT * FROM comm_execution_items WHERE organization_id = $1 AND provider_message_id = $2 LIMIT 1`,
              [ctx.organizationId, ev.providerMessageId]
            );
            return r.rows[0] || null;
          });
        } else {
          item = getDb()
            .prepare(`SELECT * FROM comm_execution_items WHERE organization_id = ? AND provider_message_id = ? LIMIT 1`)
            .get(ctx.organizationId, ev.providerMessageId);
        }

        const inserted = await this.insertDeliveryEventIdempotent(ctx, {
          executionId: item?.execution_id || null,
          executionItemId: item?.id || null,
          providerName: ev.providerName,
          providerEventId: ev.providerEventId,
          providerMessageId: ev.providerMessageId,
          normalizedStatus: ev.normalizedStatus,
          rawStatus: ev.rawStatus,
          errorCode: ev.errorCode,
          errorMessage: ev.errorMessage,
          eventTimestamp: ev.eventTimestamp,
          safeMetadata: ev.safeMetadata,
        });
        if (!inserted) {
          duplicatesIgnored++;
          continue;
        }
        processedEvents++;

        if (item) {
          const nowIso = new Date().toISOString();
          if (ev.normalizedStatus === 'DELIVERED') {
            await this.updateItemState(ctx, item.id, { dispatchState: 'DELIVERED', deliveredAt: ev.eventTimestamp, providerRawStatus: ev.rawStatus, nowIso });
          } else if (ev.normalizedStatus === 'READ') {
            await this.updateItemState(ctx, item.id, { dispatchState: 'READ', readAt: ev.eventTimestamp, providerRawStatus: ev.rawStatus, nowIso });
          } else if (['FAILED', 'BOUNCED', 'REJECTED', 'COMPLAINED'].includes(ev.normalizedStatus)) {
            await this.updateItemState(ctx, item.id, {
              dispatchState: 'FAILED',
              providerRawStatus: ev.rawStatus,
              lastErrorCode: ev.errorCode || ev.normalizedStatus,
              lastErrorMessage: ev.errorMessage || `Provider reported ${ev.normalizedStatus}`,
              nowIso,
            });
          }
        }

        // Phase 6: Propagate verified provider delivery/read/failure webhooks to outbox + WhatsApp distribution batches
        if (
          ev.providerMessageId &&
          (ev.normalizedStatus === 'DELIVERED' ||
            ev.normalizedStatus === 'READ' ||
            ['FAILED', 'BOUNCED', 'REJECTED', 'COMPLAINED'].includes(ev.normalizedStatus))
        ) {
          try {
            const { universalCommEngine } = await import('../services/communications/universalCommEngine.ts');
            const mappedStatus: 'DELIVERED' | 'READ' | 'FAILED' =
              ev.normalizedStatus === 'DELIVERED'
                ? 'DELIVERED'
                : ev.normalizedStatus === 'READ'
                  ? 'READ'
                  : 'FAILED';
            await universalCommEngine.applyDeliveryWebhook(ctx.organizationId, {
              providerMessageId: ev.providerMessageId,
              providerEventId: ev.providerEventId,
              status: mappedStatus,
              detail: ev.errorMessage || `Provider reported ${ev.normalizedStatus}`,
            });
          } catch {}
        }

        const contactForSuppress = item?.recipient_contact || ev.recipientHint;
        if (ev.suppressRecipient && contactForSuppress) {
          // Universal WhatsApp opt-out: suppress under WHATSAPP_OFFICIAL so opting out blocks ALL WhatsApp providers
          const suppressChannel = ev.channelType === 'WHATSAPP_OPENWA' ? 'WHATSAPP_OFFICIAL' : ev.channelType;
          await this.addSuppression(ctx, {
            channelType: suppressChannel,
            contact: contactForSuppress,
            customerId: item?.customer_id || null,
            reason: ev.suppressionReason || 'OPT_OUT',
            source: `WEBHOOK:${ev.providerName}`,
            notes: `Provider reported ${ev.normalizedStatus}`,
          });
          if (item?.customer_id) {
            await communicationRepository.setCustomerConsent(ctx, item.customer_id, {
              channelType: suppressChannel as any,
              consentStatus: 'OPTED_OUT',
              consentSource: `WEBHOOK_${ev.normalizedStatus}`,
              consentNotes: `Automatically opted out after ${ev.normalizedStatus} webhook event.`,
            }).catch(() => undefined);
          }
          optOutsProcessed++;
        }
      } else if (ev.kind === 'INBOUND_MESSAGE') {
        const matchedCustId = await this.resolveCustomerByContact(ctx, ev.channelType, ev.senderContact);
        const inId = `inb_${crypto.randomUUID().slice(0, 12)}`;
        const nowIso = new Date().toISOString();
        const masked = maskContactAddress(ev.channelType, ev.senderContact);
        const resStatus = matchedCustId ? 'MATCHED' : 'UNRESOLVED';

        let inserted = false;
        if (isPostgresEnabled()) {
          inserted = await runScopedWrite(ctx, async db => {
            const r = await db.query(
              `INSERT INTO comm_inbound_messages (
                 id, organization_id, customer_id, channel_type, provider_name, provider_message_id,
                 sender_contact, masked_sender, message_type, message_text,
                 is_opt_out, opt_out_keyword, resolution_status, processing_status, received_at, created_at
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'PROCESSED', $14::timestamptz, $15::timestamptz)
               ON CONFLICT (organization_id, provider_name, provider_message_id) DO NOTHING`,
              [
                inId, ctx.organizationId, matchedCustId, ev.channelType, ev.providerName, ev.providerMessageId,
                ev.senderContact, masked, ev.messageType, ev.textBody.slice(0, 2000),
                ev.isOptOutCommand, ev.optOutKeyword || null, resStatus, ev.receivedAt, nowIso,
              ]
            );
            return (r.rowCount || 0) > 0;
          });
        } else {
          const r = getDb()
            .prepare(
              `INSERT OR IGNORE INTO comm_inbound_messages (
                 id, organization_id, customer_id, channel_type, provider_name, provider_message_id,
                 sender_contact, masked_sender, message_type, message_text,
                 is_opt_out, opt_out_keyword, resolution_status, processing_status, received_at, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PROCESSED', ?, ?)`
            )
            .run(
              inId, ctx.organizationId, matchedCustId, ev.channelType, ev.providerName, ev.providerMessageId,
              ev.senderContact, masked, ev.messageType, ev.textBody.slice(0, 2000),
              ev.isOptOutCommand ? 1 : 0, ev.optOutKeyword || null, resStatus, ev.receivedAt, nowIso
            );
          inserted = r.changes > 0;
        }

        if (!inserted) {
          duplicatesIgnored++;
          continue;
        }
        inboundRecorded++;

        // VIYAAN CONNECT Phase 2: Stitch verified inbound customer message into Unified Shared Business Inbox + Realtime WS
        await connectRepository
          .stitchInboundWebhookMessage(ctx, {
            customerId: matchedCustId,
            channelType: ev.channelType as any,
            senderLabel: masked,
            bodyText: ev.textBody.slice(0, 2000),
            externalMessageId: ev.providerMessageId,
            isOptOut: ev.isOptOutCommand,
            receivedAt: ev.receivedAt,
          })
          .catch(() => undefined);

        // Stage 3C Bridge: Route verified, deduplicated, customer-matched inbound provider webhooks into
        // Customer Engagement Intelligence (intent classification, human-review queue, activity & follow-up creation).
        if (matchedCustId && ev.textBody && ev.textBody.trim()) {
          const engChannel =
            ev.channelType === 'WHATSAPP_OFFICIAL'
              ? 'WHATSAPP'
              : ev.channelType === 'EMAIL_SMTP'
                ? 'EMAIL'
                : ev.channelType === 'SMS_DLT'
                  ? 'SMS'
                  : ev.channelType === 'TELEGRAM_BOT'
                    ? 'TELEGRAM'
                    : 'PORTAL';
          await import('../services/intelligence/customerEngagementEngine.ts')
            .then(m =>
              m.customerEngagementEngine.recordInboundCustomerReply(ctx, {
                customerId: matchedCustId,
                channel: engChannel,
                messageText: ev.textBody.slice(0, 2000),
                providerMessageId: ev.providerMessageId,
                occurredAt: ev.receivedAt,
              })
            )
            .catch(() => undefined);
        }

        if (ev.isOptOutCommand) {
          // Universal WhatsApp opt-out: suppress under WHATSAPP_OFFICIAL so opting out on OpenWA blocks Meta & vice versa
          const suppressChannel = ev.channelType === 'WHATSAPP_OPENWA' ? 'WHATSAPP_OFFICIAL' : ev.channelType;
          await this.addSuppression(ctx, {
            channelType: suppressChannel,
            contact: ev.senderContact,
            customerId: matchedCustId,
            reason: 'OPT_OUT',
            source: `INBOUND_${ev.providerName}`,
            notes: `Inbound opt-out keyword "${ev.optOutKeyword || 'STOP'}" received.`,
          });
          if (matchedCustId) {
            await communicationRepository.setCustomerConsent(ctx, matchedCustId, {
              channelType: suppressChannel as any,
              consentStatus: 'OPTED_OUT',
              consentSource: `INBOUND_${ev.optOutKeyword || 'STOP'}`,
              consentNotes: `Automatic opt-out processed from inbound message ${ev.providerMessageId}.`,
            }).catch(() => undefined);
          }
          await recordExecAudit(ctx, {
            entityId: matchedCustId || inId,
            action: 'COMM_INBOUND_OPT_OUT_PROCESSED',
            newValues: { channelType: suppressChannel, originChannel: ev.channelType, keyword: ev.optOutKeyword || 'STOP', resolvedCustomer: Boolean(matchedCustId) },
          });
          optOutsProcessed++;
        }
      }
    }

    return { processedEvents, duplicatesIgnored, inboundRecorded, optOutsProcessed };
  },

  async resolveCustomerByContact(ctx: ScopeContext, channelType: ExecutionChannelType, rawContact: string): Promise<string | null> {
    const key = normalizeSuppressionKey(channelType, rawContact);
    if (!key) return null;

    let rows: any[] = [];
    if (isPostgresEnabled()) {
      rows = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT customer_id, contact_type, raw_value, normalized_value FROM customer_contacts WHERE organization_id = $1`,
          [ctx.organizationId]
        );
        return res.rows;
      });
    } else {
      rows = getDb()
        .prepare(`SELECT customer_id, contact_type, raw_value, normalized_value FROM customer_contacts WHERE organization_id = ?`)
        .all(ctx.organizationId) as any[];
    }

    const matchedIds = new Set<string>();
    for (const r of rows) {
      const k = normalizeSuppressionKey(channelType, String(r.normalized_value || r.raw_value || ''));
      if (k && k === key) matchedIds.add(String(r.customer_id));
    }
    // Only attach automatically when evidence uniquely identifies 1 customer — never guess if ambiguous!
    return matchedIds.size === 1 ? Array.from(matchedIds)[0] : null;
  },

  async listInboundMessages(ctx: ScopeContext, filters: { resolutionStatus?: string; limit?: number } = {}) {
    assertPermissions(ctx, ['org:read']);
    const limit = Math.max(1, Math.min(200, filters.limit || 60));
    let rows: any[] = [];
    if (isPostgresEnabled()) {
      rows = await runScopedRead(ctx, async db => {
        const clauses = ['organization_id = $1'];
        const params: unknown[] = [ctx.organizationId];
        if (filters.resolutionStatus) {
          params.push(filters.resolutionStatus);
          clauses.push(`resolution_status = $${params.length}`);
        }
        params.push(limit);
        const res = await db.query<any>(
          `SELECT * FROM comm_inbound_messages WHERE ${clauses.join(' AND ')} ORDER BY received_at DESC LIMIT $${params.length}`,
          params
        );
        return res.rows;
      });
    } else {
      const clauses = ['organization_id = ?'];
      const params: unknown[] = [ctx.organizationId];
      if (filters.resolutionStatus) {
        clauses.push('resolution_status = ?');
        params.push(filters.resolutionStatus);
      }
      params.push(limit);
      rows = getDb()
        .prepare(`SELECT * FROM comm_inbound_messages WHERE ${clauses.join(' AND ')} ORDER BY received_at DESC LIMIT ?`)
        .all(...params) as any[];
    }
    return rows.map(r => ({
      id: r.id,
      customerId: r.customer_id || null,
      channelType: r.channel_type,
      providerName: r.provider_name,
      providerMessageId: r.provider_message_id,
      maskedSender: r.masked_sender,
      messageType: r.message_type,
      messageText: r.message_text,
      isOptOut: Boolean(r.is_opt_out),
      optOutKeyword: r.opt_out_keyword || null,
      resolutionStatus: r.resolution_status,
      receivedAt: r.received_at,
    }));
  },

  async linkInboundMessageToCustomer(ctx: ScopeContext, inboundId: string, customerId: string) {
    assertPermissions(ctx, ['properties:write']);
    const c360 = await customerRepository.getCustomer360(ctx, customerId);
    if (!c360) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in this organization.');

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `UPDATE comm_inbound_messages SET customer_id = $3, resolution_status = 'REVIEWED'
           WHERE organization_id = $1 AND id = $2 RETURNING *`,
          [ctx.organizationId, inboundId, customerId]
        );
        if (!res.rows[0]) throw new TenantDomainError(404, 'INBOUND_NOT_FOUND', 'Inbound message not found.');
      });
    } else {
      const r = getDb()
        .prepare(`UPDATE comm_inbound_messages SET customer_id = ?, resolution_status = 'REVIEWED' WHERE organization_id = ? AND id = ?`)
        .run(customerId, ctx.organizationId, inboundId);
      if (!r.changes) throw new TenantDomainError(404, 'INBOUND_NOT_FOUND', 'Inbound message not found.');
    }
    await recordExecAudit(ctx, { entityId: inboundId, action: 'COMM_INBOUND_LINKED_TO_CUSTOMER', newValues: { customerId } });
    return { linked: true, inboundId, customerId };
  },

  async listSuppressions(ctx: ScopeContext) {
    assertPermissions(ctx, ['org:read']);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT id, customer_id, channel_type, masked_contact, reason, source, notes, created_at
           FROM comm_suppressions WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 200`,
          [ctx.organizationId]
        );
        return res.rows;
      });
    }
    return getDb()
      .prepare(
        `SELECT id, customer_id, channel_type, masked_contact, reason, source, notes, created_at
         FROM comm_suppressions WHERE organization_id = ? ORDER BY created_at DESC LIMIT 200`
      )
      .all(ctx.organizationId);
  },

  // =========================================================================
  // 7. OPERATIONAL ANALYTICS & HEALTH (REAL PERSISTED EVENTS ONLY)
  // =========================================================================

  async getExecutionAnalytics(ctx: ScopeContext) {
    assertPermissions(ctx, ['org:read']);
    const [execs, items, events, inbound, suppressions, providers] = await Promise.all([
      this.listExecutions(ctx, { limit: 200 }),
      isPostgresEnabled()
        ? runScopedRead(ctx, async db => (await db.query<any>(`SELECT dispatch_state, attempt_count, processing_latency_ms, last_error_code, channel_type FROM comm_execution_items WHERE organization_id = $1`, [ctx.organizationId])).rows)
        : Promise.resolve(getDb().prepare(`SELECT dispatch_state, attempt_count, processing_latency_ms, last_error_code, channel_type FROM comm_execution_items WHERE organization_id = ?`).all(ctx.organizationId) as any[]),
      isPostgresEnabled()
        ? runScopedRead(ctx, async db => (await db.query<any>(`SELECT normalized_status FROM comm_delivery_events WHERE organization_id = $1`, [ctx.organizationId])).rows)
        : Promise.resolve(getDb().prepare(`SELECT normalized_status FROM comm_delivery_events WHERE organization_id = ?`).all(ctx.organizationId) as any[]),
      this.listInboundMessages(ctx, { limit: 200 }),
      this.listSuppressions(ctx),
      this.listProviderConfigs(ctx),
    ]);

    const byState: Record<string, number> = {};
    const errorBreakdown: Record<string, number> = {};
    let retriedItems = 0;
    let latencySum = 0;
    let latencyCount = 0;

    for (const it of items) {
      byState[it.dispatch_state] = (byState[it.dispatch_state] || 0) + 1;
      if (Number(it.attempt_count || 0) > 1) retriedItems++;
      if (it.processing_latency_ms !== null && it.processing_latency_ms !== undefined) {
        latencySum += Number(it.processing_latency_ms);
        latencyCount++;
      }
      if (it.last_error_code) {
        errorBreakdown[it.last_error_code] = (errorBreakdown[it.last_error_code] || 0) + 1;
      }
    }

    const byEvent: Record<string, number> = {};
    for (const ev of events) {
      byEvent[ev.normalized_status] = (byEvent[ev.normalized_status] || 0) + 1;
    }

    const activeExecutions = execs.filter(e => e.status === 'RUNNING' || e.status === 'PAUSED').length;

    return {
      metrics: {
        totalExecutions: execs.length,
        activeExecutions,
        queuedMessages: (byState['PENDING'] || 0) + (byState['SCHEDULED'] || 0) + (byState['CLAIMED'] || 0) + (byState['RETRY_WAIT'] || 0),
        submittedAcceptedMessages: (byState['SUBMITTED'] || 0) + (byState['DELIVERED'] || 0) + (byState['READ'] || 0),
        deliveredMessages: (byState['DELIVERED'] || 0) + (byState['READ'] || 0),
        readMessages: byState['READ'] || 0,
        failedMessages: byState['FAILED'] || 0,
        deadLetterMessages: byState['DEAD_LETTER'] || 0,
        skippedMessages: byState['SKIPPED'] || 0,
        unknownReconciliationMessages: byState['UNKNOWN'] || 0,
        retriedMessages: retriedItems,
        bouncedEvents: byEvent['BOUNCED'] || 0,
        complaintEvents: byEvent['COMPLAINED'] || 0,
        inboundReplies: inbound.filter(m => !m.isOptOut).length,
        unresolvedInboundCount: inbound.filter(m => m.resolutionStatus === 'UNRESOLVED').length,
        optOutEvents: inbound.filter(m => m.isOptOut).length,
        activeSuppressions: (suppressions as any[]).length,
        averageProcessingLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : null,
        errorBreakdown,
        metricsDefinitionsNotice:
          'Provider Accepted ≠ Delivered; Delivered ≠ Read; Read ≠ Engaged; Engaged ≠ Converted. No conversion or revenue attribution is fabricated.',
      },
      operationalHealth: {
        masterEncryptionKeyConfigured: providers.masterKeyConfigured,
        configuredProvidersCount: providers.configs.length,
        enabledProvidersCount: providers.configs.filter(c => c.isEnabled).length,
        queueDepth: (byState['PENDING'] || 0) + (byState['SCHEDULED'] || 0) + (byState['RETRY_WAIT'] || 0),
        deadLetterDepth: byState['DEAD_LETTER'] || 0,
        unknownReconciliationDepth: byState['UNKNOWN'] || 0,
      },
    };
  },
};

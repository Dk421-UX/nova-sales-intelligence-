/**
 * Phase 5 — Versioned Universal Communication API (`/api/v1/communications/*`)
 * Supports both authenticated Staff JWT sessions (RBAC + tenant-isolated)
 * AND external tenant-scoped API Keys (`X-API-Key: vyk_...` with scoped permissions).
 */
import crypto from 'crypto';
import express, { NextFunction, Response } from 'express';
import { z } from 'zod';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { runScopedRead } from '../repositories/types.ts';
import { ALL_API_KEY_SCOPES, commApiKeyService, CommApiKeyScope } from '../services/communications/commApiKeyService.ts';
import { EMAIL_DNS_SETUP_GUIDANCE } from '../services/communications/unifiedEmailAdapter.ts';
import { decryptProviderSecret } from '../services/communications/providers/credentialVault.ts';
import { testProviderLiveConnection } from '../services/communications/providers/vendorOperations.ts';
import { universalCommEngine } from '../services/communications/universalCommEngine.ts';
import { getRuntimeVapidKeys, webPushService } from '../services/communications/webPushService.ts';
import { TenantContext, TenantDomainError } from '../services/tenant/types.ts';
import { getWorkerHealthMetricsAsync } from '../workers/commWorker.ts';
import { withSaasTenant } from './saasApi.ts';

function handleV1CommError(res: Response, err: unknown, fallback = 'Communication API request failed.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: { code: err.code, message: err.message } });
  }
  console.error('[V1 Comm API Error]', { message: err instanceof Error ? err.message : 'unknown error' });
  return res.status(500).json({ error: { code: 'COMM_API_ERROR', message: fallback } });
}

/**
 * Dual authentication middleware:
 * - If `X-API-Key` header (or `Authorization: ApiKey ...`) is present, verifies hashed tenant API key + required scope.
 * - Otherwise delegates to standard Staff JWT (`authenticateToken` + `withSaasTenant(staffPerm)`).
 */
function authenticateCommAccess(requiredScope: CommApiKeyScope, staffPerm: 'org:read' | 'org:manage' | 'projects:write') {
  const staffTenantGuard = withSaasTenant(staffPerm);
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    const rawHeaderKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
    const authHeader = String(req.headers.authorization || '').trim();
    const apiKey = rawHeaderKey || (authHeader.startsWith('ApiKey ') ? authHeader.slice(7).trim() : '');

    if (apiKey) {
      try {
        const verified = await commApiKeyService.authenticateApiKey(apiKey, requiredScope);
        const ctx: TenantContext = {
          source: 'staff',
          organizationId: verified.organizationId,
          userId: verified.apiKeyId,
          membershipId: verified.apiKeyId,
          membershipVersion: 1,
          roleKeys: ['API_KEY'],
          permissions: ['org:read', 'projects:read', 'properties:read', 'projects:write', 'org:manage'] as any,
          requestId: String((req as any).requestId || crypto.randomUUID()),
        };
        req.tenantContext = ctx;
        return next();
      } catch (err) {
        return handleV1CommError(res, err, 'API key authentication failed.');
      }
    }

    return authenticateToken(req, res, () => {
      void staffTenantGuard(req, res, next);
    });
  };
}

const sendSchema = z.object({
  customerId: z.string().trim().max(160).nullable().optional(),
  channel: z.enum(['WHATSAPP', 'SMS', 'TELEGRAM', 'EMAIL', 'WEB_PUSH']),
  providerName: z.string().trim().max(80).nullable().optional(),
  messageCategory: z.enum(['TRANSACTIONAL', 'NOTIFICATION', 'CAMPAIGN', 'STAFF_NOTIFICATION', 'RELATIONSHIP_UPDATE', 'AI_DRAFT']).optional(),
  recipientAddress: z.string().trim().min(3).max(500),
  templateId: z.string().trim().max(160).nullable().optional(),
  subject: z.string().trim().max(240).nullable().optional(),
  bodyText: z.string().trim().min(1).max(4000),
  payload: z.record(z.string(), z.unknown()).optional(),
  idempotencyKey: z.string().trim().min(4).max(160).optional(),
  maxAttempts: z.number().int().min(1).max(10).optional(),
}).strict();

const createApiKeySchema = z.object({
  name: z.string().trim().min(2).max(100),
  scopes: z.array(z.enum(ALL_API_KEY_SCOPES as [CommApiKeyScope, ...CommApiKeyScope[]])).min(1).max(10).optional(),
  rateLimitPerMin: z.number().int().min(5).max(1000).optional(),
}).strict();

const updatePrefsSchema = z.object({
  whatsappEnabled: z.boolean().optional(),
  smsEnabled: z.boolean().optional(),
  telegramEnabled: z.boolean().optional(),
  emailEnabled: z.boolean().optional(),
  webPushEnabled: z.boolean().optional(),
  quietHoursStart: z.string().regex(/^\d{1,2}:\d{2}$/).nullable().optional(),
  quietHoursEnd: z.string().regex(/^\d{1,2}:\d{2}$/).nullable().optional(),
  timezone: z.string().trim().min(2).max(60).optional(),
  maxMessagesPerDay: z.number().int().min(1).max(50).optional(),
  optedOutAll: z.boolean().optional(),
}).strict();

const webPushSubSchema = z.object({
  customerId: z.string().trim().min(1).max(160),
  endpoint: z.string().trim().url().max(1000),
  p256dh: z.string().trim().min(10).max(512),
  authSecret: z.string().trim().min(8).max(256),
  deviceLabel: z.string().trim().max(120).nullable().optional(),
}).strict();

const aiAssistSchema = z.object({
  mode: z.enum(['DRAFT_MESSAGE', 'RECOMMEND_CHANNEL', 'EXPLAIN_FAILURE']),
  customerId: z.string().trim().max(160).nullable().optional(),
  messageId: z.string().trim().max(160).nullable().optional(),
  goal: z.string().trim().max(400).nullable().optional(),
  channel: z.enum(['WHATSAPP', 'SMS', 'TELEGRAM', 'EMAIL', 'WEB_PUSH']).optional(),
}).strict();

export const v1CommunicationRouter = express.Router();

// 1. Primary unified send endpoint
v1CommunicationRouter.post(
  '/send',
  authenticateCommAccess('comm:send', 'projects:write'),
  rateLimit('v1-comm-send', 120, 60_000, { keyStrategy: 'user_or_tenant' }),
  validateBody(sendSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await universalCommEngine.enqueueMessage(req.tenantContext!, req.body);
      res.status(result.deduplicated ? 200 : 202).json({ success: true, ...result });
    } catch (err) {
      handleV1CommError(res, err, 'Failed to enqueue communication message.');
    }
  }
);

// 2. Messages listing, detail, and cancellation
v1CommunicationRouter.get(
  '/messages',
  authenticateCommAccess('comm:read', 'org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const messages = await universalCommEngine.listMessages(req.tenantContext!, {
        customerId: typeof req.query.customerId === 'string' ? req.query.customerId : undefined,
        channel: typeof req.query.channel === 'string' ? req.query.channel : undefined,
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        limit: req.query.limit ? Math.max(1, Math.min(200, Number(req.query.limit) || 50)) : undefined,
      });
      res.json({ success: true, messages });
    } catch (err) {
      handleV1CommError(res, err, 'Failed to list communication messages.');
    }
  }
);

v1CommunicationRouter.get(
  '/messages/:id',
  authenticateCommAccess('comm:read', 'org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const detail = await universalCommEngine.getMessageWithEvents(req.tenantContext!, String(req.params.id));
      if (!detail) return res.status(404).json({ error: { code: 'MESSAGE_NOT_FOUND', message: 'Message not found.' } });
      res.json({ success: true, ...detail });
    } catch (err) {
      handleV1CommError(res, err, 'Failed to fetch message details.');
    }
  }
);

v1CommunicationRouter.post(
  '/messages/:id/cancel',
  authenticateCommAccess('comm:send', 'projects:write'),
  async (req: AuthRequest, res: Response) => {
    try {
      const message = await universalCommEngine.cancelMessage(req.tenantContext!, String(req.params.id));
      res.json({ success: true, message });
    } catch (err) {
      handleV1CommError(res, err, 'Failed to cancel message.');
    }
  }
);

// 3. Providers status, test & webhook metadata (NEVER exposes plaintext secrets)
v1CommunicationRouter.get(
  '/providers',
  authenticateCommAccess('comm:providers', 'org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const rows = isPostgresEnabled()
        ? await runScopedRead(req.tenantContext!, async db => {
            const r = await db.query<any>(
              `SELECT id, channel_type, provider_name, display_label, is_enabled, is_mock, sender_identifier,
                      sender_verified, business_account_id, api_version, endpoint_url, rate_limit_per_minute,
                      (secret_encrypted IS NOT NULL AND length(secret_encrypted) > 0) AS has_secret,
                      (webhook_secret_encrypted IS NOT NULL AND length(webhook_secret_encrypted) > 0) AS has_webhook_secret,
                      updated_at
               FROM comm_provider_configs WHERE organization_id = $1::uuid ORDER BY channel_type ASC`,
              [req.tenantContext!.organizationId]
            );
            return r.rows;
          })
        : (getDb()
            .prepare(
              `SELECT id, channel_type, provider_name, display_label, is_enabled, is_mock, sender_identifier,
                      sender_verified, business_account_id, api_version, endpoint_url, rate_limit_per_minute,
                      CASE WHEN secret_encrypted IS NOT NULL AND length(secret_encrypted) > 0 THEN 1 ELSE 0 END AS has_secret,
                      CASE WHEN webhook_secret_encrypted IS NOT NULL AND length(webhook_secret_encrypted) > 0 THEN 1 ELSE 0 END AS has_webhook_secret,
                      updated_at
               FROM comm_provider_configs WHERE organization_id = ? ORDER BY channel_type ASC`
            )
            .all(req.tenantContext!.organizationId) as any[]);
      const vapid = getRuntimeVapidKeys();
      res.json({
        success: true,
        providers: rows.map(r => ({
          id: String(r.id),
          channelType: String(r.channel_type),
          providerName: String(r.provider_name),
          displayLabel: String(r.display_label || r.provider_name),
          isEnabled: Boolean(r.is_enabled),
          isMock: Boolean(r.is_mock),
          senderIdentifier: r.sender_identifier ?? null,
          senderVerified: Boolean(r.sender_verified),
          businessAccountId: r.business_account_id ?? null,
          endpointUrl: r.endpoint_url ?? null,
          rateLimitPerMinute: Number(r.rate_limit_per_minute || 60),
          hasSecret: Boolean(r.has_secret),
          hasWebhookSecret: Boolean(r.has_webhook_secret),
          updatedAt: r.updated_at ? String(r.updated_at) : null,
        })),
        webPush: {
          configuredViaEnv: vapid.configuredViaEnv,
          publicKeyPrefix: vapid.publicKey.slice(0, 16),
          serviceWorkerPath: '/sw.js',
        },
        emailDnsGuidance: EMAIL_DNS_SETUP_GUIDANCE,
      });
    } catch (err) {
      handleV1CommError(res, err, 'Failed to list communication providers.');
    }
  }
);

v1CommunicationRouter.get(
  '/providers/:id/status',
  authenticateCommAccess('comm:providers', 'org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const row = isPostgresEnabled()
        ? await runScopedRead(req.tenantContext!, async db => {
            const r = await db.query<any>(
              `SELECT id, channel_type, provider_name, display_label, is_enabled, is_mock, sender_identifier, sender_verified,
                      (secret_encrypted IS NOT NULL AND length(secret_encrypted) > 0) AS has_secret,
                      updated_at
               FROM comm_provider_configs WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
              [req.tenantContext!.organizationId, String(req.params.id)]
            );
            return r.rows[0] || null;
          })
        : (getDb()
            .prepare(
              `SELECT id, channel_type, provider_name, display_label, is_enabled, is_mock, sender_identifier, sender_verified,
                      CASE WHEN secret_encrypted IS NOT NULL AND length(secret_encrypted) > 0 THEN 1 ELSE 0 END AS has_secret,
                      updated_at
               FROM comm_provider_configs WHERE organization_id = ? AND id = ?`
            )
            .get(req.tenantContext!.organizationId, String(req.params.id)) as any);
      if (!row) return res.status(404).json({ error: { code: 'PROVIDER_NOT_FOUND', message: 'Provider configuration not found.' } });
      res.json({
        success: true,
        status: {
          id: String(row.id),
          channelType: String(row.channel_type),
          providerName: String(row.provider_name),
          connected: Boolean(row.is_enabled && (row.has_secret || row.is_mock)),
          senderVerified: Boolean(row.sender_verified),
          updatedAt: row.updated_at,
        },
      });
    } catch (err) {
      handleV1CommError(res, err, 'Failed to fetch provider status.');
    }
  }
);

v1CommunicationRouter.post(
  '/providers/:id/test',
  authenticateCommAccess('comm:providers', 'org:manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const row = isPostgresEnabled()
        ? await runScopedRead(req.tenantContext!, async db => {
            const r = await db.query<any>(
              `SELECT * FROM comm_provider_configs WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
              [req.tenantContext!.organizationId, String(req.params.id)]
            );
            return r.rows[0] || null;
          })
        : (getDb()
            .prepare(`SELECT * FROM comm_provider_configs WHERE organization_id = ? AND id = ?`)
            .get(req.tenantContext!.organizationId, String(req.params.id)) as any);
      if (!row) return res.status(404).json({ error: { code: 'PROVIDER_NOT_FOUND', message: 'Provider configuration not found.' } });

      const meta = row.metadata_json && typeof row.metadata_json === 'object'
        ? row.metadata_json
        : typeof row.metadata_json === 'string'
        ? JSON.parse(row.metadata_json || '{}')
        : {};
      const decryptedCfg = {
        id: String(row.id),
        organizationId: String(row.organization_id),
        channelType: row.channel_type,
        providerName: row.provider_name,
        displayLabel: String(row.display_label || row.provider_name),
        isEnabled: Boolean(row.is_enabled),
        isMock: Boolean(row.is_mock) || String(row.provider_name || '').startsWith('mock_'),
        senderIdentifier: row.sender_identifier || null,
        senderVerified: Boolean(row.sender_verified),
        businessAccountId: row.business_account_id || null,
        apiVersion: row.api_version || null,
        endpointUrl: row.endpoint_url || null,
        rateLimitPerMinute: Number(row.rate_limit_per_minute || 60),
        secretValue: decryptProviderSecret(row.encrypted_secret || row.secret_encrypted, row.secret_key_id),
        webhookSecret: decryptProviderSecret(row.encrypted_webhook_secret || row.webhook_secret_encrypted, row.webhook_secret_key_id),
        metadata: meta,
      };
      const testResult = await testProviderLiveConnection(decryptedCfg);
      return res.json({ success: true, testResult });
    } catch (err) {
      handleV1CommError(res, err, 'Failed to test provider connection.');
    }
  }
);

// 4. Webhooks overview, analytics & worker health
v1CommunicationRouter.get(
  '/webhooks',
  authenticateCommAccess('comm:read', 'org:read'),
  async (req: AuthRequest, res: Response) => {
    res.json({
      success: true,
      webhooks: [
        { channel: 'WHATSAPP', path: '/api/webhooks/communications/meta_whatsapp', aliasPath: '/api/webhooks/communications/whatsapp', signatureHeader: 'X-Hub-Signature-256', algorithm: 'HMAC-SHA256' },
        { channel: 'SMS', path: '/api/webhooks/communications/india_dlt_sms', aliasPath: '/api/webhooks/communications/sms', signatureHeader: 'x-comm-signature-256', algorithm: 'HMAC-SHA256' },
        { channel: 'TELEGRAM', path: '/api/webhooks/communications/telegram_bot', aliasPath: '/api/webhooks/communications/telegram', signatureHeader: 'X-Telegram-Bot-Api-Secret-Token', algorithm: 'CONSTANT_TIME_SECRET' },
        { channel: 'EMAIL', path: '/api/webhooks/communications/configurable_email', aliasPath: '/api/webhooks/communications/email', signatureHeader: 'x-comm-signature-256', algorithm: 'HMAC-SHA256' },
      ],
      organizationId: req.tenantContext!.organizationId,
    });
  }
);

v1CommunicationRouter.get(
  '/analytics',
  authenticateCommAccess('comm:analytics', 'org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const analytics = await universalCommEngine.getAnalytics(req.tenantContext!);
      res.json({ success: true, analytics });
    } catch (err) {
      handleV1CommError(res, err, 'Failed to load communication analytics.');
    }
  }
);

v1CommunicationRouter.get(
  '/worker/health',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      res.json({ success: true, workerHealth: await getWorkerHealthMetricsAsync(req.tenantContext!) });
    } catch (err) {
      handleV1CommError(res, err, 'Failed to fetch worker health.');
    }
  }
);

// 5. Tenant-scoped API Key management (Admin only via JWT)
v1CommunicationRouter.get('/api-keys', authenticateToken, withSaasTenant('org:manage'), async (req: AuthRequest, res: Response) => {
  try {
    const apiKeys = await commApiKeyService.listApiKeys(req.tenantContext!);
    res.json({ success: true, apiKeys });
  } catch (err) {
    handleV1CommError(res, err, 'Failed to list communication API keys.');
  }
});

v1CommunicationRouter.post('/api-keys', authenticateToken, withSaasTenant('org:manage'), validateBody(createApiKeySchema), async (req: AuthRequest, res: Response) => {
  try {
    const created = await commApiKeyService.createApiKey(req.tenantContext!, req.body);
    res.status(201).json({ success: true, ...created });
  } catch (err) {
    handleV1CommError(res, err, 'Failed to create communication API key.');
  }
});

v1CommunicationRouter.post('/api-keys/:id/rotate', authenticateToken, withSaasTenant('org:manage'), async (req: AuthRequest, res: Response) => {
  try {
    const rotated = await commApiKeyService.rotateApiKey(req.tenantContext!, String(req.params.id));
    res.json({ success: true, ...rotated });
  } catch (err) {
    handleV1CommError(res, err, 'Failed to rotate API key.');
  }
});

v1CommunicationRouter.post('/api-keys/:id/revoke', authenticateToken, withSaasTenant('org:manage'), async (req: AuthRequest, res: Response) => {
  try {
    await commApiKeyService.revokeApiKey(req.tenantContext!, String(req.params.id));
    res.json({ success: true });
  } catch (err) {
    handleV1CommError(res, err, 'Failed to revoke API key.');
  }
});

// 6. Customer Notification Preferences & Web Push Subscriptions
v1CommunicationRouter.get('/preferences/:customerId', authenticateCommAccess('comm:read', 'org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const preferences = await universalCommEngine.getNotificationPreferences(req.tenantContext!, String(req.params.customerId));
    res.json({ success: true, preferences });
  } catch (err) {
    handleV1CommError(res, err, 'Failed to fetch customer notification preferences.');
  }
});

v1CommunicationRouter.put('/preferences/:customerId', authenticateCommAccess('comm:send', 'projects:write'), validateBody(updatePrefsSchema), async (req: AuthRequest, res: Response) => {
  try {
    const preferences = await universalCommEngine.upsertNotificationPreferences(req.tenantContext!, String(req.params.customerId), req.body);
    res.json({ success: true, preferences });
  } catch (err) {
    handleV1CommError(res, err, 'Failed to update customer notification preferences.');
  }
});

v1CommunicationRouter.get('/web-push/vapid-key', authenticateToken, withSaasTenant('org:read'), async (_req: AuthRequest, res: Response) => {
  const vapid = getRuntimeVapidKeys();
  res.json({ success: true, publicKey: vapid.publicKey, configuredViaEnv: vapid.configuredViaEnv });
});

v1CommunicationRouter.post('/web-push/subscribe', authenticateCommAccess('comm:send', 'projects:write'), validateBody(webPushSubSchema), async (req: AuthRequest, res: Response) => {
  try {
    const subscription = await webPushService.registerSubscription(req.tenantContext!, {
      ...req.body,
      userAgent: req.headers['user-agent'] || null,
    });
    res.status(201).json({ success: true, subscription });
  } catch (err) {
    handleV1CommError(res, err, 'Failed to register Web Push subscription.');
  }
});

v1CommunicationRouter.post('/web-push/unsubscribe', authenticateCommAccess('comm:send', 'projects:write'), async (req: AuthRequest, res: Response) => {
  try {
    await webPushService.unsubscribe(req.tenantContext!, {
      customerId: String(req.body?.customerId || ''),
      endpoint: typeof req.body?.endpoint === 'string' ? req.body.endpoint : undefined,
    });
    res.json({ success: true });
  } catch (err) {
    handleV1CommError(res, err, 'Failed to unsubscribe Web Push.');
  }
});

// 7. AI Communication Assistant (policy-safe, deterministic fallback)
v1CommunicationRouter.post('/ai/assist', authenticateCommAccess('comm:read', 'org:read'), validateBody(aiAssistSchema), async (req: AuthRequest, res: Response) => {
  try {
    const result = await universalCommEngine.aiAssistCommunication(req.tenantContext!, req.body);
    res.json({ success: true, ...result });
  } catch (err) {
    handleV1CommError(res, err, 'Failed to run communication AI assistant.');
  }
});

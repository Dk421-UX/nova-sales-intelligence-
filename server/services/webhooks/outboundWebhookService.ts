/**
 * Phase 8 — Secure Multi-Tenant Outbound Webhooks Service
 *
 * Supports event subscriptions, HMAC-SHA256 signatures, SSRF URL protection,
 * sensitive-field minimization, secret rotation, duplicate event protection,
 * exponential retry scheduling, delivery history, and safe failure handling.
 */
import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { auditRepository } from '../../repositories/auditRepository.ts';
import { assertStaffContext, ScopeContext } from '../../repositories/types.ts';
import { decryptProviderSecret, encryptProviderSecret } from '../communications/providers/credentialVault.ts';
import { TenantDomainError } from '../tenant/types.ts';

export type WebhookEndpointStatus = 'ACTIVE' | 'PAUSED' | 'DISABLED';
export type WebhookDeliveryStatus = 'PENDING' | 'DELIVERED' | 'RETRY_WAIT' | 'FAILED' | 'DEAD_LETTER';

export const SUPPORTED_WEBHOOK_EVENTS = [
  '*',
  'customer.created',
  'customer.updated',
  'purchase.recorded',
  'campaign.status_changed',
  'campaign.deleted',
  'message.delivered',
  'message.failed',
  'relationship.updated',
  'notification.created',
  'webhook.test',
] as const;

export interface WebhookEndpointRecord {
  id: string;
  organizationId: string;
  name: string;
  targetUrl: string;
  eventTypes: string[];
  signingSecretPrefix: string;
  status: WebhookEndpointStatus;
  maxRetries: number;
  lastTriggeredAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface WebhookDeliveryRecord {
  id: string;
  organizationId: string;
  endpointId: string;
  eventId: string;
  eventType: string;
  status: WebhookDeliveryStatus;
  attemptCount: number;
  maxAttempts: number;
  httpStatus: number | null;
  responseExcerpt: string | null;
  errorMessage: string | null;
  nextRetryAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const SENSITIVE_KEY_PATTERN = /(password|secret|token|authorization|api[_-]?key|private[_-]?key|ssn|pan|aadhaar|credit[_-]?card|cvv|otp|cookie)/i;

/**
 * Strips credentials and unnecessary sensitive fields before any webhook payload leaves the platform.
 */
export function minimizeWebhookPayload(input: unknown, depth = 0): unknown {
  if (depth > 5 || input === null || input === undefined) return input;
  if (Array.isArray(input)) {
    return input.slice(0, 50).map(item => minimizeWebhookPayload(item, depth + 1));
  }
  if (typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) continue;
      out[key] = minimizeWebhookPayload(val, depth + 1);
    }
    return out;
  }
  if (typeof input === 'string' && input.length > 2000) {
    return `${input.slice(0, 2000)}...`;
  }
  return input;
}

/**
 * Prevents SSRF against loopback, cloud metadata, and RFC1918 private network endpoints.
 */
export function validateWebhookTargetUrl(rawUrl: string, opts: { allowPrivateForTests?: boolean } = {}): string {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new TenantDomainError(400, 'INVALID_WEBHOOK_URL', 'Please enter a valid webhook URL starting with https://.');
  }

  const isProd = process.env.NODE_ENV === 'production';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && !isProd)) {
    throw new TenantDomainError(400, 'INVALID_WEBHOOK_URL', 'Webhook URLs must use HTTPS.');
  }

  const host = parsed.hostname.toLowerCase();
  if (!opts.allowPrivateForTests) {
    const blockedHosts = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]', '169.254.169.254', 'metadata.google.internal']);
    if (
      blockedHosts.has(host) ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^127\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      throw new TenantDomainError(
        400,
        'WEBHOOK_SSRF_BLOCKED',
        'Webhook URLs cannot target local or private network addresses.'
      );
    }
  }

  return parsed.toString();
}

export function generateWebhookSigningSecret(): string {
  return `whsec_${crypto.randomBytes(32).toString('base64url')}`;
}

export function signWebhookPayload(secret: string, rawBody: string, timestampSec = Math.floor(Date.now() / 1000)): string {
  const digest = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${timestampSec},v1=${digest}`;
}

export function verifyWebhookSignature(secret: string, rawBody: string, signatureHeader: string, maxAgeSec = 300): boolean {
  const parts = Object.fromEntries(
    String(signatureHeader || '')
      .split(',')
      .map(seg => seg.split('='))
      .filter(pair => pair.length === 2)
      .map(([k, v]) => [k.trim(), v.trim()])
  );
  const ts = Number(parts.t);
  const sig = parts.v1;
  if (!Number.isFinite(ts) || !sig || !/^[a-f0-9]{64}$/i.test(sig)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - ts) > maxAgeSec) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`, 'utf8').digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(sig, 'hex'));
  } catch {
    return false;
  }
}

function parseEventTypes(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {}
  }
  return ['*'];
}

function mapEndpoint(r: any): WebhookEndpointRecord {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    name: String(r.name),
    targetUrl: String(r.target_url),
    eventTypes: parseEventTypes(r.event_types_json),
    signingSecretPrefix: String(r.signing_secret_prefix),
    status: (String(r.status || 'ACTIVE') as WebhookEndpointStatus),
    maxRetries: Number(r.max_retries || 5),
    lastTriggeredAt: r.last_triggered_at ? String(r.last_triggered_at) : null,
    lastSuccessAt: r.last_success_at ? String(r.last_success_at) : null,
    lastError: r.last_error ? String(r.last_error) : null,
    createdBy: String(r.created_by || 'system'),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapDelivery(r: any): WebhookDeliveryRecord {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    endpointId: String(r.endpoint_id),
    eventId: String(r.event_id),
    eventType: String(r.event_type),
    status: (String(r.status || 'PENDING') as WebhookDeliveryStatus),
    attemptCount: Number(r.attempt_count || 0),
    maxAttempts: Number(r.max_attempts || 5),
    httpStatus: r.http_status !== null && r.http_status !== undefined ? Number(r.http_status) : null,
    responseExcerpt: r.response_excerpt ? String(r.response_excerpt) : null,
    errorMessage: r.error_message ? String(r.error_message) : null,
    nextRetryAt: r.next_retry_at ? String(r.next_retry_at) : null,
    deliveredAt: r.delivered_at ? String(r.delivered_at) : null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

async function recordWebhookAudit(ctx: ScopeContext, entityId: string, action: string, details: Record<string, unknown>) {
  if (isPostgresEnabled()) {
    await auditRepository.recordAuditLog(ctx, { entityType: 'CONFIG', entityId, action, newValues: details });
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
        entityId,
        action,
        JSON.stringify(details),
        'userId' in ctx && ctx.userId ? ctx.userId : 'system',
        'roleKeys' in ctx && ctx.roleKeys?.[0] ? ctx.roleKeys[0] : 'ADMIN',
        new Date().toISOString()
      );
  } catch {}
}

export const outboundWebhookService = {
  async createEndpoint(
    ctx: ScopeContext,
    input: {
      name: string;
      targetUrl: string;
      eventTypes?: string[];
      maxRetries?: number;
      allowPrivateForTests?: boolean;
    }
  ): Promise<{ endpoint: WebhookEndpointRecord; signingSecret: string }> {
    assertStaffContext(ctx);
    const cleanUrl = validateWebhookTargetUrl(input.targetUrl, { allowPrivateForTests: input.allowPrivateForTests });
    const name = String(input.name || '').trim().slice(0, 120);
    if (name.length < 2) {
      throw new TenantDomainError(400, 'INVALID_WEBHOOK_NAME', 'Please provide a descriptive name for this webhook endpoint.');
    }

    const eventTypes = (input.eventTypes && input.eventTypes.length > 0 ? input.eventTypes : ['*'])
      .map(e => String(e).trim())
      .filter(Boolean)
      .slice(0, 25);
    const maxRetries = Math.max(1, Math.min(10, Number(input.maxRetries || 5)));

    const id = `whe_${crypto.randomUUID().slice(0, 12)}`;
    const signingSecret = generateWebhookSigningSecret();
    const encrypted = encryptProviderSecret(signingSecret);
    const prefix = signingSecret.slice(0, 12);
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';

    const db = getDb();
    db.prepare(
      `INSERT INTO webhook_endpoints (
         id, organization_id, name, target_url, event_types_json,
         signing_secret_encrypted, signing_secret_prefix, status, max_retries,
         created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?)`
    ).run(id, ctx.organizationId, name, cleanUrl, JSON.stringify(eventTypes), encrypted.ciphertext, prefix, maxRetries, actor, now, now);

    await recordWebhookAudit(ctx, id, 'WEBHOOK_ENDPOINT_CREATED', { name, targetUrl: cleanUrl, eventTypes });
    const row = db.prepare(`SELECT * FROM webhook_endpoints WHERE id = ?`).get(id);
    return { endpoint: mapEndpoint(row), signingSecret };
  },

  async listEndpoints(ctx: ScopeContext): Promise<WebhookEndpointRecord[]> {
    assertStaffContext(ctx);
    const rows = getDb()
      .prepare(`SELECT * FROM webhook_endpoints WHERE organization_id = ? ORDER BY created_at DESC LIMIT 50`)
      .all(ctx.organizationId) as any[];
    return rows.map(mapEndpoint);
  },

  async updateEndpointStatus(ctx: ScopeContext, endpointId: string, status: WebhookEndpointStatus): Promise<WebhookEndpointRecord> {
    assertStaffContext(ctx);
    const db = getDb();
    const now = new Date().toISOString();
    const info = db
      .prepare(`UPDATE webhook_endpoints SET status = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
      .run(status, now, ctx.organizationId, endpointId);
    if (info.changes === 0) {
      throw new TenantDomainError(404, 'WEBHOOK_NOT_FOUND', 'Webhook endpoint not found in this organization.');
    }
    await recordWebhookAudit(ctx, endpointId, 'WEBHOOK_ENDPOINT_STATUS_UPDATED', { status });
    return mapEndpoint(db.prepare(`SELECT * FROM webhook_endpoints WHERE id = ?`).get(endpointId));
  },

  async rotateSigningSecret(ctx: ScopeContext, endpointId: string): Promise<{ endpoint: WebhookEndpointRecord; signingSecret: string }> {
    assertStaffContext(ctx);
    const db = getDb();
    const existing = db
      .prepare(`SELECT * FROM webhook_endpoints WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, endpointId) as any;
    if (!existing) {
      throw new TenantDomainError(404, 'WEBHOOK_NOT_FOUND', 'Webhook endpoint not found in this organization.');
    }
    const signingSecret = generateWebhookSigningSecret();
    const encrypted = encryptProviderSecret(signingSecret);
    const prefix = signingSecret.slice(0, 12);
    const now = new Date().toISOString();

    db.prepare(
      `UPDATE webhook_endpoints
       SET signing_secret_encrypted = ?, signing_secret_prefix = ?, updated_at = ?
       WHERE organization_id = ? AND id = ?`
    ).run(encrypted.ciphertext, prefix, now, ctx.organizationId, endpointId);

    await recordWebhookAudit(ctx, endpointId, 'WEBHOOK_SECRET_ROTATED', { prefix });
    return {
      endpoint: mapEndpoint(db.prepare(`SELECT * FROM webhook_endpoints WHERE id = ?`).get(endpointId)),
      signingSecret,
    };
  },

  async deleteEndpoint(ctx: ScopeContext, endpointId: string): Promise<{ deleted: true }> {
    assertStaffContext(ctx);
    const info = getDb()
      .prepare(`DELETE FROM webhook_endpoints WHERE organization_id = ? AND id = ?`)
      .run(ctx.organizationId, endpointId);
    if (info.changes === 0) {
      throw new TenantDomainError(404, 'WEBHOOK_NOT_FOUND', 'Webhook endpoint not found in this organization.');
    }
    await recordWebhookAudit(ctx, endpointId, 'WEBHOOK_ENDPOINT_DELETED', {});
    return { deleted: true };
  },

  async listDeliveries(ctx: ScopeContext, endpointId: string, limit = 30): Promise<WebhookDeliveryRecord[]> {
    assertStaffContext(ctx);
    const db = getDb();
    const ep = db
      .prepare(`SELECT id FROM webhook_endpoints WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, endpointId);
    if (!ep) {
      throw new TenantDomainError(404, 'WEBHOOK_NOT_FOUND', 'Webhook endpoint not found in this organization.');
    }
    const safeLimit = Math.max(1, Math.min(100, Number(limit || 30)));
    const rows = db
      .prepare(
        `SELECT * FROM webhook_deliveries
         WHERE organization_id = ? AND endpoint_id = ?
         ORDER BY created_at DESC LIMIT ?`
      )
      .all(ctx.organizationId, endpointId, safeLimit) as any[];
    return rows.map(mapDelivery);
  },

  /**
   * Dispatches a tenant-scoped business event to all matching ACTIVE webhook endpoints.
   * Enforces duplicate protection via (organization_id, endpoint_id, event_id).
   */
  async dispatchEvent(
    ctx: ScopeContext,
    input: {
      eventType: string;
      eventId?: string;
      payload: Record<string, unknown>;
      endpointId?: string;
      fetchImpl?: typeof fetch;
    }
  ): Promise<{ deliveries: WebhookDeliveryRecord[]; deduplicatedCount: number }> {
    assertStaffContext(ctx);
    const db = getDb();
    const eventId = input.eventId?.trim() || `evt_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = new Date().toISOString();

    const endpoints = (
      input.endpointId
        ? db
            .prepare(`SELECT * FROM webhook_endpoints WHERE organization_id = ? AND id = ? AND status = 'ACTIVE'`)
            .all(ctx.organizationId, input.endpointId)
        : db
            .prepare(`SELECT * FROM webhook_endpoints WHERE organization_id = ? AND status = 'ACTIVE'`)
            .all(ctx.organizationId)
    ) as any[];

    const matching = endpoints.filter(ep => {
      const types = parseEventTypes(ep.event_types_json);
      return types.includes('*') || types.includes(input.eventType);
    });

    const sanitizedEnvelope = {
      id: eventId,
      type: input.eventType,
      organizationId: ctx.organizationId,
      occurredAt: now,
      data: minimizeWebhookPayload(input.payload),
    };
    const rawBody = JSON.stringify(sanitizedEnvelope);

    const deliveries: WebhookDeliveryRecord[] = [];
    let deduplicatedCount = 0;

    for (const ep of matching) {
      const existing = db
        .prepare(`SELECT * FROM webhook_deliveries WHERE organization_id = ? AND endpoint_id = ? AND event_id = ?`)
        .get(ctx.organizationId, ep.id, eventId) as any;
      if (existing) {
        deduplicatedCount += 1;
        deliveries.push(mapDelivery(existing));
        continue;
      }

      const secret = decryptProviderSecret(ep.signing_secret_encrypted) || '';
      const signature = signWebhookPayload(secret, rawBody);
      const deliveryId = `whd_${crypto.randomUUID().slice(0, 12)}`;

      db.prepare(
        `INSERT INTO webhook_deliveries (
           id, organization_id, endpoint_id, event_id, event_type,
           payload_json, signature_header, status, attempt_count, max_attempts,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?, ?)`
      ).run(deliveryId, ctx.organizationId, ep.id, eventId, input.eventType, rawBody, signature, ep.max_retries || 5, now, now);

      const delivered = await this.deliverOne(ctx.organizationId, deliveryId, input.fetchImpl);
      deliveries.push(delivered);
    }

    return { deliveries, deduplicatedCount };
  },

  async deliverOne(organizationId: string, deliveryId: string, fetchImpl: typeof fetch = fetch): Promise<WebhookDeliveryRecord> {
    const db = getDb();
    const row = db
      .prepare(
        `SELECT d.*, e.target_url, e.status AS endpoint_status
         FROM webhook_deliveries d
         JOIN webhook_endpoints e ON e.id = d.endpoint_id AND e.organization_id = d.organization_id
         WHERE d.organization_id = ? AND d.id = ?`
      )
      .get(organizationId, deliveryId) as any;

    if (!row) {
      throw new TenantDomainError(404, 'DELIVERY_NOT_FOUND', 'Webhook delivery record not found.');
    }

    const now = new Date().toISOString();
    const attemptCount = Number(row.attempt_count || 0) + 1;
    const maxAttempts = Number(row.max_attempts || 5);

    if (row.endpoint_status !== 'ACTIVE') {
      db.prepare(`UPDATE webhook_deliveries SET status = 'FAILED', error_message = ?, updated_at = ? WHERE id = ?`)
        .run('Endpoint is not active.', now, deliveryId);
      return mapDelivery(db.prepare(`SELECT * FROM webhook_deliveries WHERE id = ?`).get(deliveryId));
    }

    let httpStatus: number | null = null;
    let responseExcerpt: string | null = null;
    let errorMessage: string | null = null;
    let succeeded = false;

    try {
      const response = await fetchImpl(row.target_url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'VIYAAN-AI-Webhooks/1.0',
          'X-Viyaan-Event': String(row.event_type),
          'X-Viyaan-Event-Id': String(row.event_id),
          'X-Viyaan-Signature-256': String(row.signature_header),
        },
        body: String(row.payload_json),
        signal: AbortSignal.timeout(8000),
      });
      httpStatus = response.status;
      const text = await response.text().catch(() => '');
      responseExcerpt = text.slice(0, 300);
      succeeded = response.status >= 200 && response.status < 300;
      if (!succeeded) {
        errorMessage = `Endpoint responded with HTTP ${response.status}.`;
      }
    } catch (err: any) {
      errorMessage = err?.message ? String(err.message).slice(0, 300) : 'Network error delivering webhook.';
    }

    if (succeeded) {
      db.prepare(
        `UPDATE webhook_deliveries
         SET status = 'DELIVERED', attempt_count = ?, http_status = ?, response_excerpt = ?,
             error_message = NULL, next_retry_at = NULL, delivered_at = ?, updated_at = ?
         WHERE id = ?`
      ).run(attemptCount, httpStatus, responseExcerpt, now, now, deliveryId);
      db.prepare(
        `UPDATE webhook_endpoints SET last_triggered_at = ?, last_success_at = ?, last_error = NULL, updated_at = ? WHERE id = ?`
      ).run(now, now, now, row.endpoint_id);
    } else {
      const exhausted = attemptCount >= maxAttempts;
      const backoffSec = Math.min(3600, Math.pow(2, attemptCount) * 15);
      const nextRetryAt = exhausted ? null : new Date(Date.now() + backoffSec * 1000).toISOString();
      const nextStatus: WebhookDeliveryStatus = exhausted ? 'DEAD_LETTER' : 'RETRY_WAIT';

      db.prepare(
        `UPDATE webhook_deliveries
         SET status = ?, attempt_count = ?, http_status = ?, response_excerpt = ?,
             error_message = ?, next_retry_at = ?, updated_at = ?
         WHERE id = ?`
      ).run(nextStatus, attemptCount, httpStatus, responseExcerpt, errorMessage, nextRetryAt, now, deliveryId);
      db.prepare(
        `UPDATE webhook_endpoints SET last_triggered_at = ?, last_error = ?, updated_at = ? WHERE id = ?`
      ).run(now, errorMessage, now, row.endpoint_id);
    }

    return mapDelivery(db.prepare(`SELECT * FROM webhook_deliveries WHERE id = ?`).get(deliveryId));
  },
};

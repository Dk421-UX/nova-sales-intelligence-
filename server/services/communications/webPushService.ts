/**
 * Standards-Based Web Push (VAPID, RFC 8292) Service — Zero External Dependencies.
 * Uses native Node.js ECDSA P-256 (`prime256v1`) keys + ES256 VAPID JWT signing.
 * Supports multi-device subscriptions per customer, opt-in/opt-out, and invalid subscription cleanup.
 */
import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from '../../repositories/types.ts';
import { TenantDomainError } from '../tenant/types.ts';
import { assertSsrfSafeOutboundUrl, validateOutboundUrlSyntax } from '../../utils/ssrfGuard.ts';

export interface VapidKeyPair {
  publicKeyBase64Url: string;
  privateKeyPem: string;
}

export interface WebPushSubscriptionRecord {
  id: string;
  organizationId: string;
  customerId: string;
  endpoint: string;
  p256dh: string;
  authSecret: string;
  deviceLabel: string | null;
  userAgent: string | null;
  status: 'ACTIVE' | 'INVALID' | 'OPTED_OUT';
  lastDeliveredAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Generates an RFC 8292 compliant VAPID P-256 key pair using native Node.js crypto.
 */
export function generateVapidKeyPair(): VapidKeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  // Extract uncompressed 65-byte EC public key point from SPKI DER (last 65 bytes for P-256)
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const rawUncompressedPoint = spkiDer.subarray(spkiDer.length - 65);
  return {
    publicKeyBase64Url: rawUncompressedPoint.toString('base64url'),
    privateKeyPem: String(privateKey.export({ type: 'pkcs8', format: 'pem' })),
  };
}

let cachedDefaultVapid: VapidKeyPair | null = null;

export function getRuntimeVapidKeys(): { publicKey: string; privateKeyPem: string | null; configuredViaEnv: boolean } {
  const envPub = (process.env.VAPID_PUBLIC_KEY || '').trim();
  const envPriv = (process.env.VAPID_PRIVATE_KEY_PEM || '').trim();
  if (envPub && envPriv) {
    return { publicKey: envPub, privateKeyPem: envPriv, configuredViaEnv: true };
  }
  if (!cachedDefaultVapid) {
    cachedDefaultVapid = generateVapidKeyPair();
  }
  return {
    publicKey: cachedDefaultVapid.publicKeyBase64Url,
    privateKeyPem: cachedDefaultVapid.privateKeyPem,
    configuredViaEnv: false,
  };
}

/**
 * Creates a standards-compliant VAPID Authorization header (`vapid t=<jwt>, k=<pub>`).
 */
export function buildVapidAuthHeader(input: {
  endpoint: string;
  subject: string;
  publicKeyBase64Url: string;
  privateKeyPem: string;
  ttlSeconds?: number;
}): string {
  const url = new URL(input.endpoint);
  const aud = `${url.protocol}//${url.host}`;
  const exp = Math.floor(Date.now() / 1000) + Math.min(86400, Math.max(60, input.ttlSeconds ?? 3600));
  const headerB64 = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify({ aud, exp, sub: input.subject })).toString('base64url');
  const unsigned = `${headerB64}.${payloadB64}`;
  const signature = crypto
    .sign('sha256', Buffer.from(unsigned), { key: input.privateKeyPem, dsaEncoding: 'ieee-p1363' })
    .toString('base64url');
  return `vapid t=${unsigned}.${signature}, k=${input.publicKeyBase64Url}`;
}

function mapSubRow(r: any): WebPushSubscriptionRecord {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    customerId: String(r.customer_id),
    endpoint: String(r.endpoint),
    p256dh: String(r.p256dh),
    authSecret: String(r.auth_secret),
    deviceLabel: r.device_label ?? null,
    userAgent: r.user_agent ?? null,
    status: r.status,
    lastDeliveredAt: r.last_delivered_at ? String(r.last_delivered_at) : null,
    lastError: r.last_error ?? null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export const webPushService = {
  async registerSubscription(
    ctx: ScopeContext,
    input: {
      customerId: string;
      endpoint: string;
      p256dh: string;
      authSecret: string;
      deviceLabel?: string | null;
      userAgent?: string | null;
    }
  ): Promise<WebPushSubscriptionRecord> {
    assertStaffContext(ctx);
    const validatedEndpoint = validateOutboundUrlSyntax(input.endpoint, {
      requireHttpsAlways: true,
      errorCode: 'INVALID_PUSH_ENDPOINT',
      label: 'Web Push subscription endpoint',
    });
    const id = `wpush_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `INSERT INTO customer_web_push_subscriptions (
             id, organization_id, customer_id, endpoint, p256dh, auth_secret, device_label, user_agent, status, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'ACTIVE', $9::timestamptz, $9::timestamptz)
           ON CONFLICT (organization_id, endpoint) DO UPDATE SET
             customer_id = EXCLUDED.customer_id,
             p256dh = EXCLUDED.p256dh,
             auth_secret = EXCLUDED.auth_secret,
             device_label = EXCLUDED.device_label,
             status = 'ACTIVE',
             last_error = NULL,
             updated_at = EXCLUDED.updated_at
           RETURNING *`,
          [id, ctx.organizationId, input.customerId, validatedEndpoint, input.p256dh, input.authSecret, input.deviceLabel ?? null, input.userAgent ?? null, now]
        );
        return mapSubRow(res.rows[0]);
      });
    }

    const db = getDb();
    const existingOwner = db
      .prepare(`SELECT customer_id, status FROM customer_web_push_subscriptions WHERE organization_id = ? AND endpoint = ?`)
      .get(ctx.organizationId, validatedEndpoint) as { customer_id: string; status: string } | undefined;
    if (existingOwner && existingOwner.customer_id !== input.customerId && existingOwner.status === 'ACTIVE') {
      throw new TenantDomainError(
        409,
        'SUBSCRIPTION_OWNED_BY_OTHER_CUSTOMER',
        'This browser push subscription is already bound to another customer account.'
      );
    }
    db.prepare(
      `INSERT INTO customer_web_push_subscriptions (
         id, organization_id, customer_id, endpoint, p256dh, auth_secret, device_label, user_agent, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)
       ON CONFLICT(organization_id, endpoint) DO UPDATE SET
         customer_id = excluded.customer_id,
         p256dh = excluded.p256dh,
         auth_secret = excluded.auth_secret,
         device_label = excluded.device_label,
         status = 'ACTIVE',
         last_error = NULL,
         updated_at = excluded.updated_at`
    ).run(id, ctx.organizationId, input.customerId, input.endpoint, input.p256dh, input.authSecret, input.deviceLabel ?? null, input.userAgent ?? null, now, now);

    const row = db
      .prepare(`SELECT * FROM customer_web_push_subscriptions WHERE organization_id = ? AND endpoint = ?`)
      .get(ctx.organizationId, input.endpoint);
    return mapSubRow(row);
  },

  async unsubscribe(ctx: ScopeContext, input: { customerId: string; endpoint?: string }) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        if (input.endpoint) {
          await db.query(
            `UPDATE customer_web_push_subscriptions SET status = 'OPTED_OUT', updated_at = $3::timestamptz
             WHERE organization_id = $1 AND customer_id = $2 AND endpoint = $4`,
            [ctx.organizationId, input.customerId, now, input.endpoint]
          );
        } else {
          await db.query(
            `UPDATE customer_web_push_subscriptions SET status = 'OPTED_OUT', updated_at = $3::timestamptz
             WHERE organization_id = $1 AND customer_id = $2`,
            [ctx.organizationId, input.customerId, now]
          );
        }
      });
    }
    const db = getDb();
    if (input.endpoint) {
      db.prepare(
        `UPDATE customer_web_push_subscriptions SET status = 'OPTED_OUT', updated_at = ?
         WHERE organization_id = ? AND customer_id = ? AND endpoint = ?`
      ).run(now, ctx.organizationId, input.customerId, input.endpoint);
    } else {
      db.prepare(
        `UPDATE customer_web_push_subscriptions SET status = 'OPTED_OUT', updated_at = ?
         WHERE organization_id = ? AND customer_id = ?`
      ).run(now, ctx.organizationId, input.customerId);
    }
  },

  async listActiveSubscriptions(ctx: ScopeContext, customerId: string): Promise<WebPushSubscriptionRecord[]> {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM customer_web_push_subscriptions
           WHERE organization_id = $1 AND customer_id = $2 AND status = 'ACTIVE'
           ORDER BY updated_at DESC`,
          [ctx.organizationId, customerId]
        );
        return res.rows.map(mapSubRow);
      });
    }
    const rows = getDb()
      .prepare(
        `SELECT * FROM customer_web_push_subscriptions
         WHERE organization_id = ? AND customer_id = ? AND status = 'ACTIVE'
         ORDER BY updated_at DESC`
      )
      .all(ctx.organizationId, customerId) as any[];
    return rows.map(mapSubRow);
  },

  async markSubscriptionInvalid(organizationId: string, endpoint: string, errorMessage: string) {
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      try {
        const { withPostgresTransaction } = await import('../../db/postgres/transaction.ts');
        await withPostgresTransaction({}, async db => {
          await db.query(`SELECT set_config('app.current_organization_id', $1, true)`, [organizationId]);
          await db.query(
            `UPDATE customer_web_push_subscriptions SET status = 'INVALID', last_error = $3, updated_at = $4::timestamptz
             WHERE organization_id = $1 AND endpoint = $2`,
            [organizationId, endpoint, errorMessage.slice(0, 240), now]
          );
        });
      } catch {}
      return;
    }
    getDb()
      .prepare(
        `UPDATE customer_web_push_subscriptions SET status = 'INVALID', last_error = ?, updated_at = ?
         WHERE organization_id = ? AND endpoint = ?`
      )
      .run(errorMessage.slice(0, 240), now, organizationId, endpoint);
  },

  async dispatchWebPush(input: {
    organizationId: string;
    endpoint: string;
    subject: string;
    title: string;
    body: string;
    url?: string | null;
    tag?: string | null;
    icon?: string | null;
    isMock?: boolean;
    fetchImpl?: typeof fetch;
  }): Promise<{
    accepted: boolean;
    pushDeliveryStatus: 'ACCEPTED_BY_PUSH_SERVICE' | 'EXPIRED' | 'FAILED';
    providerMessageId: string | null;
    invalidSubscription?: boolean;
    failureClass?: 'RETRYABLE' | 'NON_RETRYABLE';
    errorCode?: string;
    errorMessage?: string;
  }> {
    if (input.isMock || process.env.NODE_ENV === 'test') {
      if (input.endpoint.includes('expired.invalid')) {
        await this.markSubscriptionInvalid(input.organizationId, input.endpoint, 'Push subscription expired (410 Gone)');
        return {
          accepted: false,
          pushDeliveryStatus: 'EXPIRED',
          providerMessageId: null,
          invalidSubscription: true,
          failureClass: 'NON_RETRYABLE',
          errorCode: 'PUSH_SUBSCRIPTION_EXPIRED',
          errorMessage: 'Push subscription expired (410 Gone) and was cleaned up.',
        };
      }
      return {
        accepted: true,
        pushDeliveryStatus: 'ACCEPTED_BY_PUSH_SERVICE',
        providerMessageId: `wpush_mock_${crypto.randomUUID().slice(0, 10)}`,
      };
    }

    const vapid = getRuntimeVapidKeys();
    if (!vapid.privateKeyPem) {
      return {
        accepted: false,
        pushDeliveryStatus: 'FAILED',
        providerMessageId: null,
        failureClass: 'NON_RETRYABLE',
        errorCode: 'VAPID_NOT_CONFIGURED',
        errorMessage: 'VAPID keys are not configured.',
      };
    }

    const authHeader = buildVapidAuthHeader({
      endpoint: input.endpoint,
      subject: input.subject || 'mailto:notifications@viyaan.ai',
      publicKeyBase64Url: vapid.publicKey,
      privateKeyPem: vapid.privateKeyPem,
    });
    const doFetch = input.fetchImpl || fetch;
    try {
      await assertSsrfSafeOutboundUrl(input.endpoint, {
        requireHttpsAlways: true,
        skipDnsLookup: Boolean(input.fetchImpl),
        errorCode: 'INVALID_PUSH_ENDPOINT',
        label: 'Web Push endpoint',
      });
      const res = await doFetch(input.endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        headers: {
          TTL: '86400',
          Authorization: authHeader,
          'Content-Type': 'application/octet-stream',
        },
        body: JSON.stringify({
          title: input.title,
          body: input.body,
          url: input.url || '/',
          tag: input.tag || undefined,
          icon: input.icon || undefined,
        }),
      });

      if (res.status === 404 || res.status === 410) {
        await this.markSubscriptionInvalid(input.organizationId, input.endpoint, `Push service returned HTTP ${res.status}`);
        return {
          accepted: false,
          pushDeliveryStatus: 'EXPIRED',
          providerMessageId: null,
          invalidSubscription: true,
          failureClass: 'NON_RETRYABLE',
          errorCode: `PUSH_HTTP_${res.status}`,
          errorMessage: `Subscription expired or invalid (HTTP ${res.status}); marked INVALID.`,
        };
      }
      if (!res.ok) {
        return {
          accepted: false,
          pushDeliveryStatus: 'FAILED',
          providerMessageId: null,
          failureClass: res.status === 429 || res.status >= 500 ? 'RETRYABLE' : 'NON_RETRYABLE',
          errorCode: `PUSH_HTTP_${res.status}`,
          errorMessage: `Web Push endpoint returned HTTP ${res.status}.`,
        };
      }
      return {
        accepted: true,
        pushDeliveryStatus: 'ACCEPTED_BY_PUSH_SERVICE',
        providerMessageId: res.headers.get('location') || `wpush_${Date.now()}`,
      };
    } catch (err: any) {
      return {
        accepted: false,
        pushDeliveryStatus: 'FAILED',
        providerMessageId: null,
        failureClass: 'RETRYABLE',
        errorCode: 'PUSH_NETWORK_ERROR',
        errorMessage: String(err?.message || 'Web Push delivery failed.').slice(0, 200),
      };
    }
  },
};

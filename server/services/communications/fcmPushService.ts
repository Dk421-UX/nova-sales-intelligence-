/**
 * Firebase Cloud Messaging (FCM HTTP v1 via Firebase Admin SDK)
 * Strictly isolated to Customer Relationship Space (/r/:token) push notifications.
 *
 * Security & Reliability Guarantees:
 * - Lazy singleton Firebase Admin initialization (`viyaan-customer-fcm`) with strict credential validation.
 * - Supports server-only credentials via FIREBASE_SERVICE_ACCOUNT_JSON, FIREBASE_SERVICE_ACCOUNT_BASE64,
 *   FIREBASE_SERVICE_ACCOUNT_PATH, discrete FIREBASE_PROJECT_ID / FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY,
 *   or FIREBASE_USE_ADC=true (never VITE_*, never logged, never returned in API responses).
 * - Stores SHA-256 `token_hash` for unique dedupe and safe lookup; prevents cross-customer hijacking (HTTP 409).
 * - Outbox messages store ONLY opaque `fcm:<tokenId>` references — raw FCM tokens are resolved at dispatch time.
 * - Full UTF-8 support for English, Tamil, Unicode, and emojis (code-point-safe truncation without corrupting surrogates).
 * - Distinguishes Firebase HTTP v1 acceptance (`ACCEPTED_BY_FIREBASE`) from actual OS display (`displayVerifiedByOs: false`).
 * - Preserves all existing VAPID Web Push subscriptions and staff notification pipelines untouched.
 */
import crypto from 'crypto';
import fs from 'fs';
import {
  applicationDefault,
  cert,
  deleteApp,
  getApps,
  initializeApp,
  type App as FirebaseAdminApp,
  type ServiceAccount,
} from 'firebase-admin/app';
import { getMessaging, type Message as FcmMessage, type Messaging } from 'firebase-admin/messaging';
import { config } from '../../config.ts';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from '../../repositories/types.ts';
import { TenantDomainError } from '../tenant/types.ts';
import {
  containsRawRelationshipSpaceToken,
  DEFAULT_PUBLIC_NOTIFICATION_BADGE,
  DEFAULT_PUBLIC_NOTIFICATION_ICON,
  parseRetryAfterSeconds,
  sanitizePublicNotificationIconUrl,
  sanitizePublicNotificationImageUrl,
} from './webPushService.ts';

export type FcmDevicePlatform = 'ANDROID_CHROME' | 'WINDOWS_CHROME' | 'EDGE' | 'IOS_PWA' | 'WEB';
export type FcmTokenStatus = 'ACTIVE' | 'INVALID' | 'REVOKED' | 'REPLACED';

export interface CustomerFcmTokenRecord {
  id: string;
  organizationId: string;
  customerId: string;
  relationshipSpaceId: string | null;
  token: string;
  tokenHash: string;
  deviceLabel: string | null;
  platform: FcmDevicePlatform;
  status: FcmTokenStatus;
  lastRegisteredAt: string;
  lastSeenAt: string;
  lastAcceptedAt: string | null;
  invalidatedAt: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicFcmDeviceMetadata {
  id: string;
  deviceLabel: string | null;
  platform: FcmDevicePlatform;
  status: FcmTokenStatus;
  lastRegisteredAt: string;
  lastSeenAt: string;
  lastAcceptedAt: string | null;
  updatedAt: string;
}

export interface FcmRuntimeStatus {
  configured: boolean;
  productionReady: boolean;
  projectId: string | null;
  credentialSource:
    | 'FIREBASE_SERVICE_ACCOUNT_JSON'
    | 'FIREBASE_SERVICE_ACCOUNT_BASE64'
    | 'FIREBASE_SERVICE_ACCOUNT_PATH'
    | 'FIREBASE_ENV_DISCRETE'
    | 'FIREBASE_ADC'
    | 'NONE';
  diagnosticMessage: string | null;
}

export interface FcmDispatchResult {
  accepted: boolean;
  pushDeliveryStatus: 'ACCEPTED_BY_FIREBASE' | 'EXPIRED' | 'FAILED';
  telemetryEvent: 'PUSH_PROVIDER_ACCEPTED' | 'PUSH_PROVIDER_REJECTED';
  providerMessageId: string | null;
  invalidToken: boolean;
  failureClass?: 'RETRYABLE' | 'NON_RETRYABLE';
  retryAfterSeconds?: number | null;
  errorCode?: string;
  errorMessage?: string;
}

const FCM_ADMIN_APP_NAME = 'viyaan-customer-fcm';
const MAX_FCM_DATA_UTF8_BYTES = 3600;
const MAX_FCM_TITLE_CODEPOINTS = 120;
const MAX_FCM_BODY_CODEPOINTS = 480;

const INVALID_FCM_TOKEN_ERROR_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/mismatched-credential',
  'messaging/sender-id-mismatch',
]);

const RETRYABLE_FCM_ERROR_CODES = new Set([
  'messaging/quota-exceeded',
  'messaging/too-many-requests',
  'messaging/message-rate-exceeded',
  'messaging/device-message-rate-exceeded',
  'messaging/topics-message-rate-exceeded',
  'messaging/server-unavailable',
  'messaging/internal-error',
  'messaging/unknown-error',
]);

let cachedAdminApp: { fingerprint: string; app: FirebaseAdminApp; messaging: Messaging } | null = null;

export function resetFcmAdminCacheForTests(): void {
  if (cachedAdminApp) {
    const appToDelete = cachedAdminApp.app;
    cachedAdminApp = null;
    void deleteApp(appToDelete).catch(() => {});
  }
}

/**
 * Truncates text by Unicode code points so UTF-16 surrogate pairs (emojis) and Tamil/Indic
 * characters are never split into corrupted half-surrogates.
 */
export function truncateUnicodeSafe(input: string, maxCodePoints: number): string {
  const cleaned = String(input || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const points = Array.from(cleaned);
  if (points.length <= maxCodePoints) return cleaned;
  return `${points.slice(0, Math.max(1, maxCodePoints - 1)).join('').trimEnd()}…`;
}

export function hashFcmToken(rawToken: string): string {
  return crypto.createHash('sha256').update(String(rawToken || '').trim()).digest('hex');
}

export function validateFcmTokenFormat(rawToken: string): string {
  const token = String(rawToken || '').trim();
  if (token.length < 60 || token.length > 4096 || /[\s\r\n\0]/.test(token)) {
    throw new TenantDomainError(
      400,
      'INVALID_FCM_TOKEN',
      'Invalid Firebase Cloud Messaging registration token format.'
    );
  }
  return token;
}

export function normalizeFcmPlatform(rawPlatform?: string | null, userAgent?: string | null): FcmDevicePlatform {
  const p = String(rawPlatform || '').trim().toUpperCase();
  if (p === 'ANDROID_CHROME' || p === 'WINDOWS_CHROME' || p === 'EDGE' || p === 'IOS_PWA' || p === 'WEB') {
    return p;
  }
  const ua = String(userAgent || '');
  if (/Edg\//i.test(ua)) return 'EDGE';
  if (/Android/i.test(ua) && /Chrome\//i.test(ua)) return 'ANDROID_CHROME';
  if (/Windows/i.test(ua) && /Chrome\//i.test(ua)) return 'WINDOWS_CHROME';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'IOS_PWA';
  return 'WEB';
}

export function sanitizeFcmErrorMessage(raw: string): string {
  const str = String(raw || 'FCM delivery error.')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/-----BEGIN[\s\S]*?END[^-]*-----/gi, '[REDACTED_KEY]')
    .replace(/[A-Za-z0-9_-]{80,}:[A-Za-z0-9_-]{40,}/g, '[REDACTED_TOKEN]')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  return str.slice(0, 240) || 'FCM delivery error.';
}

/**
 * Validates that a notification deep-link is a safe same-origin relative path (or canonical
 * PUBLIC_APP_URL path) to prevent open-redirect attacks.
 * By default blocks raw customer Relationship Space tokens (`/r/<token>`) from ever leaking
 * into external FCM payloads; callers must use signed `/api/public/push-open?t=...` paths instead.
 */
export function sanitizeSameOriginDeepLink(
  rawUrl?: string | null,
  opts?: { allowRawRelationshipToken?: boolean }
): string {
  const raw = String(rawUrl || '').trim();
  if (!raw || raw.startsWith('//') || /^(javascript|data|vbscript):/i.test(raw) || /[\r\n\0]/.test(raw)) {
    return '/';
  }
  const rejectIfRawToken = (pathCandidate: string): string => {
    if (!opts?.allowRawRelationshipToken && containsRawRelationshipSpaceToken(pathCandidate)) {
      return '/';
    }
    return pathCandidate;
  };
  if (raw.startsWith('/')) {
    return rejectIfRawToken(raw.slice(0, 600));
  }
  const canonicalOrigin = config.publicAppUrl ? config.publicAppUrl.replace(/\/+$/, '') : '';
  if (canonicalOrigin) {
    try {
      const parsed = new URL(raw);
      const allowed = new URL(canonicalOrigin);
      if (parsed.origin === allowed.origin) {
        return rejectIfRawToken(`${parsed.pathname}${parsed.search}${parsed.hash}`.slice(0, 600) || '/');
      }
    } catch {}
  }
  return '/';
}

interface ResolvedFcmAdminCredentials {
  credentialSource: FcmRuntimeStatus['credentialSource'];
  projectId: string | null;
  serviceAccount: ServiceAccount | null;
  useAdc: boolean;
  fingerprint: string;
  error?: string;
}

function parseServiceAccountObject(
  rawObj: any,
  source: FcmRuntimeStatus['credentialSource']
): ResolvedFcmAdminCredentials {
  const projectId = String(rawObj?.project_id || rawObj?.projectId || '').trim();
  const clientEmail = String(rawObj?.client_email || rawObj?.clientEmail || '').trim();
  const privateKeyRaw = String(rawObj?.private_key || rawObj?.privateKey || '').trim();
  const privateKey = privateKeyRaw.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n');

  if (!projectId || !clientEmail || !privateKey) {
    return {
      credentialSource: source,
      projectId: projectId || null,
      serviceAccount: null,
      useAdc: false,
      fingerprint: '',
      error: `${source} is missing required service-account fields (project_id, client_email, private_key).`,
    };
  }
  if (!clientEmail.includes('@') || !privateKey.includes('-----BEGIN')) {
    return {
      credentialSource: source,
      projectId,
      serviceAccount: null,
      useAdc: false,
      fingerprint: '',
      error: `${source} contains malformed client_email or PEM private_key.`,
    };
  }
  try {
    crypto.createPrivateKey({ key: privateKey, format: 'pem' });
  } catch {
    return {
      credentialSource: source,
      projectId,
      serviceAccount: null,
      useAdc: false,
      fingerprint: '',
      error: `${source} private_key could not be parsed as a valid PEM private key.`,
    };
  }

  const fingerprint = crypto
    .createHash('sha256')
    .update(`${source}:${projectId}:${clientEmail}:${privateKey.length}:${privateKey.slice(-32)}`)
    .digest('hex');

  return {
    credentialSource: source,
    projectId,
    serviceAccount: {
      projectId,
      clientEmail,
      privateKey,
    },
    useAdc: false,
    fingerprint,
  };
}

function resolveFcmAdminCredentials(): ResolvedFcmAdminCredentials {
  const rawJson = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      return parseServiceAccountObject(parsed, 'FIREBASE_SERVICE_ACCOUNT_JSON');
    } catch {
      return {
        credentialSource: 'FIREBASE_SERVICE_ACCOUNT_JSON',
        projectId: null,
        serviceAccount: null,
        useAdc: false,
        fingerprint: '',
        error: 'FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON.',
      };
    }
  }

  const rawB64 = (process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 || '').trim();
  if (rawB64) {
    try {
      const decoded = Buffer.from(rawB64, 'base64').toString('utf8');
      const parsed = JSON.parse(decoded);
      return parseServiceAccountObject(parsed, 'FIREBASE_SERVICE_ACCOUNT_BASE64');
    } catch {
      return {
        credentialSource: 'FIREBASE_SERVICE_ACCOUNT_BASE64',
        projectId: null,
        serviceAccount: null,
        useAdc: false,
        fingerprint: '',
        error: 'FIREBASE_SERVICE_ACCOUNT_BASE64 could not be decoded into valid service-account JSON.',
      };
    }
  }

  const saPath = (process.env.FIREBASE_SERVICE_ACCOUNT_PATH || '').trim();
  if (saPath) {
    try {
      const content = fs.readFileSync(saPath, 'utf8');
      const parsed = JSON.parse(content);
      return parseServiceAccountObject(parsed, 'FIREBASE_SERVICE_ACCOUNT_PATH');
    } catch {
      return {
        credentialSource: 'FIREBASE_SERVICE_ACCOUNT_PATH',
        projectId: null,
        serviceAccount: null,
        useAdc: false,
        fingerprint: '',
        error: 'FIREBASE_SERVICE_ACCOUNT_PATH could not be read or parsed as service-account JSON.',
      };
    }
  }

  const discreteProject = (process.env.FIREBASE_PROJECT_ID || '').trim();
  const discreteEmail = (process.env.FIREBASE_CLIENT_EMAIL || '').trim();
  const discreteKey = (process.env.FIREBASE_PRIVATE_KEY || '').trim();
  if (discreteProject || discreteEmail || discreteKey) {
    return parseServiceAccountObject(
      {
        project_id: discreteProject,
        client_email: discreteEmail,
        private_key: discreteKey,
      },
      'FIREBASE_ENV_DISCRETE'
    );
  }

  if (process.env.FIREBASE_USE_ADC === 'true') {
    const projectId = (process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || '').trim() || null;
    return {
      credentialSource: 'FIREBASE_ADC',
      projectId,
      serviceAccount: null,
      useAdc: true,
      fingerprint: `adc:${projectId || 'default'}`,
    };
  }

  return {
    credentialSource: 'NONE',
    projectId: null,
    serviceAccount: null,
    useAdc: false,
    fingerprint: '',
  };
}

/**
 * Returns secret-free Firebase Admin SDK readiness for startup validation, health diagnostics,
 * and Relationship Space bootstrap (never exposes private keys or service-account JSON).
 */
export function getFcmRuntimeStatus(): FcmRuntimeStatus {
  const resolved = resolveFcmAdminCredentials();
  if (resolved.credentialSource === 'NONE') {
    return {
      configured: false,
      productionReady: false,
      projectId: null,
      credentialSource: 'NONE',
      diagnosticMessage:
        'Firebase Admin credentials are not configured (set FIREBASE_SERVICE_ACCOUNT_JSON, FIREBASE_SERVICE_ACCOUNT_BASE64, FIREBASE_SERVICE_ACCOUNT_PATH, or FIREBASE_PROJECT_ID/FIREBASE_CLIENT_EMAIL/FIREBASE_PRIVATE_KEY).',
    };
  }
  if (resolved.error) {
    return {
      configured: true,
      productionReady: false,
      projectId: resolved.projectId,
      credentialSource: resolved.credentialSource,
      diagnosticMessage: resolved.error,
    };
  }
  return {
    configured: true,
    productionReady: true,
    projectId: resolved.projectId,
    credentialSource: resolved.credentialSource,
    diagnosticMessage: null,
  };
}

function getFirebaseMessagingInstance(): Messaging {
  const resolved = resolveFcmAdminCredentials();
  if (resolved.credentialSource === 'NONE' || resolved.error) {
    throw new TenantDomainError(
      503,
      'FCM_NOT_CONFIGURED',
      resolved.error || 'Firebase Admin SDK credentials are not configured on the server.'
    );
  }

  if (cachedAdminApp && cachedAdminApp.fingerprint === resolved.fingerprint) {
    return cachedAdminApp.messaging;
  }

  // Safely clean up any prior named app if credentials rotated
  const existingApp = getApps().find(a => a.name === FCM_ADMIN_APP_NAME);
  if (existingApp) {
    void deleteApp(existingApp).catch(() => {});
  }

  const app = initializeApp(
    resolved.useAdc
      ? {
          credential: applicationDefault(),
          ...(resolved.projectId ? { projectId: resolved.projectId } : {}),
        }
      : {
          credential: cert(resolved.serviceAccount!),
          projectId: resolved.projectId || undefined,
        },
    FCM_ADMIN_APP_NAME
  );
  const messaging = getMessaging(app);
  cachedAdminApp = { fingerprint: resolved.fingerprint, app, messaging };
  return messaging;
}

/**
 * Builds a standards-compliant, UTF-8 / Tamil / Emoji safe FCM HTTP v1 WebPush message.
 * Uses `data` + `webpush.headers` (Urgency: high, TTL: 86400) + `webpush.fcmOptions.link`
 * so our single authoritative `/sw.js` renders notifications cleanly once with zero duplicate
 * foreground/background banners, safe same-origin click URLs, and HMAC telemetry support.
 */
export function buildFcmWebPushMessage(input: {
  token: string;
  title: string;
  body: string;
  companyName?: string | null;
  url?: string | null;
  icon?: string | null;
  badge?: string | null;
  image?: string | null;
  actionTitle?: string | null;
  tag?: string | null;
  category?: string | null;
  notificationId?: string | null;
  requireInteraction?: boolean;
  timestamp?: number | null;
  telemetryToken?: string | null;
}): FcmMessage {
  const safePath = sanitizeSameOriginDeepLink(input.url);
  const safeIconRaw = sanitizePublicNotificationIconUrl(input.icon || DEFAULT_PUBLIC_NOTIFICATION_ICON);
  const safeBadge = sanitizePublicNotificationIconUrl(input.badge || DEFAULT_PUBLIC_NOTIFICATION_BADGE);
  const safeImageRaw = sanitizePublicNotificationImageUrl(input.image);
  const canonicalHttpsOrigin =
    config.publicAppUrl && /^https:\/\//i.test(config.publicAppUrl) && !/localhost|127\.0\.0\.1/i.test(config.publicAppUrl)
      ? config.publicAppUrl.replace(/\/+$/, '')
      : null;
  // Resolve relative public brand/media paths against canonical HTTPS origin so Android Chrome can fetch reliably
  const safeIcon =
    safeIconRaw.startsWith('/') && canonicalHttpsOrigin && safeIconRaw.startsWith('/api/public/brand-assets/')
      ? `${canonicalHttpsOrigin}${safeIconRaw}`
      : safeIconRaw;
  const safeImage =
    safeImageRaw && safeImageRaw.startsWith('/') && canonicalHttpsOrigin
      ? `${canonicalHttpsOrigin}${safeImageRaw}`
      : safeImageRaw;
  const safeActionTitle =
    typeof input.actionTitle === 'string' && input.actionTitle.trim()
      ? input.actionTitle.trim().slice(0, 40)
      : 'Open Space';
  const safeCompanyName =
    typeof input.companyName === 'string' && input.companyName.trim()
      ? input.companyName.trim().slice(0, 80)
      : '';
  const fallbackTitle = safeCompanyName ? `${safeCompanyName} Update` : 'VIYAAN AI Notification';
  const safeTitle = truncateUnicodeSafe(input.title || fallbackTitle, MAX_FCM_TITLE_CODEPOINTS) || fallbackTitle;
  let safeBody = truncateUnicodeSafe(input.body || 'You have a new update in your personal space.', MAX_FCM_BODY_CODEPOINTS) || 'You have a new update in your personal space.';
  const ts =
    typeof input.timestamp === 'number' && Number.isFinite(input.timestamp) && input.timestamp > 0
      ? Math.floor(input.timestamp)
      : Date.now();
  const safeTag = input.tag ? String(input.tag).trim().slice(0, 120) : '';
  const safeCategory = input.category ? String(input.category).trim().slice(0, 80) : 'CUSTOMER_UPDATE';
  const safeNotifId = input.notificationId ? String(input.notificationId).trim().slice(0, 120) : '';

  const buildData = (bodyText: string): Record<string, string> => {
    const out: Record<string, string> = {
      viyaanProvider: 'FCM',
      title: safeTitle,
      body: bodyText,
      url: safePath,
      icon: safeIcon,
      badge: safeBadge,
      actionTitle: safeActionTitle,
      category: safeCategory,
      timestamp: String(ts),
      requireInteraction: input.requireInteraction ? 'true' : 'false',
    };
    if (safeCompanyName) out.companyName = safeCompanyName;
    if (safeImage) out.image = safeImage;
    if (safeTag) out.tag = safeTag;
    if (safeNotifId) out.notificationId = safeNotifId;
    if (input.telemetryToken) out.telemetryToken = String(input.telemetryToken).trim();
    return out;
  };

  let data = buildData(safeBody);
  // Enforce safe UTF-8 byte ceiling well below FCM's 4096-byte payload limit
  while (Buffer.byteLength(JSON.stringify(data), 'utf8') > MAX_FCM_DATA_UTF8_BYTES && Array.from(safeBody).length > 32) {
    const pts = Array.from(safeBody);
    safeBody = `${pts.slice(0, Math.floor(pts.length * 0.75)).join('').trimEnd()}…`;
    data = buildData(safeBody);
  }

  const fcmLink = canonicalHttpsOrigin ? `${canonicalHttpsOrigin}${safePath}` : safePath;

  return {
    token: input.token,
    data,
    webpush: {
      headers: {
        Urgency: 'high',
        TTL: '86400',
      },
      fcmOptions: {
        link: fcmLink,
      },
    },
  };
}

export function classifyFcmSendError(err: any): {
  failureClass: 'RETRYABLE' | 'NON_RETRYABLE';
  invalidToken: boolean;
  retryAfterSeconds: number | null;
  errorCode: string;
  errorMessage: string;
} {
  const rawCode = String(err?.code || err?.errorInfo?.code || '').trim().toLowerCase();
  const rawMsg = String(err?.message || err?.errorInfo?.message || 'Firebase Cloud Messaging delivery failed.');
  const safeMsg = sanitizeFcmErrorMessage(rawMsg);
  const statusCode = Number(err?.statusCode || err?.status || err?.response?.status || 0);
  const rawRetryAfter =
    err?.retryAfter ||
    err?.headers?.['retry-after'] ||
    (typeof err?.response?.headers?.get === 'function' ? err.response.headers.get('retry-after') : null);
  const retryAfterSeconds = parseRetryAfterSeconds(rawRetryAfter ? String(rawRetryAfter) : null);

  if (INVALID_FCM_TOKEN_ERROR_CODES.has(rawCode) || /not registered|unregistered|requested entity was not found/i.test(rawMsg)) {
    return {
      failureClass: 'NON_RETRYABLE',
      invalidToken: true,
      retryAfterSeconds: null,
      errorCode: rawCode ? `FCM_${rawCode.replace(/^messaging\//, '').toUpperCase().replace(/[^A-Z0-9_]/g, '_')}` : 'FCM_TOKEN_UNREGISTERED',
      errorMessage: safeMsg,
    };
  }

  if (
    RETRYABLE_FCM_ERROR_CODES.has(rawCode) ||
    statusCode === 429 ||
    statusCode >= 500 ||
    err?.name === 'TimeoutError' ||
    err?.name === 'AbortError' ||
    /timeout|timed out|ECONNRESET|ETIMEDOUT|ENOTFOUND|rate.?limit|quota|unavailable/i.test(rawMsg)
  ) {
    return {
      failureClass: 'RETRYABLE',
      invalidToken: false,
      retryAfterSeconds,
      errorCode: rawCode
        ? `FCM_${rawCode.replace(/^messaging\//, '').toUpperCase().replace(/[^A-Z0-9_]/g, '_')}`
        : statusCode === 429
          ? 'FCM_HTTP_429'
          : /timeout|timed out|aborted/i.test(rawMsg)
            ? 'FCM_NETWORK_TIMEOUT'
            : 'FCM_TRANSIENT_ERROR',
      errorMessage: safeMsg,
    };
  }

  return {
    failureClass: 'NON_RETRYABLE',
    invalidToken: false,
    retryAfterSeconds: null,
    errorCode: rawCode
      ? `FCM_${rawCode.replace(/^messaging\//, '').toUpperCase().replace(/[^A-Z0-9_]/g, '_')}`
      : 'FCM_DELIVERY_REJECTED',
    errorMessage: safeMsg,
  };
}

function mapFcmRow(r: any): CustomerFcmTokenRecord {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    customerId: String(r.customer_id),
    relationshipSpaceId: r.relationship_space_id ? String(r.relationship_space_id) : null,
    token: String(r.token),
    tokenHash: String(r.token_hash),
    deviceLabel: r.device_label ? String(r.device_label) : null,
    platform: normalizeFcmPlatform(r.platform),
    status: String(r.status || 'ACTIVE').toUpperCase() as FcmTokenStatus,
    lastRegisteredAt: String(r.last_registered_at || r.created_at),
    lastSeenAt: String(r.last_seen_at || r.updated_at || r.created_at),
    lastAcceptedAt: r.last_accepted_at ? String(r.last_accepted_at) : null,
    invalidatedAt: r.invalidated_at ? String(r.invalidated_at) : null,
    lastErrorCode: r.last_error_code ? String(r.last_error_code) : null,
    lastErrorMessage: r.last_error_message ? String(r.last_error_message) : null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function toPublicFcmDevice(rec: CustomerFcmTokenRecord): PublicFcmDeviceMetadata {
  return {
    id: rec.id,
    deviceLabel: rec.deviceLabel,
    platform: rec.platform,
    status: rec.status,
    lastRegisteredAt: rec.lastRegisteredAt,
    lastSeenAt: rec.lastSeenAt,
    lastAcceptedAt: rec.lastAcceptedAt,
    updatedAt: rec.updatedAt,
  };
}

export const fcmPushService = {
  /**
   * Registers or refreshes a customer Relationship Space FCM token with strict tenant + customer
   * ownership enforcement (HTTP 409 on cross-customer active token hijack) and optional atomic
   * rotation of `previousToken`. Returns secret-free metadata only.
   */
  async registerCustomerToken(
    ctx: ScopeContext,
    input: {
      customerId: string;
      relationshipSpaceId?: string | null;
      token: string;
      deviceLabel?: string | null;
      platform?: string | null;
      userAgent?: string | null;
      previousToken?: string | null;
    }
  ): Promise<{ device: PublicFcmDeviceMetadata; replacedPrevious: boolean }> {
    assertStaffContext(ctx);
    const validatedToken = validateFcmTokenFormat(input.token);
    const tokenHash = hashFcmToken(validatedToken);
    const prevClean =
      typeof input.previousToken === 'string' && input.previousToken.trim() && input.previousToken.trim() !== validatedToken
        ? input.previousToken.trim()
        : null;
    const prevHash = prevClean ? hashFcmToken(prevClean) : null;
    const platform = normalizeFcmPlatform(input.platform, input.userAgent);
    const deviceLabel = input.deviceLabel ? String(input.deviceLabel).trim().slice(0, 120) : null;
    const id = `fcmtok_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const ownerRes = await db.query<{ customer_id: string; status: string }>(
          `SELECT customer_id, status FROM customer_fcm_tokens
           WHERE organization_id = $1::uuid AND token_hash = $2 LIMIT 1`,
          [ctx.organizationId, tokenHash]
        );
        const owner = ownerRes.rows[0];
        if (owner && String(owner.customer_id) !== String(input.customerId) && String(owner.status).toUpperCase() === 'ACTIVE') {
          throw new TenantDomainError(
            409,
            'FCM_TOKEN_OWNED_BY_OTHER_CUSTOMER',
            'This browser push registration is already bound to another customer account.'
          );
        }

        const res = await db.query<any>(
          `INSERT INTO customer_fcm_tokens (
             id, organization_id, customer_id, relationship_space_id, token, token_hash,
             device_label, platform, status, last_registered_at, last_seen_at,
             invalidated_at, last_error_code, last_error_message, created_at, updated_at
           ) VALUES (
             $1, $2::uuid, $3, $4, $5, $6,
             $7, $8, 'ACTIVE', $9::timestamptz, $9::timestamptz,
             NULL, NULL, NULL, $9::timestamptz, $9::timestamptz
           )
           ON CONFLICT (organization_id, token_hash) DO UPDATE SET
             customer_id = EXCLUDED.customer_id,
             relationship_space_id = COALESCE(EXCLUDED.relationship_space_id, customer_fcm_tokens.relationship_space_id),
             token = EXCLUDED.token,
             device_label = COALESCE(EXCLUDED.device_label, customer_fcm_tokens.device_label),
             platform = EXCLUDED.platform,
             status = 'ACTIVE',
             last_registered_at = EXCLUDED.last_registered_at,
             last_seen_at = EXCLUDED.last_seen_at,
             invalidated_at = NULL,
             last_error_code = NULL,
             last_error_message = NULL,
             updated_at = EXCLUDED.updated_at
           RETURNING *`,
          [
            id,
            ctx.organizationId,
            input.customerId,
            input.relationshipSpaceId ?? null,
            validatedToken,
            tokenHash,
            deviceLabel,
            platform,
            now,
          ]
        );

        let replacedPrevious = false;
        if (prevHash && prevHash !== tokenHash) {
          const rep = await db.query(
            `UPDATE customer_fcm_tokens
             SET status = 'REPLACED', invalidated_at = $4::timestamptz, updated_at = $4::timestamptz
             WHERE organization_id = $1::uuid AND customer_id = $2 AND token_hash = $3 AND status = 'ACTIVE'`,
            [ctx.organizationId, input.customerId, prevHash, now]
          );
          replacedPrevious = (rep.rowCount || 0) > 0;
        }

        return { device: toPublicFcmDevice(mapFcmRow(res.rows[0])), replacedPrevious };
      });
    }

    const db = getDb();
    const owner = db
      .prepare(`SELECT customer_id, status FROM customer_fcm_tokens WHERE organization_id = ? AND token_hash = ? LIMIT 1`)
      .get(ctx.organizationId, tokenHash) as { customer_id: string; status: string } | undefined;
    if (owner && owner.customer_id !== input.customerId && String(owner.status).toUpperCase() === 'ACTIVE') {
      throw new TenantDomainError(
        409,
        'FCM_TOKEN_OWNED_BY_OTHER_CUSTOMER',
        'This browser push registration is already bound to another customer account.'
      );
    }

    const result = db.transaction(() => {
      db.prepare(
        `INSERT INTO customer_fcm_tokens (
           id, organization_id, customer_id, relationship_space_id, token, token_hash,
           device_label, platform, status, last_registered_at, last_seen_at,
           invalidated_at, last_error_code, last_error_message, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, NULL, NULL, NULL, ?, ?)
         ON CONFLICT(organization_id, token_hash) DO UPDATE SET
           customer_id = excluded.customer_id,
           relationship_space_id = COALESCE(excluded.relationship_space_id, customer_fcm_tokens.relationship_space_id),
           token = excluded.token,
           device_label = COALESCE(excluded.device_label, customer_fcm_tokens.device_label),
           platform = excluded.platform,
           status = 'ACTIVE',
           last_registered_at = excluded.last_registered_at,
           last_seen_at = excluded.last_seen_at,
           invalidated_at = NULL,
           last_error_code = NULL,
           last_error_message = NULL,
           updated_at = excluded.updated_at`
      ).run(
        id,
        ctx.organizationId,
        input.customerId,
        input.relationshipSpaceId ?? null,
        validatedToken,
        tokenHash,
        deviceLabel,
        platform,
        now,
        now,
        now,
        now
      );

      let replacedPrevious = false;
      if (prevHash && prevHash !== tokenHash) {
        const rep = db
          .prepare(
            `UPDATE customer_fcm_tokens
             SET status = 'REPLACED', invalidated_at = ?, updated_at = ?
             WHERE organization_id = ? AND customer_id = ? AND token_hash = ? AND status = 'ACTIVE'`
          )
          .run(now, now, ctx.organizationId, input.customerId, prevHash);
        replacedPrevious = rep.changes > 0;
      }

      const row = db
        .prepare(`SELECT * FROM customer_fcm_tokens WHERE organization_id = ? AND token_hash = ? LIMIT 1`)
        .get(ctx.organizationId, tokenHash);
      return { device: toPublicFcmDevice(mapFcmRow(row)), replacedPrevious };
    })();

    return result;
  },

  /**
   * Authoritatively verifies whether the browser's current FCM token is ACTIVE in the backend
   * for this exact `(organizationId, customerId)`. Updates `last_seen_at` when active.
   */
  async verifyCustomerTokenStatus(
    ctx: ScopeContext,
    input: { customerId: string; token: string }
  ): Promise<{
    registered: boolean;
    status: FcmTokenStatus | 'NOT_FOUND';
    device: PublicFcmDeviceMetadata | null;
  }> {
    assertStaffContext(ctx);
    const validatedToken = validateFcmTokenFormat(input.token);
    const tokenHash = hashFcmToken(validatedToken);
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM customer_fcm_tokens
           WHERE organization_id = $1::uuid AND customer_id = $2 AND token_hash = $3 LIMIT 1`,
          [ctx.organizationId, input.customerId, tokenHash]
        );
        const row = res.rows[0];
        if (!row) return { registered: false, status: 'NOT_FOUND', device: null };
        const rec = mapFcmRow(row);
        if (rec.status === 'ACTIVE') {
          await db.query(
            `UPDATE customer_fcm_tokens SET last_seen_at = $3::timestamptz WHERE organization_id = $1::uuid AND id = $2`,
            [ctx.organizationId, rec.id, now]
          );
          rec.lastSeenAt = now;
          return { registered: true, status: 'ACTIVE', device: toPublicFcmDevice(rec) };
        }
        return { registered: false, status: rec.status, device: toPublicFcmDevice(rec) };
      });
    }

    const db = getDb();
    const row = db
      .prepare(
        `SELECT * FROM customer_fcm_tokens
         WHERE organization_id = ? AND customer_id = ? AND token_hash = ? LIMIT 1`
      )
      .get(ctx.organizationId, input.customerId, tokenHash);
    if (!row) return { registered: false, status: 'NOT_FOUND', device: null };
    const rec = mapFcmRow(row);
    if (rec.status === 'ACTIVE') {
      db.prepare(`UPDATE customer_fcm_tokens SET last_seen_at = ? WHERE organization_id = ? AND id = ?`).run(
        now,
        ctx.organizationId,
        rec.id
      );
      rec.lastSeenAt = now;
      return { registered: true, status: 'ACTIVE', device: toPublicFcmDevice(rec) };
    }
    return { registered: false, status: rec.status, device: toPublicFcmDevice(rec) };
  },

  async revokeCustomerToken(
    ctx: ScopeContext,
    input: { customerId: string; token?: string | null }
  ): Promise<number> {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const tokenHash =
      typeof input.token === 'string' && input.token.trim().length >= 60 ? hashFcmToken(input.token.trim()) : null;

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = tokenHash
          ? await db.query(
              `UPDATE customer_fcm_tokens
               SET status = 'REVOKED', invalidated_at = $4::timestamptz, updated_at = $4::timestamptz
               WHERE organization_id = $1::uuid AND customer_id = $2 AND token_hash = $3 AND status = 'ACTIVE'`,
              [ctx.organizationId, input.customerId, tokenHash, now]
            )
          : await db.query(
              `UPDATE customer_fcm_tokens
               SET status = 'REVOKED', invalidated_at = $3::timestamptz, updated_at = $3::timestamptz
               WHERE organization_id = $1::uuid AND customer_id = $2 AND status = 'ACTIVE'`,
              [ctx.organizationId, input.customerId, now]
            );
        return res.rowCount || 0;
      });
    }

    const db = getDb();
    const info = tokenHash
      ? db
          .prepare(
            `UPDATE customer_fcm_tokens
             SET status = 'REVOKED', invalidated_at = ?, updated_at = ?
             WHERE organization_id = ? AND customer_id = ? AND token_hash = ? AND status = 'ACTIVE'`
          )
          .run(now, now, ctx.organizationId, input.customerId, tokenHash)
      : db
          .prepare(
            `UPDATE customer_fcm_tokens
             SET status = 'REVOKED', invalidated_at = ?, updated_at = ?
             WHERE organization_id = ? AND customer_id = ? AND status = 'ACTIVE'`
          )
          .run(now, now, ctx.organizationId, input.customerId);
    return info.changes;
  },

  async listActiveCustomerTokens(ctx: ScopeContext, customerId: string): Promise<CustomerFcmTokenRecord[]> {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        try {
          await db.query(`SAVEPOINT sp_list_fcm_tokens`);
          const res = await db.query<any>(
            `SELECT * FROM customer_fcm_tokens
             WHERE organization_id = $1::uuid AND customer_id = $2 AND status = 'ACTIVE'
             ORDER BY updated_at DESC LIMIT 10`,
            [ctx.organizationId, customerId]
          );
          await db.query(`RELEASE SAVEPOINT sp_list_fcm_tokens`);
          return res.rows.map(mapFcmRow);
        } catch {
          try { await db.query(`ROLLBACK TO SAVEPOINT sp_list_fcm_tokens`); } catch {}
          return [];
        }
      });
    }
    try {
      const rows = getDb()
        .prepare(
          `SELECT * FROM customer_fcm_tokens
           WHERE organization_id = ? AND customer_id = ? AND status = 'ACTIVE'
           ORDER BY updated_at DESC LIMIT 10`
        )
        .all(ctx.organizationId, customerId) as any[];
      return rows.map(mapFcmRow);
    } catch {
      return [];
    }
  },

  async listPublicCustomerDevices(ctx: ScopeContext, customerId: string): Promise<PublicFcmDeviceMetadata[]> {
    const tokens = await this.listActiveCustomerTokens(ctx, customerId);
    return tokens.map(toPublicFcmDevice);
  },

  /**
   * Resolves a single active customer FCM token at worker dispatch time strictly scoped to
   * `(organizationId, tokenId, customerId?)` under PostgreSQL RLS system tenant context.
   */
  async findActiveCustomerTokenById(
    organizationId: string,
    tokenId: string,
    customerId?: string | null
  ): Promise<CustomerFcmTokenRecord | null> {
    if (isPostgresEnabled()) {
      return withPostgresTransaction({ tenantContext: { organizationId, source: 'system' }, readOnly: true }, async db => {
        const params: unknown[] = [organizationId, tokenId];
        let sql = `SELECT * FROM customer_fcm_tokens WHERE organization_id = $1::uuid AND id = $2 AND status = 'ACTIVE'`;
        if (customerId) {
          params.push(customerId);
          sql += ` AND customer_id = $3`;
        }
        sql += ` LIMIT 1`;
        const res = await db.query<any>(sql, params);
        return res.rows[0] ? mapFcmRow(res.rows[0]) : null;
      });
    }
    const db = getDb();
    const row = customerId
      ? db
          .prepare(
            `SELECT * FROM customer_fcm_tokens
             WHERE organization_id = ? AND id = ? AND customer_id = ? AND status = 'ACTIVE' LIMIT 1`
          )
          .get(organizationId, tokenId, customerId)
      : db
          .prepare(
            `SELECT * FROM customer_fcm_tokens
             WHERE organization_id = ? AND id = ? AND status = 'ACTIVE' LIMIT 1`
          )
          .get(organizationId, tokenId);
    return row ? mapFcmRow(row) : null;
  },

  async markTokenAccepted(organizationId: string, tokenId: string): Promise<void> {
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      try {
        await withPostgresTransaction({ tenantContext: { organizationId, source: 'system' } }, async db => {
          await db.query(
            `UPDATE customer_fcm_tokens
             SET last_accepted_at = $3::timestamptz, last_error_code = NULL, last_error_message = NULL, updated_at = $3::timestamptz
             WHERE organization_id = $1::uuid AND id = $2 AND status = 'ACTIVE'`,
            [organizationId, tokenId, now]
          );
        });
      } catch {}
      return;
    }
    try {
      getDb()
        .prepare(
          `UPDATE customer_fcm_tokens
           SET last_accepted_at = ?, last_error_code = NULL, last_error_message = NULL, updated_at = ?
           WHERE organization_id = ? AND id = ? AND status = 'ACTIVE'`
        )
        .run(now, now, organizationId, tokenId);
    } catch {}
  },

  async markTokenInvalid(
    organizationId: string,
    tokenId: string,
    errorCode: string,
    errorMessage: string
  ): Promise<void> {
    const now = new Date().toISOString();
    const safeMsg = sanitizeFcmErrorMessage(errorMessage);
    if (isPostgresEnabled()) {
      try {
        await withPostgresTransaction({ tenantContext: { organizationId, source: 'system' } }, async db => {
          await db.query(
            `UPDATE customer_fcm_tokens
             SET status = 'INVALID', invalidated_at = $3::timestamptz, last_error_code = $4, last_error_message = $5, updated_at = $3::timestamptz
             WHERE organization_id = $1::uuid AND id = $2`,
            [organizationId, tokenId, now, errorCode.slice(0, 80), safeMsg]
          );
        });
      } catch {}
      return;
    }
    try {
      getDb()
        .prepare(
          `UPDATE customer_fcm_tokens
           SET status = 'INVALID', invalidated_at = ?, last_error_code = ?, last_error_message = ?, updated_at = ?
           WHERE organization_id = ? AND id = ?`
        )
        .run(now, errorCode.slice(0, 80), safeMsg, now, organizationId, tokenId);
    } catch {}
  },

  async recordTokenDeliveryError(
    organizationId: string,
    tokenId: string,
    errorCode: string,
    errorMessage: string
  ): Promise<void> {
    const now = new Date().toISOString();
    const safeMsg = sanitizeFcmErrorMessage(errorMessage);
    if (isPostgresEnabled()) {
      try {
        await withPostgresTransaction({ tenantContext: { organizationId, source: 'system' } }, async db => {
          await db.query(
            `UPDATE customer_fcm_tokens
             SET last_error_code = $3, last_error_message = $4, updated_at = $5::timestamptz
             WHERE organization_id = $1::uuid AND id = $2 AND status = 'ACTIVE'`,
            [organizationId, tokenId, errorCode.slice(0, 80), safeMsg, now]
          );
        });
      } catch {}
      return;
    }
    try {
      getDb()
        .prepare(
          `UPDATE customer_fcm_tokens
           SET last_error_code = ?, last_error_message = ?, updated_at = ?
           WHERE organization_id = ? AND id = ? AND status = 'ACTIVE'`
        )
        .run(errorCode.slice(0, 80), safeMsg, now, organizationId, tokenId);
    } catch {}
  },

  /**
   * Dispatches a single customer push notification through Firebase Cloud Messaging HTTP v1.
   * Resolves the raw FCM registration token strictly at dispatch time from `customer_fcm_tokens`.
   * Accepts an injectable `messagingSendImpl` for deterministic offline automated testing.
   */
  async dispatchFcmPush(input: {
    organizationId: string;
    fcmTokenId: string;
    customerId?: string | null;
    title: string;
    body: string;
    companyName?: string | null;
    url?: string | null;
    icon?: string | null;
    badge?: string | null;
    image?: string | null;
    actionTitle?: string | null;
    tag?: string | null;
    category?: string | null;
    notificationId?: string | null;
    requireInteraction?: boolean;
    timestamp?: number | null;
    telemetryToken?: string | null;
    isMock?: boolean;
    messagingSendImpl?: (message: FcmMessage) => Promise<string>;
  }): Promise<FcmDispatchResult> {
    const tokenRec = await this.findActiveCustomerTokenById(
      input.organizationId,
      input.fcmTokenId,
      input.customerId ?? null
    );
    if (!tokenRec) {
      return {
        accepted: false,
        pushDeliveryStatus: 'EXPIRED',
        telemetryEvent: 'PUSH_PROVIDER_REJECTED',
        providerMessageId: null,
        invalidToken: true,
        failureClass: 'NON_RETRYABLE',
        errorCode: 'FCM_TOKEN_INACTIVE_OR_MISSING',
        errorMessage: 'Customer FCM registration token is no longer active.',
      };
    }

    const message = buildFcmWebPushMessage({
      token: tokenRec.token,
      title: input.title,
      body: input.body,
      companyName: input.companyName,
      url: input.url,
      icon: input.icon,
      badge: input.badge,
      image: input.image,
      actionTitle: input.actionTitle,
      tag: input.tag,
      category: input.category,
      notificationId: input.notificationId,
      requireInteraction: input.requireInteraction,
      timestamp: input.timestamp,
      telemetryToken: input.telemetryToken,
    });

    if (input.isMock && !input.messagingSendImpl) {
      await this.markTokenAccepted(input.organizationId, tokenRec.id);
      return {
        accepted: true,
        pushDeliveryStatus: 'ACCEPTED_BY_FIREBASE',
        telemetryEvent: 'PUSH_PROVIDER_ACCEPTED',
        providerMessageId: `projects/mock/messages/fcm_mock_${crypto.randomUUID().slice(0, 10)}`,
        invalidToken: false,
      };
    }

    try {
      const sendFn = input.messagingSendImpl
        ? input.messagingSendImpl
        : (msg: FcmMessage) => getFirebaseMessagingInstance().send(msg);
      const messageName = await sendFn(message);
      await this.markTokenAccepted(input.organizationId, tokenRec.id);
      return {
        accepted: true,
        pushDeliveryStatus: 'ACCEPTED_BY_FIREBASE',
        telemetryEvent: 'PUSH_PROVIDER_ACCEPTED',
        providerMessageId: String(messageName || `fcm_${Date.now()}`),
        invalidToken: false,
      };
    } catch (err: any) {
      const classified = classifyFcmSendError(err);
      if (classified.invalidToken) {
        await this.markTokenInvalid(input.organizationId, tokenRec.id, classified.errorCode, classified.errorMessage);
      } else {
        await this.recordTokenDeliveryError(input.organizationId, tokenRec.id, classified.errorCode, classified.errorMessage);
      }
      return {
        accepted: false,
        pushDeliveryStatus: classified.invalidToken ? 'EXPIRED' : 'FAILED',
        telemetryEvent: 'PUSH_PROVIDER_REJECTED',
        providerMessageId: null,
        invalidToken: classified.invalidToken,
        failureClass: classified.failureClass,
        retryAfterSeconds: classified.retryAfterSeconds,
        errorCode: classified.errorCode,
        errorMessage: classified.errorMessage,
      };
    }
  },
};

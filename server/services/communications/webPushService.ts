/**
 * Standards-Based Web Push (RFC 8291 aes128gcm Payload Encryption + RFC 8292 VAPID ES256)
 * Uses native Node.js crypto (ECDH prime256v1, HKDF-SHA256, AES-128-GCM, ECDSA ES256).
 *
 * Security & Reliability Guarantees:
 * - ALWAYS encrypts push payloads with RFC 8291 `Content-Encoding: aes128gcm` (NEVER sends plaintext).
 * - Persistent VAPID keys required in production (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY_PEM`, `VAPID_SUBJECT`).
 * - Strict tenant & user/customer subscription ownership checks (blocks endpoint hijacking with HTTP 409).
 * - Proper PostgreSQL RLS context on expired (404/410) subscription cleanup.
 * - Supports both Customer Relationship Space subscriptions and Staff CRM multi-device subscriptions.
 */
import crypto from 'crypto';
import { config } from '../../config.ts';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from '../../repositories/types.ts';
import { isValidUuid, TenantDomainError } from '../tenant/types.ts';
import { assertSsrfSafeOutboundUrl, validateOutboundUrlSyntax } from '../../utils/ssrfGuard.ts';
import {
  extractSafeCustomerSection,
  validateNotificationDestination,
} from './notificationDestinationPolicy.ts';

export type WebPushUrgency = 'very-low' | 'low' | 'normal' | 'high';

export type PushTelemetryEventType =
  | 'PUSH_PROVIDER_ACCEPTED'
  | 'PUSH_PROVIDER_REJECTED'
  | 'SERVICE_WORKER_RECEIVED'
  | 'NOTIFICATION_DISPLAY_REQUEST_SUCCEEDED'
  | 'NOTIFICATION_CLICKED';

export type ClientPushTelemetryEventType =
  | 'SERVICE_WORKER_RECEIVED'
  | 'NOTIFICATION_DISPLAY_REQUEST_SUCCEEDED'
  | 'NOTIFICATION_CLICKED';

export const ALLOWED_CLIENT_PUSH_TELEMETRY_EVENTS: ReadonlySet<ClientPushTelemetryEventType> = new Set([
  'SERVICE_WORKER_RECEIVED',
  'NOTIFICATION_DISPLAY_REQUEST_SUCCEEDED',
  'NOTIFICATION_CLICKED',
]);

export const DEFAULT_PUBLIC_NOTIFICATION_ICON = '/viyaan-ai-logo.png';
export const DEFAULT_PUBLIC_NOTIFICATION_BADGE = '/push-badge.png';
export const MAX_WEB_PUSH_ENCRYPTED_BYTES = 4096;
const MAX_WEB_PUSH_PLAINTEXT_BYTES = 3600;

/**
 * Ensures notification icons always resolve to safe, publicly accessible assets.
 * Explicitly blocks `/uploads/*` (which returns HTTP 403), `javascript:`, `data:`, and non-HTTPS URLs.
 */
export function sanitizePublicNotificationIconUrl(rawUrl?: string | null): string {
  const raw = String(rawUrl || '').trim();
  if (!raw || /[\r\n\0]/.test(raw) || raw.length > 500) {
    return DEFAULT_PUBLIC_NOTIFICATION_ICON;
  }
  const isAllowedBrandOrMediaPath = (pathname: string) =>
    /^\/api\/public\/brand-assets\/[A-Za-z0-9._-]{1,80}\/(?:logo|icon192|icon512|maskable512|badge)-[a-f0-9]{24}\.(?:png|jpg|webp)$/i.test(pathname) ||
    /^\/api\/public\/notification-media\/notif-[a-f0-9]{24}\.(?:png|jpg|webp)$/i.test(pathname);
  const isBlocked = (pathname: string) =>
    !pathname ||
    pathname === '/' ||
    /\.(?:svg|svgz|html?|xhtml|js|mjs|cjs|xml|json)$/i.test(pathname) ||
    /^\/uploads(?:\/|$)/i.test(pathname) ||
    /^\/r(?:\/|$)/i.test(pathname) ||
    (/^\/api(?:\/|$)/i.test(pathname) && !isAllowedBrandOrMediaPath(pathname));

  if (raw.startsWith('/')) {
    const pathOnly = raw.split(/[?#]/, 1)[0];
    if (raw.startsWith('//') || raw.includes('..') || isBlocked(pathOnly)) {
      return DEFAULT_PUBLIC_NOTIFICATION_ICON;
    }
    return raw;
  }
  try {
    const safeHttps = validateOutboundUrlSyntax(raw, {
      requireHttpsAlways: true,
      errorCode: 'INVALID_NOTIFICATION_ICON_URL',
      label: 'notification icon URL',
    });
    const parsed = new URL(safeHttps);
    if (parsed.protocol !== 'https:' || isBlocked(parsed.pathname)) {
      return DEFAULT_PUBLIC_NOTIFICATION_ICON;
    }
    return parsed.href;
  } catch {
    return DEFAULT_PUBLIC_NOTIFICATION_ICON;
  }
}

/**
 * Validates and sanitizes an optional large rich-notification hero image URL.
 * Strictly requires either:
 * - A public HTTPS URL passing SSRF/private-IP/metadata checks (never `/uploads/*`, never `http://`, never `data:`/`javascript:`), OR
 * - A safe root-relative public media path (`/public-media/...` or `/layouts/...` or `/viyaan-ai-logo.png`, never `/uploads/*`, never `/api/*`, never `//`).
 * Returns `null` if omitted or invalid so image failure never blocks text notification delivery.
 */
export function sanitizePublicNotificationImageUrl(rawUrl?: string | null): string | null {
  const raw = String(rawUrl || '').trim();
  if (!raw || /[\r\n\0]/.test(raw) || raw.length > 1000) {
    return null;
  }
  const isAllowedPublicMediaPath = (pathname: string) =>
    /^\/api\/public\/notification-media\/notif-[a-f0-9]{24}\.(?:png|jpg|webp)$/i.test(pathname) ||
    /^\/api\/public\/brand-assets\/[A-Za-z0-9._-]{1,80}\/(?:logo|icon192|icon512|maskable512|badge)-[a-f0-9]{24}\.(?:png|jpg|webp)$/i.test(pathname);
  const isBlockedPathname = (pathname: string) =>
    !pathname ||
    pathname === '/' ||
    /\.(?:svg|svgz|html?|xhtml|js|mjs|cjs|xml|json)$/i.test(pathname) ||
    /^\/uploads(?:\/|$)/i.test(pathname) ||
    /^\/r(?:\/|$)/i.test(pathname) ||
    (/^\/api(?:\/|$)/i.test(pathname) && !isAllowedPublicMediaPath(pathname));

  if (raw.startsWith('/')) {
    const pathOnly = raw.split(/[?#]/, 1)[0];
    if (raw.startsWith('//') || raw.includes('..') || isBlockedPathname(pathOnly)) {
      return null;
    }
    return raw;
  }
  try {
    const safeHttps = validateOutboundUrlSyntax(raw, {
      requireHttpsAlways: true,
      errorCode: 'INVALID_NOTIFICATION_IMAGE_URL',
      label: 'notification image URL',
    });
    const parsed = new URL(safeHttps);
    if (parsed.protocol !== 'https:' || isBlockedPathname(parsed.pathname)) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Extracts a safe Relationship Space section from `?section=<sec>` or `#<sec>`
 * (e.g. `updates`, `activity`, `projects`, `bookings`, `documents`, `contact`, `notifications`, `settings`)
 * while stripping any raw `/r/<token>` credential from a deep-link string.
 */
export function extractSafeRelationshipSection(rawDeepLink?: string | null): string | null {
  return extractSafeCustomerSection(rawDeepLink);
}

/**
 * Returns true if a URL/path contains a raw customer Relationship Space bearer token (`/r/<token>`).
 */
export function containsRawRelationshipSpaceToken(rawUrl?: string | null): boolean {
  const raw = String(rawUrl || '').trim();
  if (!raw) return false;
  return /(?:^|\/)r\/[A-Za-z0-9_-]{12,}/i.test(raw);
}

/**
 * Parses an HTTP `Retry-After` response header (delta-seconds or IMF-fixdate / HTTP-date)
 * into a safe bounded retry delay in seconds `[1, 3600]`. Returns `null` if absent or invalid.
 */
export function parseRetryAfterSeconds(rawHeader: string | null | undefined, nowMs = Date.now()): number | null {
  const raw = String(rawHeader || '').trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const secs = Number.parseInt(raw, 10);
    if (!Number.isFinite(secs) || secs <= 0) return 1;
    return Math.min(3600, Math.max(1, secs));
  }
  const parsedDateMs = Date.parse(raw);
  if (!Number.isNaN(parsedDateMs)) {
    const deltaSecs = Math.ceil((parsedDateMs - nowMs) / 1000);
    if (deltaSecs <= 0) return 1;
    return Math.min(3600, Math.max(1, deltaSecs));
  }
  return null;
}

/**
 * Pure customer-level aggregation semantics across multiple independent device deliveries:
 * - DELIVERY_ACCEPTED if at least 1 eligible device was accepted by its push service
 *   (`partialFailure = true` if another device failed or expired for the same logical event).
 * - DELIVERY_PENDING if 0 devices accepted yet and at least 1 device is pending/retrying.
 * - DELIVERY_FAILED only if all attempted devices failed terminally with 0 acceptances and 0 pending.
 * - NONE if no push delivery attempts exist.
 */
export function aggregateCustomerDeliveryStatus(counts: {
  accepted: number;
  pending: number;
  failed: number;
}): {
  deliveryStatus: 'DELIVERY_PENDING' | 'DELIVERY_ACCEPTED' | 'DELIVERY_FAILED' | 'NONE';
  partialFailure: boolean;
} {
  if (counts.accepted > 0) {
    return { deliveryStatus: 'DELIVERY_ACCEPTED', partialFailure: counts.failed > 0 };
  }
  if (counts.pending > 0) {
    return { deliveryStatus: 'DELIVERY_PENDING', partialFailure: false };
  }
  if (counts.failed > 0) {
    return { deliveryStatus: 'DELIVERY_FAILED', partialFailure: false };
  }
  return { deliveryStatus: 'NONE', partialFailure: false };
}

export interface PerDevicePushDiagnostic {
  subscriptionId: string | null;
  provider?: 'VAPID' | 'FCM';
  deviceLabel: string;
  subscriptionStatus: 'ACTIVE' | 'INVALID' | 'OPTED_OUT' | 'UNKNOWN';
  deliveryStatus: 'DELIVERY_PENDING' | 'DELIVERY_ACCEPTED' | 'DELIVERY_FAILED' | 'NONE';
  attemptCount: number;
  lastAttemptAt: string | null;
  lastAcceptedAt: string | null;
  lastErrorCode: string | null;
  lastError: string | null;
  swReceived: boolean;
  displayRequested: boolean;
  clicked: boolean;
}

export interface NotificationLifecycleStages {
  notificationId: string;
  notificationCreated: boolean;
  outboxQueued: boolean;
  deliveryAttempted: boolean;
  pushProviderAccepted: boolean;
  browserReceiptConfirmed: boolean;
  notificationClicked: boolean;
  notificationRead: boolean;
  displayVerifiedByOs: false;
}

/**
 * Strips secrets, URLs, tokens, and newlines from upstream push provider error bodies.
 */
export function sanitizePushProviderError(rawBody: string, status: number): string {
  const cleaned = String(rawBody || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/https?:\/\/\S+/gi, '[redacted-url]')
    .replace(/\b(Bearer|vapid)\s+\S+/gi, '[redacted-auth]')
    .replace(/[A-Za-z0-9_-]{48,}/g, '[redacted-token]')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 160);
  return cleaned
    ? `Web Push endpoint returned HTTP ${status}: ${cleaned}`
    : `Web Push endpoint returned HTTP ${status}.`;
}

function truncateUtf8ToBytes(str: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const ellipsis = '…';
  const target = Math.max(0, maxBytes - Buffer.byteLength(ellipsis, 'utf8'));
  let out = '';
  let used = 0;
  for (const ch of str) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (used + b > target) break;
    out += ch;
    used += b;
  }
  return out + ellipsis;
}

function truncateCodePoints(str: string, maxCodePoints: number): string {
  const chars = Array.from(str);
  if (chars.length <= maxCodePoints) return str;
  return chars.slice(0, Math.max(0, maxCodePoints - 1)).join('') + '…';
}

/**
 * Builds a Web Push JSON payload guaranteed to stay within safe plaintext bounds
 * so the RFC 8291 `aes128gcm` ciphertext stays strictly <= 4096 bytes.
 * Uses Unicode code-point-safe truncation so emojis are never corrupted.
 */
export function buildSafeWebPushPayloadJson(input: {
  title: string;
  body: string;
  url?: string | null;
  tag?: string | null;
  icon?: string | null;
  badge?: string | null;
  image?: string | null;
  actionTitle?: string | null;
  category?: string | null;
  audienceType?: 'CUSTOMER' | 'STAFF' | null;
  organizationId?: string | null;
  playSound?: boolean;
  requireInteraction?: boolean;
  timestamp?: number | null;
  telemetryToken?: string | null;
}): string {
  const safeIcon = sanitizePublicNotificationIconUrl(input.icon);
  const safeBadge = sanitizePublicNotificationIconUrl(input.badge || DEFAULT_PUBLIC_NOTIFICATION_BADGE);
  const safeImage = sanitizePublicNotificationImageUrl(input.image);
  const safeActionTitle =
    typeof input.actionTitle === 'string' && input.actionTitle.trim()
      ? input.actionTitle.trim().slice(0, 40)
      : null;
  const resolvedTimestamp =
    typeof input.timestamp === 'number' && Number.isFinite(input.timestamp) && input.timestamp > 0
      ? Math.floor(input.timestamp)
      : Date.now();
  const effectiveAudience: 'CUSTOMER' | 'STAFF' =
    input.audienceType === 'STAFF'
      ? 'STAFF'
      : input.audienceType === 'CUSTOMER'
        ? 'CUSTOMER'
        : typeof input.url === 'string' && input.url.trim().startsWith('/workspaces')
          ? 'STAFF'
          : 'CUSTOMER';
  const validatedUrl = validateNotificationDestination({
    rawUrl: input.url,
    audience: effectiveAudience,
    organizationId: input.organizationId ?? null,
    // Preserve backward compatibility for direct VAPID callers explicitly passing `/r/...` in unit tests
    // while worker dispatch always emits signed `/api/public/push-open?t=...`.
    allowRawRelationshipToken: Boolean(
      effectiveAudience === 'CUSTOMER' &&
        typeof input.url === 'string' &&
        input.url.trim().startsWith('/r/')
    ),
  });
  const baseObj: Record<string, unknown> = {
    title: truncateCodePoints(String(input.title || 'VIYAAN AI Notification'), 180),
    body: String(input.body || ''),
    url: validatedUrl.safePath,
    icon: safeIcon,
    badge: safeBadge,
    category: input.category || 'systemAlert',
    audienceType: effectiveAudience,
    playSound: Boolean(input.playSound),
    requireInteraction: Boolean(input.requireInteraction),
    timestamp: resolvedTimestamp,
    sentAt: new Date(resolvedTimestamp).toISOString(),
  };
  if (safeImage) baseObj.image = safeImage;
  if (safeActionTitle) baseObj.actionTitle = safeActionTitle;
  if (input.tag) baseObj.tag = String(input.tag).slice(0, 120);
  if (input.telemetryToken) baseObj.telemetryToken = String(input.telemetryToken);

  let serialized = JSON.stringify(baseObj);
  if (Buffer.byteLength(serialized, 'utf8') <= MAX_WEB_PUSH_PLAINTEXT_BYTES) {
    return serialized;
  }

  // Fit body cleanly within remaining byte budget
  const overheadBytes = Buffer.byteLength(JSON.stringify({ ...baseObj, body: '' }), 'utf8');
  const bodyBudget = Math.max(0, MAX_WEB_PUSH_PLAINTEXT_BYTES - overheadBytes);
  baseObj.body = truncateUtf8ToBytes(String(baseObj.body || ''), bodyBudget);
  serialized = JSON.stringify(baseObj);
  if (Buffer.byteLength(serialized, 'utf8') <= MAX_WEB_PUSH_PLAINTEXT_BYTES) {
    return serialized;
  }

  // Last resort: truncate title as well
  const titleOverhead = Buffer.byteLength(JSON.stringify({ ...baseObj, title: '' }), 'utf8');
  baseObj.title = truncateUtf8ToBytes(String(baseObj.title || ''), Math.max(16, MAX_WEB_PUSH_PLAINTEXT_BYTES - titleOverhead));
  return JSON.stringify(baseObj);
}

function getPushTelemetrySigningKey(): Buffer {
  const rawSecret = String(process.env.RELATIONSHIP_LINK_SECRET || config.jwtSecret || '').trim();
  if (!rawSecret) {
    throw new Error('Push telemetry signing secret is not configured.');
  }
  return crypto.createHash('sha256').update('viyaan_push_telemetry_v1:').update(rawSecret).digest();
}

/**
 * Issues a short-lived, opaque, HMAC-SHA256 signed receipt token for service-worker telemetry.
 * Contains ONLY messageId, organizationId, expiry, and random nonce — ZERO customer IDs or endpoints.
 */
export function issuePushTelemetryToken(input: {
  organizationId: string;
  messageId: string;
  ttlSeconds?: number;
  nowSec?: number;
}): string {
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const ttl = Math.min(72 * 3600, Math.max(60, input.ttlSeconds ?? 48 * 3600));
  const payload = {
    m: String(input.messageId),
    o: String(input.organizationId),
    exp: nowSec + ttl,
    jti: crypto.randomBytes(12).toString('base64url'),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getPushTelemetrySigningKey())
    .update(payloadB64)
    .digest('base64url');
  return `${payloadB64}.${sig}`;
}

export function verifyPushTelemetryToken(
  token: string,
  nowSec = Math.floor(Date.now() / 1000)
):
  | { valid: true; messageId: string; organizationId: string; jti: string; exp: number }
  | { valid: false; reason: string } {
  const raw = String(token || '').trim();
  const dot = raw.indexOf('.');
  if (dot <= 0 || dot === raw.length - 1 || raw.indexOf('.', dot + 1) !== -1) {
    return { valid: false, reason: 'MALFORMED_TOKEN' };
  }
  const payloadB64 = raw.slice(0, dot);
  const sigB64 = raw.slice(dot + 1);
  let expectedSig: Buffer;
  let actualSig: Buffer;
  try {
    expectedSig = crypto.createHmac('sha256', getPushTelemetrySigningKey()).update(payloadB64).digest();
    actualSig = Buffer.from(sigB64, 'base64url');
  } catch {
    return { valid: false, reason: 'INVALID_SIGNATURE_ENCODING' };
  }
  if (expectedSig.length !== actualSig.length || !crypto.timingSafeEqual(expectedSig, actualSig)) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }
  let parsed: any;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, reason: 'INVALID_PAYLOAD' };
  }
  if (
    !parsed ||
    typeof parsed.m !== 'string' ||
    !parsed.m ||
    typeof parsed.o !== 'string' ||
    !isValidUuid(parsed.o) ||
    typeof parsed.jti !== 'string' ||
    !parsed.jti ||
    typeof parsed.exp !== 'number'
  ) {
    return { valid: false, reason: 'INVALID_CLAIMS' };
  }
  if (parsed.exp <= nowSec) {
    return { valid: false, reason: 'TOKEN_EXPIRED' };
  }
  return {
    valid: true,
    messageId: parsed.m,
    organizationId: parsed.o,
    jti: parsed.jti,
    exp: parsed.exp,
  };
}

function getPushLaunchSigningKey(): Buffer {
  const rawSecret = String(process.env.RELATIONSHIP_LINK_SECRET || config.jwtSecret || '').trim();
  if (!rawSecret) {
    throw new Error('Push launch signing secret is not configured.');
  }
  return crypto.createHash('sha256').update('viyaan_push_launch_v1:').update(rawSecret).digest();
}

/**
 * Issues a short-lived, opaque, HMAC-SHA256 signed customer Relationship Space launch token.
 * Used in `/api/public/push-open?t=<token>` so raw customer `/r/<token>` bearer credentials are
 * NEVER placed into third-party FCM payloads, push provider requests, or outbox rows.
 */
export function issuePushLaunchToken(input: {
  organizationId: string;
  customerId: string;
  updateId?: string | null;
  notificationId?: string | null;
  section?: string | null;
  ttlSeconds?: number;
  nowSec?: number;
}): string {
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const ttl = Math.min(14 * 86400, Math.max(60, input.ttlSeconds ?? 7 * 86400));
  const payload: Record<string, unknown> = {
    v: 1,
    o: String(input.organizationId),
    c: String(input.customerId),
    exp: nowSec + ttl,
  };
  if (input.updateId && String(input.updateId).trim()) {
    payload.u = String(input.updateId).trim().slice(0, 80);
  }
  if (input.notificationId && String(input.notificationId).trim()) {
    payload.n = String(input.notificationId).trim().slice(0, 80);
  }
  const safeSection = extractSafeRelationshipSection(input.section ? `#${String(input.section).replace(/^#/, '')}` : null);
  if (safeSection) {
    payload.s = safeSection;
  }
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getPushLaunchSigningKey()).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

export function verifyPushLaunchToken(
  token: string,
  nowSec = Math.floor(Date.now() / 1000)
):
  | {
      valid: true;
      organizationId: string;
      customerId: string;
      updateId: string | null;
      notificationId: string | null;
      section: string | null;
      exp: number;
    }
  | { valid: false; reason: string } {
  const raw = String(token || '').trim();
  const dot = raw.indexOf('.');
  if (dot <= 0 || dot === raw.length - 1 || raw.indexOf('.', dot + 1) !== -1 || raw.length > 512) {
    return { valid: false, reason: 'MALFORMED_TOKEN' };
  }
  const payloadB64 = raw.slice(0, dot);
  const sigB64 = raw.slice(dot + 1);
  let expectedSig: Buffer;
  let actualSig: Buffer;
  try {
    expectedSig = crypto.createHmac('sha256', getPushLaunchSigningKey()).update(payloadB64).digest();
    actualSig = Buffer.from(sigB64, 'base64url');
  } catch {
    return { valid: false, reason: 'INVALID_SIGNATURE_ENCODING' };
  }
  if (expectedSig.length !== actualSig.length || !crypto.timingSafeEqual(expectedSig, actualSig)) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }
  let parsed: any;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, reason: 'INVALID_PAYLOAD' };
  }
  if (
    !parsed ||
    parsed.v !== 1 ||
    typeof parsed.o !== 'string' ||
    !isValidUuid(parsed.o) ||
    typeof parsed.c !== 'string' ||
    !parsed.c.trim() ||
    typeof parsed.exp !== 'number'
  ) {
    return { valid: false, reason: 'INVALID_CLAIMS' };
  }
  if (parsed.exp <= nowSec) {
    return { valid: false, reason: 'TOKEN_EXPIRED' };
  }
  return {
    valid: true,
    organizationId: parsed.o,
    customerId: parsed.c.trim(),
    updateId: typeof parsed.u === 'string' && parsed.u.trim() ? parsed.u.trim() : null,
    notificationId: typeof parsed.n === 'string' && parsed.n.trim() ? parsed.n.trim() : null,
    section:
      typeof parsed.s === 'string'
        ? extractSafeRelationshipSection(`#${parsed.s}`)
        : null,
    exp: parsed.exp,
  };
}

export function buildSignedCustomerPushLaunchPath(input: {
  organizationId: string;
  customerId: string;
  updateId?: string | null;
  notificationId?: string | null;
  section?: string | null;
  ttlSeconds?: number;
}): string {
  const tok = issuePushLaunchToken(input);
  return `/api/public/push-open?t=${encodeURIComponent(tok)}`;
}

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

export interface StaffWebPushSubscriptionRecord {
  id: string;
  organizationId: string;
  userId: string;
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

export interface StaffNotificationCategories {
  newCustomer: boolean;
  newInquiry: boolean;
  followup: boolean;
  campaignCompleted: boolean;
  campaignFailed: boolean;
  deliveryFailure: boolean;
  integrationDisconnected: boolean;
  importCompleted: boolean;
  importFailed: boolean;
  systemAlert: boolean;
}

export const DEFAULT_STAFF_NOTIFICATION_CATEGORIES: StaffNotificationCategories = {
  newCustomer: true,
  newInquiry: true,
  followup: true,
  campaignCompleted: true,
  campaignFailed: true,
  deliveryFailure: true,
  integrationDisconnected: true,
  importCompleted: true,
  importFailed: true,
  systemAlert: true,
};

export interface StaffNotificationPreferences {
  organizationId: string;
  userId: string;
  inAppEnabled: boolean;
  pushEnabled: boolean;
  soundEnabled: boolean;
  categories: StaffNotificationCategories;
  updatedAt: string | null;
}

/**
 * Generates an RFC 8292 compliant VAPID P-256 key pair using native Node.js crypto.
 */
export function generateVapidKeyPair(): VapidKeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const rawUncompressedPoint = spkiDer.subarray(spkiDer.length - 65);
  return {
    publicKeyBase64Url: rawUncompressedPoint.toString('base64url'),
    privateKeyPem: String(privateKey.export({ type: 'pkcs8', format: 'pem' })),
  };
}

let cachedDevVapid: VapidKeyPair | null = null;
let cachedValidatedKey: { fingerprint: string; keyObject: crypto.KeyObject; format: 'pem' | 'raw_base64url' } | null = null;

const BASE64URL_WITH_OPT_PAD_RE = /^[A-Za-z0-9_-]+={0,2}$/;

/**
 * Validates RFC 8292 VAPID subject (`mailto:<email>` or `https://<host>`).
 * Returns trimmed subject or throws an actionable, secret-free error.
 */
export function validateVapidSubject(rawSubject: string): string {
  const subject = String(rawSubject || '').trim().replace(/^["']|["']$/g, '');
  if (!subject) {
    throw new Error('VAPID_SUBJECT is required and must be a valid mailto: or https:// URI (RFC 8292).');
  }
  if (/^mailto:/i.test(subject)) {
    const addr = subject.slice(7).trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) {
      throw new Error('VAPID_SUBJECT with mailto: scheme must contain a valid contact email (e.g. mailto:alerts@yourdomain.com).');
    }
    return `mailto:${addr}`;
  }
  if (/^https:\/\//i.test(subject)) {
    let parsed: URL;
    try {
      parsed = new URL(subject);
    } catch {
      throw new Error('VAPID_SUBJECT with https:// scheme must be a valid HTTPS URL (e.g. https://yourdomain.com).');
    }
    if (parsed.protocol !== 'https:' || !parsed.hostname) {
      throw new Error('VAPID_SUBJECT must use https:// with a valid hostname (http:// is not permitted by RFC 8292).');
    }
    return subject;
  }
  throw new Error('VAPID_SUBJECT must start with mailto: or https:// (RFC 8292, e.g. mailto:alerts@yourdomain.com).');
}

function normalizeAndDecodeBase64Url(raw: string, label: string): { unpadded: string; bytes: Buffer } {
  const trimmed = String(raw || '').trim().replace(/^["']|["']$/g, '');
  if (!trimmed || !BASE64URL_WITH_OPT_PAD_RE.test(trimmed)) {
    throw new Error(`${label} contains invalid base64url characters or malformed padding.`);
  }
  if (trimmed.includes('=') && trimmed.length % 4 !== 0) {
    throw new Error(`${label} has invalid base64url padding length.`);
  }
  const unpadded = trimmed.replace(/=+$/, '');
  const bytes = Buffer.from(unpadded, 'base64url');
  // Reject non-canonical trailing bits / invalid base64url length (mod 4 === 1)
  if (unpadded.length % 4 === 1 || bytes.toString('base64url') !== unpadded) {
    throw new Error(`${label} is not a valid canonical base64url value.`);
  }
  return { unpadded, bytes };
}

/**
 * Parses and validates a VAPID P-256 key pair from either:
 * - PKCS#8 / SEC1 PEM (`-----BEGIN ... PRIVATE KEY-----`), OR
 * - Standard 32-byte raw P-256 private scalar encoded in base64url (43 chars unpadded or 44 chars with `=` padding).
 * Cryptographically verifies that the private key derives the exact 65-byte uncompressed `publicKeyBase64Url`.
 * Never includes key material in error messages.
 */
export function loadAndValidateVapidKeyPair(input: {
  publicKeyBase64Url: string;
  privateKeyInput: string;
}): { keyObject: crypto.KeyObject; format: 'pem' | 'raw_base64url'; publicKeyBase64Url: string } {
  const { unpadded: pubClean, bytes: expectedPubBytes } = normalizeAndDecodeBase64Url(
    input.publicKeyBase64Url,
    'VAPID_PUBLIC_KEY'
  );
  if (expectedPubBytes.length !== 65 || expectedPubBytes[0] !== 0x04) {
    throw new Error('VAPID_PUBLIC_KEY must decode to a 65-byte uncompressed P-256 public key starting with 0x04.');
  }

  const privRaw = String(input.privateKeyInput || '').trim().replace(/^["']|["']$/g, '');
  const privNormalized = privRaw.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trim();
  if (!privNormalized) {
    throw new Error('VAPID_PRIVATE_KEY_PEM is empty.');
  }

  const fingerprint = crypto
    .createHash('sha256')
    .update(pubClean)
    .update('|')
    .update(privNormalized)
    .digest('hex');
  if (cachedValidatedKey && cachedValidatedKey.fingerprint === fingerprint) {
    return {
      keyObject: cachedValidatedKey.keyObject,
      format: cachedValidatedKey.format,
      publicKeyBase64Url: pubClean,
    };
  }

  let keyObject: crypto.KeyObject;
  let format: 'pem' | 'raw_base64url';

  if (privNormalized.includes('-----BEGIN')) {
    format = 'pem';
    try {
      keyObject = crypto.createPrivateKey({ key: privNormalized, format: 'pem' });
    } catch {
      throw new Error('VAPID_PRIVATE_KEY_PEM could not be parsed as a valid PEM private key.');
    }
    if (keyObject.asymmetricKeyType !== 'ec' || keyObject.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
      throw new Error('VAPID_PRIVATE_KEY_PEM must be an elliptic-curve P-256 (prime256v1) private key.');
    }
  } else {
    format = 'raw_base64url';
    const { bytes: privBytes } = normalizeAndDecodeBase64Url(privNormalized, 'VAPID_PRIVATE_KEY_PEM');
    if (privBytes.length !== 32 || privBytes.every(b => b === 0)) {
      throw new Error('Raw base64url VAPID private key must decode to a non-zero 32-byte P-256 scalar.');
    }
    // Mathematically derive d*G on prime256v1 via ECDH (never trust caller-supplied x/y in JWK!)
    let ecdhDerivedPub: Buffer;
    try {
      const ecdh = crypto.createECDH('prime256v1');
      ecdh.setPrivateKey(privBytes);
      ecdhDerivedPub = ecdh.getPublicKey();
    } catch {
      throw new Error('VAPID raw base64url private key is invalid or out of range for P-256.');
    }
    if (
      ecdhDerivedPub.length !== 65 ||
      ecdhDerivedPub[0] !== 0x04 ||
      !crypto.timingSafeEqual(ecdhDerivedPub, expectedPubBytes)
    ) {
      throw new Error('Configured VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY_PEM do not form a matching P-256 key pair.');
    }
    const x = ecdhDerivedPub.subarray(1, 33).toString('base64url');
    const y = ecdhDerivedPub.subarray(33, 65).toString('base64url');
    const d = privBytes.toString('base64url');
    try {
      keyObject = crypto.createPrivateKey({
        key: { kty: 'EC', crv: 'P-256', x, y, d },
        format: 'jwk',
      });
    } catch {
      throw new Error('VAPID raw base64url private key is invalid or does not form a valid P-256 key.');
    }
  }

  // Cryptographic key-pair consistency check (derive uncompressed public point from private key and compare)
  let derivedPubBytes: Buffer;
  try {
    const derivedPub = crypto.createPublicKey(keyObject);
    const spkiDer = derivedPub.export({ type: 'spki', format: 'der' }) as Buffer;
    derivedPubBytes = spkiDer.subarray(spkiDer.length - 65);
  } catch {
    throw new Error('Failed to derive public key from configured VAPID private key.');
  }

  if (
    derivedPubBytes.length !== 65 ||
    derivedPubBytes[0] !== 0x04 ||
    !crypto.timingSafeEqual(derivedPubBytes, expectedPubBytes)
  ) {
    throw new Error('Configured VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY_PEM do not form a matching P-256 key pair.');
  }

  cachedValidatedKey = { fingerprint, keyObject, format };
  return { keyObject, format, publicKeyBase64Url: pubClean };
}

export function getRuntimeVapidKeys(): {
  publicKey: string;
  privateKeyPem: string | null;
  subject: string;
  configuredViaEnv: boolean;
  productionReady: boolean;
  keyFormat?: 'pem' | 'raw_base64url';
  diagnosticMessage?: string;
} {
  const envPub = (process.env.VAPID_PUBLIC_KEY || '').trim();
  const envPrivRaw = (process.env.VAPID_PRIVATE_KEY_PEM || '').trim();
  const envPriv = envPrivRaw ? envPrivRaw.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n') : '';
  const subject = (process.env.VAPID_SUBJECT || 'mailto:notifications@viyaan.ai').trim();

  if (envPub && envPriv) {
    try {
      const validatedSubject = validateVapidSubject(subject);
      const validated = loadAndValidateVapidKeyPair({
        publicKeyBase64Url: envPub,
        privateKeyInput: envPriv,
      });
      return {
        publicKey: validated.publicKeyBase64Url,
        privateKeyPem: envPriv,
        subject: validatedSubject,
        configuredViaEnv: true,
        productionReady: true,
        keyFormat: validated.format,
      };
    } catch (err: any) {
      return {
        publicKey: '',
        privateKeyPem: null,
        subject,
        configuredViaEnv: true,
        productionReady: false,
        diagnosticMessage: String(err?.message || 'Configured VAPID key pair or subject is invalid.'),
      };
    }
  }

  // NEVER silently generate ephemeral VAPID keys in production — restarts would break all browser subscriptions
  if (process.env.NODE_ENV === 'production') {
    return {
      publicKey: '',
      privateKeyPem: null,
      subject,
      configuredViaEnv: false,
      productionReady: false,
      diagnosticMessage:
        'VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY_PEM must be configured persistently in production environment variables.',
    };
  }

  if (!cachedDevVapid) {
    cachedDevVapid = generateVapidKeyPair();
  }
  return {
    publicKey: cachedDevVapid.publicKeyBase64Url,
    privateKeyPem: cachedDevVapid.privateKeyPem,
    subject,
    configuredViaEnv: false,
    productionReady: false,
    keyFormat: 'pem',
    diagnosticMessage: 'Using local development VAPID keypair (set VAPID_PUBLIC_KEY & VAPID_PRIVATE_KEY_PEM for persistence).',
  };
}

/**
 * Standards-compliant RFC 8291 (`aes128gcm`) Web Push payload encryption.
 * Returns the exact binary HTTP request body to send with `Content-Encoding: aes128gcm`.
 */
export function encryptWebPushPayloadAes128Gcm(input: {
  plaintext: Buffer | string;
  p256dhBase64Url: string;
  authSecretBase64Url: string;
}): { body: Buffer; salt: Buffer; serverPublicKey: Buffer } {
  const uaPublic = Buffer.from(input.p256dhBase64Url.trim(), 'base64url');
  const authSecret = Buffer.from(input.authSecretBase64Url.trim(), 'base64url');

  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error('Invalid Web Push p256dh client public key (expected 65-byte uncompressed P-256 point).');
  }
  if (authSecret.length < 16) {
    throw new Error('Invalid Web Push auth secret (expected at least 16 bytes).');
  }

  // 1. Ephemeral application-server ECDH keypair on P-256
  const asEcdh = crypto.createECDH('prime256v1');
  asEcdh.generateKeys();
  const asPublic = asEcdh.getPublicKey(); // 65-byte uncompressed point
  const ecdhSecret = asEcdh.computeSecret(uaPublic);

  // 2. RFC 8291 §3.3 IKM derivation: HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_pub || as_pub, L=32)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));

  // 3. RFC 8291 §3.4 CEK (16 bytes) and Nonce (12 bytes) with random 16-byte salt
  const salt = crypto.randomBytes(16);
  const cek = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16)
  );
  const nonce = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12)
  );

  // 4. RFC 8188 final record delimiter 0x02 + AES-128-GCM encryption
  const plainBuf = Buffer.isBuffer(input.plaintext) ? input.plaintext : Buffer.from(input.plaintext, 'utf8');
  const padded = Buffer.concat([plainBuf, Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  // 5. RFC 8188 header: salt(16) || rs(4, big-endian uint32 = 4096) || idlen(1 = 65) || keyid(65) || ciphertext
  const rsBuf = Buffer.alloc(4);
  rsBuf.writeUInt32BE(4096, 0);
  const idLenBuf = Buffer.from([asPublic.length]);
  const body = Buffer.concat([salt, rsBuf, idLenBuf, asPublic, ciphertext]);

  return { body, salt, serverPublicKey: asPublic };
}

/**
 * RFC 8291 `aes128gcm` decryption helper (used for cryptographic round-trip verification in tests).
 */
export function decryptWebPushPayloadAes128Gcm(input: {
  encryptedBody: Buffer;
  uaPrivateKeyEcdh: crypto.ECDH;
  authSecretBase64Url: string;
}): Buffer {
  const buf = input.encryptedBody;
  if (buf.length < 16 + 4 + 1 + 65 + 17) {
    throw new Error('Encrypted aes128gcm payload is truncated.');
  }
  const salt = buf.subarray(0, 16);
  const idLen = buf[20];
  const asPublic = buf.subarray(21, 21 + idLen);
  const cipherAndTag = buf.subarray(21 + idLen);
  const ciphertext = cipherAndTag.subarray(0, cipherAndTag.length - 16);
  const authTag = cipherAndTag.subarray(cipherAndTag.length - 16);

  const uaPublic = input.uaPrivateKeyEcdh.getPublicKey();
  const authSecret = Buffer.from(input.authSecretBase64Url.trim(), 'base64url');
  const ecdhSecret = input.uaPrivateKeyEcdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16)
  );
  const nonce = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12)
  );

  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  // Strip trailing 0x00 padding and final 0x02 delimiter
  let end = decrypted.length - 1;
  while (end >= 0 && decrypted[end] === 0x00) end--;
  if (end < 0 || decrypted[end] !== 0x02) {
    throw new Error('Invalid RFC 8188 record delimiter.');
  }
  return decrypted.subarray(0, end);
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
  const validatedSubject = validateVapidSubject(input.subject);
  const { keyObject, publicKeyBase64Url } = loadAndValidateVapidKeyPair({
    publicKeyBase64Url: input.publicKeyBase64Url,
    privateKeyInput: input.privateKeyPem,
  });
  const url = new URL(input.endpoint);
  const aud = `${url.protocol}//${url.host}`;
  const exp = Math.floor(Date.now() / 1000) + Math.min(86400, Math.max(60, input.ttlSeconds ?? 3600));
  const headerB64 = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify({ aud, exp, sub: validatedSubject })).toString('base64url');
  const unsigned = `${headerB64}.${payloadB64}`;
  const signature = crypto
    .sign('sha256', Buffer.from(unsigned), { key: keyObject, dsaEncoding: 'ieee-p1363' })
    .toString('base64url');
  return `vapid t=${unsigned}.${signature}, k=${publicKeyBase64Url}`;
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

function mapStaffSubRow(r: any): StaffWebPushSubscriptionRecord {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    userId: String(r.user_id),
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

export function mapEventTypeToStaffCategory(eventType: string): keyof StaffNotificationCategories {
  const t = String(eventType || '').toUpperCase();
  if (t.includes('NEW_CUSTOMER') || t.includes('CUSTOMER_ADDED')) return 'newCustomer';
  if (t.includes('INQUIRY') || t.includes('ENQUIRY')) return 'newInquiry';
  if (t.includes('FOLLOWUP') || t.includes('FOLLOW_UP')) return 'followup';
  if (t.includes('CAMPAIGN_COMPLETE')) return 'campaignCompleted';
  if (t.includes('CAMPAIGN_FAIL')) return 'campaignFailed';
  if (t.includes('DELIVERY_FAIL') || t.includes('COMMUNICATION_FAILURE')) return 'deliveryFailure';
  if (t.includes('INTEGRATION_DISCONNECT')) return 'integrationDisconnected';
  if (t.includes('IMPORT_COMPLETE')) return 'importCompleted';
  if (t.includes('IMPORT_FAIL')) return 'importFailed';
  return 'systemAlert';
}

export const webPushService = {
  // =========================================================================
  // CUSTOMER RELATIONSHIP SPACE WEB PUSH SUBSCRIPTIONS
  // =========================================================================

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
        const existingOwner = await db.query<{ customer_id: string; status: string }>(
          `SELECT customer_id, status FROM customer_web_push_subscriptions WHERE organization_id = $1::uuid AND endpoint = $2 LIMIT 1`,
          [ctx.organizationId, validatedEndpoint]
        );
        const ownerRow = existingOwner.rows[0];
        if (ownerRow && String(ownerRow.customer_id) !== String(input.customerId) && ownerRow.status === 'ACTIVE') {
          throw new TenantDomainError(
            409,
            'SUBSCRIPTION_OWNED_BY_OTHER_CUSTOMER',
            'This browser push subscription is already bound to another customer account.'
          );
        }
        const res = await db.query<any>(
          `INSERT INTO customer_web_push_subscriptions (
             id, organization_id, customer_id, endpoint, p256dh, auth_secret, device_label, user_agent, status, created_at, updated_at
           ) VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8, 'ACTIVE', $9::timestamptz, $9::timestamptz)
           ON CONFLICT (organization_id, endpoint) DO UPDATE SET
             customer_id = EXCLUDED.customer_id,
             p256dh = EXCLUDED.p256dh,
             auth_secret = EXCLUDED.auth_secret,
             device_label = EXCLUDED.device_label,
             user_agent = EXCLUDED.user_agent,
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
         user_agent = excluded.user_agent,
         status = 'ACTIVE',
         last_error = NULL,
         updated_at = excluded.updated_at`
    ).run(id, ctx.organizationId, input.customerId, validatedEndpoint, input.p256dh, input.authSecret, input.deviceLabel ?? null, input.userAgent ?? null, now, now);

    const row = db
      .prepare(`SELECT * FROM customer_web_push_subscriptions WHERE organization_id = ? AND endpoint = ?`)
      .get(ctx.organizationId, validatedEndpoint);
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
             WHERE organization_id = $1::uuid AND customer_id = $2 AND endpoint = $4`,
            [ctx.organizationId, input.customerId, now, input.endpoint]
          );
        } else {
          await db.query(
            `UPDATE customer_web_push_subscriptions SET status = 'OPTED_OUT', updated_at = $3::timestamptz
             WHERE organization_id = $1::uuid AND customer_id = $2`,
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
           WHERE organization_id = $1::uuid AND customer_id = $2 AND status = 'ACTIVE'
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

  async findActiveSubscriptionByEndpoint(
    organizationId: string,
    endpoint: string,
    scope: {
      subscriptionId?: string | null;
      customerId?: string | null;
      userId?: string | null;
      audienceType?: 'CUSTOMER' | 'STAFF' | null;
    } = {}
  ): Promise<{ p256dh: string; authSecret: string; audience: 'CUSTOMER' | 'STAFF' } | null> {
    const checkCustomer = !scope.audienceType || scope.audienceType === 'CUSTOMER';
    const checkStaff = !scope.audienceType || scope.audienceType === 'STAFF';
    if (isPostgresEnabled()) {
      return withPostgresTransaction({ tenantContext: { organizationId, source: 'system' }, readOnly: true }, async db => {
        if (checkCustomer) {
          const clauses = ['organization_id = $1::uuid', 'endpoint = $2', `status = 'ACTIVE'`];
          const params: unknown[] = [organizationId, endpoint];
          if (scope.subscriptionId) {
            params.push(scope.subscriptionId);
            clauses.push(`id = $${params.length}`);
          }
          if (scope.customerId) {
            params.push(scope.customerId);
            clauses.push(`customer_id = $${params.length}`);
          }
          const c = await db.query<{ p256dh: string; auth_secret: string }>(
            `SELECT p256dh, auth_secret FROM customer_web_push_subscriptions WHERE ${clauses.join(' AND ')} LIMIT 1`,
            params
          );
          if (c.rows[0]) return { p256dh: c.rows[0].p256dh, authSecret: c.rows[0].auth_secret, audience: 'CUSTOMER' };
        }
        if (checkStaff) {
          try {
            await db.query(`SAVEPOINT sp_staff_push_lookup`);
            const clauses = ['organization_id = $1::uuid', 'endpoint = $2', `status = 'ACTIVE'`];
            const params: unknown[] = [organizationId, endpoint];
            if (scope.subscriptionId) {
              params.push(scope.subscriptionId);
              clauses.push(`id = $${params.length}`);
            }
            if (scope.userId) {
              params.push(scope.userId);
              clauses.push(`user_id = $${params.length}::uuid`);
            }
            const s = await db.query<{ p256dh: string; auth_secret: string }>(
              `SELECT p256dh, auth_secret FROM staff_web_push_subscriptions WHERE ${clauses.join(' AND ')} LIMIT 1`,
              params
            );
            await db.query(`RELEASE SAVEPOINT sp_staff_push_lookup`);
            if (s.rows[0]) return { p256dh: s.rows[0].p256dh, authSecret: s.rows[0].auth_secret, audience: 'STAFF' };
          } catch {
            try { await db.query(`ROLLBACK TO SAVEPOINT sp_staff_push_lookup`); } catch {}
          }
        }
        return null;
      });
    }
    const db = getDb();
    if (checkCustomer) {
      const clauses = ['organization_id = ?', 'endpoint = ?', `status = 'ACTIVE'`];
      const params: unknown[] = [organizationId, endpoint];
      if (scope.subscriptionId) {
        clauses.push('id = ?');
        params.push(scope.subscriptionId);
      }
      if (scope.customerId) {
        clauses.push('customer_id = ?');
        params.push(scope.customerId);
      }
      const c = db
        .prepare(`SELECT p256dh, auth_secret FROM customer_web_push_subscriptions WHERE ${clauses.join(' AND ')} LIMIT 1`)
        .get(...params) as any;
      if (c) return { p256dh: String(c.p256dh), authSecret: String(c.auth_secret), audience: 'CUSTOMER' };
    }
    if (checkStaff) {
      try {
        const clauses = ['organization_id = ?', 'endpoint = ?', `status = 'ACTIVE'`];
        const params: unknown[] = [organizationId, endpoint];
        if (scope.subscriptionId) {
          clauses.push('id = ?');
          params.push(scope.subscriptionId);
        }
        if (scope.userId) {
          clauses.push('user_id = ?');
          params.push(scope.userId);
        }
        const s = db
          .prepare(`SELECT p256dh, auth_secret FROM staff_web_push_subscriptions WHERE ${clauses.join(' AND ')} LIMIT 1`)
          .get(...params) as any;
        if (s) return { p256dh: String(s.p256dh), authSecret: String(s.auth_secret), audience: 'STAFF' };
      } catch {}
    }
    return null;
  },

  async markSubscriptionInvalid(organizationId: string, endpoint: string, errorMessage: string) {
    const now = new Date().toISOString();
    const safeErr = errorMessage.slice(0, 240);
    if (isPostgresEnabled()) {
      try {
        await withPostgresTransaction({ tenantContext: { organizationId, source: 'system' } }, async db => {
          await db.query(
            `UPDATE customer_web_push_subscriptions SET status = 'INVALID', last_error = $3, updated_at = $4::timestamptz
             WHERE organization_id = $1::uuid AND endpoint = $2`,
            [organizationId, endpoint, safeErr, now]
          );
          try {
            await db.query(`SAVEPOINT sp_staff_push_inv`);
            await db.query(
              `UPDATE staff_web_push_subscriptions SET status = 'INVALID', last_error = $3, updated_at = $4::timestamptz
               WHERE organization_id = $1::uuid AND endpoint = $2`,
              [organizationId, endpoint, safeErr, now]
            );
            await db.query(`RELEASE SAVEPOINT sp_staff_push_inv`);
          } catch {
            try { await db.query(`ROLLBACK TO SAVEPOINT sp_staff_push_inv`); } catch {}
          }
        });
      } catch (err: any) {
        console.error('[WebPush] Failed to mark subscription invalid on PostgreSQL:', err?.message || err);
      }
      return;
    }
    const db = getDb();
    db.prepare(
      `UPDATE customer_web_push_subscriptions SET status = 'INVALID', last_error = ?, updated_at = ?
       WHERE organization_id = ? AND endpoint = ?`
    ).run(safeErr, now, organizationId, endpoint);
    try {
      db.prepare(
        `UPDATE staff_web_push_subscriptions SET status = 'INVALID', last_error = ?, updated_at = ?
         WHERE organization_id = ? AND endpoint = ?`
      ).run(safeErr, now, organizationId, endpoint);
    } catch {}
  },

  // =========================================================================
  // STAFF CRM WEB PUSH SUBSCRIPTIONS & NOTIFICATION PREFERENCES (MIGRATION 0041)
  // =========================================================================

  async registerStaffSubscription(
    ctx: ScopeContext,
    input: {
      endpoint: string;
      p256dh: string;
      authSecret: string;
      deviceLabel?: string | null;
      userAgent?: string | null;
    }
  ): Promise<StaffWebPushSubscriptionRecord> {
    assertStaffContext(ctx);
    const userId = 'userId' in ctx && ctx.userId ? ctx.userId : null;
    if (!userId) {
      throw new TenantDomainError(401, 'STAFF_USER_REQUIRED', 'Authenticated staff user is required for browser push subscription.');
    }
    const validatedEndpoint = validateOutboundUrlSyntax(input.endpoint, {
      requireHttpsAlways: true,
      errorCode: 'INVALID_PUSH_ENDPOINT',
      label: 'Web Push subscription endpoint',
    });
    const id = `swpush_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const ownerRes = await db.query<{ user_id: string; status: string }>(
          `SELECT user_id, status FROM staff_web_push_subscriptions WHERE organization_id = $1::uuid AND endpoint = $2 LIMIT 1`,
          [ctx.organizationId, validatedEndpoint]
        );
        const owner = ownerRes.rows[0];
        if (owner && String(owner.user_id) !== String(userId) && owner.status === 'ACTIVE') {
          throw new TenantDomainError(
            409,
            'SUBSCRIPTION_OWNED_BY_OTHER_USER',
            'This browser push subscription is already bound to another staff account in this workspace.'
          );
        }
        const res = await db.query<any>(
          `INSERT INTO staff_web_push_subscriptions (
             id, organization_id, user_id, endpoint, p256dh, auth_secret, device_label, user_agent, status, created_at, updated_at
           ) VALUES ($1, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, 'ACTIVE', $9::timestamptz, $9::timestamptz)
           ON CONFLICT (organization_id, endpoint) DO UPDATE SET
             user_id = EXCLUDED.user_id,
             p256dh = EXCLUDED.p256dh,
             auth_secret = EXCLUDED.auth_secret,
             device_label = EXCLUDED.device_label,
             user_agent = EXCLUDED.user_agent,
             status = 'ACTIVE',
             last_error = NULL,
             updated_at = EXCLUDED.updated_at
           RETURNING *`,
          [id, ctx.organizationId, userId, validatedEndpoint, input.p256dh, input.authSecret, input.deviceLabel ?? null, input.userAgent ?? null, now]
        );
        return mapStaffSubRow(res.rows[0]);
      });
    }

    const db = getDb();
    const owner = db
      .prepare(`SELECT user_id, status FROM staff_web_push_subscriptions WHERE organization_id = ? AND endpoint = ?`)
      .get(ctx.organizationId, validatedEndpoint) as { user_id: string; status: string } | undefined;
    if (owner && owner.user_id !== userId && owner.status === 'ACTIVE') {
      throw new TenantDomainError(
        409,
        'SUBSCRIPTION_OWNED_BY_OTHER_USER',
        'This browser push subscription is already bound to another staff account in this workspace.'
      );
    }
    db.prepare(
      `INSERT INTO staff_web_push_subscriptions (
         id, organization_id, user_id, endpoint, p256dh, auth_secret, device_label, user_agent, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)
       ON CONFLICT(organization_id, endpoint) DO UPDATE SET
         user_id = excluded.user_id,
         p256dh = excluded.p256dh,
         auth_secret = excluded.auth_secret,
         device_label = excluded.device_label,
         user_agent = excluded.user_agent,
         status = 'ACTIVE',
         last_error = NULL,
         updated_at = excluded.updated_at`
    ).run(id, ctx.organizationId, userId, validatedEndpoint, input.p256dh, input.authSecret, input.deviceLabel ?? null, input.userAgent ?? null, now, now);

    const row = db
      .prepare(`SELECT * FROM staff_web_push_subscriptions WHERE organization_id = ? AND endpoint = ?`)
      .get(ctx.organizationId, validatedEndpoint);
    return mapStaffSubRow(row);
  },

  async unsubscribeStaff(ctx: ScopeContext, endpoint?: string): Promise<number> {
    assertStaffContext(ctx);
    const userId = 'userId' in ctx && ctx.userId ? ctx.userId : null;
    if (!userId) return 0;
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = endpoint
          ? await db.query(
              `UPDATE staff_web_push_subscriptions SET status = 'OPTED_OUT', updated_at = $4::timestamptz
               WHERE organization_id = $1::uuid AND user_id = $2::uuid AND endpoint = $3`,
              [ctx.organizationId, userId, endpoint, now]
            )
          : await db.query(
              `UPDATE staff_web_push_subscriptions SET status = 'OPTED_OUT', updated_at = $3::timestamptz
               WHERE organization_id = $1::uuid AND user_id = $2::uuid`,
              [ctx.organizationId, userId, now]
            );
        return res.rowCount || 0;
      });
    }
    const db = getDb();
    const info = endpoint
      ? db
          .prepare(
            `UPDATE staff_web_push_subscriptions SET status = 'OPTED_OUT', updated_at = ?
             WHERE organization_id = ? AND user_id = ? AND endpoint = ?`
          )
          .run(now, ctx.organizationId, userId, endpoint)
      : db
          .prepare(
            `UPDATE staff_web_push_subscriptions SET status = 'OPTED_OUT', updated_at = ?
             WHERE organization_id = ? AND user_id = ?`
          )
          .run(now, ctx.organizationId, userId);
    return info.changes;
  },

  async listActiveStaffSubscriptions(ctx: ScopeContext, targetUserId?: string | null): Promise<StaffWebPushSubscriptionRecord[]> {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        try {
          await db.query(`SAVEPOINT sp_list_staff_subs`);
          const res = targetUserId
            ? await db.query<any>(
                `SELECT * FROM staff_web_push_subscriptions
                 WHERE organization_id = $1::uuid AND user_id = $2::uuid AND status = 'ACTIVE'
                 ORDER BY updated_at DESC LIMIT 20`,
                [ctx.organizationId, targetUserId]
              )
            : await db.query<any>(
                `SELECT * FROM staff_web_push_subscriptions
                 WHERE organization_id = $1::uuid AND status = 'ACTIVE'
                 ORDER BY updated_at DESC LIMIT 50`,
                [ctx.organizationId]
              );
          await db.query(`RELEASE SAVEPOINT sp_list_staff_subs`);
          return res.rows.map(mapStaffSubRow);
        } catch {
          try { await db.query(`ROLLBACK TO SAVEPOINT sp_list_staff_subs`); } catch {}
          return [];
        }
      });
    }
    try {
      const db = getDb();
      const rows = targetUserId
        ? (db
            .prepare(
              `SELECT * FROM staff_web_push_subscriptions
               WHERE organization_id = ? AND user_id = ? AND status = 'ACTIVE'
               ORDER BY updated_at DESC LIMIT 20`
            )
            .all(ctx.organizationId, targetUserId) as any[])
        : (db
            .prepare(
              `SELECT * FROM staff_web_push_subscriptions
               WHERE organization_id = ? AND status = 'ACTIVE'
               ORDER BY updated_at DESC LIMIT 50`
            )
            .all(ctx.organizationId) as any[]);
      return rows.map(mapStaffSubRow);
    } catch {
      return [];
    }
  },

  async getStaffPreferences(ctx: ScopeContext, targetUserId?: string): Promise<StaffNotificationPreferences> {
    assertStaffContext(ctx);
    const userId = targetUserId || ('userId' in ctx && ctx.userId ? ctx.userId : '');
    const fallback: StaffNotificationPreferences = {
      organizationId: ctx.organizationId,
      userId,
      inAppEnabled: true,
      pushEnabled: true,
      soundEnabled: false,
      categories: { ...DEFAULT_STAFF_NOTIFICATION_CATEGORIES },
      updatedAt: null,
    };
    if (!userId) return fallback;

    let row: any = null;
    if (isPostgresEnabled()) {
      row = await runScopedRead(ctx, async db => {
        try {
          await db.query(`SAVEPOINT sp_staff_prefs`);
          const r = await db.query<any>(
            `SELECT * FROM staff_notification_preferences WHERE organization_id = $1::uuid AND user_id = $2::uuid LIMIT 1`,
            [ctx.organizationId, userId]
          );
          await db.query(`RELEASE SAVEPOINT sp_staff_prefs`);
          return r.rows[0] || null;
        } catch {
          try { await db.query(`ROLLBACK TO SAVEPOINT sp_staff_prefs`); } catch {}
          return null;
        }
      });
    } else {
      try {
        row = getDb()
          .prepare(`SELECT * FROM staff_notification_preferences WHERE organization_id = ? AND user_id = ?`)
          .get(ctx.organizationId, userId);
      } catch {
        row = null;
      }
    }
    if (!row) return fallback;
    const parsedCats =
      row.categories_json && typeof row.categories_json === 'object'
        ? row.categories_json
        : typeof row.categories_json === 'string'
        ? (() => {
            try { return JSON.parse(row.categories_json); } catch { return {}; }
          })()
        : {};
    return {
      organizationId: ctx.organizationId,
      userId,
      inAppEnabled: Boolean(row.in_app_enabled),
      pushEnabled: Boolean(row.push_enabled),
      soundEnabled: Boolean(row.sound_enabled),
      categories: { ...DEFAULT_STAFF_NOTIFICATION_CATEGORIES, ...parsedCats },
      updatedAt: row.updated_at ? String(row.updated_at) : null,
    };
  },

  async updateStaffPreferences(
    ctx: ScopeContext,
    patch: {
      inAppEnabled?: boolean;
      pushEnabled?: boolean;
      soundEnabled?: boolean;
      categories?: Partial<StaffNotificationCategories>;
    }
  ): Promise<StaffNotificationPreferences> {
    assertStaffContext(ctx);
    const userId = 'userId' in ctx && ctx.userId ? ctx.userId : null;
    if (!userId) {
      throw new TenantDomainError(401, 'STAFF_USER_REQUIRED', 'Authenticated staff user is required.');
    }
    const current = await this.getStaffPreferences(ctx, userId);
    const next: StaffNotificationPreferences = {
      organizationId: ctx.organizationId,
      userId,
      inAppEnabled: patch.inAppEnabled !== undefined ? Boolean(patch.inAppEnabled) : current.inAppEnabled,
      pushEnabled: patch.pushEnabled !== undefined ? Boolean(patch.pushEnabled) : current.pushEnabled,
      soundEnabled: patch.soundEnabled !== undefined ? Boolean(patch.soundEnabled) : current.soundEnabled,
      categories: { ...current.categories, ...(patch.categories || {}) },
      updatedAt: new Date().toISOString(),
    };

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO staff_notification_preferences (
             organization_id, user_id, in_app_enabled, push_enabled, sound_enabled, categories_json, updated_at
           ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::jsonb, $7::timestamptz)
           ON CONFLICT (organization_id, user_id) DO UPDATE SET
             in_app_enabled = EXCLUDED.in_app_enabled,
             push_enabled = EXCLUDED.push_enabled,
             sound_enabled = EXCLUDED.sound_enabled,
             categories_json = EXCLUDED.categories_json,
             updated_at = EXCLUDED.updated_at`,
          [ctx.organizationId, userId, next.inAppEnabled, next.pushEnabled, next.soundEnabled, JSON.stringify(next.categories), next.updatedAt]
        );
      });
    } else {
      getDb()
        .prepare(
          `INSERT INTO staff_notification_preferences (
             organization_id, user_id, in_app_enabled, push_enabled, sound_enabled, categories_json, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(organization_id, user_id) DO UPDATE SET
             in_app_enabled = excluded.in_app_enabled,
             push_enabled = excluded.push_enabled,
             sound_enabled = excluded.sound_enabled,
             categories_json = excluded.categories_json,
             updated_at = excluded.updated_at`
        )
        .run(
          ctx.organizationId,
          userId,
          next.inAppEnabled ? 1 : 0,
          next.pushEnabled ? 1 : 0,
          next.soundEnabled ? 1 : 0,
          JSON.stringify(next.categories),
          next.updatedAt
        );
    }
    return next;
  },

  async touchSubscriptionDelivered(organizationId: string, endpoint: string) {
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      try {
        await withPostgresTransaction({ tenantContext: { organizationId, source: 'system' } }, async db => {
          await db.query(
            `UPDATE customer_web_push_subscriptions
             SET last_delivered_at = $3::timestamptz, last_error = NULL, updated_at = $3::timestamptz
             WHERE organization_id = $1::uuid AND endpoint = $2 AND status = 'ACTIVE'`,
            [organizationId, endpoint, now]
          );
          try {
            await db.query(`SAVEPOINT sp_staff_push_deliv`);
            await db.query(
              `UPDATE staff_web_push_subscriptions
               SET last_delivered_at = $3::timestamptz, last_error = NULL, updated_at = $3::timestamptz
               WHERE organization_id = $1::uuid AND endpoint = $2 AND status = 'ACTIVE'`,
              [organizationId, endpoint, now]
            );
            await db.query(`RELEASE SAVEPOINT sp_staff_push_deliv`);
          } catch {
            try { await db.query(`ROLLBACK TO SAVEPOINT sp_staff_push_deliv`); } catch {}
          }
        });
      } catch {}
      return;
    }
    try {
      const db = getDb();
      db.prepare(
        `UPDATE customer_web_push_subscriptions
         SET last_delivered_at = ?, last_error = NULL, updated_at = ?
         WHERE organization_id = ? AND endpoint = ? AND status = 'ACTIVE'`
      ).run(now, now, organizationId, endpoint);
      try {
        db.prepare(
          `UPDATE staff_web_push_subscriptions
           SET last_delivered_at = ?, last_error = NULL, updated_at = ?
           WHERE organization_id = ? AND endpoint = ? AND status = 'ACTIVE'`
        ).run(now, now, organizationId, endpoint);
      } catch {}
    } catch {}
  },

  /**
   * Records authenticated, replay-protected client/service-worker push telemetry events
   * (`SERVICE_WORKER_RECEIVED`, `NOTIFICATION_DISPLAY_REQUEST_SUCCEEDED`, `NOTIFICATION_CLICKED`).
   * Strictly scoped to the organizationId & messageId signed inside the receipt token.
   */
  async recordClientPushTelemetry(input: {
    receiptToken: string;
    event: string;
    nowSec?: number;
  }): Promise<{
    accepted: boolean;
    deduplicated: boolean;
    event?: ClientPushTelemetryEventType;
    reason?: string;
  }> {
    if (!ALLOWED_CLIENT_PUSH_TELEMETRY_EVENTS.has(input.event as ClientPushTelemetryEventType)) {
      return { accepted: false, deduplicated: false, reason: 'UNSUPPORTED_TELEMETRY_EVENT' };
    }
    const verified = verifyPushTelemetryToken(input.receiptToken, input.nowSec);
    if (!verified.valid) {
      return { accepted: false, deduplicated: false, reason: verified.reason };
    }

    const eventType = input.event as ClientPushTelemetryEventType;
    const providerEventId = `ptel:${verified.jti}:${eventType}`;
    const now = new Date().toISOString();
    const detail =
      eventType === 'SERVICE_WORKER_RECEIVED'
        ? 'Service worker received push payload.'
        : eventType === 'NOTIFICATION_DISPLAY_REQUEST_SUCCEEDED'
          ? 'Service worker showNotification() request resolved (OS banner visibility depends on device settings).'
          : 'Recipient clicked the browser notification.';

    if (isPostgresEnabled()) {
      return withPostgresTransaction(
        { tenantContext: { organizationId: verified.organizationId, source: 'system' } },
        async db => {
          const msgRes = await db.query<{ status: string }>(
            `SELECT status FROM comm_outbox_messages WHERE id = $1 AND organization_id = $2::uuid LIMIT 1`,
            [verified.messageId, verified.organizationId]
          );
          if (!msgRes.rows[0]) {
            return { accepted: false, deduplicated: false, reason: 'MESSAGE_NOT_FOUND' };
          }
          const insRes = await db.query<{ id: string }>(
            `INSERT INTO comm_outbox_events (
               id, organization_id, message_id, previous_status, new_status, event_source, provider_event_id, detail, metadata_json, created_at
             ) VALUES ($1, $2::uuid, $3, $4, $5, 'SERVICE_WORKER', $6, $7, $8::jsonb, $9::timestamptz)
             ON CONFLICT (organization_id, provider_event_id) WHERE provider_event_id IS NOT NULL DO NOTHING
             RETURNING id`,
            [
              `coev_${crypto.randomUUID().slice(0, 12)}`,
              verified.organizationId,
              verified.messageId,
              msgRes.rows[0].status,
              eventType,
              providerEventId,
              detail,
              JSON.stringify({ telemetryEvent: eventType }),
              now,
            ]
          );
          return { accepted: true, deduplicated: insRes.rows.length === 0, event: eventType };
        }
      );
    }

    const db = getDb();
    const msgRow = db
      .prepare(`SELECT status FROM comm_outbox_messages WHERE id = ? AND organization_id = ? LIMIT 1`)
      .get(verified.messageId, verified.organizationId) as { status: string } | undefined;
    if (!msgRow) {
      return { accepted: false, deduplicated: false, reason: 'MESSAGE_NOT_FOUND' };
    }
    const existing = db
      .prepare(
        `SELECT id FROM comm_outbox_events
         WHERE organization_id = ? AND message_id = ? AND provider_event_id = ?
         LIMIT 1`
      )
      .get(verified.organizationId, verified.messageId, providerEventId);
    if (existing) {
      return { accepted: true, deduplicated: true, event: eventType };
    }
    db.prepare(
      `INSERT INTO comm_outbox_events (
         id, organization_id, message_id, previous_status, new_status, event_source, provider_event_id, detail, metadata_json, created_at
       ) VALUES (?, ?, ?, ?, ?, 'SERVICE_WORKER', ?, ?, ?, ?)`
    ).run(
      `coev_${crypto.randomUUID().slice(0, 12)}`,
      verified.organizationId,
      verified.messageId,
      msgRow.status,
      eventType,
      providerEventId,
      detail,
      JSON.stringify({ telemetryEvent: eventType }),
      now
    );
    return { accepted: true, deduplicated: false, event: eventType };
  },

  async recordSubscriptionDeliveryError(organizationId: string, endpoint: string, errorMessage: string) {
    const now = new Date().toISOString();
    const safeErr = errorMessage.slice(0, 240);
    if (isPostgresEnabled()) {
      try {
        await withPostgresTransaction({ tenantContext: { organizationId, source: 'system' } }, async db => {
          await db.query(
            `UPDATE customer_web_push_subscriptions SET last_error = $3, updated_at = $4::timestamptz
             WHERE organization_id = $1::uuid AND endpoint = $2 AND status = 'ACTIVE'`,
            [organizationId, endpoint, safeErr, now]
          );
        });
      } catch {}
      return;
    }
    try {
      getDb()
        .prepare(
          `UPDATE customer_web_push_subscriptions SET last_error = ?, updated_at = ?
           WHERE organization_id = ? AND endpoint = ? AND status = 'ACTIVE'`
        )
        .run(safeErr, now, organizationId, endpoint);
    } catch {}
  },

  /**
   * Returns truthful, secret-free customer push delivery diagnostics scoped strictly to
   * `(ctx.organizationId, customerId)`. Never exposes endpoints, p256dh/auth keys, or VAPID secrets.
   * Tracks every registered device independently and aggregates customer-level status truthfully:
   * - DELIVERY_ACCEPTED when >=1 device accepted (with `partialFailure: true` if another device failed)
   * - DELIVERY_PENDING when 0 accepted and >=1 pending/retrying
   * - DELIVERY_FAILED when all devices failed terminally
   * Explicitly distinguishes `DELIVERY_ACCEPTED` (push service HTTP 2xx) from OS display confirmation.
   */
  async getCustomerPushDiagnostics(
    ctx: ScopeContext,
    customerId: string
  ): Promise<{
    vapidConfigured: boolean;
    vapidReady: boolean;
    vapidDiagnostic: string | null;
    fcmConfigured: boolean;
    fcmReady: boolean;
    fcmDiagnostic: string | null;
    activeDeviceCount: number;
    activeFcmDeviceCount: number;
    invalidFcmDeviceCount: number;
    invalidDeviceCount: number;
    optedOutDeviceCount: number;
    totalEligibleDevices: number;
    successfulProviderAcceptances: number;
    failedDevices: number;
    pendingRetries: number;
    expiredSubscriptions: number;
    fallbackAttempts: { total: number; pending: number; accepted: number; failed: number };
    terminalFailures: number;
    partialFailure: boolean;
    lastSubscriptionError: string | null;
    deliveryStatus: 'DELIVERY_PENDING' | 'DELIVERY_ACCEPTED' | 'DELIVERY_FAILED' | 'NONE';
    deliveryCounts: { pending: number; accepted: number; failed: number };
    displayVerifiedByOs: false;
    lastAttemptAt: string | null;
    lastAcceptedAt: string | null;
    lastDeliveryErrorCode: string | null;
    lastDeliveryError: string | null;
    devices: PerDevicePushDiagnostic[];
    latestNotificationLifecycle: NotificationLifecycleStages | null;
    telemetry: {
      swReceivedCount: number;
      displayRequestSucceededCount: number;
      clickedCount: number;
    };
    activeTransport: 'FCM' | 'VAPID' | 'BOTH' | 'NONE';
    honestDeliveryStage:
      | 'DEVICE_NOT_REGISTERED'
      | 'TOKEN_ACTIVE'
      | 'QUEUED'
      | 'PROCESSING'
      | 'PROVIDER_ACCEPTED'
      | 'DELIVERY_UNCONFIRMED'
      | 'DISPLAY_REQUESTED'
      | 'CLICKED'
      | 'FAILED'
      | 'SUPPRESSED';
    worker: {
      workerStatus: 'WORKER_RUNNING' | 'WORKER_DEGRADED' | 'WORKER_NOT_RUNNING';
      activeWorkers: number;
      staleWorkers: number;
      inProcessRunning: boolean;
      lastHeartbeatAt: string | null;
      queueDepth: { pending: number; processing: number; retryWait: number; failedDeadLetter: number };
      diagnosticMessage: string | null;
    };
  }> {
    assertStaffContext(ctx);
    const vapid = getRuntimeVapidKeys();
    const isProd = process.env.NODE_ENV === 'production';
    const vapidReady = isProd ? vapid.productionReady : Boolean(vapid.publicKey && vapid.privateKeyPem);
    const fcmStatus = await import('./fcmPushService.ts')
      .then(m => m.getFcmRuntimeStatus())
      .catch(() => ({
        configured: false,
        productionReady: false,
        projectId: null,
        credentialSource: 'NONE' as const,
        diagnosticMessage: null,
      }));

    let activeDeviceCount = 0;
    let invalidDeviceCount = 0;
    let optedOutDeviceCount = 0;
    let activeFcmDeviceCount = 0;
    let invalidFcmDeviceCount = 0;
    let lastSubscriptionError: string | null = null;
    let fcmRows: Array<{
      id: string;
      device_label: string | null;
      platform: string | null;
      status: string;
      last_accepted_at: string | null;
      last_error_code: string | null;
      last_error_message: string | null;
      updated_at: string | null;
    }> = [];
    let subRows: Array<{
      id: string;
      endpoint: string;
      device_label: string | null;
      status: string;
      last_delivered_at: string | null;
      last_error: string | null;
      updated_at: string | null;
    }> = [];
    let recentMsgs: Array<{
      id: string;
      channel: string;
      recipient_address: string;
      payload_json: any;
      status: string;
      attempt_count: number;
      error_code: string | null;
      error_message: string | null;
      sent_at: string | null;
      updated_at: string | null;
      created_at: string | null;
    }> = [];
    let latestNotifRow: {
      id: string;
      is_read: boolean | number;
      outbox_message_id: string | null;
      created_at: string;
    } | null = null;
    const swEventsByMessageId = new Map<string, Set<string>>();
    let swReceivedCount = 0;
    let displayRequestSucceededCount = 0;
    let clickedCount = 0;

    if (isPostgresEnabled()) {
      await runScopedRead(ctx, async db => {
        const subRes = await db.query<any>(
          `SELECT id, endpoint, device_label, status, last_delivered_at, last_error, updated_at
           FROM customer_web_push_subscriptions
           WHERE organization_id = $1::uuid AND customer_id = $2
           ORDER BY updated_at DESC LIMIT 25`,
          [ctx.organizationId, customerId]
        );
        subRows = subRes.rows;

        try {
          await db.query(`SAVEPOINT sp_diag_fcm_tokens`);
          const fcmRes = await db.query<any>(
            `SELECT id, device_label, platform, status, last_accepted_at, last_error_code, last_error_message, updated_at
             FROM customer_fcm_tokens
             WHERE organization_id = $1::uuid AND customer_id = $2
             ORDER BY updated_at DESC LIMIT 25`,
            [ctx.organizationId, customerId]
          );
          await db.query(`RELEASE SAVEPOINT sp_diag_fcm_tokens`);
          fcmRows = fcmRes.rows;
        } catch {
          try { await db.query(`ROLLBACK TO SAVEPOINT sp_diag_fcm_tokens`); } catch {}
          fcmRows = [];
        }

        const msgRes = await db.query<any>(
          `SELECT id, channel, recipient_address, payload_json, status, attempt_count, error_code, error_message, sent_at, updated_at, created_at
           FROM comm_outbox_messages
           WHERE organization_id = $1::uuid AND customer_id = $2
             AND (channel = 'WEB_PUSH' OR payload_json->>'isFallback' = 'true')
           ORDER BY created_at DESC LIMIT 40`,
          [ctx.organizationId, customerId]
        );
        recentMsgs = msgRes.rows;

        const notifRes = await db.query<any>(
          `SELECT id, is_read, outbox_message_id, created_at
           FROM viyaan_notifications
           WHERE organization_id = $1::uuid AND audience_type = 'CUSTOMER' AND customer_id = $2
           ORDER BY created_at DESC LIMIT 1`,
          [ctx.organizationId, customerId]
        );
        latestNotifRow = notifRes.rows[0] || null;

        const pushMsgIds = recentMsgs.filter(m => m.channel === 'WEB_PUSH').map(m => m.id);
        if (pushMsgIds.length > 0) {
          const evRes = await db.query<{ message_id: string; new_status: string }>(
            `SELECT message_id, new_status
             FROM comm_outbox_events
             WHERE organization_id = $1::uuid
               AND message_id = ANY($2::text[])
               AND event_source = 'SERVICE_WORKER'`,
            [ctx.organizationId, pushMsgIds]
          );
          for (const ev of evRes.rows) {
            if (!swEventsByMessageId.has(ev.message_id)) swEventsByMessageId.set(ev.message_id, new Set());
            swEventsByMessageId.get(ev.message_id)!.add(ev.new_status);
            if (ev.new_status === 'SERVICE_WORKER_RECEIVED') swReceivedCount++;
            if (ev.new_status === 'NOTIFICATION_DISPLAY_REQUEST_SUCCEEDED') displayRequestSucceededCount++;
            if (ev.new_status === 'NOTIFICATION_CLICKED') clickedCount++;
          }
        }
      });
    } else {
      const db = getDb();
      subRows = db
        .prepare(
          `SELECT id, endpoint, device_label, status, last_delivered_at, last_error, updated_at
           FROM customer_web_push_subscriptions
           WHERE organization_id = ? AND customer_id = ?
           ORDER BY updated_at DESC LIMIT 25`
        )
        .all(ctx.organizationId, customerId) as any[];

      try {
        fcmRows = db
          .prepare(
            `SELECT id, device_label, platform, status, last_accepted_at, last_error_code, last_error_message, updated_at
             FROM customer_fcm_tokens
             WHERE organization_id = ? AND customer_id = ?
             ORDER BY updated_at DESC LIMIT 25`
          )
          .all(ctx.organizationId, customerId) as any[];
      } catch {
        fcmRows = [];
      }

      recentMsgs = db
        .prepare(
          `SELECT id, channel, recipient_address, payload_json, status, attempt_count, error_code, error_message, sent_at, updated_at, created_at
           FROM comm_outbox_messages
           WHERE organization_id = ? AND customer_id = ?
             AND (channel = 'WEB_PUSH' OR payload_json LIKE '%"isFallback":true%')
           ORDER BY created_at DESC LIMIT 40`
        )
        .all(ctx.organizationId, customerId) as any[];

      latestNotifRow = (db
        .prepare(
          `SELECT id, is_read, outbox_message_id, created_at
           FROM viyaan_notifications
           WHERE organization_id = ? AND audience_type = 'CUSTOMER' AND customer_id = ?
           ORDER BY created_at DESC LIMIT 1`
        )
        .get(ctx.organizationId, customerId) as any) || null;

      const pushMsgIds = recentMsgs.filter(m => m.channel === 'WEB_PUSH').map(m => m.id);
      if (pushMsgIds.length > 0) {
        const ph = pushMsgIds.map(() => '?').join(',');
        const evRows = db
          .prepare(
            `SELECT message_id, new_status
             FROM comm_outbox_events
             WHERE organization_id = ? AND message_id IN (${ph}) AND event_source = 'SERVICE_WORKER'`
          )
          .all(ctx.organizationId, ...pushMsgIds) as Array<{ message_id: string; new_status: string }>;
        for (const ev of evRows) {
          if (!swEventsByMessageId.has(ev.message_id)) swEventsByMessageId.set(ev.message_id, new Set());
          swEventsByMessageId.get(ev.message_id)!.add(ev.new_status);
          if (ev.new_status === 'SERVICE_WORKER_RECEIVED') swReceivedCount++;
          if (ev.new_status === 'NOTIFICATION_DISPLAY_REQUEST_SUCCEEDED') displayRequestSucceededCount++;
          if (ev.new_status === 'NOTIFICATION_CLICKED') clickedCount++;
        }
      }
    }

    const subById = new Map<string, (typeof subRows)[number]>();
    const subByEndpoint = new Map<string, (typeof subRows)[number]>();
    const fcmById = new Map<string, (typeof fcmRows)[number]>();
    for (const r of subRows) {
      subById.set(String(r.id), r);
      subByEndpoint.set(String(r.endpoint), r);
      const st = String(r.status || '').toUpperCase();
      if (st === 'ACTIVE') activeDeviceCount++;
      else if (st === 'INVALID') invalidDeviceCount++;
      else if (st === 'OPTED_OUT') optedOutDeviceCount++;
      if (!lastSubscriptionError && r.last_error) {
        lastSubscriptionError = sanitizePushProviderError(String(r.last_error), 0).replace(/^Web Push endpoint returned HTTP 0:\s*/, '');
      }
    }
    for (const fr of fcmRows) {
      fcmById.set(String(fr.id), fr);
      const st = String(fr.status || '').toUpperCase();
      if (st === 'ACTIVE') activeFcmDeviceCount++;
      else if (st === 'INVALID') invalidFcmDeviceCount++;
      if (!lastSubscriptionError && fr.last_error_message) {
        lastSubscriptionError = sanitizePushProviderError(String(fr.last_error_message), 0).replace(/^Web Push endpoint returned HTTP 0:\s*/, '');
      }
    }

    const parseMsgPayload = (raw: any): Record<string, any> => {
      if (raw && typeof raw === 'object') return raw;
      if (typeof raw === 'string') {
        try { return JSON.parse(raw); } catch { return {}; }
      }
      return {};
    };

    const pushMsgs: Array<(typeof recentMsgs)[number] & { parsedPayload: Record<string, any> }> = [];
    const fallbackAttempts = { total: 0, pending: 0, accepted: 0, failed: 0 };

    for (const m of recentMsgs) {
      const parsedPayload = parseMsgPayload(m.payload_json);
      if (m.channel !== 'WEB_PUSH' && parsedPayload.isFallback === true) {
        fallbackAttempts.total++;
        const st = String(m.status || '').toUpperCase();
        if (st === 'PENDING' || st === 'PROCESSING' || st === 'RETRY_WAIT') fallbackAttempts.pending++;
        else if (st === 'SENT' || st === 'DELIVERED') fallbackAttempts.accepted++;
        else if (st === 'FAILED' || st === 'SUPPRESSED') fallbackAttempts.failed++;
        continue;
      }
      if (m.channel === 'WEB_PUSH') {
        pushMsgs.push({ ...m, parsedPayload });
      }
    }

    let pending = 0;
    let pendingRetries = 0;
    let accepted = 0;
    let failed = 0;
    let terminalFailures = 0;
    let lastAttemptAt: string | null = null;
    let lastAcceptedAt: string | null = null;
    let lastDeliveryErrorCode: string | null = null;
    let lastDeliveryError: string | null = null;

    // Track latest per-device delivery independently (keyed by subscriptionId when available, else fallback bucket)
    const latestMsgBySubId = new Map<string, (typeof pushMsgs)[number]>();
    for (const m of pushMsgs) {
      const st = String(m.status || '').toUpperCase();
      if (st === 'PENDING' || st === 'PROCESSING' || st === 'RETRY_WAIT') {
        pending++;
        if (st === 'RETRY_WAIT') pendingRetries++;
      } else if (st === 'SENT' || st === 'DELIVERED') {
        accepted++;
        if (!lastAcceptedAt && (m.sent_at || m.updated_at)) {
          lastAcceptedAt = String(m.sent_at || m.updated_at);
        }
      } else if (st === 'FAILED' || st === 'SUPPRESSED') {
        failed++;
        if (st === 'FAILED') terminalFailures++;
        if (!lastDeliveryError && (m.error_message || m.error_code)) {
          lastDeliveryErrorCode = m.error_code ? String(m.error_code) : null;
          lastDeliveryError = sanitizePushProviderError(String(m.error_message || m.error_code || ''), 0)
            .replace(/^Web Push endpoint returned HTTP 0:\s*/, '');
        }
      }
      if (!lastAttemptAt && (m.updated_at || m.created_at)) {
        lastAttemptAt = String(m.updated_at || m.created_at);
      }

      const matchedFcm =
        (typeof m.parsedPayload.fcmTokenId === 'string' && fcmById.get(m.parsedPayload.fcmTokenId)) ||
        (String(m.recipient_address).startsWith('fcm:') ? fcmById.get(String(m.recipient_address).slice(4)) : null) ||
        null;
      const matchedSub =
        !matchedFcm &&
        ((typeof m.parsedPayload.subscriptionId === 'string' && subById.get(m.parsedPayload.subscriptionId)) ||
          subByEndpoint.get(String(m.recipient_address)) ||
          null);
      const devKey = matchedFcm
        ? `fcm:${String(matchedFcm.id)}`
        : matchedSub
          ? String(matchedSub.id)
          : `unmatched:${m.id}`;
      if (!latestMsgBySubId.has(devKey)) {
        latestMsgBySubId.set(devKey, m);
      }
    }

    // Build secret-free independent per-device diagnostics (ZERO raw endpoints, FCM tokens, or keys)
    const devices: PerDevicePushDiagnostic[] = [
      ...subRows.map(sub => {
        const subId = String(sub.id);
        const latestDevMsg = latestMsgBySubId.get(subId) || null;
        const st = latestDevMsg ? String(latestDevMsg.status || '').toUpperCase() : '';
        const devDeliveryStatus: PerDevicePushDiagnostic['deliveryStatus'] = !latestDevMsg
          ? 'NONE'
          : st === 'SENT' || st === 'DELIVERED'
            ? 'DELIVERY_ACCEPTED'
            : st === 'PENDING' || st === 'PROCESSING' || st === 'RETRY_WAIT'
              ? 'DELIVERY_PENDING'
              : 'DELIVERY_FAILED';
        const swEvs = latestDevMsg ? swEventsByMessageId.get(latestDevMsg.id) : undefined;
        const rawErr = latestDevMsg?.error_message || sub.last_error || null;
        return {
          subscriptionId: subId,
          provider: 'VAPID' as const,
          deviceLabel: sub.device_label ? String(sub.device_label) : 'Browser Device',
          subscriptionStatus: (['ACTIVE', 'INVALID', 'OPTED_OUT'].includes(String(sub.status || '').toUpperCase())
            ? String(sub.status).toUpperCase()
            : 'UNKNOWN') as PerDevicePushDiagnostic['subscriptionStatus'],
          deliveryStatus: devDeliveryStatus,
          attemptCount: latestDevMsg ? Number(latestDevMsg.attempt_count || 0) : 0,
          lastAttemptAt: latestDevMsg ? String(latestDevMsg.updated_at || latestDevMsg.created_at || '') || null : null,
          lastAcceptedAt:
            (latestDevMsg && (st === 'SENT' || st === 'DELIVERED') && (latestDevMsg.sent_at || latestDevMsg.updated_at))
              ? String(latestDevMsg.sent_at || latestDevMsg.updated_at)
              : sub.last_delivered_at
                ? String(sub.last_delivered_at)
                : null,
          lastErrorCode: latestDevMsg?.error_code ? String(latestDevMsg.error_code) : null,
          lastError: rawErr
            ? sanitizePushProviderError(String(rawErr), 0).replace(/^Web Push endpoint returned HTTP 0:\s*/, '')
            : null,
          swReceived: Boolean(swEvs?.has('SERVICE_WORKER_RECEIVED')),
          displayRequested: Boolean(swEvs?.has('NOTIFICATION_DISPLAY_REQUEST_SUCCEEDED')),
          clicked: Boolean(swEvs?.has('NOTIFICATION_CLICKED')),
        };
      }),
      ...fcmRows.map(fr => {
        const fcmId = String(fr.id);
        const latestDevMsg = latestMsgBySubId.get(`fcm:${fcmId}`) || null;
        const st = latestDevMsg ? String(latestDevMsg.status || '').toUpperCase() : '';
        const devDeliveryStatus: PerDevicePushDiagnostic['deliveryStatus'] = !latestDevMsg
          ? 'NONE'
          : st === 'SENT' || st === 'DELIVERED'
            ? 'DELIVERY_ACCEPTED'
            : st === 'PENDING' || st === 'PROCESSING' || st === 'RETRY_WAIT'
              ? 'DELIVERY_PENDING'
              : 'DELIVERY_FAILED';
        const swEvs = latestDevMsg ? swEventsByMessageId.get(latestDevMsg.id) : undefined;
        const rawErr = latestDevMsg?.error_message || fr.last_error_message || null;
        const rawSubStatus = String(fr.status || '').toUpperCase();
        const mappedStatus: PerDevicePushDiagnostic['subscriptionStatus'] =
          rawSubStatus === 'ACTIVE'
            ? 'ACTIVE'
            : rawSubStatus === 'INVALID'
              ? 'INVALID'
              : rawSubStatus === 'REVOKED' || rawSubStatus === 'REPLACED'
                ? 'OPTED_OUT'
                : 'UNKNOWN';
        return {
          subscriptionId: fcmId,
          provider: 'FCM' as const,
          deviceLabel: fr.device_label ? String(fr.device_label) : 'Android / Web Browser (FCM)',
          subscriptionStatus: mappedStatus,
          deliveryStatus: devDeliveryStatus,
          attemptCount: latestDevMsg ? Number(latestDevMsg.attempt_count || 0) : 0,
          lastAttemptAt: latestDevMsg ? String(latestDevMsg.updated_at || latestDevMsg.created_at || '') || null : null,
          lastAcceptedAt:
            (latestDevMsg && (st === 'SENT' || st === 'DELIVERED') && (latestDevMsg.sent_at || latestDevMsg.updated_at))
              ? String(latestDevMsg.sent_at || latestDevMsg.updated_at)
              : fr.last_accepted_at
                ? String(fr.last_accepted_at)
                : null,
          lastErrorCode: latestDevMsg?.error_code ? String(latestDevMsg.error_code) : (fr.last_error_code ? String(fr.last_error_code) : null),
          lastError: rawErr
            ? sanitizePushProviderError(String(rawErr), 0).replace(/^Web Push endpoint returned HTTP 0:\s*/, '')
            : null,
          swReceived: Boolean(swEvs?.has('SERVICE_WORKER_RECEIVED')),
          displayRequested: Boolean(swEvs?.has('NOTIFICATION_DISPLAY_REQUEST_SUCCEEDED')),
          clicked: Boolean(swEvs?.has('NOTIFICATION_CLICKED')),
        };
      }),
    ];

    const failedDevices = devices.filter(
      d => d.deliveryStatus === 'DELIVERY_FAILED' || d.subscriptionStatus === 'INVALID'
    ).length;

    // Aggregate customer-level status across ALL sibling device deliveries of the latest logical notification
    // (so Android succeeding + Windows failing truthfully reports DELIVERY_ACCEPTED + partialFailure: true)
    let aggCounts = { accepted: 0, pending: 0, failed: 0 };
    if (pushMsgs.length > 0) {
      const latestLogicalNotifId =
        typeof pushMsgs[0].parsedPayload.notificationId === 'string' && pushMsgs[0].parsedPayload.notificationId
          ? pushMsgs[0].parsedPayload.notificationId
          : typeof pushMsgs[0].parsedPayload.updateId === 'string' && pushMsgs[0].parsedPayload.updateId
            ? pushMsgs[0].parsedPayload.updateId
            : null;
      const latestGroup = latestLogicalNotifId
        ? pushMsgs.filter(
            m =>
              m.parsedPayload.notificationId === latestLogicalNotifId ||
              m.parsedPayload.updateId === latestLogicalNotifId
          )
        : [pushMsgs[0]];
      for (const gm of latestGroup) {
        const st = String(gm.status || '').toUpperCase();
        if (st === 'SENT' || st === 'DELIVERED') aggCounts.accepted++;
        else if (st === 'PENDING' || st === 'PROCESSING' || st === 'RETRY_WAIT') aggCounts.pending++;
        else if (st === 'FAILED' || st === 'SUPPRESSED') aggCounts.failed++;
      }
    }
    const aggregated = aggregateCustomerDeliveryStatus(aggCounts);

    // Truthful lifecycle stages for the customer's latest notification
    let latestNotificationLifecycle: NotificationLifecycleStages | null = null;
    if (latestNotifRow) {
      const nId = String(latestNotifRow.id);
      const linkedPushMsgs = pushMsgs.filter(
        m => m.parsedPayload.notificationId === nId || m.id === latestNotifRow!.outbox_message_id
      );
      const anyAttempted = linkedPushMsgs.some(
        m => Number(m.attempt_count || 0) > 0 || ['SENT', 'DELIVERED', 'FAILED', 'RETRY_WAIT'].includes(String(m.status).toUpperCase())
      );
      const anyAccepted = linkedPushMsgs.some(m => ['SENT', 'DELIVERED'].includes(String(m.status).toUpperCase()));
      const anySwReceived = linkedPushMsgs.some(m => swEventsByMessageId.get(m.id)?.has('SERVICE_WORKER_RECEIVED'));
      const anyClicked = linkedPushMsgs.some(m => swEventsByMessageId.get(m.id)?.has('NOTIFICATION_CLICKED'));
      latestNotificationLifecycle = {
        notificationId: nId,
        notificationCreated: true,
        outboxQueued: linkedPushMsgs.length > 0 || Boolean(latestNotifRow.outbox_message_id),
        deliveryAttempted: anyAttempted,
        pushProviderAccepted: anyAccepted,
        browserReceiptConfirmed: anySwReceived,
        notificationClicked: anyClicked,
        notificationRead: Boolean(latestNotifRow.is_read),
        displayVerifiedByOs: false,
      };
    }

    let worker = {
      workerStatus: 'WORKER_NOT_RUNNING' as 'WORKER_RUNNING' | 'WORKER_DEGRADED' | 'WORKER_NOT_RUNNING',
      activeWorkers: 0,
      staleWorkers: 0,
      inProcessRunning: false,
      lastHeartbeatAt: null as string | null,
      queueDepth: { pending: 0, processing: 0, retryWait: 0, failedDeadLetter: 0 },
      diagnosticMessage: null as string | null,
    };
    try {
      const { getWorkerHealthMetricsAsync } = await import('../../workers/commWorker.ts');
      const wh = await getWorkerHealthMetricsAsync(ctx);
      worker = {
        workerStatus: wh.workerStatus,
        activeWorkers: wh.activeWorkers,
        staleWorkers: wh.staleWorkers,
        inProcessRunning: wh.inProcessRunning,
        lastHeartbeatAt: wh.lastHeartbeatAt,
        queueDepth: wh.queueDepth,
        diagnosticMessage: wh.diagnosticMessage,
      };
    } catch {}

    const activeTransport: 'FCM' | 'VAPID' | 'BOTH' | 'NONE' =
      activeFcmDeviceCount > 0 && activeDeviceCount > 0
        ? 'BOTH'
        : activeFcmDeviceCount > 0
          ? 'FCM'
          : activeDeviceCount > 0
            ? 'VAPID'
            : 'NONE';

    // Truthful 12-state server delivery stage (browser adds Permission Required / Permission Denied)
    const latestMsgStatus = pushMsgs[0] ? String(pushMsgs[0].status || '').toUpperCase() : null;
    const latestSwEvents = pushMsgs[0] ? swEventsByMessageId.get(pushMsgs[0].id) : undefined;
    let honestDeliveryStage:
      | 'DEVICE_NOT_REGISTERED'
      | 'TOKEN_ACTIVE'
      | 'QUEUED'
      | 'PROCESSING'
      | 'PROVIDER_ACCEPTED'
      | 'DELIVERY_UNCONFIRMED'
      | 'DISPLAY_REQUESTED'
      | 'CLICKED'
      | 'FAILED'
      | 'SUPPRESSED';

    if (activeFcmDeviceCount + activeDeviceCount === 0 && pushMsgs.length === 0) {
      honestDeliveryStage = 'DEVICE_NOT_REGISTERED';
    } else if (latestSwEvents?.has('NOTIFICATION_CLICKED')) {
      honestDeliveryStage = 'CLICKED';
    } else if (latestSwEvents?.has('NOTIFICATION_DISPLAY_REQUEST_SUCCEEDED')) {
      honestDeliveryStage = 'DISPLAY_REQUESTED';
    } else if (latestMsgStatus === 'SENT' || latestMsgStatus === 'DELIVERED') {
      honestDeliveryStage = latestSwEvents?.has('SERVICE_WORKER_RECEIVED')
        ? 'PROVIDER_ACCEPTED'
        : 'DELIVERY_UNCONFIRMED';
    } else if (latestMsgStatus === 'PROCESSING') {
      honestDeliveryStage = 'PROCESSING';
    } else if (latestMsgStatus === 'PENDING' || latestMsgStatus === 'RETRY_WAIT') {
      honestDeliveryStage = 'QUEUED';
    } else if (latestMsgStatus === 'SUPPRESSED') {
      honestDeliveryStage = 'SUPPRESSED';
    } else if (latestMsgStatus === 'FAILED') {
      honestDeliveryStage = 'FAILED';
    } else {
      honestDeliveryStage = activeFcmDeviceCount + activeDeviceCount > 0 ? 'TOKEN_ACTIVE' : 'DEVICE_NOT_REGISTERED';
    }

    return {
      vapidConfigured: vapid.configuredViaEnv,
      vapidReady,
      vapidDiagnostic: vapidReady ? null : (vapid.diagnosticMessage || 'Server Web Push keys are not configured.'),
      fcmConfigured: fcmStatus.configured,
      fcmReady: fcmStatus.productionReady,
      fcmDiagnostic: fcmStatus.productionReady ? null : fcmStatus.diagnosticMessage,
      activeDeviceCount,
      activeFcmDeviceCount,
      invalidFcmDeviceCount,
      invalidDeviceCount,
      optedOutDeviceCount,
      totalEligibleDevices: activeDeviceCount + activeFcmDeviceCount,
      successfulProviderAcceptances: accepted,
      failedDevices,
      pendingRetries,
      expiredSubscriptions: invalidDeviceCount + invalidFcmDeviceCount,
      fallbackAttempts,
      terminalFailures,
      partialFailure: aggregated.partialFailure,
      lastSubscriptionError,
      deliveryStatus: aggregated.deliveryStatus,
      deliveryCounts: { pending, accepted, failed },
      displayVerifiedByOs: false,
      lastAttemptAt,
      lastAcceptedAt,
      lastDeliveryErrorCode,
      lastDeliveryError,
      devices,
      latestNotificationLifecycle,
      telemetry: {
        swReceivedCount,
        displayRequestSucceededCount,
        clickedCount,
      },
      activeTransport,
      honestDeliveryStage,
      worker,
    };
  },

  /**
   * Returns strictly tenant-scoped per-notification delivery diagnostics (lifecycle stages,
   * independent per-device push outcomes, and any fallback attempts) with ZERO raw endpoints or secrets.
   */
  async getNotificationDeliveryDiagnostics(
    ctx: ScopeContext,
    notificationId: string
  ): Promise<{
    notificationId: string;
    customerId: string | null;
    lifecycle: NotificationLifecycleStages;
    aggregatedStatus: 'DELIVERY_PENDING' | 'DELIVERY_ACCEPTED' | 'DELIVERY_FAILED' | 'NONE';
    partialFailure: boolean;
    devices: PerDevicePushDiagnostic[];
    fallbacks: Array<{
      outboxMessageId: string;
      channel: string;
      status: string;
      attemptCount: number;
      errorCode: string | null;
      createdAt: string;
    }>;
  }> {
    assertStaffContext(ctx);
    let notifRow: any = null;
    let linkedMsgs: any[] = [];
    let subRows: any[] = [];
    let fcmRows: any[] = [];
    const swEventsByMsg = new Map<string, Set<string>>();

    if (isPostgresEnabled()) {
      await runScopedRead(ctx, async db => {
        const nRes = await db.query<any>(
          `SELECT id, customer_id, is_read, outbox_message_id, created_at
           FROM viyaan_notifications
           WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
          [ctx.organizationId, notificationId]
        );
        notifRow = nRes.rows[0] || null;
        if (!notifRow) return;
        const mRes = await db.query<any>(
          `SELECT id, channel, recipient_address, payload_json, status, attempt_count, error_code, error_message, sent_at, updated_at, created_at
           FROM comm_outbox_messages
           WHERE organization_id = $1::uuid
             AND (payload_json->>'notificationId' = $2 OR payload_json->>'fallbackForNotificationId' = $2 OR id = $3)
           ORDER BY created_at ASC`,
          [ctx.organizationId, notificationId, notifRow.outbox_message_id || '']
        );
        linkedMsgs = mRes.rows;
        if (notifRow.customer_id) {
          const sRes = await db.query<any>(
            `SELECT id, endpoint, device_label, status, last_delivered_at, last_error
             FROM customer_web_push_subscriptions
             WHERE organization_id = $1::uuid AND customer_id = $2`,
            [ctx.organizationId, notifRow.customer_id]
          );
          subRows = sRes.rows;
          try {
            await db.query(`SAVEPOINT sp_notif_diag_fcm`);
            const fRes = await db.query<any>(
              `SELECT id, device_label, platform, status, last_accepted_at, last_error_message
               FROM customer_fcm_tokens
               WHERE organization_id = $1::uuid AND customer_id = $2`,
              [ctx.organizationId, notifRow.customer_id]
            );
            await db.query(`RELEASE SAVEPOINT sp_notif_diag_fcm`);
            fcmRows = fRes.rows;
          } catch {
            try { await db.query(`ROLLBACK TO SAVEPOINT sp_notif_diag_fcm`); } catch {}
            fcmRows = [];
          }
        }
        if (linkedMsgs.length > 0) {
          const eRes = await db.query<{ message_id: string; new_status: string }>(
            `SELECT message_id, new_status FROM comm_outbox_events
             WHERE organization_id = $1::uuid AND message_id = ANY($2::text[]) AND event_source = 'SERVICE_WORKER'`,
            [ctx.organizationId, linkedMsgs.map((m: any) => m.id)]
          );
          for (const ev of eRes.rows) {
            if (!swEventsByMsg.has(ev.message_id)) swEventsByMsg.set(ev.message_id, new Set());
            swEventsByMsg.get(ev.message_id)!.add(ev.new_status);
          }
        }
      });
    } else {
      const db = getDb();
      notifRow = db
        .prepare(`SELECT id, customer_id, is_read, outbox_message_id, created_at FROM viyaan_notifications WHERE organization_id = ? AND id = ? LIMIT 1`)
        .get(ctx.organizationId, notificationId);
      if (notifRow) {
        linkedMsgs = db
          .prepare(
            `SELECT id, channel, recipient_address, payload_json, status, attempt_count, error_code, error_message, sent_at, updated_at, created_at
             FROM comm_outbox_messages
             WHERE organization_id = ?
               AND (payload_json LIKE ? OR payload_json LIKE ? OR id = ?)
             ORDER BY created_at ASC`
          )
          .all(
            ctx.organizationId,
            `%"notificationId":"${notificationId}"%`,
            `%"fallbackForNotificationId":"${notificationId}"%`,
            notifRow.outbox_message_id || ''
          ) as any[];
        if (notifRow.customer_id) {
          subRows = db
            .prepare(`SELECT id, endpoint, device_label, status, last_delivered_at, last_error FROM customer_web_push_subscriptions WHERE organization_id = ? AND customer_id = ?`)
            .all(ctx.organizationId, notifRow.customer_id) as any[];
          try {
            fcmRows = db
              .prepare(`SELECT id, device_label, platform, status, last_accepted_at, last_error_message FROM customer_fcm_tokens WHERE organization_id = ? AND customer_id = ?`)
              .all(ctx.organizationId, notifRow.customer_id) as any[];
          } catch {
            fcmRows = [];
          }
        }
        if (linkedMsgs.length > 0) {
          const ph = linkedMsgs.map(() => '?').join(',');
          const eRows = db
            .prepare(
              `SELECT message_id, new_status FROM comm_outbox_events
               WHERE organization_id = ? AND message_id IN (${ph}) AND event_source = 'SERVICE_WORKER'`
            )
            .all(ctx.organizationId, ...linkedMsgs.map((m: any) => m.id)) as Array<{ message_id: string; new_status: string }>;
          for (const ev of eRows) {
            if (!swEventsByMsg.has(ev.message_id)) swEventsByMsg.set(ev.message_id, new Set());
            swEventsByMsg.get(ev.message_id)!.add(ev.new_status);
          }
        }
      }
    }

    if (!notifRow) {
      throw new TenantDomainError(404, 'NOTIFICATION_NOT_FOUND', 'Notification not found in this organization.');
    }

    const subById = new Map<string, any>();
    const subByEp = new Map<string, any>();
    const fcmById = new Map<string, any>();
    for (const s of subRows) {
      subById.set(String(s.id), s);
      subByEp.set(String(s.endpoint), s);
    }
    for (const f of fcmRows) {
      fcmById.set(String(f.id), f);
    }

    const devices: PerDevicePushDiagnostic[] = [];
    const fallbacks: Array<{
      outboxMessageId: string;
      channel: string;
      status: string;
      attemptCount: number;
      errorCode: string | null;
      createdAt: string;
    }> = [];
    const counts = { accepted: 0, pending: 0, failed: 0 };
    let anyAttempted = false;
    let anySwReceived = false;
    let anyClicked = false;

    for (const m of linkedMsgs) {
      const payload =
        m.payload_json && typeof m.payload_json === 'object'
          ? m.payload_json
          : typeof m.payload_json === 'string'
            ? (() => { try { return JSON.parse(m.payload_json); } catch { return {}; } })()
            : {};
      if (m.channel !== 'WEB_PUSH' && payload.isFallback === true) {
        fallbacks.push({
          outboxMessageId: String(m.id),
          channel: String(m.channel),
          status: String(m.status),
          attemptCount: Number(m.attempt_count || 0),
          errorCode: m.error_code ? String(m.error_code) : null,
          createdAt: String(m.created_at),
        });
        continue;
      }
      if (m.channel !== 'WEB_PUSH') continue;
      const st = String(m.status || '').toUpperCase();
      if (Number(m.attempt_count || 0) > 0 || ['SENT', 'DELIVERED', 'FAILED', 'RETRY_WAIT'].includes(st)) {
        anyAttempted = true;
      }
      let dStatus: PerDevicePushDiagnostic['deliveryStatus'] = 'NONE';
      if (st === 'SENT' || st === 'DELIVERED') {
        counts.accepted++;
        dStatus = 'DELIVERY_ACCEPTED';
      } else if (st === 'PENDING' || st === 'PROCESSING' || st === 'RETRY_WAIT') {
        counts.pending++;
        dStatus = 'DELIVERY_PENDING';
      } else {
        counts.failed++;
        dStatus = 'DELIVERY_FAILED';
      }
      const evs = swEventsByMsg.get(m.id);
      if (evs?.has('SERVICE_WORKER_RECEIVED')) anySwReceived = true;
      if (evs?.has('NOTIFICATION_CLICKED')) anyClicked = true;
      const fcmId =
        (typeof payload.fcmTokenId === 'string' && payload.fcmTokenId) ||
        (String(m.recipient_address).startsWith('fcm:') ? String(m.recipient_address).slice(4) : null);
      const fcmRec = fcmId ? fcmById.get(fcmId) || null : null;
      const isFcmMsg = Boolean(fcmId || payload.pushProvider === 'FCM');
      const sub =
        !isFcmMsg &&
        ((typeof payload.subscriptionId === 'string' && subById.get(payload.subscriptionId)) ||
          subByEp.get(String(m.recipient_address)) ||
          null);
      const rawStatus = isFcmMsg
        ? String(fcmRec?.status || '').toUpperCase()
        : String(sub?.status || '').toUpperCase();
      const mappedStatus: PerDevicePushDiagnostic['subscriptionStatus'] =
        rawStatus === 'ACTIVE'
          ? 'ACTIVE'
          : rawStatus === 'INVALID'
            ? 'INVALID'
            : rawStatus === 'OPTED_OUT' || rawStatus === 'REVOKED' || rawStatus === 'REPLACED'
              ? 'OPTED_OUT'
              : 'UNKNOWN';
      devices.push({
        subscriptionId: isFcmMsg
          ? (fcmRec ? String(fcmRec.id) : fcmId)
          : (sub ? String(sub.id) : (typeof payload.subscriptionId === 'string' ? payload.subscriptionId : null)),
        provider: isFcmMsg ? 'FCM' : 'VAPID',
        deviceLabel: isFcmMsg
          ? (fcmRec?.device_label ? String(fcmRec.device_label) : 'Android / Web Browser (FCM)')
          : (sub?.device_label ? String(sub.device_label) : 'Browser Device'),
        subscriptionStatus: mappedStatus,
        deliveryStatus: dStatus,
        attemptCount: Number(m.attempt_count || 0),
        lastAttemptAt: String(m.updated_at || m.created_at || '') || null,
        lastAcceptedAt: st === 'SENT' || st === 'DELIVERED' ? String(m.sent_at || m.updated_at || '') || null : null,
        lastErrorCode: m.error_code ? String(m.error_code) : null,
        lastError: m.error_message
          ? sanitizePushProviderError(String(m.error_message), 0).replace(/^Web Push endpoint returned HTTP 0:\s*/, '')
          : null,
        swReceived: Boolean(evs?.has('SERVICE_WORKER_RECEIVED')),
        displayRequested: Boolean(evs?.has('NOTIFICATION_DISPLAY_REQUEST_SUCCEEDED')),
        clicked: Boolean(evs?.has('NOTIFICATION_CLICKED')),
      });
    }

    const agg = aggregateCustomerDeliveryStatus(counts);
    return {
      notificationId: String(notifRow.id),
      customerId: notifRow.customer_id ? String(notifRow.customer_id) : null,
      lifecycle: {
        notificationId: String(notifRow.id),
        notificationCreated: true,
        outboxQueued: devices.length > 0 || Boolean(notifRow.outbox_message_id),
        deliveryAttempted: anyAttempted,
        pushProviderAccepted: counts.accepted > 0,
        browserReceiptConfirmed: anySwReceived,
        notificationClicked: anyClicked,
        notificationRead: Boolean(notifRow.is_read),
        displayVerifiedByOs: false,
      },
      aggregatedStatus: agg.deliveryStatus,
      partialFailure: agg.partialFailure,
      devices,
      fallbacks,
    };
  },

  // =========================================================================
  // ENCRYPTED RFC 8291 + VAPID WEB PUSH DISPATCH
  // =========================================================================

  async dispatchWebPush(input: {
    organizationId: string;
    endpoint: string;
    p256dh?: string | null;
    authSecret?: string | null;
    subscriptionId?: string | null;
    customerId?: string | null;
    userId?: string | null;
    audienceType?: 'CUSTOMER' | 'STAFF' | null;
    subject?: string;
    title: string;
    body: string;
    url?: string | null;
    tag?: string | null;
    icon?: string | null;
    badge?: string | null;
    image?: string | null;
    actionTitle?: string | null;
    category?: string | null;
    playSound?: boolean;
    requireInteraction?: boolean;
    timestamp?: number | null;
    urgency?: WebPushUrgency;
    telemetryToken?: string | null;
    isMock?: boolean;
    fetchImpl?: typeof fetch;
  }): Promise<{
    accepted: boolean;
    pushDeliveryStatus: 'ACCEPTED_BY_PUSH_SERVICE' | 'EXPIRED' | 'FAILED';
    telemetryEvent: 'PUSH_PROVIDER_ACCEPTED' | 'PUSH_PROVIDER_REJECTED';
    providerMessageId: string | null;
    invalidSubscription?: boolean;
    failureClass?: 'RETRYABLE' | 'NON_RETRYABLE';
    retryAfterSeconds?: number | null;
    errorCode?: string;
    errorMessage?: string;
  }> {
    if (input.isMock || (process.env.NODE_ENV === 'test' && !input.fetchImpl)) {
      if (input.endpoint.includes('expired.invalid')) {
        await this.markSubscriptionInvalid(input.organizationId, input.endpoint, 'Push subscription expired (410 Gone)');
        return {
          accepted: false,
          pushDeliveryStatus: 'EXPIRED',
          telemetryEvent: 'PUSH_PROVIDER_REJECTED',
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
        telemetryEvent: 'PUSH_PROVIDER_ACCEPTED',
        providerMessageId: `wpush_mock_${crypto.randomUUID().slice(0, 10)}`,
      };
    }

    const vapid = getRuntimeVapidKeys();
    if (!vapid.privateKeyPem || !vapid.publicKey) {
      return {
        accepted: false,
        pushDeliveryStatus: 'FAILED',
        telemetryEvent: 'PUSH_PROVIDER_REJECTED',
        providerMessageId: null,
        failureClass: 'NON_RETRYABLE',
        errorCode: 'VAPID_NOT_CONFIGURED',
        errorMessage: vapid.diagnosticMessage || 'Persistent VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY_PEM are not configured.',
      };
    }

    // Resolve client encryption keys (p256dh + authSecret) from subscription store when not passed directly
    let p256dh = input.p256dh || null;
    let authSecret = input.authSecret || null;
    if (!p256dh || !authSecret) {
      const subKeys = await this.findActiveSubscriptionByEndpoint(input.organizationId, input.endpoint, {
        subscriptionId: input.subscriptionId ?? null,
        customerId: input.customerId ?? null,
        userId: input.userId ?? null,
        audienceType: input.audienceType ?? null,
      });
      if (subKeys) {
        p256dh = subKeys.p256dh;
        authSecret = subKeys.authSecret;
      }
    }

    if (!p256dh || !authSecret) {
      return {
        accepted: false,
        pushDeliveryStatus: 'FAILED',
        telemetryEvent: 'PUSH_PROVIDER_REJECTED',
        providerMessageId: null,
        failureClass: 'NON_RETRYABLE',
        errorCode: 'PUSH_ENCRYPTION_KEYS_MISSING',
        errorMessage: 'Browser subscription encryption keys (p256dh/auth) are missing; refusing plaintext push transmission.',
      };
    }

    const payloadJson = buildSafeWebPushPayloadJson({
      title: input.title,
      body: input.body,
      url: input.url,
      tag: input.tag,
      icon: input.icon,
      badge: input.badge,
      image: input.image,
      actionTitle: input.actionTitle,
      category: input.category,
      audienceType: input.audienceType ?? null,
      organizationId: input.organizationId,
      playSound: input.playSound,
      requireInteraction: input.requireInteraction,
      timestamp: input.timestamp,
      telemetryToken: input.telemetryToken,
    });

    let encryptedBody: Buffer;
    try {
      encryptedBody = encryptWebPushPayloadAes128Gcm({
        plaintext: payloadJson,
        p256dhBase64Url: p256dh,
        authSecretBase64Url: authSecret,
      }).body;
    } catch (encErr: any) {
      return {
        accepted: false,
        pushDeliveryStatus: 'FAILED',
        telemetryEvent: 'PUSH_PROVIDER_REJECTED',
        providerMessageId: null,
        failureClass: 'NON_RETRYABLE',
        errorCode: 'PUSH_ENCRYPTION_ERROR',
        errorMessage: String(encErr?.message || 'Failed to encrypt Web Push payload.').slice(0, 180),
      };
    }

    if (encryptedBody.length > MAX_WEB_PUSH_ENCRYPTED_BYTES) {
      return {
        accepted: false,
        pushDeliveryStatus: 'FAILED',
        telemetryEvent: 'PUSH_PROVIDER_REJECTED',
        providerMessageId: null,
        failureClass: 'NON_RETRYABLE',
        errorCode: 'PUSH_PAYLOAD_TOO_LARGE',
        errorMessage: `Encrypted Web Push payload (${encryptedBody.length} bytes) exceeds 4096-byte RFC 8291 limit.`,
      };
    }

    const authHeader = buildVapidAuthHeader({
      endpoint: input.endpoint,
      subject: input.subject || vapid.subject || 'mailto:notifications@viyaan.ai',
      publicKeyBase64Url: vapid.publicKey,
      privateKeyPem: vapid.privateKeyPem,
    });
    const urgency: WebPushUrgency = input.urgency || 'high';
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
          Urgency: urgency,
          Authorization: authHeader,
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(encryptedBody.length),
        },
        body: new Uint8Array(encryptedBody),
      });

      if (res.status === 404 || res.status === 410) {
        const rawErr = await res.text().catch(() => '');
        const safeErr = sanitizePushProviderError(rawErr, res.status);
        await this.markSubscriptionInvalid(input.organizationId, input.endpoint, safeErr);
        return {
          accepted: false,
          pushDeliveryStatus: 'EXPIRED',
          telemetryEvent: 'PUSH_PROVIDER_REJECTED',
          providerMessageId: null,
          invalidSubscription: true,
          failureClass: 'NON_RETRYABLE',
          errorCode: `PUSH_HTTP_${res.status}`,
          errorMessage: safeErr,
        };
      }
      if (!res.ok) {
        const rawErr = await res.text().catch(() => '');
        const safeErr = sanitizePushProviderError(rawErr, res.status);
        const retryAfterSeconds =
          res.status === 429 || res.status === 503
            ? parseRetryAfterSeconds(res.headers.get('retry-after'))
            : null;
        if (res.status === 400 || res.status === 401 || res.status === 403) {
          await this.recordSubscriptionDeliveryError(input.organizationId, input.endpoint, safeErr);
        }
        return {
          accepted: false,
          pushDeliveryStatus: 'FAILED',
          telemetryEvent: 'PUSH_PROVIDER_REJECTED',
          providerMessageId: null,
          failureClass: res.status === 429 || res.status >= 500 ? 'RETRYABLE' : 'NON_RETRYABLE',
          retryAfterSeconds,
          errorCode: `PUSH_HTTP_${res.status}`,
          errorMessage: safeErr,
        };
      }
      await this.touchSubscriptionDelivered(input.organizationId, input.endpoint);
      return {
        accepted: true,
        pushDeliveryStatus: 'ACCEPTED_BY_PUSH_SERVICE',
        telemetryEvent: 'PUSH_PROVIDER_ACCEPTED',
        providerMessageId: res.headers.get('location') || `wpush_${Date.now()}`,
      };
    } catch (err: any) {
      const errName = String(err?.name || '');
      const rawMsg = String(err?.message || 'Web Push delivery failed.');
      const isTimeout = errName === 'TimeoutError' || errName === 'AbortError' || /timeout|timed out|aborted/i.test(rawMsg);
      return {
        accepted: false,
        pushDeliveryStatus: 'FAILED',
        telemetryEvent: 'PUSH_PROVIDER_REJECTED',
        providerMessageId: null,
        failureClass: 'RETRYABLE',
        errorCode: isTimeout ? 'PUSH_NETWORK_TIMEOUT' : 'PUSH_NETWORK_ERROR',
        errorMessage: rawMsg.slice(0, 200),
      };
    }
  },
};

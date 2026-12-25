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
  if (!raw || /[\r\n\0]/.test(raw) || raw.length > 300) {
    return DEFAULT_PUBLIC_NOTIFICATION_ICON;
  }
  if (raw.startsWith('/')) {
    if (raw.startsWith('//') || /^\/uploads(?:\/|$)/i.test(raw)) {
      return DEFAULT_PUBLIC_NOTIFICATION_ICON;
    }
    return raw;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || /^\/uploads(?:\/|$)/i.test(parsed.pathname)) {
      return DEFAULT_PUBLIC_NOTIFICATION_ICON;
    }
    return parsed.href;
  } catch {
    return DEFAULT_PUBLIC_NOTIFICATION_ICON;
  }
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

/**
 * Builds a Web Push JSON payload guaranteed to stay within safe plaintext bounds
 * so the RFC 8291 `aes128gcm` ciphertext stays strictly <= 4096 bytes.
 */
export function buildSafeWebPushPayloadJson(input: {
  title: string;
  body: string;
  url?: string | null;
  tag?: string | null;
  icon?: string | null;
  badge?: string | null;
  category?: string | null;
  playSound?: boolean;
  telemetryToken?: string | null;
}): string {
  const safeIcon = sanitizePublicNotificationIconUrl(input.icon);
  const safeBadge = sanitizePublicNotificationIconUrl(input.badge || DEFAULT_PUBLIC_NOTIFICATION_BADGE);
  const baseObj: Record<string, unknown> = {
    title: String(input.title || 'VIYAAN AI Notification').slice(0, 180),
    body: String(input.body || ''),
    url: typeof input.url === 'string' && input.url.trim() ? input.url.trim().slice(0, 300) : '/',
    icon: safeIcon,
    badge: safeBadge,
    category: input.category || 'systemAlert',
    playSound: Boolean(input.playSound),
    sentAt: new Date().toISOString(),
  };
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
    category?: string | null;
    playSound?: boolean;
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
      category: input.category,
      playSound: input.playSound,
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
        return {
          accepted: false,
          pushDeliveryStatus: 'FAILED',
          telemetryEvent: 'PUSH_PROVIDER_REJECTED',
          providerMessageId: null,
          failureClass: res.status === 429 || res.status >= 500 ? 'RETRYABLE' : 'NON_RETRYABLE',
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
      return {
        accepted: false,
        pushDeliveryStatus: 'FAILED',
        telemetryEvent: 'PUSH_PROVIDER_REJECTED',
        providerMessageId: null,
        failureClass: 'RETRYABLE',
        errorCode: 'PUSH_NETWORK_ERROR',
        errorMessage: String(err?.message || 'Web Push delivery failed.').slice(0, 200),
      };
    }
  },
};

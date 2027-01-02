/**
 * OpenWA Self-Hosted Gateway Provider Adapter (`rmyndharis/OpenWA`, MIT License)
 *
 * Documentation: https://docs.open-wa.org/
 * Repository:    https://github.com/rmyndharis/OpenWA
 * (NOT `open-wa/wa-automate-nodejs` — those are completely different projects.)
 *
 * Architectural & Safety Guarantees:
 * - Isolated backend-to-backend HTTPS/private-network integration ONLY.
 * - Never embeds browser or WhatsApp session runtime inside Nova Express API.
 * - Pins version v0.43.1 (`ghcr.io/rmyndharis/openwa:0.43.1`).
 * - Per-tenant bounded circuit breaker (trips after 5 consecutive failures; 60s cooldown).
 * - Blocks cloud metadata SSRF unconditionally (169.254.169.254, metadata.google.internal, etc.).
 * - Verifies `X-OpenWA-Signature: sha256=<hex>` over exact raw JSON body bytes via `timingSafeEqual`.
 * - Enforces idempotency via `Idempotency-Key` header and treats timeouts as UNCERTAIN (never blind resend).
 * - Clearly marked experimental/unofficial with conservative configurable throughput caps.
 */
import crypto from 'crypto';
import { detectInboundOptOut } from './adapters.ts';
import type {
  CommunicationProvider,
  DecryptedProviderRuntimeConfig,
  ExecutionChannelType,
  NormalizedDeliveryStatus,
  NormalizedWebhookEvent,
  ProviderCapabilities,
  ProviderConfigValidationResult,
  ProviderName,
  SubmitMessageRequest,
  SubmitMessageResponse,
} from './types.ts';

export const OPENWA_PINNED_VERSION = '0.43.1';
export const OPENWA_PINNED_IMAGE = `ghcr.io/rmyndharis/openwa:${OPENWA_PINNED_VERSION}`;
export const OPENWA_LICENSE = 'MIT';
export const OPENWA_DEFAULT_RATE_LIMIT_PER_MIN = 20;
export const OPENWA_MAX_SAFE_RATE_LIMIT_PER_MIN = 60;
export const OPENWA_EXPERIMENTAL_DISCLAIMER =
  'Experimental / Unofficial Self-Hosted Gateway (rmyndharis/OpenWA, MIT). Not Meta-authorized; account safety and unlimited sending are never guaranteed. Conservative throughput caps and opt-out enforcement apply.';

export type OpenWASessionState =
  | 'created'
  | 'initializing'
  | 'qr_ready'
  | 'authenticating'
  | 'ready'
  | 'disconnected'
  | 'action_required'
  | 'failed'
  | 'unknown';

export type OpenWACircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_COOLDOWN_MS = 60_000;
const MAX_CIRCUIT_ENTRIES = 500;
const REQUEST_TIMEOUT_MS = 12_000;

interface CircuitEntry {
  state: OpenWACircuitState;
  consecutiveFailures: number;
  openedAtMs: number | null;
  lastError: string | null;
  lastSuccessAt: string | null;
}

const circuitMap = new Map<string, CircuitEntry>();

function getOrCreateCircuit(orgId: string): CircuitEntry {
  let entry = circuitMap.get(orgId);
  if (!entry) {
    if (circuitMap.size >= MAX_CIRCUIT_ENTRIES) {
      const oldestKey = circuitMap.keys().next().value;
      if (oldestKey) circuitMap.delete(oldestKey);
    }
    entry = {
      state: 'CLOSED',
      consecutiveFailures: 0,
      openedAtMs: null,
      lastError: null,
      lastSuccessAt: null,
    };
    circuitMap.set(orgId, entry);
  }
  if (entry.state === 'OPEN' && entry.openedAtMs && Date.now() - entry.openedAtMs >= CIRCUIT_COOLDOWN_MS) {
    entry.state = 'HALF_OPEN';
  }
  return entry;
}

export function getOpenWACircuitState(orgId: string): {
  state: OpenWACircuitState;
  consecutiveFailures: number;
  openedAt: string | null;
  lastError: string | null;
  lastSuccessAt: string | null;
} {
  const entry = getOrCreateCircuit(orgId);
  return {
    state: entry.state,
    consecutiveFailures: entry.consecutiveFailures,
    openedAt: entry.openedAtMs ? new Date(entry.openedAtMs).toISOString() : null,
    lastError: entry.lastError,
    lastSuccessAt: entry.lastSuccessAt,
  };
}

export function recordOpenWASuccess(orgId: string): void {
  const entry = getOrCreateCircuit(orgId);
  entry.state = 'CLOSED';
  entry.consecutiveFailures = 0;
  entry.openedAtMs = null;
  entry.lastError = null;
  entry.lastSuccessAt = new Date().toISOString();
}

export function recordOpenWAFailure(orgId: string, reason: string, tripImmediately = false): void {
  const entry = getOrCreateCircuit(orgId);
  entry.consecutiveFailures += 1;
  entry.lastError = String(reason || 'OpenWA gateway error').slice(0, 240);
  if (tripImmediately || entry.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
    entry.state = 'OPEN';
    entry.openedAtMs = Date.now();
  }
}

export function resetOpenWACircuitForOrg(orgId: string): void {
  circuitMap.delete(orgId);
}

export function resetOpenWACircuitForTests(): void {
  circuitMap.clear();
}

function constantTimeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getHeader(headers: Record<string, string | string[] | undefined>, name: string): string | null {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? String(v[0] || '') : v ? String(v) : null;
    }
  }
  return null;
}

function isPrivateOrInternalHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1') return true;
  if (h.endsWith('.internal') || h.endsWith('.local')) return true;
  // RFC1918 IPv4 ranges
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  const m172 = h.match(/^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  return false;
}

function isCloudMetadataHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === '169.254.169.254' ||
    h === 'metadata.google.internal' ||
    h === 'metadata.azure.com' ||
    h.startsWith('169.254.') ||
    h === '100.100.100.200'
  );
}

/**
 * Validates the OpenWA Gateway base URL for safe backend-to-backend communication.
 * - Unconditionally blocks cloud instance metadata endpoints (SSRF protection).
 * - Permits HTTPS URLs always (public or private).
 * - Permits HTTP strictly for explicit private-network / loopback / internal service hosts
 *   when `OPENWA_ALLOW_PRIVATE_NETWORK !== 'false'` (Render internal `.internal`, Docker, localhost).
 */
export function validateOpenWAGatewayUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('OpenWA Gateway URL is required.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('OpenWA Gateway URL is not a valid URL.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('OpenWA Gateway URL must not contain embedded credentials.');
  }
  if (isCloudMetadataHost(parsed.hostname)) {
    throw new Error('OpenWA Gateway URL cannot target cloud metadata endpoints.');
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto === 'https:') {
    return trimmed;
  }
  if (proto === 'http:') {
    const privateAllowed = process.env.OPENWA_ALLOW_PRIVATE_NETWORK !== 'false';
    if (privateAllowed && isPrivateOrInternalHost(parsed.hostname)) {
      return trimmed;
    }
    throw new Error('Public OpenWA Gateway URLs must use HTTPS. HTTP is allowed only for private/internal networks.');
  }
  throw new Error('OpenWA Gateway URL must use HTTPS (or HTTP on a private internal network).');
}

function normalizePhoneDigits(raw: string): { valid: boolean; normalized: string | null; digits: string | null; error?: string } {
  const digits = String(raw || '').replace(/[^0-9]/g, '');
  if (digits.length < 10 || digits.length > 15 || /^0+$/.test(digits)) {
    return { valid: false, normalized: null, digits: null, error: 'Phone number must contain 10 to 15 digits (E.164 format).' };
  }
  const intl = digits.length === 10 ? `91${digits}` : digits;
  return { valid: true, normalized: `+${intl}`, digits: intl };
}

function normalizeOpenWASessionState(raw: unknown): OpenWASessionState {
  const st = String(raw || '').trim().toLowerCase();
  const allowed: OpenWASessionState[] = [
    'created',
    'initializing',
    'qr_ready',
    'authenticating',
    'ready',
    'disconnected',
    'action_required',
    'failed',
  ];
  return allowed.includes(st as OpenWASessionState) ? (st as OpenWASessionState) : 'unknown';
}

function resolveOpenWARuntimeConfig(cfg: Pick<DecryptedProviderRuntimeConfig, 'endpointUrl' | 'secretValue' | 'senderIdentifier' | 'metadata'>): {
  baseUrl: string;
  apiKey: string;
  sessionId: string;
} {
  const rawUrl = String(cfg.endpointUrl || cfg.metadata?.endpointUrl || process.env.OPENWA_GATEWAY_URL || '').trim();
  const baseUrl = validateOpenWAGatewayUrl(rawUrl);
  const apiKey = String(cfg.secretValue || process.env.OPENWA_API_KEY || '').trim();
  const sessionId = String(cfg.senderIdentifier || '').trim();
  return { baseUrl, apiKey, sessionId };
}

async function openwaFetch(
  url: string,
  apiKey: string,
  init: RequestInit = {},
  fetchImpl?: typeof fetch
): Promise<{ status: number; ok: boolean; json: any; headers: Headers; latencyMs: number }> {
  const doFetch = fetchImpl || fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const t0 = Date.now();
  try {
    const res = await doFetch(url, {
      ...init,
      headers: {
        'X-API-Key': apiKey,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers || {}),
      },
      signal: controller.signal,
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, ok: res.ok, json, headers: res.headers, latencyMs: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
  }
}

// ============================================================================
// Administrative Session & Health Operations (Admin `org:manage` ONLY)
// ============================================================================

export async function checkOpenWAGatewayHealth(
  cfg: Pick<DecryptedProviderRuntimeConfig, 'organizationId' | 'endpointUrl' | 'secretValue' | 'senderIdentifier' | 'metadata'>,
  fetchImpl?: typeof fetch
): Promise<{ healthy: boolean; reachable: boolean; statusCode: number | null; latencyMs: number; detail: string }> {
  let baseUrl: string;
  let apiKey: string;
  try {
    const resolved = resolveOpenWARuntimeConfig(cfg);
    baseUrl = resolved.baseUrl;
    apiKey = resolved.apiKey;
  } catch (err: any) {
    return {
      healthy: false,
      reachable: false,
      statusCode: null,
      latencyMs: 0,
      detail: err?.message || 'OpenWA Gateway URL is not configured.',
    };
  }

  try {
    let r = await openwaFetch(`${baseUrl}/api/health/ready`, apiKey, { method: 'GET' }, fetchImpl);
    if (r.status === 404) {
      r = await openwaFetch(`${baseUrl}/api/health`, apiKey, { method: 'GET' }, fetchImpl);
    }
    if (r.ok) {
      recordOpenWASuccess(cfg.organizationId);
      return { healthy: true, reachable: true, statusCode: r.status, latencyMs: r.latencyMs, detail: 'OpenWA Gateway ready.' };
    }
    recordOpenWAFailure(cfg.organizationId, `Health HTTP ${r.status}`);
    return {
      healthy: false,
      reachable: true,
      statusCode: r.status,
      latencyMs: r.latencyMs,
      detail: `OpenWA Gateway returned HTTP ${r.status}.`,
    };
  } catch (err: any) {
    recordOpenWAFailure(cfg.organizationId, err?.name === 'AbortError' ? 'Health check timeout' : 'Gateway unreachable');
    return {
      healthy: false,
      reachable: false,
      statusCode: null,
      latencyMs: 0,
      detail: err?.name === 'AbortError' ? 'OpenWA Gateway health check timed out.' : 'Unable to reach OpenWA Gateway.',
    };
  }
}

export async function getOpenWASessionStatus(
  cfg: Pick<DecryptedProviderRuntimeConfig, 'organizationId' | 'endpointUrl' | 'secretValue' | 'senderIdentifier' | 'metadata'>,
  fetchImpl?: typeof fetch
): Promise<{
  ok: boolean;
  sessionId: string | null;
  state: OpenWASessionState;
  detail: string;
  phoneHint: string | null;
  lastActivityAt: string | null;
}> {
  const { baseUrl, apiKey, sessionId } = resolveOpenWARuntimeConfig(cfg);
  if (!apiKey || !sessionId) {
    return { ok: false, sessionId: sessionId || null, state: 'unknown', detail: 'API key and session ID are required.', phoneHint: null, lastActivityAt: null };
  }
  const r = await openwaFetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}`, apiKey, { method: 'GET' }, fetchImpl);
  if (!r.ok) {
    return { ok: false, sessionId, state: 'unknown', detail: `OpenWA session lookup failed (HTTP ${r.status}).`, phoneHint: null, lastActivityAt: null };
  }
  const data = r.json?.data || r.json || {};
  const state = normalizeOpenWASessionState(data.status || data.state);
  if (state === 'ready') recordOpenWASuccess(cfg.organizationId);
  const rawPhone = String(data.phone || data.me?.id || data.wid || '').replace(/[^0-9]/g, '');
  const phoneHint = rawPhone.length >= 4 ? `••••${rawPhone.slice(-4)}` : null;
  return {
    ok: true,
    sessionId,
    state,
    detail: `Session state: ${state}`,
    phoneHint,
    lastActivityAt: data.updatedAt || data.lastActiveAt || new Date().toISOString(),
  };
}

export async function connectOpenWASession(
  cfg: Pick<DecryptedProviderRuntimeConfig, 'organizationId' | 'endpointUrl' | 'secretValue' | 'senderIdentifier' | 'metadata'>,
  fetchImpl?: typeof fetch
): Promise<{ ok: boolean; sessionId: string | null; state: OpenWASessionState; detail: string }> {
  const { baseUrl, apiKey, sessionId: existingId } = resolveOpenWARuntimeConfig(cfg);
  if (!apiKey) throw new Error('OpenWA API key is required.');
  let sessionId = existingId;
  if (!sessionId) {
    const createRes = await openwaFetch(
      `${baseUrl}/api/sessions`,
      apiKey,
      { method: 'POST', body: JSON.stringify({ name: `nova-${cfg.organizationId.slice(0, 8)}` }) },
      fetchImpl
    );
    if (!createRes.ok) {
      return { ok: false, sessionId: null, state: 'failed', detail: `Could not create OpenWA session (HTTP ${createRes.status}).` };
    }
    sessionId = String(createRes.json?.id || createRes.json?.data?.id || '').trim();
    if (!sessionId) {
      return { ok: false, sessionId: null, state: 'failed', detail: 'OpenWA did not return a session ID.' };
    }
  }
  const startRes = await openwaFetch(
    `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/start`,
    apiKey,
    { method: 'POST' },
    fetchImpl
  );
  if (!startRes.ok) {
    recordOpenWAFailure(cfg.organizationId, `Session start HTTP ${startRes.status}`);
    return { ok: false, sessionId, state: 'failed', detail: `Failed to start OpenWA session (HTTP ${startRes.status}).` };
  }
  const st = normalizeOpenWASessionState(startRes.json?.status || startRes.json?.data?.status || 'initializing');
  return { ok: true, sessionId, state: st, detail: `Session start requested (${st}).` };
}

export async function getOpenWASessionQr(
  cfg: Pick<DecryptedProviderRuntimeConfig, 'organizationId' | 'endpointUrl' | 'secretValue' | 'senderIdentifier' | 'metadata'>,
  fetchImpl?: typeof fetch
): Promise<{ ok: boolean; state: OpenWASessionState; qr: string | null; instructions: string }> {
  const { baseUrl, apiKey, sessionId } = resolveOpenWARuntimeConfig(cfg);
  if (!apiKey || !sessionId) {
    return { ok: false, state: 'unknown', qr: null, instructions: 'Configure OpenWA API key and session ID first.' };
  }
  const r = await openwaFetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/qr`, apiKey, { method: 'GET' }, fetchImpl);
  if (!r.ok) {
    return {
      ok: false,
      state: 'unknown',
      qr: null,
      instructions: `QR code is not currently available (HTTP ${r.status}). Start the session and try again once status is qr_ready.`,
    };
  }
  const payload = r.json?.data || r.json || {};
  const qr = typeof payload.qr === 'string' ? payload.qr : typeof payload.qrCode === 'string' ? payload.qrCode : typeof payload.dataUrl === 'string' ? payload.dataUrl : null;
  return {
    ok: Boolean(qr),
    state: normalizeOpenWASessionState(payload.status || (qr ? 'qr_ready' : 'unknown')),
    qr,
    instructions: 'Open WhatsApp on the authorized test phone → Linked Devices → Link a Device → scan this QR code. Never share this QR code with non-admin staff.',
  };
}

export async function disconnectOpenWASession(
  cfg: Pick<DecryptedProviderRuntimeConfig, 'organizationId' | 'endpointUrl' | 'secretValue' | 'senderIdentifier' | 'metadata'>,
  mode: 'stop' | 'logout' = 'stop',
  fetchImpl?: typeof fetch
): Promise<{ ok: boolean; state: OpenWASessionState; detail: string }> {
  const { baseUrl, apiKey, sessionId } = resolveOpenWARuntimeConfig(cfg);
  if (!apiKey || !sessionId) {
    return { ok: false, state: 'unknown', detail: 'OpenWA API key and session ID are required.' };
  }
  const action = mode === 'logout' ? 'logout' : 'stop';
  const r = await openwaFetch(
    `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/${action}`,
    apiKey,
    { method: 'POST' },
    fetchImpl
  );
  if (!r.ok) {
    return { ok: false, state: 'unknown', detail: `OpenWA ${action} failed (HTTP ${r.status}).` };
  }
  return {
    ok: true,
    state: 'disconnected',
    detail: mode === 'logout' ? 'Session unlinked from WhatsApp and stopped.' : 'Session stopped (local auth preserved).',
  };
}

export async function reconnectOpenWASession(
  cfg: Pick<DecryptedProviderRuntimeConfig, 'organizationId' | 'endpointUrl' | 'secretValue' | 'senderIdentifier' | 'metadata'>,
  fetchImpl?: typeof fetch
): Promise<{ ok: boolean; sessionId: string | null; state: OpenWASessionState; detail: string }> {
  resetOpenWACircuitForOrg(cfg.organizationId);
  return connectOpenWASession(cfg, fetchImpl);
}

// ============================================================================
// OpenWA Webhook Helpers
// ============================================================================

export function parseOpenWASessionStatusEvent(payload: unknown): {
  sessionId: string;
  status: OpenWASessionState;
  rawStatus: string;
} | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as any;
  const evt = String(root.event || '').trim().toLowerCase();
  if (evt !== 'session.status') return null;
  const sessionId = String(root.sessionId || root.data?.sessionId || '').trim();
  const rawStatus = String(root.data?.status || root.status || '').trim();
  if (!sessionId || !rawStatus) return null;
  return { sessionId, status: normalizeOpenWASessionState(rawStatus), rawStatus };
}

function mapOpenWAAckStatus(data: any): NormalizedDeliveryStatus | null {
  const statusStr = String(data?.status || '').trim().toLowerCase();
  if (statusStr === 'read' || statusStr === 'played') return 'READ';
  if (statusStr === 'delivered') return 'DELIVERED';
  if (statusStr === 'sent') return 'SENT';
  if (statusStr === 'pending') return 'ACCEPTED';
  if (statusStr === 'failed' || statusStr === 'error') return 'FAILED';

  if (typeof data?.ack === 'number') {
    if (data.ack === 3 || data.ack === 4) return 'READ';
    if (data.ack === 2) return 'DELIVERED';
    if (data.ack === 1) return 'SENT';
    if (data.ack === 0) return 'ACCEPTED';
    if (data.ack < 0) return 'FAILED';
  }
  return null;
}

// ============================================================================
// CommunicationProvider Adapter (`providerRegistry` compatible)
// ============================================================================

export class OpenWAGatewayCommunicationAdapter implements CommunicationProvider {
  readonly providerName: ProviderName = 'openwa_gateway';
  readonly channelType: ExecutionChannelType = 'WHATSAPP_OPENWA';
  readonly isMock = false;

  getCapabilities(): ProviderCapabilities {
    return {
      supportsTemplates: false,
      requiresApprovedTemplateForMarketing: false,
      supportsDeliveryWebhooks: true,
      supportsReadReceipts: true,
      supportsInboundReplies: true,
      supportsIdempotencyKey: true,
      requiresExplicitChatAssociation: false,
      requiresDltForIndia: false,
      maxBodyChars: 4096,
      notes: OPENWA_EXPERIMENTAL_DISCLAIMER,
    };
  }

  validateConfig(cfg: DecryptedProviderRuntimeConfig): ProviderConfigValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [OPENWA_EXPERIMENTAL_DISCLAIMER];
    const url = String(cfg.endpointUrl || cfg.metadata?.endpointUrl || process.env.OPENWA_GATEWAY_URL || '').trim();
    const apiKey = String(cfg.secretValue || process.env.OPENWA_API_KEY || '').trim();
    const sessionId = String(cfg.senderIdentifier || '').trim();

    if (!url) {
      errors.push('OpenWA Gateway URL is required.');
    } else {
      try {
        validateOpenWAGatewayUrl(url);
      } catch (err: any) {
        errors.push(err?.message || 'OpenWA Gateway URL failed security validation.');
      }
    }
    if (!apiKey) errors.push('OpenWA API Key (X-API-Key) is required.');
    if (!sessionId) errors.push('OpenWA Session ID is required.');
    if (!cfg.webhookSecret) {
      warnings.push('Webhook signing secret (X-OpenWA-Signature) is recommended before enabling delivery/read webhook reconciliation.');
    }
    if ((cfg.rateLimitPerMinute || 0) > OPENWA_MAX_SAFE_RATE_LIMIT_PER_MIN) {
      warnings.push(`OpenWA rate limit exceeds conservative safe cap (${OPENWA_MAX_SAFE_RATE_LIMIT_PER_MIN}/min) and will be clamped at dispatch time.`);
    }

    return {
      valid: errors.length === 0,
      liveReady: errors.length === 0 && cfg.isEnabled,
      errors,
      warnings,
    };
  }

  validateRecipient(recipientAddress: string) {
    const res = normalizePhoneDigits(recipientAddress);
    return { valid: res.valid, normalized: res.normalized, error: res.error };
  }

  validateMessage(req: Pick<SubmitMessageRequest, 'subject' | 'bodyText' | 'providerTemplateName' | 'isMarketing'>) {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (!req.bodyText || req.bodyText.trim().length < 1) {
      errors.push('Message body cannot be empty.');
    }
    if (req.bodyText.length > 4096) {
      errors.push('OpenWA message body exceeds 4096-character limit.');
    }
    if (req.isMarketing) {
      warnings.push('OpenWA is unofficial; send only to opted-in recipients within conservative throughput limits.');
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  async submitMessage(req: SubmitMessageRequest): Promise<SubmitMessageResponse> {
    const started = Date.now();
    const orgId = req.config.organizationId;
    const circuit = getOrCreateCircuit(orgId);
    if (circuit.state === 'OPEN') {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'FAILED',
        providerMessageId: null,
        providerRawStatus: 'CIRCUIT_OPEN',
        failureClass: 'RETRYABLE',
        errorCode: 'OPENWA_CIRCUIT_OPEN',
        errorMessage: 'OpenWA Gateway circuit breaker is open after repeated failures or disconnection. Campaign paused safely.',
        retryAfterSeconds: 60,
        latencyMs: Date.now() - started,
      };
    }

    let baseUrl: string;
    let apiKey: string;
    let sessionId: string;
    try {
      const resolved = resolveOpenWARuntimeConfig(req.config);
      baseUrl = resolved.baseUrl;
      apiKey = resolved.apiKey;
      sessionId = resolved.sessionId;
    } catch (err: any) {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'FAILED',
        providerMessageId: null,
        providerRawStatus: 'INVALID_CONFIG',
        failureClass: 'NON_RETRYABLE',
        errorCode: 'OPENWA_NOT_CONFIGURED',
        errorMessage: err?.message || 'OpenWA Gateway URL is invalid or missing.',
        latencyMs: Date.now() - started,
      };
    }

    if (!apiKey || !sessionId) {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'FAILED',
        providerMessageId: null,
        providerRawStatus: 'MISSING_CREDENTIALS',
        failureClass: 'NON_RETRYABLE',
        errorCode: 'OPENWA_NOT_CONFIGURED',
        errorMessage: 'OpenWA API key or session ID is missing.',
        latencyMs: Date.now() - started,
      };
    }

    const recip = normalizePhoneDigits(req.recipientAddress);
    if (!recip.valid || !recip.digits) {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'REJECTED',
        providerMessageId: null,
        providerRawStatus: 'INVALID_RECIPIENT',
        failureClass: 'NON_RETRYABLE',
        errorCode: 'INVALID_RECIPIENT',
        errorMessage: recip.error || 'Invalid WhatsApp phone number.',
        latencyMs: Date.now() - started,
      };
    }

    const msgCheck = this.validateMessage(req);
    if (!msgCheck.valid) {
      return {
        outcome: 'FAILED',
        normalizedStatus: 'REJECTED',
        providerMessageId: null,
        providerRawStatus: 'INVALID_MESSAGE',
        failureClass: 'NON_RETRYABLE',
        errorCode: 'INVALID_OPENWA_MESSAGE',
        errorMessage: msgCheck.errors.join(' '),
        latencyMs: Date.now() - started,
      };
    }

    const endpoint = `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages/send-text`;
    const chatId = `${recip.digits}@c.us`;

    try {
      const res = await openwaFetch(
        endpoint,
        apiKey,
        {
          method: 'POST',
          headers: { 'Idempotency-Key': req.idempotencyKey },
          body: JSON.stringify({ chatId, text: req.bodyText.slice(0, 4096) }),
        },
        req.fetchImpl
      );

      if (res.ok) {
        const msgId = String(res.json?.id || res.json?.messageId || res.json?.data?.id || '').trim() || null;
        if (!msgId) {
          return {
            outcome: 'UNCERTAIN',
            normalizedStatus: 'UNKNOWN',
            providerMessageId: null,
            providerRawStatus: 'MISSING_MESSAGE_ID',
            failureClass: 'UNCERTAIN',
            errorCode: 'OPENWA_OUTCOME_UNCERTAIN',
            errorMessage: 'OpenWA returned 2xx without a message ID; marked UNKNOWN to prevent duplicate send.',
            latencyMs: res.latencyMs,
          };
        }
        recordOpenWASuccess(orgId);
        return {
          outcome: 'ACCEPTED',
          normalizedStatus: 'ACCEPTED',
          providerMessageId: msgId,
          providerRawStatus: String(res.json?.status || res.json?.data?.status || 'accepted'),
          latencyMs: res.latencyMs,
        };
      }

      const rawDetail = String(res.json?.message || res.json?.error || '').toLowerCase();
      if (
        (res.status === 409 || res.status === 503) &&
        (rawDetail.includes('disconnect') || rawDetail.includes('not ready') || rawDetail.includes('qr_ready') || rawDetail.includes('action_required'))
      ) {
        recordOpenWAFailure(orgId, `Session disconnected (HTTP ${res.status})`, true);
        return {
          outcome: 'FAILED',
          normalizedStatus: 'FAILED',
          providerMessageId: null,
          providerRawStatus: `HTTP_${res.status}`,
          failureClass: 'RETRYABLE',
          errorCode: 'OPENWA_SESSION_DISCONNECTED',
          errorMessage: 'OpenWA WhatsApp session is disconnected or requires QR re-linking. Campaign paused safely.',
          retryAfterSeconds: 120,
          latencyMs: res.latencyMs,
        };
      }

      if (res.status === 401 || res.status === 403) {
        return {
          outcome: 'FAILED',
          normalizedStatus: 'REJECTED',
          providerMessageId: null,
          providerRawStatus: `HTTP_${res.status}`,
          failureClass: 'NON_RETRYABLE',
          errorCode: 'OPENWA_AUTH_FAILED',
          errorMessage: `OpenWA rejected API key authorization (HTTP ${res.status}).`,
          latencyMs: res.latencyMs,
        };
      }

      if (res.status === 429 || res.status >= 500) {
        recordOpenWAFailure(orgId, `HTTP ${res.status}`);
        const retryHdr = Number(res.headers.get('retry-after') || 0);
        return {
          outcome: 'FAILED',
          normalizedStatus: 'FAILED',
          providerMessageId: null,
          providerRawStatus: `HTTP_${res.status}`,
          failureClass: 'RETRYABLE',
          errorCode: res.status === 429 ? 'PROVIDER_RATE_LIMITED' : `OPENWA_HTTP_${res.status}`,
          errorMessage: `OpenWA temporary error (HTTP ${res.status}).`,
          retryAfterSeconds: retryHdr > 0 ? retryHdr : undefined,
          latencyMs: res.latencyMs,
        };
      }

      return {
        outcome: 'FAILED',
        normalizedStatus: 'REJECTED',
        providerMessageId: null,
        providerRawStatus: `HTTP_${res.status}`,
        failureClass: 'NON_RETRYABLE',
        errorCode: `OPENWA_HTTP_${res.status}`,
        errorMessage: `OpenWA rejected message (HTTP ${res.status}).`,
        latencyMs: res.latencyMs,
      };
    } catch (err: any) {
      recordOpenWAFailure(orgId, err?.name === 'AbortError' ? 'Request timeout' : 'Network drop');
      return {
        outcome: 'UNCERTAIN',
        normalizedStatus: 'UNKNOWN',
        providerMessageId: null,
        providerRawStatus: err?.name || 'NETWORK_ERROR',
        failureClass: 'UNCERTAIN',
        errorCode: 'OPENWA_OUTCOME_UNCERTAIN',
        errorMessage: 'Connection timed out or dropped awaiting OpenWA acceptance; marked UNKNOWN to prevent duplicate send.',
        latencyMs: Date.now() - started,
      };
    }
  }

  verifyWebhookSignature(input: {
    rawBody: Buffer | string;
    headers: Record<string, string | string[] | undefined>;
    webhookSecret: string | null;
  }) {
    const secret = String(input.webhookSecret || process.env.OPENWA_WEBHOOK_SECRET || '').trim();
    if (!secret) return { valid: false, reason: 'OPENWA_WEBHOOK_SECRET_NOT_CONFIGURED' };
    const sigHeader = getHeader(input.headers, 'x-openwa-signature');
    if (!sigHeader || !sigHeader.startsWith('sha256=')) {
      return { valid: false, reason: 'MISSING_OR_MALFORMED_X_OPENWA_SIGNATURE' };
    }
    const rawBuf = Buffer.isBuffer(input.rawBody) ? input.rawBody : Buffer.from(input.rawBody, 'utf8');
    const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawBuf).digest('hex')}`;
    if (!constantTimeCompare(sigHeader.trim(), expected)) {
      return { valid: false, reason: 'INVALID_OPENWA_HMAC_SIGNATURE' };
    }
    return { valid: true };
  }

  parseWebhookPayload(payload: unknown): NormalizedWebhookEvent[] {
    if (!payload || typeof payload !== 'object') return [];
    const root = payload as any;
    const evt = String(root.event || '').trim().toLowerCase();
    const sessionId = root.sessionId ? String(root.sessionId).trim() : null;
    const data = root.data || {};
    const events: NormalizedWebhookEvent[] = [];

    if (evt === 'message.ack') {
      const msgId = String(data.id || data.messageId || '').trim();
      const mapped = mapOpenWAAckStatus(data);
      if (msgId && mapped) {
        const tsNum = Number(data.timestamp || 0);
        const eventTimestamp =
          Number.isFinite(tsNum) && tsNum > 0
            ? new Date(tsNum < 1e12 ? tsNum * 1000 : tsNum).toISOString()
            : new Date().toISOString();
        const recipientHint = data.chatId ? String(data.chatId).replace(/@c\.us$/i, '') : null;
        events.push({
          kind: 'DELIVERY_EVENT',
          providerName: 'openwa_gateway',
          channelType: 'WHATSAPP_OPENWA',
          providerEventId: String(root.deliveryId || `openwa:ack:${msgId}:${mapped}:${data.timestamp || ''}`),
          providerMessageId: msgId,
          normalizedStatus: mapped,
          rawStatus: String(data.status ?? data.ack ?? mapped),
          eventTimestamp,
          senderIdentifierHint: sessionId,
          recipientHint,
          errorCode: mapped === 'FAILED' ? String(data.errorCode || 'OPENWA_DELIVERY_FAILED') : null,
          errorMessage: mapped === 'FAILED' ? String(data.errorMessage || 'OpenWA reported delivery failure.') : null,
          suppressRecipient: false,
          suppressionReason: null,
          safeMetadata: { source: 'openwa_gateway', event: 'message.ack' },
        });
      }
      return events;
    }

    if (evt === 'message.received') {
      if (data.fromMe === true) return events;
      const msgId = String(data.id || data.messageId || '').trim();
      const rawSender = String(data.from || data.chatId || '').replace(/@c\.us$/i, '').replace(/[^0-9]/g, '');
      const textBody = String(data.body || data.text || '');
      if (msgId && rawSender) {
        const optOut = detectInboundOptOut(textBody);
        const tsNum = Number(data.timestamp || 0);
        const receivedAt =
          Number.isFinite(tsNum) && tsNum > 0
            ? new Date(tsNum < 1e12 ? tsNum * 1000 : tsNum).toISOString()
            : new Date().toISOString();
        events.push({
          kind: 'INBOUND_MESSAGE',
          providerName: 'openwa_gateway',
          channelType: 'WHATSAPP_OPENWA',
          providerEventId: String(root.deliveryId || `openwa:inb:${msgId}`),
          providerMessageId: msgId,
          senderContact: `+${rawSender}`,
          senderIdentifierHint: sessionId,
          messageType: optOut.isOptOut ? 'OPT_OUT' : 'TEXT',
          textBody: textBody.slice(0, 2000),
          isOptOutCommand: optOut.isOptOut,
          optOutKeyword: optOut.keyword,
          receivedAt,
          safeMetadata: { source: 'openwa_gateway', event: 'message.received' },
        });
      }
    }

    return events;
  }
}

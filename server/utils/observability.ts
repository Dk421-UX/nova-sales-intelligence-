/**
 * Phase 5 — Operational Observability, Secret Redaction & Canonical Error Classification
 *
 * Provides:
 * 1. Canonical 10-category operational error classification for structured monitoring.
 * 2. Deep secret/token/credential redaction so logs NEVER leak passwords, JWTs,
 *    refresh tokens, customer opaque `/r/:token` URLs, signed query tokens, API keys,
 *    cookies, Authorization headers, or PEM private keys.
 * 3. Bounded in-memory HTTP latency & error telemetry ring buffer (zero unbounded growth).
 * 4. Structured single-line JSON operational logger compatible with Render / Datadog / CloudWatch.
 */

export type OperationalErrorCategory =
  | 'AUTHENTICATION_ERROR'
  | 'AUTHORIZATION_ERROR'
  | 'VALIDATION_ERROR'
  | 'RATE_LIMIT_EXCEEDED'
  | 'DATABASE_ERROR'
  | 'STORAGE_ERROR'
  | 'EXTERNAL_PROVIDER_ERROR'
  | 'WORKER_ERROR'
  | 'NOTIFICATION_DELIVERY_ERROR'
  | 'INTERNAL_SERVER_ERROR';

export interface ClassifiedOperationalError {
  category: OperationalErrorCategory;
  statusCode: number;
  retryable: boolean;
  safeMessage: string;
}

const SENSITIVE_KEY_PATTERN =
  /(?:^|[_-])(pass(?:word)?|secret|token|authorization|cookie|set-cookie|api[_-]?key|private[_-]?key|service[_-]?role|p256dh|auth[_-]?secret|credential|refresh[_-]?token|access[_-]?token|jwt|session[_-]?token|signing[_-]?key|master[_-]?key)(?:$|[_-])/i;

const SAFE_METADATA_KEY_PATTERN =
  /^(?:tokenVersion|activeTokenVersion|hasSecret|hasWebhookSecret|vapidConfiguredViaEnv|vapidProductionReady|fcmConfigured|fcmReady|tokenCount|activeDeviceCount|activeFcmDeviceCount|invalidFcmDeviceCount|masterEncryptionKeyConfigured)$/i;

const INTERNAL_LEAK_PATTERN =
  /sqlite|postgres|postgresql|syntax error|no such table|no such column|relation\s+"|constraint|stack|econnrefused|enotfound|enoent|eacces|\/server\/|\\server\\|at\s+\w+\s+\(/i;

export function redactSensitiveString(raw: string, maxLen = 400): string {
  if (!raw) return '';
  let text = String(raw);
  // 1. PEM private keys
  text = text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
  // 2. Database connection strings with embedded credentials
  text = text.replace(/\bpostgres(?:ql)?:\/\/[^@\s]+@/gi, 'postgresql://[REDACTED]@');
  // 3. JWTs (header.payload.signature)
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]');
  // 4. Bearer / ApiKey Authorization values
  text = text.replace(/\b(Bearer|ApiKey)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');
  // 5. Viyaan API keys & WS tickets
  text = text.replace(/\bvyk_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_API_KEY]');
  text = text.replace(/\bwst_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_WS_TICKET]');
  // 6. Customer Relationship Space opaque tokens in URLs or paths
  text = text.replace(/(\/(?:api\/)?r\/)[A-Za-z0-9_-]{12,}/g, '$1[REDACTED_TOKEN]');
  // 7. Signed / sensitive query string parameters
  text = text.replace(
    /([?&](?:t|token|ticket|sig|signature|key|api_key|apikey|access_token|refresh_token|secret|password)=)[^&\s"'<>]+/gi,
    '$1[REDACTED]'
  );
  if (text.length > maxLen) {
    return `${text.slice(0, maxLen)}…`;
  }
  return text;
}

export function redactSensitiveForLog(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSensitiveString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSensitiveString(value.message, 250),
      code: (value as any).code ? String((value as any).code) : undefined,
    };
  }
  if (depth >= 4) return '[TRUNCATED]';
  if (Array.isArray(value)) {
    return value.slice(0, 20).map(item => redactSensitiveForLog(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (count >= 40) break;
      count++;
      if (!SAFE_METADATA_KEY_PATTERN.test(k) && SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSensitiveForLog(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function classifyOperationalError(err: unknown, explicitStatus?: number): ClassifiedOperationalError {
  const anyErr = err as any;
  const code = String(anyErr?.code || anyErr?.diagnosticCode || '').toUpperCase();
  const message = typeof anyErr?.message === 'string' ? anyErr.message : '';
  const statusFromErr =
    typeof explicitStatus === 'number' && explicitStatus >= 400 && explicitStatus < 600
      ? explicitStatus
      : typeof anyErr?.statusCode === 'number' && anyErr.statusCode >= 400 && anyErr.statusCode < 600
        ? anyErr.statusCode
        : typeof anyErr?.status === 'number' && anyErr.status >= 400 && anyErr.status < 600
          ? anyErr.status
          : 500;

  if (
    statusFromErr === 429 ||
    code === 'RATE_LIMIT_EXCEEDED' ||
    code === 'PROVIDER_RATE_LIMITED'
  ) {
    return {
      category: 'RATE_LIMIT_EXCEEDED',
      statusCode: 429,
      retryable: true,
      safeMessage: 'Too many requests. Please wait a moment and try again.',
    };
  }

  if (
    statusFromErr === 401 ||
    code === 'SESSION_REVOKED' ||
    code === 'UNAUTHORIZED' ||
    code === 'AUTH_REQUIRED' ||
    code === 'AUTH_REVOCATION_UNAVAILABLE' ||
    code === 'REFRESH_TOKEN_REUSE_DETECTED' ||
    code.startsWith('AUTH_')
  ) {
    return {
      category: 'AUTHENTICATION_ERROR',
      statusCode: statusFromErr >= 400 ? statusFromErr : 401,
      retryable: code === 'AUTH_REVOCATION_UNAVAILABLE',
      safeMessage: 'Authentication required. Please sign in again.',
    };
  }

  if (
    statusFromErr === 403 ||
    code === 'PERMISSION_DENIED' ||
    code === 'ORGANIZATION_ACCESS_DENIED' ||
    code === 'FORBIDDEN' ||
    code === 'CORS_ORIGIN_DENIED' ||
    code === 'PRIVATE_STORAGE_ACCESS_DENIED'
  ) {
    return {
      category: 'AUTHORIZATION_ERROR',
      statusCode: 403,
      retryable: false,
      safeMessage: 'You do not have permission to perform this action.',
    };
  }

  if (
    code.includes('PUSH') ||
    code.includes('FCM') ||
    code.includes('VAPID') ||
    code.includes('NOTIFICATION_')
  ) {
    return {
      category: 'NOTIFICATION_DELIVERY_ERROR',
      statusCode: statusFromErr >= 400 ? statusFromErr : 502,
      retryable: statusFromErr >= 500 || code.includes('TIMEOUT') || code.includes('UNAVAILABLE'),
      safeMessage: 'Notification delivery encountered an error and will be retried safely if eligible.',
    };
  }

  if (
    code.includes('STORAGE') ||
    code.includes('BUCKET') ||
    /supabase.*storage|private document storage|branding asset/i.test(message)
  ) {
    return {
      category: 'STORAGE_ERROR',
      statusCode: statusFromErr >= 400 ? statusFromErr : 503,
      retryable: statusFromErr >= 500,
      safeMessage: 'File storage is temporarily unavailable. Please try again shortly.',
    };
  }

  if (
    code.includes('WORKER') ||
    code.includes('OUTBOX') ||
    code.includes('LEASE')
  ) {
    return {
      category: 'WORKER_ERROR',
      statusCode: statusFromErr >= 400 ? statusFromErr : 500,
      retryable: true,
      safeMessage: 'Background delivery processing encountered an error.',
    };
  }

  if (
    code.startsWith('DATABASE_') ||
    code.startsWith('SQLITE_') ||
    /^(08|22|23|40|42|53|57)[A-Z0-9]{3}$/.test(code) ||
    /sqlite|postgres|database.*unavailable|relation\s+"/i.test(message)
  ) {
    return {
      category: 'DATABASE_ERROR',
      statusCode: statusFromErr >= 400 ? statusFromErr : 503,
      retryable: code.startsWith('08') || code.startsWith('40') || code.startsWith('53') || code.startsWith('57') || code === 'DATABASE_NOT_READY',
      safeMessage: 'Workspace data is temporarily unavailable. Please retry shortly.',
    };
  }

  if (
    code === 'LIMIT_FILE_SIZE' ||
    code === 'LIMIT_FILE_COUNT' ||
    code === 'VALIDATION_ERROR' ||
    code === 'ORGANIZATION_ID_CONFLICT' ||
    code === 'ORGANIZATION_REQUIRED' ||
    statusFromErr === 400 ||
    statusFromErr === 422
  ) {
    const clean4xx =
      message && !INTERNAL_LEAK_PATTERN.test(message)
        ? redactSensitiveString(message, 240)
        : 'Please check your input and try again.';
    return {
      category: 'VALIDATION_ERROR',
      statusCode: statusFromErr === 422 ? 422 : 400,
      retryable: false,
      safeMessage: clean4xx,
    };
  }

  if (
    code.includes('PROVIDER') ||
    code.includes('WEBHOOK') ||
    code.includes('UPSTREAM') ||
    code === 'ECONNREFUSED' ||
    code === 'ETIMEDOUT' ||
    code === 'ENOTFOUND' ||
    code === 'ABORT_ERR' ||
    statusFromErr === 502 ||
    statusFromErr === 503 ||
    statusFromErr === 504
  ) {
    return {
      category: 'EXTERNAL_PROVIDER_ERROR',
      statusCode: statusFromErr >= 500 ? statusFromErr : 502,
      retryable: true,
      safeMessage: 'An external service is temporarily unavailable. Please retry shortly.',
    };
  }

  return {
    category: 'INTERNAL_SERVER_ERROR',
    statusCode: statusFromErr >= 400 ? statusFromErr : 500,
    retryable: statusFromErr >= 500,
    safeMessage: "We couldn't complete that request right now. Please try again.",
  };
}

export function formatOperationalLogEntry(
  level: 'info' | 'warn' | 'error',
  event: string,
  context: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    ts: new Date().toISOString(),
    level,
    event,
    ...(redactSensitiveForLog(context) as Record<string, unknown>),
  };
}

export function logOperationalEvent(
  level: 'info' | 'warn' | 'error',
  event: string,
  context: Record<string, unknown> = {},
  options?: { forceInTest?: boolean }
): Record<string, unknown> {
  const entry = formatOperationalLogEntry(level, event, context);
  if (process.env.NODE_ENV === 'test' && level === 'info' && !options?.forceInTest) {
    return entry;
  }
  const line = JSON.stringify(entry);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
  return entry;
}

// ---------------------------------------------------------------------------
// Bounded In-Memory HTTP Telemetry Ring Buffer (O(1) memory, zero PII)
// ---------------------------------------------------------------------------

const LATENCY_RING_CAPACITY = 256;
const SLOW_REQUEST_THRESHOLD_MS = 1000;

interface HttpTelemetryState {
  startedAt: string;
  totalRequests: number;
  status2xx: number;
  status3xx: number;
  status4xx: number;
  status429: number;
  status5xx: number;
  slowRequests: number;
  totalLatencyMs: number;
  ring: number[];
  ringCursor: number;
  ringCount: number;
}

function createEmptyHttpTelemetry(): HttpTelemetryState {
  return {
    startedAt: new Date().toISOString(),
    totalRequests: 0,
    status2xx: 0,
    status3xx: 0,
    status4xx: 0,
    status429: 0,
    status5xx: 0,
    slowRequests: 0,
    totalLatencyMs: 0,
    ring: new Array<number>(LATENCY_RING_CAPACITY).fill(0),
    ringCursor: 0,
    ringCount: 0,
  };
}

let httpTelemetry = createEmptyHttpTelemetry();

export function recordHttpRequestMetric(statusCode: number, durationMs: number): void {
  const clampedMs = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
  httpTelemetry.totalRequests++;
  httpTelemetry.totalLatencyMs += clampedMs;

  if (statusCode >= 200 && statusCode < 300) httpTelemetry.status2xx++;
  else if (statusCode >= 300 && statusCode < 400) httpTelemetry.status3xx++;
  else if (statusCode === 429) {
    httpTelemetry.status4xx++;
    httpTelemetry.status429++;
  } else if (statusCode >= 400 && statusCode < 500) httpTelemetry.status4xx++;
  else if (statusCode >= 500) httpTelemetry.status5xx++;

  if (clampedMs >= SLOW_REQUEST_THRESHOLD_MS) {
    httpTelemetry.slowRequests++;
  }

  httpTelemetry.ring[httpTelemetry.ringCursor] = clampedMs;
  httpTelemetry.ringCursor = (httpTelemetry.ringCursor + 1) % LATENCY_RING_CAPACITY;
  if (httpTelemetry.ringCount < LATENCY_RING_CAPACITY) {
    httpTelemetry.ringCount++;
  }
}

export interface HttpObservabilitySnapshot {
  startedAt: string;
  totalRequests: number;
  status2xx: number;
  status3xx: number;
  status4xx: number;
  status429: number;
  status5xx: number;
  slowRequests: number;
  slowThresholdMs: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  p99LatencyMs: number;
  sampleWindowSize: number;
}

export function getHttpObservabilitySnapshot(): HttpObservabilitySnapshot {
  const count = httpTelemetry.ringCount;
  let p95 = 0;
  let p99 = 0;
  if (count > 0) {
    const sorted = httpTelemetry.ring.slice(0, count).sort((a, b) => a - b);
    const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
    const p99Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99));
    p95 = Math.round(sorted[p95Idx] * 10) / 10;
    p99 = Math.round(sorted[p99Idx] * 10) / 10;
  }
  const avg = httpTelemetry.totalRequests > 0
    ? Math.round((httpTelemetry.totalLatencyMs / httpTelemetry.totalRequests) * 10) / 10
    : 0;
  return {
    startedAt: httpTelemetry.startedAt,
    totalRequests: httpTelemetry.totalRequests,
    status2xx: httpTelemetry.status2xx,
    status3xx: httpTelemetry.status3xx,
    status4xx: httpTelemetry.status4xx,
    status429: httpTelemetry.status429,
    status5xx: httpTelemetry.status5xx,
    slowRequests: httpTelemetry.slowRequests,
    slowThresholdMs: SLOW_REQUEST_THRESHOLD_MS,
    avgLatencyMs: avg,
    p95LatencyMs: p95,
    p99LatencyMs: p99,
    sampleWindowSize: count,
  };
}

export function resetHttpObservabilityForTests(): void {
  httpTelemetry = createEmptyHttpTelemetry();
}

// ---------------------------------------------------------------------------
// Phase 6 — Bounded In-Memory Auth & Rate-Limit Observability (zero PII)
// ---------------------------------------------------------------------------

export type AuthObservabilityEventType =
  | 'login_success'
  | 'login_failure'
  | 'refresh_attempt'
  | 'refresh_success'
  | 'refresh_failure'
  | 'duplicate_refresh_prevented'
  | 'session_restoration_failure'
  | 'rate_limited_429';

export type AuthRateLimitCategory = 'login' | 'refresh' | 'auth' | 'other';

interface AuthTelemetryState {
  startedAt: string;
  loginSuccess: number;
  loginFailure: number;
  loginRateLimited429: number;
  refreshAttempts: number;
  refreshSuccess: number;
  refreshFailures: number;
  refreshRateLimited429: number;
  duplicateRefreshPrevented: number;
  sessionRestorationFailures: number;
  totalAuth429: number;
  rateLimit429ByPolicy: Record<string, number>;
  totalLatencyMs: number;
  latencySamples: number;
  ring: number[];
  ringCursor: number;
  ringCount: number;
}

const MAX_TRACKED_POLICIES = 40;

function createEmptyAuthTelemetry(): AuthTelemetryState {
  return {
    startedAt: new Date().toISOString(),
    loginSuccess: 0,
    loginFailure: 0,
    loginRateLimited429: 0,
    refreshAttempts: 0,
    refreshSuccess: 0,
    refreshFailures: 0,
    refreshRateLimited429: 0,
    duplicateRefreshPrevented: 0,
    sessionRestorationFailures: 0,
    totalAuth429: 0,
    rateLimit429ByPolicy: {},
    totalLatencyMs: 0,
    latencySamples: 0,
    ring: new Array<number>(LATENCY_RING_CAPACITY).fill(0),
    ringCursor: 0,
    ringCount: 0,
  };
}

let authTelemetry = createEmptyAuthTelemetry();

export function recordAuthObservabilityEvent(
  type: AuthObservabilityEventType,
  opts?: { durationMs?: number; policyName?: string; category?: AuthRateLimitCategory }
): void {
  if (type === 'login_success') authTelemetry.loginSuccess++;
  else if (type === 'login_failure') authTelemetry.loginFailure++;
  else if (type === 'refresh_attempt') authTelemetry.refreshAttempts++;
  else if (type === 'refresh_success') authTelemetry.refreshSuccess++;
  else if (type === 'refresh_failure') authTelemetry.refreshFailures++;
  else if (type === 'duplicate_refresh_prevented') authTelemetry.duplicateRefreshPrevented++;
  else if (type === 'session_restoration_failure') authTelemetry.sessionRestorationFailures++;
  else if (type === 'rate_limited_429') {
    const policy = String(opts?.policyName || 'unknown').slice(0, 64);
    const cat = opts?.category || 'other';
    if (cat === 'login') {
      authTelemetry.loginRateLimited429++;
      authTelemetry.totalAuth429++;
    } else if (cat === 'refresh') {
      authTelemetry.refreshRateLimited429++;
      authTelemetry.totalAuth429++;
    } else if (cat === 'auth') {
      authTelemetry.totalAuth429++;
    }
    if (
      Object.prototype.hasOwnProperty.call(authTelemetry.rateLimit429ByPolicy, policy) ||
      Object.keys(authTelemetry.rateLimit429ByPolicy).length < MAX_TRACKED_POLICIES
    ) {
      authTelemetry.rateLimit429ByPolicy[policy] = (authTelemetry.rateLimit429ByPolicy[policy] || 0) + 1;
    }
  }

  if (typeof opts?.durationMs === 'number' && Number.isFinite(opts.durationMs) && opts.durationMs >= 0) {
    authTelemetry.totalLatencyMs += opts.durationMs;
    authTelemetry.latencySamples++;
    authTelemetry.ring[authTelemetry.ringCursor] = opts.durationMs;
    authTelemetry.ringCursor = (authTelemetry.ringCursor + 1) % LATENCY_RING_CAPACITY;
    if (authTelemetry.ringCount < LATENCY_RING_CAPACITY) {
      authTelemetry.ringCount++;
    }
  }
}

export interface AuthObservabilitySnapshot {
  startedAt: string;
  loginSuccess: number;
  loginFailure: number;
  loginRateLimited429: number;
  refreshAttempts: number;
  refreshSuccess: number;
  refreshFailures: number;
  refreshRateLimited429: number;
  duplicateRefreshPrevented: number;
  sessionRestorationFailures: number;
  totalAuth429: number;
  rateLimit429ByPolicy: Record<string, number>;
  avgAuthLatencyMs: number;
  p50AuthLatencyMs: number;
  p95AuthLatencyMs: number;
  p99AuthLatencyMs: number;
  sampleWindowSize: number;
}

export function getAuthObservabilitySnapshot(): AuthObservabilitySnapshot {
  const count = authTelemetry.ringCount;
  let p50 = 0;
  let p95 = 0;
  let p99 = 0;
  if (count > 0) {
    const sorted = authTelemetry.ring.slice(0, count).sort((a, b) => a - b);
    const p50Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.5));
    const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
    const p99Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99));
    p50 = Math.round(sorted[p50Idx] * 10) / 10;
    p95 = Math.round(sorted[p95Idx] * 10) / 10;
    p99 = Math.round(sorted[p99Idx] * 10) / 10;
  }
  const avg = authTelemetry.latencySamples > 0
    ? Math.round((authTelemetry.totalLatencyMs / authTelemetry.latencySamples) * 10) / 10
    : 0;
  return {
    startedAt: authTelemetry.startedAt,
    loginSuccess: authTelemetry.loginSuccess,
    loginFailure: authTelemetry.loginFailure,
    loginRateLimited429: authTelemetry.loginRateLimited429,
    refreshAttempts: authTelemetry.refreshAttempts,
    refreshSuccess: authTelemetry.refreshSuccess,
    refreshFailures: authTelemetry.refreshFailures,
    refreshRateLimited429: authTelemetry.refreshRateLimited429,
    duplicateRefreshPrevented: authTelemetry.duplicateRefreshPrevented,
    sessionRestorationFailures: authTelemetry.sessionRestorationFailures,
    totalAuth429: authTelemetry.totalAuth429,
    rateLimit429ByPolicy: { ...authTelemetry.rateLimit429ByPolicy },
    avgAuthLatencyMs: avg,
    p50AuthLatencyMs: p50,
    p95AuthLatencyMs: p95,
    p99AuthLatencyMs: p99,
    sampleWindowSize: count,
  };
}

export function resetAuthObservabilityForTests(): void {
  authTelemetry = createEmptyAuthTelemetry();
}

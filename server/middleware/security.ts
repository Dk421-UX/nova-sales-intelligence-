import crypto from 'crypto';
import os from 'os';
import { NextFunction, Request, Response } from 'express';
import { ZodType } from 'zod';
import { AuthRateLimitCategory, recordAuthObservabilityEvent } from '../utils/observability.ts';

type Bucket = { count: number; resetAt: number; lastLoggedAt?: number; suppressedLogCount?: number };
const buckets = new Map<string, Bucket>();
const MAX_RATE_LIMIT_BUCKETS = Math.max(1000, Number(process.env.RATE_LIMIT_MAX_BUCKETS || 20_000));
const PRUNE_INTERVAL_MS = 60_000;
const LOG_SUPPRESSION_WINDOW_MS = 10_000;
const MAX_TELEMETRY_EVENTS = 100;
let lastPruneAt = 0;

const INSTANCE_ID =
  String(process.env.RENDER_INSTANCE_ID || process.env.HOSTNAME || os.hostname() || `pid-${process.pid}`).slice(0, 64);

export type RateLimitKeyStrategy =
  | 'auto'
  | 'ip'
  | 'user'
  | 'user_or_tenant'
  | 'login_account'
  | 'email_or_ip'
  | 'refresh_session'
  | 'space_session';

export interface RateLimitOptions {
  /**
   * Keying strategy:
   * - `auto` (default): trusted authenticated user/tenant ID when already verified by auth middleware; IP otherwise.
   * - `ip`: normalized client IP (via Express trust-proxy validated `req.ip`).
   * - `user`: trusted authenticated `req.user.id` (falls back to IP if unauthenticated).
   * - `user_or_tenant`: trusted `org:<orgId>:user:<userId>` when available.
   * - `login_account`: `ip + hashed normalized login identifier` (strictly for brute-force protection).
   * - `email_or_ip`: `ip + hashed normalized email/identifier` for register/password-reset/verification flows.
   * - `refresh_session`: hashed HttpOnly `viyaan_refresh_token` cookie when present; falls back to IP.
   * - `space_session`: hashed HttpOnly `viyaan_space_session` cookie or `/r/:token` hash; falls back to IP.
   */
  keyStrategy?: RateLimitKeyStrategy;
  /** When true (e.g. per-account login brute-force), successful responses (<400) release the slot. */
  skipSuccessfulRequests?: boolean;
  /**
   * When true (e.g. shared NAT IP password-spray guard), requests are checked against prior failures
   * on entry and ONLY failed responses (>=400 and !=429) increment the bucket on finish.
   * Prevents 100+ simultaneous legitimate logins from a shared office NAT IP from colliding in-flight.
   */
  onlyCountFailures?: boolean;
  /** Optional custom safe message for HTTP 429 responses. */
  message?: string;
}

export interface RateLimitTelemetryEvent {
  timestamp: string;
  requestId: string | null;
  endpoint: string;
  method: string;
  authenticated: boolean;
  userId: string | null;
  organizationId: string | null;
  policyName: string;
  category: AuthRateLimitCategory | 'public' | 'authenticated';
  keyStrategy: RateLimitKeyStrategy;
  requestCount: number;
  limit: number;
  windowMs: number;
  retryAfterSeconds: number;
  statusCode: 429;
  origin: 'application';
  latencyMs: number;
  instanceId: string;
}

/**
 * Documents the active rate-limit storage strategy without introducing unnecessary Redis cost.
 * Single-instance Render uses bounded in-memory buckets (MAX_RATE_LIMIT_BUCKETS).
 * Multi-instance horizontal scaling can switch to PostgreSQL atomic buckets (`comm_rate_limit_buckets` pattern).
 */
export function evaluateRateLimitStorageMode(): {
  mode: 'in_memory_bounded' | 'shared_postgres_recommended';
  maxBuckets: number;
  requiresRedis: false;
  reason: string;
} {
  const configuredInstances = Math.max(1, Number(process.env.WEB_CONCURRENCY || process.env.RENDER_INSTANCE_COUNT || 1));
  if (configuredInstances > 1) {
    return {
      mode: 'shared_postgres_recommended',
      maxBuckets: MAX_RATE_LIMIT_BUCKETS,
      requiresRedis: false,
      reason: `Detected ${configuredInstances} configured web instances; consider sharing rate-limit state via PostgreSQL atomic buckets (no Redis required).`,
    };
  }
  return {
    mode: 'in_memory_bounded',
    maxBuckets: MAX_RATE_LIMIT_BUCKETS,
    requiresRedis: false,
    reason: 'Single-instance deployment; bounded in-memory rate-limit buckets avoid Redis overhead and network latency.',
  };
}

const recentRateLimitEvents: RateLimitTelemetryEvent[] = [];

function hashIdentifier(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function readCookieSafe(cookieHeader: string | undefined, name: string): string {
  if (!cookieHeader) return '';
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return part.slice(eq + 1).trim();
      }
    }
  }
  return '';
}

/**
 * Extracts and normalizes the client IP using Express's trust-proxy-validated `req.ip`.
 * Never manually parses untrusted `X-Forwarded-For` headers when `trust proxy` is disabled.
 */
export function extractSafeClientIp(req: Request): string {
  const raw = String(req.ip || req.socket?.remoteAddress || 'unknown').trim();
  if (!raw) return 'unknown';
  // Normalize IPv4-mapped IPv6 addresses (e.g. ::ffff:203.0.113.5 -> 203.0.113.5)
  const normalized = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  return normalized || 'unknown';
}

/**
 * Produces a token-free endpoint path for structured observability logs.
 * Strips query parameters and redacts opaque customer relationship URL tokens (`/r/:token`).
 */
export function sanitizeEndpointForLogs(req: Request): string {
  const rawUrl = String(req.originalUrl || req.url || '/').split('?')[0];
  return rawUrl.replace(/(\/api\/r\/|\/r\/)[^/]+/i, '$1:token').slice(0, 180);
}

function resolveRateLimitBucketKey(
  name: string,
  req: Request,
  strategy: RateLimitKeyStrategy
): { key: string; resolvedStrategy: RateLimitKeyStrategy; authenticated: boolean; userId: string | null; organizationId: string | null } {
  const authReq = req as any;
  const userId = typeof authReq.user?.id === 'string' && authReq.user.id.trim() ? authReq.user.id.trim() : null;
  const organizationId =
    typeof authReq.tenantContext?.organizationId === 'string' && authReq.tenantContext.organizationId.trim()
      ? authReq.tenantContext.organizationId.trim()
      : null;
  const authenticated = Boolean(userId);
  const clientIp = extractSafeClientIp(req);

  if (strategy === 'ip') {
    return { key: `${name}:ip:${clientIp}`, resolvedStrategy: 'ip', authenticated, userId, organizationId };
  }

  if (strategy === 'login_account' || strategy === 'email_or_ip') {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const rawId = String(body.identifier || body.username || body.email || body.token || '').trim().toLowerCase();
    const acctPart = rawId ? hashIdentifier(rawId) : 'anon';
    return {
      key: `${name}:ip:${clientIp}:${strategy === 'email_or_ip' ? 'id' : 'acct'}:${acctPart}`,
      resolvedStrategy: strategy,
      authenticated,
      userId,
      organizationId,
    };
  }

  if (strategy === 'refresh_session') {
    const cookieTok = readCookieSafe(req.headers?.cookie, 'viyaan_refresh_token');
    const bodyTok = req.body && typeof req.body?.refreshToken === 'string' ? req.body.refreshToken.trim() : '';
    const tok = cookieTok || bodyTok;
    if (tok && tok.length >= 16) {
      return {
        key: `${name}:sess:${hashIdentifier(tok)}`,
        resolvedStrategy: 'refresh_session',
        authenticated,
        userId,
        organizationId,
      };
    }
    return { key: `${name}:ip:${clientIp}`, resolvedStrategy: 'ip', authenticated, userId, organizationId };
  }

  if (strategy === 'space_session') {
    const sessionCookie = readCookieSafe(req.headers?.cookie, 'viyaan_space_session');
    const paramToken = typeof req.params?.token === 'string' ? req.params.token.trim() : '';
    const secretMaterial = sessionCookie || paramToken;
    if (secretMaterial && secretMaterial.length >= 10) {
      return {
        key: `${name}:space:${hashIdentifier(secretMaterial)}`,
        resolvedStrategy: 'space_session',
        authenticated: Boolean(sessionCookie),
        userId,
        organizationId,
      };
    }
    return { key: `${name}:ip:${clientIp}`, resolvedStrategy: 'ip', authenticated, userId, organizationId };
  }

  if (strategy === 'user_or_tenant') {
    if (organizationId && userId) {
      return {
        key: `${name}:org:${organizationId}:user:${userId}`,
        resolvedStrategy: 'user_or_tenant',
        authenticated: true,
        userId,
        organizationId,
      };
    }
    if (userId) {
      return { key: `${name}:user:${userId}`, resolvedStrategy: 'user', authenticated: true, userId, organizationId };
    }
    return { key: `${name}:ip:${clientIp}`, resolvedStrategy: 'ip', authenticated: false, userId: null, organizationId };
  }

  if (strategy === 'user' || strategy === 'auto') {
    if (userId) {
      const key = organizationId ? `${name}:org:${organizationId}:user:${userId}` : `${name}:user:${userId}`;
      return {
        key,
        resolvedStrategy: organizationId ? 'user_or_tenant' : 'user',
        authenticated: true,
        userId,
        organizationId,
      };
    }
    return { key: `${name}:ip:${clientIp}`, resolvedStrategy: 'ip', authenticated: false, userId: null, organizationId };
  }

  return { key: `${name}:ip:${clientIp}`, resolvedStrategy: 'ip', authenticated, userId, organizationId };
}

function pruneExpiredBuckets(now: number): void {
  if (now - lastPruneAt < PRUNE_INTERVAL_MS && buckets.size < MAX_RATE_LIMIT_BUCKETS) return;
  lastPruneAt = now;
  for (const [k, b] of buckets.entries()) {
    if (b.resetAt <= now) buckets.delete(k);
  }
  // Hard cap: evict oldest inserted keys if still above ceiling under flood attack
  if (buckets.size >= MAX_RATE_LIMIT_BUCKETS) {
    const excess = buckets.size - Math.floor(MAX_RATE_LIMIT_BUCKETS * 0.8);
    let removed = 0;
    for (const k of buckets.keys()) {
      buckets.delete(k);
      removed++;
      if (removed >= excess) break;
    }
  }
}

function classifyRateLimitCategory(
  policyName: string,
  authenticated = false
): AuthRateLimitCategory | 'public' | 'authenticated' {
  const lower = policyName.toLowerCase();
  if (lower.includes('login')) return 'login';
  if (lower.includes('refresh')) return 'refresh';
  if (/(register|forgot|reset_password|verify_email|change_password|onboard)/.test(lower)) return 'auth';
  if (authenticated) return 'authenticated';
  if (/(public|space_session|relationship)/.test(lower)) return 'public';
  return 'other';
}

export function rateLimit(name: string, max: number, windowMs: number, options: RateLimitOptions = {}) {
  const strategy: RateLimitKeyStrategy = options.keyStrategy || 'auto';
  const skipSuccessful = Boolean(options.skipSuccessfulRequests);
  const onlyCountFailures = Boolean(options.onlyCountFailures);
  const userMessage = options.message || 'Too many requests. Please try again shortly.';

  return (req: Request, res: Response, next: NextFunction) => {
    const startedNs = process.hrtime.bigint();
    const now = Date.now();
    pruneExpiredBuckets(now);
    const resolved = resolveRateLimitBucketKey(name, req, strategy);
    const existing = buckets.get(resolved.key);
    const activeExisting = existing && existing.resetAt > now ? existing : null;

    if (onlyCountFailures) {
      const currentCount = activeExisting ? activeExisting.count : 0;
      const resetAt = activeExisting ? activeExisting.resetAt : now + windowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetAt - now) / 1000));
      res.setHeader('RateLimit-Limit', String(max));
      res.setHeader('RateLimit-Remaining', String(Math.max(0, max - currentCount)));
      res.setHeader('RateLimit-Reset', String(retryAfterSeconds));

      if (currentCount >= max && activeExisting) {
        res.setHeader('Retry-After', String(retryAfterSeconds));
        res.setHeader('X-RateLimit-Origin', 'application');
        const category = classifyRateLimitCategory(name, resolved.authenticated);
        recordAuthObservabilityEvent('rate_limited_429', {
          policyName: name,
          category: category === 'public' || category === 'authenticated' ? 'other' : category,
        });
        const event: RateLimitTelemetryEvent = {
          timestamp: new Date(now).toISOString(),
          requestId: typeof (req as any).requestId === 'string' ? (req as any).requestId : null,
          endpoint: sanitizeEndpointForLogs(req),
          method: req.method || 'GET',
          authenticated: resolved.authenticated,
          userId: resolved.userId,
          organizationId: resolved.organizationId,
          policyName: name,
          category,
          keyStrategy: resolved.resolvedStrategy,
          requestCount: currentCount,
          limit: max,
          windowMs,
          retryAfterSeconds,
          statusCode: 429,
          origin: 'application',
          latencyMs: Math.round((Number(process.hrtime.bigint() - startedNs) / 1_000_000) * 100) / 100,
          instanceId: INSTANCE_ID,
        };
        recentRateLimitEvents.push(event);
        if (recentRateLimitEvents.length > MAX_TELEMETRY_EVENTS) {
          recentRateLimitEvents.shift();
        }
        if (!activeExisting.lastLoggedAt || now - activeExisting.lastLoggedAt >= LOG_SUPPRESSION_WINDOW_MS) {
          const suppressed = activeExisting.suppressedLogCount || 0;
          activeExisting.lastLoggedAt = now;
          activeExisting.suppressedLogCount = 0;
          console.warn('[RateLimit] HTTP 429 throttled', {
            ...event,
            ...(suppressed > 0 ? { suppressedSinceLastLog: suppressed } : {}),
          });
        } else {
          activeExisting.suppressedLogCount = (activeExisting.suppressedLogCount || 0) + 1;
        }
        return res.status(429).json({
          success: false,
          origin: 'application',
          error: {
            code: 'RATE_LIMIT_EXCEEDED',
            message: userMessage,
          },
          retryAfterSeconds,
        });
      }

      if (typeof (res as any).once === 'function') {
        res.once('finish', () => {
          if (res.statusCode >= 400 && res.statusCode !== 429) {
            const finishNow = Date.now();
            const curr = buckets.get(resolved.key);
            const bucket = !curr || curr.resetAt <= finishNow ? { count: 0, resetAt: finishNow + windowMs } : curr;
            bucket.count += 1;
            buckets.set(resolved.key, bucket);
          }
        });
      }
      return next();
    }

    const bucket = !activeExisting ? { count: 0, resetAt: now + windowMs } : activeExisting;
    bucket.count += 1;
    buckets.set(resolved.key, bucket);

    const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, max - bucket.count)));
    res.setHeader('RateLimit-Reset', String(retryAfterSeconds));

    if (bucket.count > max) {
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.setHeader('X-RateLimit-Origin', 'application');
      const category = classifyRateLimitCategory(name, resolved.authenticated);
      recordAuthObservabilityEvent('rate_limited_429', {
        policyName: name,
        category: category === 'public' || category === 'authenticated' ? 'other' : category,
      });
      const event: RateLimitTelemetryEvent = {
        timestamp: new Date(now).toISOString(),
        requestId: typeof (req as any).requestId === 'string' ? (req as any).requestId : null,
        endpoint: sanitizeEndpointForLogs(req),
        method: req.method || 'GET',
        authenticated: resolved.authenticated,
        userId: resolved.userId,
        organizationId: resolved.organizationId,
        policyName: name,
        category,
        keyStrategy: resolved.resolvedStrategy,
        requestCount: bucket.count,
        limit: max,
        windowMs,
        retryAfterSeconds,
        statusCode: 429,
        origin: 'application',
        latencyMs: Math.round((Number(process.hrtime.bigint() - startedNs) / 1_000_000) * 100) / 100,
        instanceId: INSTANCE_ID,
      };
      recentRateLimitEvents.push(event);
      if (recentRateLimitEvents.length > MAX_TELEMETRY_EVENTS) {
        recentRateLimitEvents.shift();
      }
      if (!bucket.lastLoggedAt || now - bucket.lastLoggedAt >= LOG_SUPPRESSION_WINDOW_MS) {
        const suppressed = bucket.suppressedLogCount || 0;
        bucket.lastLoggedAt = now;
        bucket.suppressedLogCount = 0;
        console.warn('[RateLimit] HTTP 429 throttled', {
          ...event,
          ...(suppressed > 0 ? { suppressedSinceLastLog: suppressed } : {}),
        });
      } else {
        bucket.suppressedLogCount = (bucket.suppressedLogCount || 0) + 1;
      }

      return res.status(429).json({
        success: false,
        origin: 'application',
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: userMessage,
        },
        retryAfterSeconds,
      });
    }

    if (skipSuccessful && typeof (res as any).once === 'function') {
      res.once('finish', () => {
        if (res.statusCode > 0 && res.statusCode < 400) {
          const current = buckets.get(resolved.key);
          if (current && current.resetAt === bucket.resetAt && current.count > 0) {
            current.count -= 1;
            if (current.count <= 0) {
              buckets.delete(resolved.key);
            }
          }
        }
      });
    }

    next();
  };
}

export function getRateLimitStats(): { activeBuckets: number; maxBuckets: number; recentThrottleCount: number } {
  return {
    activeBuckets: buckets.size,
    maxBuckets: MAX_RATE_LIMIT_BUCKETS,
    recentThrottleCount: recentRateLimitEvents.length,
  };
}

export function getRecentRateLimitEvents(limit = 25): RateLimitTelemetryEvent[] {
  return recentRateLimitEvents.slice(-Math.max(1, Math.min(MAX_TELEMETRY_EVENTS, limit)));
}

export function validateBody<T>(schema: ZodType<T>) {
  return (req: Request, res: Response, next: NextFunction) => {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Request validation failed.', details: parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })) } });
    req.body = parsed.data;
    next();
  };
}

export function applySecurityHeaders(isProduction: boolean) {
  return (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    const connectSrc = isProduction ? "'self' wss: https:" : "'self' ws: wss: http: https:";
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'self'; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; script-src 'self'; frame-src 'self' https: blob:; object-src 'none'; connect-src ${connectSrc}; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`
    );
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    if (isProduction && (req.secure || forwardedProto === 'https')) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  };
}

export function resetRateLimitsForTests() {
  buckets.clear();
  recentRateLimitEvents.length = 0;
}

import { NextFunction, Request, Response } from 'express';
import { ZodType } from 'zod';

type Bucket = { count: number; resetAt: number };
const buckets = new Map<string, Bucket>();
const MAX_RATE_LIMIT_BUCKETS = Math.max(1000, Number(process.env.RATE_LIMIT_MAX_BUCKETS || 20_000));
const PRUNE_INTERVAL_MS = 60_000;
let lastPruneAt = 0;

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

export function rateLimit(name: string, max: number, windowMs: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    pruneExpiredBuckets(now);
    const key = `${name}:${req.ip || 'unknown'}`;
    const existing = buckets.get(key);
    const bucket = !existing || existing.resetAt <= now ? { count: 0, resetAt: now + windowMs } : existing;
    bucket.count += 1;
    buckets.set(key, bucket);
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, max - bucket.count)));
    if (bucket.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((bucket.resetAt - now) / 1000)));
      return res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many requests. Please retry later.' } });
    }
    next();
  };
}

export function getRateLimitStats(): { activeBuckets: number; maxBuckets: number } {
  return { activeBuckets: buckets.size, maxBuckets: MAX_RATE_LIMIT_BUCKETS };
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

export function resetRateLimitsForTests() { buckets.clear(); }

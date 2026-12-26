import cors, { CorsOptions } from 'cors';
import type { IncomingHttpHeaders } from 'http';

export interface ParsedCorsOriginsResult {
  allowedOrigins: string[];
  invalidEntries: Array<{ raw: string; reason: string }>;
  publicOriginIncluded: boolean;
}

export interface OriginNormalizationResult {
  origin: string | null;
  reason?: string;
}

export interface CorsEvaluationResult {
  allowed: boolean;
  reason:
    | 'no_origin'
    | 'allowlisted'
    | 'same_origin'
    | 'dev_loopback'
    | 'missing_origin'
    | 'invalid_origin'
    | 'origin_not_allowed';
  normalizedOrigin: string | null;
}

export interface RequestLike {
  headers?: IncomingHttpHeaders | Record<string, string | string[] | undefined>;
  protocol?: string;
  secure?: boolean;
}

const LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{1,5})?$/i;
const VALID_HOST_HEADER_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:]+\])(?::\d{1,5})?$/i;

export function isLoopbackOrigin(origin: string): boolean {
  return LOOPBACK_ORIGIN_RE.test(String(origin || '').trim());
}

function normalizeValidHttpsPublicOrigin(rawPublicUrl?: string | null): string | null {
  const raw = String(rawPublicUrl || '').trim();
  if (!raw) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  const normalized = normalizeOrigin(candidate);
  if (!normalized.origin || !normalized.origin.startsWith('https://')) return null;
  if (isLoopbackOrigin(normalized.origin)) return null;
  try {
    const parsed = new URL(normalized.origin);
    if (!parsed.hostname.includes('.')) return null;
    return normalized.origin;
  } catch {
    return null;
  }
}

/**
 * Normalizes a single HTTP/HTTPS origin into RFC 6454 canonical form (`scheme://host[:nonDefaultPort]`).
 * Strips accidental wrapping quotes, whitespace, and a single trailing slash.
 * Rejects wildcards, `null`, credentials, non-HTTP(S) schemes, and paths/queries/fragments.
 */
export function normalizeOrigin(rawInput: string): OriginNormalizationResult {
  let raw = String(rawInput ?? '').trim();
  if (!raw) {
    return { origin: null, reason: 'Empty origin entry.' };
  }

  // Strip accidental surrounding quotes from dashboard env paste (e.g. "https://example.com")
  if (
    (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) ||
    (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2)
  ) {
    raw = raw.slice(1, -1).trim();
  }

  if (!raw) {
    return { origin: null, reason: 'Empty origin entry.' };
  }

  if (raw === '*' || raw.includes('*')) {
    return { origin: null, reason: 'Wildcard origins (*) are not permitted.' };
  }

  if (raw.toLowerCase() === 'null') {
    return { origin: null, reason: 'Null origin is not permitted.' };
  }

  if (!/^https?:\/\//i.test(raw)) {
    return { origin: null, reason: 'Origin must start with http:// or https://.' };
  }

  // Strip trailing slashes only (e.g. https://example.com/ -> https://example.com)
  const withoutTrailingSlashes = raw.replace(/\/+$/, '');

  let parsed: URL;
  try {
    parsed = new URL(withoutTrailingSlashes);
  } catch {
    return { origin: null, reason: 'Malformed origin URL.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { origin: null, reason: 'Only http:// and https:// origins are supported.' };
  }

  if (parsed.username || parsed.password) {
    return { origin: null, reason: 'Origins must not contain embedded credentials.' };
  }

  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    return { origin: null, reason: 'Origins must not include a path, query string, or fragment.' };
  }

  if (!parsed.hostname) {
    return { origin: null, reason: 'Origin is missing a hostname.' };
  }

  // URL.origin produces canonical lowercase scheme + host and omits default :80 / :443 ports
  return { origin: parsed.origin };
}

/**
 * Parses `CORS_ALLOWED_ORIGINS` (comma-separated) and optionally merges a validated HTTPS `PUBLIC_APP_URL`.
 * Preserves invalid entries for startup validation/diagnostics without admitting them to the allowlist.
 */
export function parseConfiguredCorsOrigins(
  rawCsv?: string | null,
  publicAppUrl?: string | null,
  isProduction = false
): ParsedCorsOriginsResult {
  const allowedSet = new Set<string>();
  const invalidEntries: Array<{ raw: string; reason: string }> = [];

  let cleanedCsv = String(rawCsv || '').trim();
  // Strip accidental wrapping quotes around the entire dashboard env var value
  // e.g. "https://a.example,https://b.example"
  if (
    (cleanedCsv.startsWith('"') && cleanedCsv.endsWith('"') && cleanedCsv.length >= 2) ||
    (cleanedCsv.startsWith("'") && cleanedCsv.endsWith("'") && cleanedCsv.length >= 2)
  ) {
    cleanedCsv = cleanedCsv.slice(1, -1).trim();
  }

  const tokens = cleanedCsv
    .split(/[,;\r\n]+/)
    .map(t => t.trim())
    .filter(Boolean);

  for (const token of tokens) {
    const normalized = normalizeOrigin(token);
    if (!normalized.origin) {
      invalidEntries.push({ raw: token, reason: normalized.reason || 'Invalid origin.' });
      continue;
    }

    if (isProduction) {
      if (!normalized.origin.startsWith('https://')) {
        invalidEntries.push({
          raw: token,
          reason: 'Production CORS origins must use https://.',
        });
        continue;
      }
      if (isLoopbackOrigin(normalized.origin)) {
        invalidEntries.push({
          raw: token,
          reason: 'Production CORS origins must not point to localhost/loopback.',
        });
        continue;
      }
    }

    allowedSet.add(normalized.origin);
  }

  let publicOriginIncluded = false;
  const validPublicOrigin = normalizeValidHttpsPublicOrigin(publicAppUrl);
  if (validPublicOrigin) {
    allowedSet.add(validPublicOrigin);
    publicOriginIncluded = true;
  }

  return {
    allowedOrigins: Array.from(allowedSet),
    invalidEntries,
    publicOriginIncluded,
  };
}

function getHeaderSingle(req: RequestLike | undefined, name: string): string {
  const val = req?.headers?.[name] ?? req?.headers?.[name.toLowerCase()];
  if (Array.isArray(val)) return String(val[0] || '').trim();
  return typeof val === 'string' ? val.trim() : '';
}

/**
 * Determines whether the browser `Origin` header matches the target server's own canonical origin.
 * Safe against cross-origin browser requests because browsers control both `Host` (target) and `Origin` (caller).
 * In production, enforces HTTPS scheme (never allows plain HTTP origin downgrade).
 */
export function isSameOriginRequest(
  normalizedOrigin: string,
  req: RequestLike | undefined,
  isProduction: boolean
): boolean {
  if (!req) return false;

  const secFetchSite = getHeaderSingle(req, 'sec-fetch-site').toLowerCase();
  if (secFetchSite === 'cross-site') {
    return false;
  }

  const hostHeader = getHeaderSingle(req, 'host').toLowerCase();
  if (!hostHeader || !VALID_HOST_HEADER_RE.test(hostHeader)) {
    return false;
  }

  const forwardedProto = getHeaderSingle(req, 'x-forwarded-proto')
    .split(',')[0]
    .trim()
    .toLowerCase();

  let effectiveProtocol: 'http:' | 'https:';
  if (isProduction) {
    // Production traffic behind Render/Caddy/Cloudflare TLS termination is HTTPS only.
    // Never accept an http:// Origin as same-origin in production.
    if (!normalizedOrigin.startsWith('https://')) {
      return false;
    }
    effectiveProtocol = 'https:';
  } else {
    const isHttps =
      req.secure === true ||
      forwardedProto === 'https' ||
      String(req.protocol || '').toLowerCase() === 'https';
    effectiveProtocol = isHttps ? 'https:' : 'http:';
  }

  try {
    const requestOrigin = new URL(`${effectiveProtocol}//${hostHeader}`).origin;
    return normalizedOrigin === requestOrigin;
  } catch {
    return false;
  }
}

export interface EvaluateCorsOptions {
  allowedOrigins: string[];
  publicAppUrl?: string | null;
  isProduction: boolean;
  requireOriginInProduction?: boolean;
}

export function evaluateCorsOrigin(
  originHeader: string | undefined | null,
  req: RequestLike | undefined,
  options: EvaluateCorsOptions
): CorsEvaluationResult {
  const rawOrigin = typeof originHeader === 'string' ? originHeader.trim() : '';
  if (!rawOrigin) {
    if (options.isProduction && options.requireOriginInProduction) {
      return { allowed: false, reason: 'missing_origin', normalizedOrigin: null };
    }
    return { allowed: true, reason: 'no_origin', normalizedOrigin: null };
  }

  const normalized = normalizeOrigin(rawOrigin);
  if (!normalized.origin) {
    return { allowed: false, reason: 'invalid_origin', normalizedOrigin: null };
  }

  // Build normalized runtime allowlist (handles both pre-normalized config arrays and raw test mutations)
  const runtimeAllowlist = new Set<string>();
  for (const entry of options.allowedOrigins || []) {
    const normEntry = normalizeOrigin(entry);
    if (!normEntry.origin) continue;
    if (options.isProduction && (!normEntry.origin.startsWith('https://') || isLoopbackOrigin(normEntry.origin))) {
      continue;
    }
    runtimeAllowlist.add(normEntry.origin);
  }

  const validPublicOrigin = normalizeValidHttpsPublicOrigin(options.publicAppUrl);
  if (validPublicOrigin) {
    runtimeAllowlist.add(validPublicOrigin);
  }

  if (runtimeAllowlist.has(normalized.origin)) {
    return { allowed: true, reason: 'allowlisted', normalizedOrigin: normalized.origin };
  }

  if (isSameOriginRequest(normalized.origin, req, options.isProduction)) {
    return { allowed: true, reason: 'same_origin', normalizedOrigin: normalized.origin };
  }

  if (!options.isProduction && isLoopbackOrigin(normalized.origin)) {
    return { allowed: true, reason: 'dev_loopback', normalizedOrigin: normalized.origin };
  }

  return { allowed: false, reason: 'origin_not_allowed', normalizedOrigin: normalized.origin };
}

export const DEFAULT_CORS_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
export const DEFAULT_CORS_ALLOWED_HEADERS = [
  'Content-Type',
  'Authorization',
  'X-API-Key',
  'X-Organization-Id',
  'X-Organization-Slug',
  'X-Request-Id',
  'X-Idempotency-Key',
  'X-Requested-With',
];

export function createCorsMiddleware(getOptions: () => EvaluateCorsOptions) {
  return cors((req, callback) => {
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const opts = getOptions();
    const decision = evaluateCorsOrigin(originHeader, req, opts);

    if (!decision.allowed) {
      if (process.env.NODE_ENV !== 'test') {
        const safeOrigin = String(originHeader || '').replace(/[\r\n\t]+/g, ' ').slice(0, 200);
        const safeHost = String(req.headers?.host || '').replace(/[\r\n\t]+/g, ' ').slice(0, 120);
        console.warn('[CORS Rejected]', {
          method: req.method,
          path: (req as any).path || String((req as any).url || '').split('?')[0] || '',
          reason: decision.reason,
          origin: safeOrigin || '(none)',
          host: safeHost || '(none)',
          allowlistCount: (opts.allowedOrigins || []).length,
        });
      }
      const error: any = new Error('Origin is not allowed by CORS policy.');
      error.status = 403;
      error.code = 'CORS_ORIGIN_NOT_ALLOWED';
      return callback(error);
    }

    const corsOptions: CorsOptions = {
      // When an allowed Origin is present, reflect that exact canonical validated Origin (never '*')
      // and allow credentials (HttpOnly refresh cookies). When no Origin header is present, omit ACAO.
      origin: decision.normalizedOrigin || false,
      credentials: Boolean(decision.normalizedOrigin),
      methods: DEFAULT_CORS_METHODS,
      allowedHeaders: DEFAULT_CORS_ALLOWED_HEADERS,
      maxAge: 600,
    };

    return callback(null, corsOptions);
  });
}
